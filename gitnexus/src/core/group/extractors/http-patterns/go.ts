import { posix } from 'node:path';
import type Parser from 'tree-sitter';
import Go from 'tree-sitter-go';
import { inSeries } from '../../../../lib/utils.js';
import { goImportPackageName } from '../../../ingestion/languages/go/import-package-name.js';
import { workspaceModulePathReaders } from '../../../ingestion/languages/index.js';
import {
  isEchoImportPath,
  isGinImportPath,
  stringLiteral,
} from '../../../ingestion/route-extractors/go-shared.js';
import { createTreeReleaser } from '../../../tree-sitter/native-tree-release.js';
import { ParseTimeoutError } from '../../../tree-sitter/safe-parse.js';
import {
  compilePatterns,
  runCompiledPatterns,
  type LanguagePatterns,
} from '../tree-sitter-scanner.js';
import type { HttpDetection, HttpLanguagePlugin } from './types.js';

/**
 * Go HTTP plugin. Handles:
 *   - gin / echo framework routing — `r.GET("/path", handler)`, including
 *     prefixes from route groups bound in the same function (`r.Group("/api")`)
 *   - net/http-style providers — `HandleFunc` / `Handle` on a proven net/http,
 *     gorilla or chi router, method-agnostic unless a Go 1.22 pattern or
 *     gorilla `.Methods` names it
 *   - net/http consumer — `http.Get(...)`, `http.NewRequest("METHOD", ...)`,
 *     `http.NewRequestWithContext(ctx, http.MethodPost, ...)`
 *   - resty consumer — `client.R().Delete("/path")`
 */

// ─── Provider: framework routing ──────────────────────────────────────
// Matches `\w+\.GET(...)` etc. (gin and echo share this shape).
// Captures the receiver, the HTTP method (field name), and the path literal
// (either Go string form; stringLiteral decodes both, as ingestion does). The
// query does not anchor the path with `.`: tree-sitter counts comments as
// named children, so `GET(/* c */ "/p", h)` would fail the anchor. scan instead
// requires the path to be the first argument in code (comments skipped) and
// picks the handler out of the remaining code arguments. Which argument that is depends on the framework:
// gin is `GET(path, middleware..., handler)` (last), echo is
// `GET(path, handler, middleware...)` (first) — see readFrameworkImports and
// the per-call choice in scan below.
// The handler must be an identifier, an inline func literal, or a method
// value / package-qualified function (`h.ListUsers`, `handlers.ListUsers`);
// anything else there means the call cannot be attributed to a symbol, so it
// is dropped rather than guessed (variadic-middleware over-match, #2276).
const FRAMEWORK_ROUTE_PATTERNS = compilePatterns({
  name: 'go-framework-route',
  language: Go,
  patterns: [
    {
      meta: {},
      query: `
        (call_expression
          function: (selector_expression
            operand: (_) @receiver
            field: (field_identifier) @http_method (#match? @http_method "^(GET|POST|PUT|DELETE|PATCH)$"))
          arguments: (argument_list
            [(interpreted_string_literal) (raw_string_literal)] @path))
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

/** Named children that are code, not comments (tree-sitter names comments). */
function codeChildren(node: Parser.SyntaxNode | null | undefined): Parser.SyntaxNode[] {
  return node ? node.namedChildren.filter((c) => c.type !== 'comment') : [];
}

/** Argument forms a route handler may take. */
const HANDLER_ARG_TYPES: ReadonlySet<string> = new Set([
  'identifier',
  'func_literal',
  'selector_expression',
]);

/**
 * How a provider detection names its handler argument. An inline `func(){…}`
 * handler has no name → `name: null` and a `line`, so it resolves to its
 * containing/closure symbol by line-span containment (like a consumer). A named
 * handler keeps its name and resolves by name; `line` is harmless there. For a
 * method value or a package-qualified function (`h.List`, `pkg.List`) that name
 * is the field, and the operand (usually a local variable, not the receiver
 * type) does not prove where `List` is declared — so the detection is marked
 * qualifiedHandler: resolve only to a repo-wide unique `List`, never to a
 * same-named local method that merely shares the name. A bare name declared
 * more than once in this file (a function and a method of the same name)
 * resolves only when the file holds exactly one match, rather than binding to
 * whichever row the graph lists first.
 */
function handlerDetection(
  handler: Parser.SyntaxNode,
  declaredNames: ReadonlyMap<string, number>,
): Pick<HttpDetection, 'name' | 'line' | 'qualifiedHandler' | 'strictHandlerResolution'> {
  const isInline = handler.type === 'func_literal';
  const isQualified = handler.type === 'selector_expression';
  const name = isQualified ? (handler.childForFieldName('field')?.text ?? null) : handler.text;
  return {
    name: isInline ? null : name,
    line: handler.startPosition.row + 1,
    ...(isQualified ? { qualifiedHandler: true } : {}),
    ...(!isQualified && !isInline && name && (declaredNames.get(name) ?? 0) > 1
      ? { strictHandlerResolution: true }
      : {}),
  };
}

/**
 * The file's framework import aliases: which local qualifiers resolve to
 * echo and to gin. Matched on the EXACT import path (shared with ingestion via
 * go-shared.ts) rather than the local name, so
 * an aliased import still counts; an unaliased import is keyed by its
 * conventional package name (`goImportPackageName`). `_` and `.` imports bind
 * no qualifier this file can route through. An empty set means the file
 * proves nothing about that framework. Echo's verb calls take the handler as
 * the FIRST argument after the path (`GET(path, handler, middleware...)`),
 * gin's as the LAST (`GET(path, middleware..., handler)`) — `scan` picks the
 * rule per call from these sets.
 */
function readFrameworkImports(root: Parser.SyntaxNode): {
  echo: Set<string>;
  gin: Set<string>;
  /** net/http, gorilla/mux and go-chi/chi qualifiers, for `HandleFunc` receivers. */
  http: Set<string>;
  gorilla: Set<string>;
  chi: Set<string>;
} {
  // Imports sit only at file scope; skip bodies.
  const specs = root.namedChildren
    .filter((node) => node.type === 'import_declaration')
    .flatMap((decl) => decl.descendantsOfType('import_spec'));
  const echo = new Set<string>();
  const gin = new Set<string>();
  const http = new Set<string>();
  const gorilla = new Set<string>();
  const chi = new Set<string>();
  for (const spec of specs) {
    const importPath = stringLiteral(spec.childForFieldName('path'));
    if (importPath === null) continue;
    const local = spec.childForFieldName('name')?.text ?? goImportPackageName(importPath);
    if (local === '_' || local === '.') continue;
    if (isEchoImportPath(importPath)) echo.add(local);
    else if (isGinImportPath(importPath)) gin.add(local);
    else if (importPath === 'net/http') http.add(local);
    else if (importPath === 'github.com/gorilla/mux') gorilla.add(local);
    else if (/^github\.com\/go-chi\/chi(?:\/v\d+)?$/.test(importPath)) chi.add(local);
  }
  return { echo, gin, http, gorilla, chi };
}

// ─── Route groups: `v1 := r.Group("/api/v1")` ─────────────────────────
// gin (`*gin.RouterGroup`) and echo (`*echo.Group`) routes registered on a
// group inherit every enclosing `Group(prefix)`. The prefix is recovered by
// walking the route's receiver back through its bindings, lexically, inside
// the enclosing function declaration only: a group handed to another
// function (`registerAdmin(v1)`) arrives as a parameter and contributes no
// prefix there, and a receiver bound to anything but a literal-prefix
// `Group(...)` call contributes none either — the route keeps its literal path.
// Statement-scoped bindings count too: an `if`/`switch` initializer, a `for`
// clause (including `range`), a type-switch guard, and declarations inside a
// switch case all scope over their statement the same way Go scopes them, so
// they shadow an outer group of the same name instead of being skipped. A
// select case's receive binding (`case g := <-ch:`) stops the walk entirely:
// what arrives from the channel is statically unknown, so the route keeps its
// literal path rather than inheriting an outer group.

const MAX_GROUP_DEPTH = 32;

function joinRoutePath(prefix: string, relative: string): string {
  let joined = relative;
  if (prefix && relative) {
    joined = `${prefix.replace(/\/+$/, '')}/${relative.replace(/^\/+/, '')}`;
  } else if (prefix) {
    joined = prefix;
  }
  // Collapse duplicate slashes on the FINAL result — every return branch, not
  // just the join — because ingestion's normalizeExtractedRoutePath collapses
  // all "//" while the downstream contract-id normalizer does not: a path
  // that keeps "//" would split into two contract ids across the strategies.
  const collapsed = joined.replace(/\/+/g, '/');
  // Force a leading "/" for the same reason: ingestion's
  // normalizeExtractedRoutePath always adds one, while normalizeHttpPath (the
  // shared contract-id normalizer) does not — a literal "x" or a slashless
  // Group("api") prefix would emit `...::x` here and `...::/x` there. Gin
  // also refuses a registration path that does not start with "/".
  return collapsed.startsWith('/') ? collapsed : `/${collapsed}`;
}

/** `parent.Group("/p", mw...)` → its receiver and literal prefix; null otherwise. */
function asGroupCall(
  node: Parser.SyntaxNode,
): { parent: Parser.SyntaxNode; prefix: string } | null {
  if (node.type !== 'call_expression') return null;
  const fn = node.childForFieldName('function');
  if (fn?.type !== 'selector_expression' || fn.childForFieldName('field')?.text !== 'Group') {
    return null;
  }
  const parent = fn.childForFieldName('operand');
  const first = codeChildren(node.childForFieldName('arguments'))[0];
  // Only a string literal carries a prefix, and it must decode to the text
  // the runtime registers: stringLiteral applies Go unescaping (both `"…"`
  // with escapes and raw `` `…` `` strings). A non-literal argument (a
  // variable, concatenation) or an undecodable string contributes no prefix.
  const prefix = first ? stringLiteral(first) : null;
  if (!parent || prefix === null) return null;
  return { parent, prefix };
}

/** The `var_spec`s of a `var_declaration`, flattened out of a grouped `var (…)`. */
function varSpecs(decl: Parser.SyntaxNode): Parser.SyntaxNode[] {
  return decl.namedChildren
    .flatMap((c) => (c.type === 'var_spec_list' ? c.namedChildren : [c]))
    .filter((spec) => spec.type === 'var_spec');
}

/** The expression `name` is assigned by `stmt` (`:=`, `=`, or `var`), if any. */
function boundValue(stmt: Parser.SyntaxNode, name: string): Parser.SyntaxNode | null | undefined {
  const pick = (
    names: Parser.SyntaxNode[],
    values: Parser.SyntaxNode | null,
  ): Parser.SyntaxNode | null | undefined => {
    // Go carries an assignment out left to right, so a repeated target leaves
    // the LAST one in place (`g, g = a, b` ends with g == b).
    let i = -1;
    for (let k = 0; k < names.length; k++) {
      if (names[k].type === 'identifier' && names[k].text === name) i = k;
    }
    if (i < 0) return undefined;
    return codeChildren(values)[i] ?? null;
  };
  switch (stmt.type) {
    case 'short_var_declaration':
    case 'assignment_statement':
      return pick(codeChildren(stmt.childForFieldName('left')), stmt.childForFieldName('right'));
    case 'var_spec':
      return pick(stmt.childrenForFieldName('name'), stmt.childForFieldName('value'));
    case 'var_declaration': {
      for (const spec of varSpecs(stmt)) {
        const value = pick(spec.childrenForFieldName('name'), spec.childForFieldName('value'));
        if (value !== undefined) return value;
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

/**
 * A binding whose value cannot be established statically: an earlier
 * statement writes the name inside a nested scope (`{ g = r.Group("/new") }`,
 * a branch or loop body), so which value reaches the use depends on control
 * flow. Callers decline the route instead of picking the older binding.
 */
const CONFLICT = Symbol('conflicting-binding');
/** The name is a parameter (or method receiver): its declaration carries a static type. */
interface ParamBinding {
  param: Parser.SyntaxNode;
}
type Binding = Parser.SyntaxNode | null | undefined | typeof CONFLICT | ParamBinding;

function isParamBinding(b: Binding): b is ParamBinding {
  return typeof b === 'object' && b !== null && 'param' in b;
}

/** The parameter_declaration of `fn` (parameters or method receiver) declaring `name`. */
function paramDeclaring(fn: Parser.SyntaxNode, name: string): Parser.SyntaxNode | null {
  for (const list of [fn.childForFieldName('parameters'), fn.childForFieldName('receiver')]) {
    for (const decl of codeChildren(list)) {
      if (decl.type !== 'parameter_declaration' && decl.type !== 'variadic_parameter_declaration') {
        continue;
      }
      if (decl.childrenForFieldName('name').some((n) => n.text === name)) return decl;
    }
  }
  return null;
}

/** Whether `inner` lies within `outer`'s source span. */
function within(outer: Parser.SyntaxNode | null, inner: Parser.SyntaxNode): boolean {
  return !!outer && outer.startIndex <= inner.startIndex && inner.endIndex <= outer.endIndex;
}

/**
 * Whether `node` is itself a write to `name`: a plain `assignment_statement`
 * (`g = …`) or the `=` form of a range clause (`for _, g = range xs`) or a
 * select receive (`case g = <-ch`), which tree-sitter parses as their own node
 * types. A `:=` declares a new variable — loop- or case-local — and is not a
 * write to the outer one.
 */
function isWriteTo(node: Parser.SyntaxNode, name: string): boolean {
  if (node.type === 'assignment_statement') {
    return declaresName(node.childForFieldName('left'), name);
  }
  return (
    (node.type === 'range_clause' || node.type === 'receive_statement') &&
    assignsExistingName(node) &&
    declaresName(node.childForFieldName('left'), name)
  );
}

/**
 * Every write to `name` inside `scope` (a statement or a function literal).
 * With `executedOnly`, a nested function literal is entered only through a
 * call: one merely stored in a value does not run when its enclosing body
 * runs.
 */
function writesInScope(
  scope: Parser.SyntaxNode,
  name: string,
  executedOnly: boolean,
): Parser.SyntaxNode[] {
  const out: Parser.SyntaxNode[] = [];
  const walk = (node: Parser.SyntaxNode): void => {
    if (node.type === 'func_literal') {
      if (executedOnly && !isInvokedLiteral(node)) return;
      const body = node.childForFieldName('body');
      if (body) walk(body);
      return;
    }
    if (isWriteTo(node, name)) out.push(node);
    for (const child of node.namedChildren) walk(child);
  };
  walk(scope);
  return out;
}

/**
 * Whether `scope` writes `name` through a binding declared OUTSIDE it: an
 * assignment (or `=` range/receive) whose target resolves to a name the scope
 * itself does not declare — a captured outer group rather than a local `:=`,
 * `var`, or parameter. An unresolvable or conflicting write reaches out
 * conservatively. With `executedOnly`, writes that only run if a nested
 * function literal is later called are ignored.
 */
function writesOuterName(scope: Parser.SyntaxNode, name: string, executedOnly = false): boolean {
  for (const write of writesInScope(scope, name, executedOnly)) {
    const ident = identifierNamed(write.childForFieldName('left'), name);
    if (!ident) continue;
    // A range/receive `=` target resolves from OUTSIDE its clause: the
    // clause's own binding logic describes the loop/case variable, not the
    // existing name the `=` writes.
    const from =
      write.type === 'range_clause' || write.type === 'receive_statement'
        ? write.parent
        : undefined;
    const binding = lookupBinding(ident, from);
    // null is a declaration without a traceable value; it carries no position
    // to place, so a write through it reaches out conservatively.
    if (binding === undefined || binding === null || binding === CONFLICT) return true;
    const declared = isParamBinding(binding) ? binding.param : binding;
    if (!within(scope, declared)) return true;
  }
  return false;
}

/**
 * Whether `stmt` writes `name` through a binding declared outside it — a
 * nested assignment, branch, loop, or closure body. A declaration that
 * shadows `name` inside the statement (a nested `:=`, a parameter) writes the
 * local, not the target the use would see, so it does not count.
 */
function writesNameInside(stmt: Parser.SyntaxNode, name: string): boolean {
  return writesOuterName(stmt, name);
}

/** A range clause or receive that assigns (`=`) rather than declares (`:=`). */
function assignsExistingName(clause: Parser.SyntaxNode): boolean {
  return !clause.children.some((c) => c.type === ':=');
}

/**
 * Whether `fn` is the callee of a call (`func(){ … }()`), ignoring
 * parentheses, so its body is known to run.
 */
function isInvokedLiteral(fn: Parser.SyntaxNode): boolean {
  let callee: Parser.SyntaxNode = fn;
  while (callee.parent?.type === 'parenthesized_expression') callee = callee.parent;
  const parent = callee.parent;
  return (
    !!parent &&
    parent.type === 'call_expression' &&
    parent.childForFieldName('function')?.id === callee.id
  );
}

/**
 * Whether evaluating `node` executes a write to `name`. A function literal is
 * only entered when it is the callee of a call: `g := func(){ g = … }` merely
 * stores the literal, so the outer `g` is untouched, while `func(){ … }()`
 * runs its body (writes that resolve to the literal's own locals excepted).
 */
function executedWritesName(node: Parser.SyntaxNode, name: string): boolean {
  if (node.type === 'func_literal') {
    return isInvokedLiteral(node) && writesOuterName(node, name, true);
  }
  if (isWriteTo(node, name)) return true;
  return node.namedChildren.some((child) => executedWritesName(child, name));
}

/**
 * Whether the initializer of the declaration that brings `name` into scope in
 * a block writes the OUTER `name`. The right-hand side runs before the new
 * variable exists, so `g := func(){ g = … }()` still writes the binding the
 * use outside the block would inherit — but a literal only stored in a value
 * never runs its body. Grouped `var` specs up to and including the declaring
 * one are scanned; later specs read the new local.
 */
function initializerWritesName(decl: Parser.SyntaxNode, name: string): boolean {
  if (decl.type === 'short_var_declaration') {
    const values = decl.childForFieldName('right');
    return !!values && executedWritesName(values, name);
  }
  if (decl.type === 'var_declaration') {
    for (const spec of varSpecs(decl)) {
      const value = spec.childForFieldName('value');
      if (value && executedWritesName(value, name)) return true;
      if (boundValue(spec, name) !== undefined) return false;
    }
  }
  return false;
}

/**
 * Whether `stmt` holds a function literal that writes the outer `name`. Such
 * a literal can run after any later direct assignment (`reset := func(){ g = … };
 * g = …; reset()`), so captured writes are found independently of statement
 * order instead of being lost behind the last-assignment return. Writes that
 * resolve to a declaration inside the literal (a parameter, a nested `:=`) are
 * local and do not count.
 */
function closureWritesName(stmt: Parser.SyntaxNode, name: string): boolean {
  const literals =
    stmt.type === 'func_literal'
      ? [stmt, ...stmt.descendantsOfType('func_literal')]
      : stmt.descendantsOfType('func_literal');
  return literals.some((fn) => writesOuterName(fn, name));
}

/**
 * The effect a bare `{ … }` block placed before the use has on the outer
 * `name`. A bare block always runs, so its last top-level `name = v` is the
 * value that reaches the use (`{ g = r.Group("/new") }` → `/new`); a write
 * nested in a branch, loop, or closure inside it is CONFLICT. A `:=` or `var`
 * of `name` in the block starts a new variable, so only the statements before
 * it touch the outer one — but the declaring statement's initializer still
 * does, because it evaluates before the new variable is in scope. undefined
 * when the block leaves `name` alone.
 */
function bareBlockWrite(block: Parser.SyntaxNode, name: string): Binding {
  // tree-sitter-go 0.25 exposes a statement_list between a block and its
  // statements; older grammars put those statements directly in the block.
  const stmts = codeChildren(block.namedChildren.find((c) => c.type === 'statement_list') ?? block);
  const declIndex = stmts.findIndex(
    (s) =>
      (s.type === 'short_var_declaration' || s.type === 'var_declaration') &&
      boundValue(s, name) !== undefined,
  );
  const outerRegion = declIndex < 0 ? stmts : stmts.slice(0, declIndex);
  if (declIndex >= 0 && initializerWritesName(stmts[declIndex], name)) return CONFLICT;
  if (outerRegion.some((stmt) => closureWritesName(stmt, name))) return CONFLICT;
  for (const stmt of outerRegion.reverse()) {
    if (stmt.type === 'assignment_statement') {
      const value = boundValue(stmt, name);
      if (value !== undefined) return value;
    }
    if (stmt.type === 'block') {
      const inner = bareBlockWrite(stmt, name);
      if (inner !== undefined) return inner;
      continue;
    }
    if (writesNameInside(stmt, name)) return CONFLICT;
  }
  return undefined;
}

/** The identifier named `name` on an assignment side (or null). */
function identifierNamed(node: Parser.SyntaxNode | null, name: string): Parser.SyntaxNode | null {
  if (!node) return null;
  if (node.type === 'identifier') return node.text === name ? node : null;
  return node.namedChildren.find((n) => n.type === 'identifier' && n.text === name) ?? null;
}

/** Whether an identifier or expression_list (e.g. a range left side) declares `name`. */
function declaresName(node: Parser.SyntaxNode | null, name: string): boolean {
  return identifierNamed(node, name) !== null;
}

/**
 * The value last bound to identifier `ident` before its use: the nearest
 * binding site in the enclosing scopes, walking outward — preceding statements
 * in blocks and switch/select cases (`expression_case`/`type_case`/
 * `communication_case`/`default_case` act as statement containers), then
 * statement-scoped bindings (`if`/`switch` initializers, `for` clauses
 * including `range`, type-switch guards), up to the enclosing function
 * declaration. Returns null when the name is a parameter, is bound without a
 * value, is received from a channel by a select case head (the received value
 * is statically unknown, so the walk stops instead of escaping to an outer
 * group), or is not bound in scope.
 */
function findBinding(ident: Parser.SyntaxNode): Parser.SyntaxNode | null | typeof CONFLICT {
  const binding = lookupBinding(ident);
  return isParamBinding(binding) ? null : (binding ?? null);
}

/**
 * findBinding's walk, keeping "declared without a traceable value" (null: a
 * `func` literal parameter, `var x T`, a select receive) apart from "not
 * declared before reaching the enclosing function declaration" (undefined).
 * CONFLICT means a preceding statement writes the name in a nested scope, so
 * the value at the use is control-flow dependent. A parameter or method
 * receiver of the enclosing function returns its declaration (ParamBinding):
 * no value, but a static type. `from` starts the walk at that node's parent
 * instead of the identifier's, so an `=` range/receive target can be resolved
 * outside its own clause.
 */
function lookupBinding(ident: Parser.SyntaxNode, from?: Parser.SyntaxNode | null): Binding {
  const name = ident.text;
  let child: Parser.SyntaxNode = from ?? ident;
  for (let node = child.parent; node; child = node, node = node.parent) {
    if (
      node.type === 'function_declaration' ||
      node.type === 'method_declaration' ||
      node.type === 'func_literal'
    ) {
      const param = paramDeclaring(node, name);
      if (param) return { param };
      if (node.type === 'func_literal') continue;
      return undefined;
    }
    // Inside a grouped `var ( a = …; b = a.Group(…) )`, the specs before the
    // one holding the use are already in scope; the current and later specs
    // are not (`var g = g.Group(…)` reads the outer g).
    if (node.type === 'var_spec_list') {
      const specs = codeChildren(node);
      const useIndex = specs.findIndex((s) => s.id === child.id);
      for (const spec of specs.slice(0, useIndex).reverse()) {
        const value = boundValue(spec, name);
        if (value !== undefined) return value;
      }
      continue;
    }
    if (
      node.type === 'block' ||
      node.type === 'statement_list' ||
      node.type === 'expression_case' ||
      node.type === 'type_case' ||
      node.type === 'communication_case' ||
      node.type === 'default_case'
    ) {
      // A select case head can rebind the name (`case g := <-ch:` or
      // `case g = <-ch:`); the received value is statically unknown, so the
      // walk must STOP with no traceable value — the same decline the
      // ingestion-side route bindings record (value null) — instead of
      // escaping to an outer group of the same name.
      if (node.type === 'communication_case') {
        for (const head of node.children) {
          if (
            head.type === 'receive_statement' &&
            declaresName(head.childForFieldName('left'), name)
          ) {
            return null;
          }
        }
      }
      const stmts = codeChildren(node);
      const useIndex = stmts.findIndex((s) => s.id === child.id);
      for (const stmt of stmts.slice(0, useIndex).reverse()) {
        const value = boundValue(stmt, name);
        if (value !== undefined) return value;
        // A bare block always runs: its unconditional writes are bindings.
        if (stmt.type === 'block') {
          const written = bareBlockWrite(stmt, name);
          if (written !== undefined) return written;
          continue;
        }
        // A write nested in an earlier branch, loop, or closure may or may
        // not run before the use: the reaching value is unprovable.
        if (writesNameInside(stmt, name)) return CONFLICT;
      }
      continue;
    }
    // Statement-scoped bindings enclose the use the same way Go scopes them.
    if (node.type === 'if_statement' || node.type === 'expression_switch_statement') {
      // A use inside the initializer itself (`if g := g.Group(…); …`) reads
      // the OUTER binding: the new one only scopes over what follows it.
      const init = node.childForFieldName('initializer');
      if (init && !within(init, ident)) {
        const value = boundValue(init, name);
        if (value !== undefined) return value;
      }
      continue;
    }
    if (node.type === 'for_statement') {
      const clause = codeChildren(node)[0];
      // A write in the loop's post statement, condition, or body runs between
      // iterations, so from the second pass on the body sees that value
      // instead of the one it entered with (`for ; c; g = r.Group("/post")`):
      // the prefix is control-flow dependent, so decline it.
      if (within(node.childForFieldName('body'), ident)) {
        const loopParts = [
          node.childForFieldName('body'),
          clause?.type === 'for_clause' ? clause.childForFieldName('update') : null,
          clause?.type === 'for_clause' ? clause.childForFieldName('condition') : null,
        ];
        if (loopParts.some((part) => part && writesNameInside(part, name))) return CONFLICT;
      }
      if (clause?.type === 'for_clause') {
        // Only the initializer binds before the body; an absent initializer
        // (`for ; c; i++`) binds nothing.
        const init = clause.childForFieldName('initializer');
        if (init && !within(init, ident)) {
          const value = boundValue(init, name);
          if (value !== undefined) return value;
        }
      } else if (clause?.type === 'range_clause') {
        if (
          declaresName(clause.childForFieldName('left'), name) &&
          !within(clause.childForFieldName('right'), ident)
        ) {
          return clause.childForFieldName('right') ?? null;
        }
      }
      continue;
    }
    if (node.type === 'type_switch_statement') {
      // `switch g := x.(type)` — the guard list is the `alias` field, which
      // only the `:=` form has (bare `switch x.(type)` parses with none),
      // matching how the ingestion-side route-bindings read it. The switched
      // value is the operand right after the guard list.
      const guard = node.childForFieldName('alias');
      const switched = codeChildren(node)[1] ?? null;
      if (
        guard?.type === 'expression_list' &&
        declaresName(guard, name) &&
        !within(switched, ident)
      ) {
        return switched;
      }
      continue;
    }
  }
  return undefined;
}

/**
 * Whether a mixed-import file's route receiver traces back to echo's
 * constructor — `e := echo.New()` / `echo.Default()` with `echo` resolving to
 * one of the file's verified echo import aliases — either directly or through
 * enclosing `Group(...)` calls (`users := api.Group(…)` ← `api := e.Group(…)`
 * ← `echo.New()`), the normal shape of grouped routes (review #7, #10).
 * A parameter or method receiver counts by its declared type instead:
 * `e *echo.Echo` / `g *echo.Group` (with `echo` one of those aliases) proves
 * echo; any other type — gin's, or one the file cannot tie to echo — does not.
 * Unrelated packages' `New()`, a local that shadows the echo import name, and
 * anything else return false so the caller keeps the conservative
 * last-argument fallback instead of guessing. Returns null when the Group chain exceeds MAX_GROUP_DEPTH or a
 * binding on it is control-flow dependent (CONFLICT): the framework is then
 * unprovable either way, so the caller declines the route.
 */
function receiverBindsToEchoConstructor(
  receiver: Parser.SyntaxNode,
  echoAliases: ReadonlySet<string>,
  depth = 0,
): boolean | null {
  if (depth > MAX_GROUP_DEPTH) return null;
  // An identifier resolves through its binding; a chained `X.Group(…).Group(…)`
  // operand is already a call and is inspected as-is.
  const value = receiver.type === 'identifier' ? lookupBinding(receiver) : receiver;
  if (value === CONFLICT) return null;
  if (isParamBinding(value))
    return isEchoRouterType(value.param.childForFieldName('type'), echoAliases);
  if (value?.type !== 'call_expression') return false;
  const fn = value.childForFieldName('function');
  if (fn?.type !== 'selector_expression') return false;
  const field = fn.childForFieldName('field')?.text;
  const operand = fn.childForFieldName('operand');
  if (!operand) return false;
  if (field === 'New' || field === 'Default') {
    return operand.type === 'identifier' && echoAliases.has(operand.text) && !isLocalName(operand);
  }
  if (field === 'Group') {
    return receiverBindsToEchoConstructor(operand, echoAliases, depth + 1);
  }
  return false;
}

/** `*echo.Echo` / `echo.Echo` / `*echo.Group` with `echo` a verified echo import alias. */
function isEchoRouterType(
  type: Parser.SyntaxNode | null,
  echoAliases: ReadonlySet<string>,
): boolean {
  const named = type?.type === 'pointer_type' ? codeChildren(type)[0] : type;
  if (named?.type !== 'qualified_type') return false;
  const pkg = named.childForFieldName('package')?.text;
  const typeName = named.childForFieldName('name')?.text;
  return !!pkg && echoAliases.has(pkg) && (typeName === 'Echo' || typeName === 'Group');
}

/**
 * Whether `ident` names a local value rather than an imported package: a
 * declaration in scope (with or without a value — `var echo Factory` shadows
 * too) or a parameter/receiver of an enclosing function. Go lets either
 * shadow a package qualifier (`func f(echo *Factory) { echo.New() }`).
 */
function isLocalName(ident: Parser.SyntaxNode): boolean {
  // lookupBinding covers parameters and receivers too (ParamBinding).
  return lookupBinding(ident) !== undefined;
}

/**
 * Joined `Group(...)` prefix of a route receiver; '' when it cannot be traced.
 * Returns null when the chain exceeds MAX_GROUP_DEPTH, or when a binding on it
 * is control-flow dependent (CONFLICT): a partial or stale prefix would emit
 * a wrong path, so the caller declines the route instead.
 */
function groupPrefix(receiver: Parser.SyntaxNode, depth = 0): string | null {
  if (depth > MAX_GROUP_DEPTH) return null;
  const value = receiver.type === 'identifier' ? findBinding(receiver) : receiver;
  if (value === CONFLICT) return null;
  const group = value ? asGroupCall(value) : null;
  if (!group) return '';
  const outer = groupPrefix(group.parent, depth + 1);
  return outer === null ? null : joinRoutePath(outer, group.prefix);
}

// ─── Provider: net/http `HandleFunc("/p", handler)` / `Handle(...)` ──
// On the net/http package (DefaultServeMux), a local `http.NewServeMux()`, or a
// gorilla/chi router (#1668). `HandleFunc`/`Handle` are common names outside
// HTTP too (telebot's `b.Handle("/start", fn)`), so scan only accepts a
// receiver `stdlibRouter` proves, with exactly a path and a handler argument.
const HANDLE_FUNC_PATTERNS = compilePatterns({
  name: 'go-handle-func',
  language: Go,
  patterns: [
    {
      meta: {},
      query: `
        (call_expression
          function: (selector_expression
            operand: (_) @receiver
            field: (field_identifier) @fn (#match? @fn "^Handle(Func)?$"))
          arguments: (argument_list
            [(interpreted_string_literal) (raw_string_literal)] @path))
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

type RouterImports = ReturnType<typeof readFrameworkImports>;
/** A proven router and the path prefix its registrations inherit. */
interface StdlibRouter {
  prefix: string;
  /** net/http's ServeMux, the only one that reads `[METHOD ][HOST]/PATH`. */
  serveMux: boolean;
  /** Offset of the factory call or parameter, absent for http.DefaultServeMux. */
  binding?: number;
}

function muxPackageDir(file: string) {
  return posix.dirname(file.replaceAll('\\', '/'));
}

// Files in different command directories often all declare "package main".
// Without a package clause we can only prove identity within one file.
function muxPackageName(root: Parser.SyntaxNode) {
  const clause = root.namedChildren.find((node) => node.type === 'package_clause');
  return clause?.namedChildren.find((node) => node.type === 'package_identifier')?.text;
}

function muxPackageKey(file: string, name: string | undefined) {
  return name ? JSON.stringify([muxPackageDir(file), name]) : file;
}

const DEFAULT_MUX = 'http.DefaultServeMux';

function muxBindingId(file: string, offset?: number) {
  return offset === undefined ? DEFAULT_MUX : `${file}:${offset}`;
}

function defaultServeMux(value: Parser.SyntaxNode, imports: RouterImports): StdlibRouter | null {
  const pkg = value.childForFieldName('operand');
  if (
    value.childForFieldName('field')?.text !== 'DefaultServeMux' ||
    pkg?.type !== 'identifier' ||
    !imports.http.has(pkg.text) ||
    isLocalName(pkg)
  )
    return null;
  return { prefix: '', serveMux: true };
}

/**
 * Routers this file serves under a path it strips or prefixes —
 * `r.Mount("/api", sub)`, `http.StripPrefix("/api", sub)`, chi
 * `r.Route("/api", apiRoutes)`, gorilla `.PathPrefix("/api").Handler(sub)` —
 * by binding, and by the name of a function that builds or fills one
 * (`r.Mount("/api", apiRouter())`). Their registered paths are not their URLs.
 */
function mountedRouters(root: Parser.SyntaxNode): { values: Set<number>; factories: Set<string> } {
  const values = new Set<number>();
  const factories = new Set<string>();
  for (const call of root.descendantsOfType('call_expression')) {
    const field = call.childForFieldName('function')?.childForFieldName('field')?.text;
    if (!['Mount', 'StripPrefix', 'Handler', 'Route'].includes(field ?? '')) continue;
    for (const arg of codeChildren(call.childForFieldName('arguments'))) {
      const callee = arg.type === 'call_expression' ? arg.childForFieldName('function') : null;
      const name =
        arg.type === 'identifier' ? arg.text : (callee?.childForFieldName('field') ?? callee)?.text;
      if (name) factories.add(name);
      // A router parameter is mounted by its declaration, a local by its value.
      const binding = arg.type === 'identifier' ? lookupBinding(arg) : null;
      if (isParamBinding(binding)) values.add(binding.param.id);
      else if (binding && binding !== CONFLICT) values.add(binding.id);
    }
  }
  return { values, factories };
}

/** The name of the function or method declaration enclosing `node`. */
function enclosingFunctionName(node: Parser.SyntaxNode): string | undefined {
  for (let n = node.parent; n; n = n.parent) {
    if (n.type === 'function_declaration' || n.type === 'method_declaration') {
      return n.childForFieldName('name')?.text;
    }
  }
  return undefined;
}

/** `*http.ServeMux`, `*mux.Router`, `chi.Router` or `*chi.Mux` from the file's imports. */
function routerType(type: Parser.SyntaxNode | null, imports: RouterImports): StdlibRouter | null {
  const named = type?.type === 'pointer_type' ? codeChildren(type)[0] : type;
  if (named?.type !== 'qualified_type') return null;
  const pkg = named.childForFieldName('package')?.text ?? '';
  const name = named.childForFieldName('name')?.text;
  if (imports.http.has(pkg) && name === 'ServeMux') return { prefix: '', serveMux: true };
  if (imports.gorilla.has(pkg) && name === 'Router') return { prefix: '', serveMux: false };
  if (imports.chi.has(pkg) && (name === 'Router' || name === 'Mux')) {
    return { prefix: '', serveMux: false };
  }
  return null;
}

/**
 * What a `HandleFunc`/`Handle` receiver provably is (#1668): the net/http
 * package (DefaultServeMux); a binding to `http.NewServeMux()`, gorilla
 * `mux.NewRouter()` or chi `chi.NewRouter()`/`NewMux()`; a gorilla
 * `X.PathPrefix("/p").Subrouter()` or the parameter of a chi
 * `X.Route("/p", func(r chi.Router) {…})` (or `Group`) callback, joining "/p"
 * to X's prefix; or a parameter typed as one of those routers, which keeps its
 * literal paths as gin groups do. Anything else — a telebot bot, a struct
 * field, a router the file mounts under a prefix (`mountedRouters`), a binding
 * that control flow decides — is null, and the route is declined rather than
 * stored under a URL it does not serve.
 */
function stdlibRouter(
  receiver: Parser.SyntaxNode,
  imports: RouterImports,
  mounted: ReturnType<typeof mountedRouters>,
  depth = 0,
): StdlibRouter | null {
  if (depth > MAX_GROUP_DEPTH) return null;
  if (receiver.type === 'identifier' && imports.http.has(receiver.text) && !isLocalName(receiver)) {
    return { prefix: '', serveMux: true };
  }
  if (mounted.factories.has(enclosingFunctionName(receiver) ?? '')) return null;
  const value = receiver.type === 'identifier' ? lookupBinding(receiver) : receiver;
  if (!value || value === CONFLICT) return null;
  if (isParamBinding(value)) {
    if (mounted.values.has(value.param.id)) return null;
    const literal = value.param.parent?.parent;
    const call = literal?.type === 'func_literal' ? literal.parent?.parent : null;
    const fn = call?.type === 'call_expression' ? call.childForFieldName('function') : null;
    const field = fn?.type === 'selector_expression' ? fn.childForFieldName('field')?.text : '';
    const parent = fn?.childForFieldName('operand');
    if (!call || !parent || (field !== 'Route' && field !== 'Group')) {
      const router = routerType(value.param.childForFieldName('type'), imports);
      const name = value.param.childrenForFieldName('name').find((n) => n.text === receiver.text);
      return router && { ...router, binding: name?.startIndex ?? value.param.startIndex };
    }
    const args = codeChildren(call.childForFieldName('arguments'));
    const prefix = field === 'Route' ? stringLiteral(args[0]) : '';
    const outer = prefix === null ? null : stdlibRouter(parent, imports, mounted, depth + 1);
    return outer && { prefix: joinRoutePath(outer.prefix, prefix), serveMux: false };
  }
  if (mounted.values.has(value.id)) return null;
  if (value.type === 'identifier') return stdlibRouter(value, imports, mounted, depth + 1);
  if (value.type === 'selector_expression') return defaultServeMux(value, imports);
  if (value.type !== 'call_expression') return null;
  const fn = value.childForFieldName('function');
  const field = fn?.childForFieldName('field')?.text;
  const operand = fn?.childForFieldName('operand');
  if (fn?.type !== 'selector_expression' || !operand) return null;
  const pkg = operand.type === 'identifier' && !isLocalName(operand) ? operand.text : '';
  if (field === 'NewServeMux' && imports.http.has(pkg))
    return { prefix: '', serveMux: true, binding: value.startIndex };
  if (
    (field === 'NewRouter' && (imports.gorilla.has(pkg) || imports.chi.has(pkg))) ||
    (field === 'NewMux' && imports.chi.has(pkg))
  ) {
    return { prefix: '', serveMux: false };
  }
  const pathPrefix =
    operand.type === 'call_expression' ? operand.childForFieldName('function') : null;
  const parent = pathPrefix?.childForFieldName('operand');
  if (field !== 'Subrouter' || pathPrefix?.childForFieldName('field')?.text !== 'PathPrefix') {
    return null;
  }
  const prefix = stringLiteral(codeChildren(operand.childForFieldName('arguments'))[0]);
  const outer =
    prefix === null || !parent ? null : stdlibRouter(parent, imports, mounted, depth + 1);
  return outer && { prefix: joinRoutePath(outer.prefix, prefix), serveMux: false };
}

/** Parameter position to declaration offset, including grouped parameters. */
function muxParameters(fn: Parser.SyntaxNode, imports: RouterImports) {
  const params = new Map<number, number>();
  let index = 0;
  for (const declaration of codeChildren(fn.childForFieldName('parameters'))) {
    const names = declaration.childrenForFieldName('name');
    if (routerType(declaration.childForFieldName('type'), imports)?.serveMux) {
      names.forEach((name, position) => params.set(index + position, name.startIndex));
    }
    index += Math.max(1, names.length);
  }
  return params;
}

type MuxHelper = { file: string; params: Map<number, number> };
type MuxHelpers = Map<string, MuxHelper | null>;
// A parameter may forward another binding or receive concrete routers from several callers.
type MuxBinding = string | Set<string>;
type MuxAliases = Map<string, MuxBinding | null>;
type GoMuxContext = { aliases: MuxAliases; prepared: Set<string>; programs: Map<string, string[]> };
type MuxFile = {
  file: string;
  imports: RouterImports;
  mounted: ReturnType<typeof mountedRouters>;
  programs?: string[];
};

function serveMuxParameters(
  root: Parser.SyntaxNode,
  imports: RouterImports,
  file: string,
  helpers: MuxHelpers = new Map(),
) {
  for (const fn of root.namedChildren) {
    if (fn.type !== 'function_declaration') continue;
    const name = fn.childForFieldName('name');
    const params = muxParameters(fn, imports);
    // Multiple definitions (for instance in build variants) do not identify one helper.
    if (name && params.size)
      helpers.set(name.text, helpers.has(name.text) ? null : { file, params });
  }
  return helpers;
}

type MuxPackageAliases = Map<string, Map<string, string | null>>;

// Collect only package declarations. Locals are resolved in their lexical scope at each call.
function collectMuxAliases(root: Parser.SyntaxNode, key: string, aliases: MuxPackageAliases) {
  const refs = aliases.get(key) ?? new Map<string, string | null>();
  for (const decl of root.namedChildren) {
    if (decl.type !== 'var_declaration') continue;
    for (const spec of varSpecs(decl)) {
      const values = codeChildren(spec.childForFieldName('value'));
      spec.childrenForFieldName('name').forEach((name, index) => {
        const value = values[index];
        const target = value?.type === 'identifier' ? value.text : null;
        refs.set(name.text, refs.has(name.text) ? null : target);
      });
    }
  }
  if (refs.size) aliases.set(key, refs);
}

function addMuxHelperAliases(packages: Map<string, MuxHelpers>, aliases: MuxPackageAliases) {
  for (const [key, refs] of aliases) {
    const helpers = packages.get(key);
    if (!helpers) continue;
    for (const [name, target] of refs) {
      if (!target || refs.has(target) || helpers.has(name)) continue;
      const helper = helpers.get(target);
      if (helper) helpers.set(name, helper);
    }
  }
}

function localMuxHelpers(root: Parser.SyntaxNode, caller: MuxFile) {
  const helpers = serveMuxParameters(root, caller.imports, caller.file);
  if (helpers.size) {
    const variables: MuxPackageAliases = new Map();
    collectMuxAliases(root, caller.file, variables);
    addMuxHelperAliases(new Map([[caller.file, helpers]]), variables);
  }
  return helpers;
}

function muxProgramIds(programs: string[]) {
  return programs.map((key) => `${DEFAULT_MUX}:${key}`);
}

// Only named constructor results have concrete, reusable IDs. A forwarded
// parameter still needs a single unambiguous binding to follow.
function isNamedMux(arg: Parser.SyntaxNode | undefined, depth = 0): boolean {
  if (arg?.type !== 'identifier' || depth > MAX_GROUP_DEPTH) return false;
  const value = findBinding(arg);
  if (!value || value === CONFLICT) return false;
  return value.type === 'call_expression' || isNamedMux(value, depth + 1);
}

function mergeMuxBinding(
  previous: MuxBinding | null | undefined,
  binding: string | null,
  programs: string[] | undefined,
  named: boolean,
): MuxBinding | null {
  if (!binding) return null;
  if (!named && (binding !== DEFAULT_MUX || !programs)) {
    return previous === undefined || previous === binding ? binding : null;
  }
  const ids = binding === DEFAULT_MUX && programs ? muxProgramIds(programs) : [binding];
  if (previous === undefined) return new Set(ids);
  if (!(previous instanceof Set)) return null;
  for (const id of ids) previous.add(id);
  return previous;
}

function muxArguments(
  args: Parser.SyntaxNode[],
  helper: MuxHelper,
  aliases: MuxAliases,
  caller: MuxFile,
) {
  for (const [index, offset] of helper.params) {
    const router = args[index] && stdlibRouter(args[index], caller.imports, caller.mounted);
    const binding = router?.serveMux ? muxBindingId(caller.file, router.binding) : null;
    const param = muxBindingId(helper.file, offset);
    const named = !!binding && isNamedMux(args[index]);
    aliases.set(param, mergeMuxBinding(aliases.get(param), binding, caller.programs, named));
  }
}

function muxHelperName(fn: Parser.SyntaxNode) {
  if (fn.type === 'identifier') return fn.text;
  if (fn.type !== 'selector_expression') return '';
  const pkg = fn.childForFieldName('operand');
  return pkg?.type === 'identifier' ? pkg.text + '.' + fn.childForFieldName('field')?.text : '';
}

// A local function value may alias a package helper or shadow one.
function resolveMuxHelper(fn: Parser.SyntaxNode, helpers: MuxHelpers) {
  let name = fn;
  for (let depth = 0; depth <= MAX_GROUP_DEPTH; depth++) {
    if (name.type === 'selector_expression') {
      const pkg = name.childForFieldName('operand');
      return pkg && !isLocalName(pkg) ? helpers.get(muxHelperName(name)) : undefined;
    }
    if (name.type !== 'identifier') return;
    const value = lookupBinding(name);
    if (value === undefined) return helpers.get(name.text);
    if (!value || value === CONFLICT || isParamBinding(value)) return;
    name = value;
  }
}

// Keep the lexical binding walk off unrelated calls. A candidate name alone
// is not evidence of an alias; resolveMuxHelper verifies each call in scope.
function muxCallBindings(stmt: Parser.SyntaxNode, names: Set<string>) {
  const spec = stmt.type === 'var_spec';
  const values = codeChildren(stmt.childForFieldName(spec ? 'value' : 'right'));
  if (!values.some((value) => names.has(muxHelperName(value)))) return;
  const left = spec
    ? stmt.childrenForFieldName('name')
    : codeChildren(stmt.childForFieldName('left'));
  for (const name of left) if (name.type === 'identifier') names.add(name.text);
}

// A package variable can be reassigned by a sibling before a registration runs.
function muxAliasWrites(stmt: Parser.SyntaxNode, helpers: MuxHelpers, aliases: MuxAliases) {
  for (const id of codeChildren(stmt.childForFieldName('left'))) {
    if (id.type !== 'identifier') continue;
    const helper = helpers.get(id.text);
    if (!helper || isLocalName(id)) continue;
    for (const offset of helper.params.values()) {
      aliases.set(muxBindingId(helper.file, offset), null);
    }
  }
}

// Only unify a parameter with its argument if the resolved calls agree.
function sharedMuxParameters(
  root: Parser.SyntaxNode,
  caller: MuxFile,
  helpers = localMuxHelpers(root, caller),
  aliases: MuxAliases = new Map(),
) {
  if (!helpers.size) return aliases;
  const names = new Set(helpers.keys());
  for (const call of root.descendantsOfType([
    'call_expression',
    'short_var_declaration',
    'assignment_statement',
    'var_spec',
  ])) {
    if (call.type !== 'call_expression') {
      if (call.type === 'assignment_statement') muxAliasWrites(call, helpers, aliases);
      muxCallBindings(call, names);
      continue;
    }
    const fn = call.childForFieldName('function');
    if (!fn || !names.has(muxHelperName(fn))) continue;
    const helper = resolveMuxHelper(fn, helpers);
    if (!helper) continue;
    const args = codeChildren(call.childForFieldName('arguments'));
    muxArguments(args, helper, aliases, caller);
  }
  return aliases;
}

type GoPrepareArgs = Parameters<NonNullable<HttpLanguagePlugin['prepareRepo']>>[0];

async function goMuxFilesByDir(files: string[]) {
  // The registry imports this plugin. Read it only after registration is complete.
  const { getPluginForFile } = await import('./index.js');
  const groups = new Map<string, string[]>();
  for (const file of files) {
    if (getPluginForFile(file) !== GO_HTTP_PLUGIN || file.endsWith('_test.go')) continue;
    const dir = muxPackageDir(file);
    const siblings = groups.get(dir) ?? [];
    siblings.push(file);
    groups.set(dir, siblings);
  }
  return groups;
}

type MuxPackage = { key: string; name: string; main: boolean; imports: Set<string> };
type MuxModule = { dir: string; path: string; packages: Map<string, MuxPackage | null> };

// A nested module owns its subtree. Never resolve an external import by a
// matching directory suffix, even when only one package has that suffix.
function muxModuleForDir(
  dir: string,
  readFile: GoPrepareArgs['readFile'],
  cache: Map<string, MuxModule | null>,
): MuxModule | null {
  const cached = cache.get(dir);
  if (cached !== undefined) return cached;
  const manifest = readFile(posix.join(dir, 'go.mod'));
  const path = manifest == null ? null : workspaceModulePathReaders.gomod(manifest);
  let mod: MuxModule | null = path ? { dir, path, packages: new Map() } : null;
  const parent = posix.dirname(dir);
  if (manifest == null && dir !== parent) mod = muxModuleForDir(parent, readFile, cache);
  cache.set(dir, mod);
  return mod;
}

// Skip unrelated source files. Escaped import paths require the parser.
function muxProgramImports(source: string, mod: MuxModule | null) {
  return (
    mod &&
    (source.includes(mod.path) ||
      source.includes('net/http') ||
      source.includes('\\') ||
      /\bmain\b/.test(source))
  );
}

function recordMuxPackage(
  mod: MuxModule,
  dir: string,
  key: string,
  name: string,
  root: Parser.SyntaxNode,
) {
  const path = posix.join(mod.path, posix.relative(mod.dir, dir));
  const previous = mod.packages.get(path);
  if (previous === null || (previous && previous.key !== key)) {
    mod.packages.set(path, null);
    return;
  }
  const pkg = previous ?? { key, name, main: false, imports: new Set<string>() };
  pkg.main ||=
    name === 'main' &&
    root.namedChildren.some(
      (node) =>
        node.type === 'function_declaration' && node.childForFieldName('name')?.text === 'main',
    );
  // Blank imports run init functions too.
  for (const spec of root.descendantsOfType('import_spec')) {
    const imported = stringLiteral(spec.childForFieldName('path'));
    if (imported?.startsWith(mod.path)) pkg.imports.add(imported);
  }
  mod.packages.set(path, pkg);
}

function muxReachablePackages(entry: MuxPackage, mod: MuxModule) {
  const reachable = new Set([entry]);
  for (const pkg of reachable) {
    for (const path of pkg.imports) {
      const target = mod.packages.get(path);
      if (target && !target.main) reachable.add(target);
    }
  }
  return reachable;
}

// Keep one router per importing executable. If a GET package also runs
// without the HEAD package, that program still needs its fallback.
function muxPrograms(modules: Map<string, MuxModule | null>) {
  const owners = new Map<string, string[]>();
  for (const mod of new Set(modules.values())) {
    if (!mod) continue;
    for (const entry of mod.packages.values()) {
      if (!entry?.main) continue;
      for (const pkg of muxReachablePackages(entry, mod)) {
        const programs = owners.get(pkg.key) ?? [];
        programs.push(entry.key);
        owners.set(pkg.key, programs);
      }
    }
  }
  return owners;
}

// Only revisit directories with local helpers or exact imports of helper packages.
function muxCallerNames(
  dir: string,
  mod: MuxModule | null | undefined,
  local: Set<string>,
  packages: Map<string, MuxHelpers>,
) {
  const keys = new Set(local);
  const pkg = mod?.packages.get(posix.join(mod.path, posix.relative(mod.dir, dir)));
  for (const path of pkg?.imports ?? []) {
    const target = mod?.packages.get(path);
    if (target && !target.main) keys.add(target.key);
  }
  return [...keys].flatMap((key) => [...(packages.get(key)?.keys() ?? [])]);
}

// Import qualifiers are file-local. The default is the declared package name,
// which can differ from the final segment of its import path.
function muxFileHelpers(
  root: Parser.SyntaxNode,
  mod: MuxModule | null | undefined,
  key: string,
  packages: Map<string, MuxHelpers>,
) {
  const helpers = new Map(packages.get(key));
  if (!mod) return helpers;
  for (const spec of root.descendantsOfType('import_spec')) {
    const path = stringLiteral(spec.childForFieldName('path'));
    const target = path && mod.packages.get(path);
    if (!target || target.main) continue;
    const qualifier = spec.childForFieldName('name')?.text ?? target.name;
    if (qualifier === '_' || qualifier === '.') continue;
    for (const [name, helper] of packages.get(target.key) ?? []) {
      if (/^\p{Lu}/u.test(name)) helpers.set(qualifier + '.' + name, helper);
    }
  }
  return helpers;
}

// Revisit callers after every local package has supplied its signatures,
// including callers without net/http imports that can make an argument ambiguous.
async function prepareGoMuxes(args: GoPrepareArgs): Promise<GoMuxContext | undefined> {
  try {
    const groups = await goMuxFilesByDir(args.files);
    if (!groups.size) return;
    const releaseTrees = args.releaseTrees ?? createTreeReleaser();
    const timedOut = new Set<string>();
    const parseMuxSource = async (file: string, source: string) => {
      if (timedOut.has(file)) return;
      await releaseTrees();
      try {
        return args.parseSource(args.parser, source)?.rootNode;
      } catch (error) {
        if (!(error instanceof ParseTimeoutError)) throw error;
        // The parser was reset. Later passes can still use the other files.
        timedOut.add(file);
        return;
      }
    };
    const modules = new Map<string, MuxModule | null>();
    const packages = new Map<string, MuxHelpers>();
    const candidates = new Map<string, Set<string>>();
    args.parser.setLanguage(Go);
    await inSeries(groups, async ([dir, files]) => {
      const mod = groups.size > 1 ? muxModuleForDir(dir, args.readFile, modules) : null;
      if (!mod && files.length < 2) return;
      const local = new Set<string>();
      const variableFiles: string[] = [];
      candidates.set(dir, local);
      await inSeries(files, async (file) => {
        const source = args.readFile(file);
        if (!source) return;
        const checkHelpers = /\bServeMux\b/.test(source);
        if (/\bvar\b/.test(source)) variableFiles.push(file);
        if (!checkHelpers && !muxProgramImports(source, mod)) return;
        const root = await parseMuxSource(file, source);
        if (!root) return;
        const name = muxPackageName(root);
        const key = muxPackageKey(file, name);
        if (mod && name) recordMuxPackage(mod, dir, key, name, root);
        if (!checkHelpers) return;
        const helpers = serveMuxParameters(
          root,
          readFrameworkImports(root),
          file,
          packages.get(key),
        );
        if (helpers.size) {
          packages.set(key, helpers);
          local.add(key);
        }
      });
      if (!local.size || !variableFiles.length) return;
      const variables: MuxPackageAliases = new Map();
      await inSeries(variableFiles, async (file) => {
        const source = args.readFile(file);
        if (!source) return;
        const root = await parseMuxSource(file, source);
        if (root) collectMuxAliases(root, muxPackageKey(file, muxPackageName(root)), variables);
      });
      addMuxHelperAliases(packages, variables);
    });
    // File + declaration offset uniquely identifies a binding across packages.
    const aliases: MuxAliases = new Map();
    const programs = muxPrograms(modules);
    await inSeries(candidates, async ([dir, local]) => {
      const mod = modules.get(dir);
      const names = muxCallerNames(dir, mod, local, packages);
      if (!names.length) return;
      await inSeries(groups.get(dir) ?? [], async (file) => {
        const source = args.readFile(file);
        if (!source || !names.some((name) => source.includes(name))) return;
        const root = await parseMuxSource(file, source);
        if (!root) return;
        const key = muxPackageKey(file, muxPackageName(root));
        const helpers = muxFileHelpers(root, mod, key, packages);
        if (!helpers.size) return;
        const caller = {
          file,
          imports: readFrameworkImports(root),
          mounted: mountedRouters(root),
          programs: programs.get(key) ?? [key],
        };
        sharedMuxParameters(root, caller, helpers, aliases);
      });
    });
    const prepared = new Set(packages.keys());
    return structuredClone({ aliases, prepared, programs });
  } catch {
    return undefined;
  }
}

function muxScope(root: Parser.SyntaxNode, caller: MuxFile, repoContext: unknown) {
  const key = muxPackageKey(caller.file, muxPackageName(root));
  const context = repoContext as GoMuxContext | undefined;
  const aliases = context?.prepared.has(key) ? context.aliases : sharedMuxParameters(root, caller);
  const programs = context?.programs.get(key) ?? [key];
  return { file: caller.file, programs, aliases };
}

function serveMuxRouterId(
  binding: number | undefined,
  { file, aliases }: ReturnType<typeof muxScope>,
) {
  const seen = new Set<string>();
  let current = muxBindingId(file, binding);
  while (!seen.has(current)) {
    seen.add(current);
    const next = aliases.get(current);
    if (next == null) break;
    if (next instanceof Set) return next;
    current = next;
  }
  return current;
}

function recordMuxRoutes(
  out: HttpDetection[],
  detection: HttpDetection,
  binding: MuxBinding,
  programs: string[],
  host?: string,
) {
  // Only ServeMux gives GET registrations implicit HEAD coverage.
  if (detection.method === 'GET') detection.acceptsHead = true;
  const ids = binding === DEFAULT_MUX ? muxProgramIds(programs) : binding;
  // Canonical paths drop the trailing slash, but ServeMux dispatches it separately.
  const trailingSlash = detection.path !== '/' && detection.path.endsWith('/');
  for (const id of typeof ids === 'string' ? [ids] : ids) {
    const routerId = host ? JSON.stringify([id, host]) : id;
    out.push({
      ...detection,
      routerId: trailingSlash ? JSON.stringify([routerId, '/']) : routerId,
    });
  }
}

/**
 * A registration pattern. net/http's ServeMux reads `[METHOD ][HOST]/[PATH]`
 * (Go 1.22): without a method the handler serves every verb, so the route is
 * method-agnostic (`*`), which the matcher pairs with consumers of any verb
 * (#1670); the host and the `{$}` end-of-path anchor are not part of the
 * route path. gorilla and chi take a plain `/path`. Null for anything else.
 */
function registrationPattern(
  pattern: string,
  serveMux: boolean,
): { method: string; path: string; host?: string } | null {
  if (!serveMux) return pattern.startsWith('/') ? { method: '*', path: pattern } : null;
  // The method is an HTTP token (`GET`, `M-SEARCH`); it must start with a letter.
  const parts = /^(?:([A-Za-z][\w!#$%&'*+.^`|~-]*)[ \t]+)?([A-Za-z0-9.-]+(?::\d+)?)?(\/\S*)$/.exec(
    pattern.trim(),
  );
  return parts
    ? {
        method: parts[1]?.toUpperCase() ?? '*',
        host: parts[2],
        path: parts[3].replace(/\{\$\}$/, ''),
      }
    : null;
}

/** gorilla route matchers that may sit between the registration and `.Methods(...)`. */
const GORILLA_ROUTE_MATCHERS = new Set(['Host', 'Schemes', 'Name', 'Headers', 'Queries']);

/**
 * Verbs from a gorilla/mux `.Methods(...)` on the registration's route chain
 * (`r.HandleFunc("/p", h).Host("x").Methods("POST", http.MethodPut)`); null
 * when there is none or one of its arguments is not a literal verb.
 */
function gorillaMethods(call: Parser.SyntaxNode): string[] | null {
  for (let route = call; ; ) {
    const selector = route.parent;
    const next = selector?.parent;
    if (selector?.type !== 'selector_expression' || next?.type !== 'call_expression') return null;
    const field = selector.childForFieldName('field')?.text ?? '';
    if (field === 'Methods') {
      const verbs = codeChildren(next.childForFieldName('arguments')).map((arg) =>
        arg.type === 'selector_expression'
          ? (/^Method([A-Z][a-z]+)$/.exec(arg.childForFieldName('field')?.text ?? '')?.[1] ?? null)
          : stringLiteral(arg),
      );
      return verbs.length > 0 && verbs.every((verb) => verb !== null)
        ? verbs.map((verb) => verb.toUpperCase())
        : null;
    }
    if (!GORILLA_ROUTE_MATCHERS.has(field)) return null;
    route = next;
  }
}

// ─── Consumer: net/http stdlib Get / Post / Head ─────────────────────
const HTTP_CLIENT_METHOD_TO_HTTP: Record<string, string> = {
  Get: 'GET',
  Post: 'POST',
  Head: 'HEAD',
};

const HTTP_CLIENT_PATTERNS = compilePatterns({
  name: 'go-http-client',
  language: Go,
  patterns: [
    {
      meta: {},
      query: `
        (call_expression
          function: (selector_expression
            operand: (identifier) @pkg (#eq? @pkg "http")
            field: (field_identifier) @fn (#match? @fn "^(Get|Post|Head)$"))
          arguments: (argument_list . (interpreted_string_literal) @path))
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

const HTTP_METHOD_CONSTANT = /^Method(Get|Head|Post|Put|Patch|Delete|Connect|Options|Trace)$/;

// ─── Consumer: net/http `http.NewRequest("METHOD", "/path", ...)` ────
// Also `http.NewRequestWithContext(ctx, "METHOD", "/path", ...)`. scan picks the
// method and the path by position among the code arguments.
const NEW_REQUEST_PATTERNS = compilePatterns({
  name: 'go-new-request',
  language: Go,
  patterns: [
    {
      meta: {},
      query: `
        (call_expression
          function: (selector_expression
            operand: (identifier) @pkg
            field: (field_identifier) @fn (#match? @fn "^NewRequest(WithContext)?$"))
          arguments: (argument_list) @args)
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

function requestMethod(arg: Parser.SyntaxNode | undefined, pkg: string): string | null {
  if (arg?.type === 'selector_expression') {
    if (arg.childForFieldName('operand')?.text !== pkg) return null;
    const field = arg.childForFieldName('field');
    return field ? (HTTP_METHOD_CONSTANT.exec(field.text)?.[1].toUpperCase() ?? null) : null;
  }
  const verb = stringLiteral(arg);
  return verb === '' ? 'GET' : (verb?.toUpperCase() ?? null);
}

// ─── Consumer: resty `client.R().Delete("/path")` ─────────────────────
// Matches any chained call whose receiver is `something.R()` and whose
// method name is an HTTP verb. This is how go-resty's fluent API looks.
const RESTY_PATTERNS = compilePatterns({
  name: 'go-resty',
  language: Go,
  patterns: [
    {
      meta: {},
      query: `
        (call_expression
          function: (selector_expression
            operand: (call_expression
              function: (selector_expression
                field: (field_identifier) @r (#eq? @r "R")))
            field: (field_identifier) @http_method (#match? @http_method "^(Get|Post|Put|Delete|Patch)$"))
          arguments: (argument_list . (interpreted_string_literal) @path))
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

export const GO_HTTP_PLUGIN: HttpLanguagePlugin = {
  name: 'go-http',
  language: Go,
  prepareRepo: prepareGoMuxes,
  scan(tree, _repoContext, fileRel) {
    const out: HttpDetection[] = [];

    // Framework providers: r.GET/POST/... on an engine or (nested) route group
    const imports = readFrameworkImports(tree.rootNode);
    const echoOnly = imports.echo.size > 0 && imports.gin.size === 0;
    const mixed = imports.echo.size > 0 && imports.gin.size > 0;
    // Handler names declared more than once in this file (`(h *A) List` and
    // `(o *B) List`): the emitted name is field-only, so these must resolve
    // only when unique in the file instead of taking the first same-named row.
    const declaredNames = new Map<string, number>();
    for (const decl of tree.rootNode.descendantsOfType([
      'function_declaration',
      'method_declaration',
    ])) {
      const declName = decl.childForFieldName('name')?.text;
      if (declName) declaredNames.set(declName, (declaredNames.get(declName) ?? 0) + 1);
    }
    for (const match of runCompiledPatterns(FRAMEWORK_ROUTE_PATTERNS, tree)) {
      const methodNode = match.captures.http_method;
      const pathNode = match.captures.path;
      const receiverNode = match.captures.receiver;
      if (!methodNode || !pathNode) continue;
      const literalPath = stringLiteral(pathNode);
      if (literalPath === null) continue;
      const argList = pathNode.parent;
      if (argList?.type !== 'argument_list') continue;
      const args = codeChildren(argList);
      if (args[0]?.id !== pathNode.id) continue;
      // The path is the first code argument, so everything after it is a handler or
      // middleware candidate: echo's verb calls take the FIRST of those, gin's
      // the LAST (see FRAMEWORK_ROUTE_PATTERNS / readFrameworkImports). The
      // rule is chosen per call: an echo-only file is unambiguous; a
      // mixed-import file takes the first argument only when the receiver
      // provably traces to echo's constructor (directly or through enclosing
      // Group() calls) — everything else keeps the last-argument anchor,
      // gin's order and the safer default when the file proves nothing.
      const rest = args.slice(1);
      if (rest.length === 0) continue;
      const echoOrder = mixed
        ? receiverNode
          ? receiverBindsToEchoConstructor(receiverNode, imports.echo)
          : false
        : echoOnly;
      // A Group chain deeper than MAX_GROUP_DEPTH proves neither the full
      // prefix nor the framework order: decline rather than emit a guess.
      if (echoOrder === null) continue;
      const prefix = receiverNode ? groupPrefix(receiverNode) : '';
      if (prefix === null) continue;
      const handlerNode = echoOrder ? rest[0] : rest[rest.length - 1];
      if (!HANDLER_ARG_TYPES.has(handlerNode.type)) continue;
      const path = receiverNode ? joinRoutePath(prefix, literalPath) : literalPath;
      out.push({
        role: 'provider',
        framework: 'go-framework',
        method: methodNode.text.toUpperCase(),
        path,
        confidence: 0.8,
        ...handlerDetection(handlerNode, declaredNames),
      });
    }

    // net/http-style HandleFunc / Handle on a proven router. A `_test.go`
    // file's routers are httptest mocks, not services.
    const mounted = mountedRouters(tree.rootNode);
    let scope: ReturnType<typeof muxScope> | undefined;
    for (const match of fileRel?.endsWith('_test.go')
      ? []
      : runCompiledPatterns(HANDLE_FUNC_PATTERNS, tree)) {
      const pathNode = match.captures.path;
      const receiverNode = match.captures.receiver;
      const args = codeChildren(pathNode?.parent);
      if (!pathNode || !receiverNode || args.length !== 2 || args[0].id !== pathNode.id) continue;
      // `http.HandlerFunc(h)` converts a function to a Handler: `h` is the handler.
      const conversion = args[1].type === 'call_expression' ? args[1] : null;
      const converted = codeChildren(conversion?.childForFieldName('arguments'));
      const handler =
        conversion?.childForFieldName('function')?.childForFieldName('field')?.text ===
          'HandlerFunc' && converted.length === 1
          ? converted[0]
          : args[1];
      if (!HANDLER_ARG_TYPES.has(handler.type)) continue;
      const router = stdlibRouter(receiverNode, imports, mounted);
      const pattern = stringLiteral(pathNode);
      const route =
        router && pattern !== null ? registrationPattern(pattern, router.serveMux) : null;
      if (!router || !route) continue;
      const call = pathNode.parent?.parent;
      // A HEAD-only route stays HEAD: read as GET it would pair with every
      // ordinary GET consumer, which it does not serve.
      const methods = (call && gorillaMethods(call)) ?? [route.method];
      for (const method of new Set(methods)) {
        const detection: HttpDetection = {
          role: 'provider',
          framework: 'go-stdlib',
          method,
          path: joinRoutePath(router.prefix, route.path),
          confidence: 0.8,
          ...handlerDetection(handler, declaredNames),
        };
        if (!router.serveMux || (method !== 'GET' && method !== 'HEAD')) {
          out.push(detection);
          continue;
        }
        scope ??= muxScope(tree.rootNode, { file: fileRel ?? '', imports, mounted }, _repoContext);
        const binding = serveMuxRouterId(router.binding, scope);
        recordMuxRoutes(out, detection, binding, scope.programs, route.host);
      }
    }

    // net/http client: http.Get/Post/Head
    for (const match of runCompiledPatterns(HTTP_CLIENT_PATTERNS, tree)) {
      const fnNode = match.captures.fn;
      const pathNode = match.captures.path;
      if (!fnNode || !pathNode) continue;
      const httpMethod = HTTP_CLIENT_METHOD_TO_HTTP[fnNode.text];
      if (!httpMethod) continue;
      const path = stringLiteral(pathNode);
      if (path === null) continue;
      out.push({
        role: 'consumer',
        framework: 'go-stdlib',
        method: httpMethod,
        path,
        name: null,
        line: pathNode.startPosition.row + 1,
        confidence: 0.7,
      });
    }

    for (const match of runCompiledPatterns(NEW_REQUEST_PATTERNS, tree)) {
      const pkg = match.captures.pkg;
      if (!imports.http.has(pkg.text) || isLocalName(pkg)) continue;
      const args = codeChildren(match.captures.args);
      // The context comes before the method.
      if (match.captures.fn?.text === 'NewRequestWithContext') args.shift();
      const [methodNode, pathNode] = args;
      const method = requestMethod(methodNode, pkg.text);
      const path = stringLiteral(pathNode);
      if (method === null || path === null) continue;
      out.push({
        role: 'consumer',
        framework: 'go-stdlib',
        method,
        path,
        name: null,
        line: pathNode.startPosition.row + 1,
        confidence: 0.7,
      });
    }

    // resty
    for (const match of runCompiledPatterns(RESTY_PATTERNS, tree)) {
      const methodNode = match.captures.http_method;
      const pathNode = match.captures.path;
      if (!methodNode || !pathNode) continue;
      const path = stringLiteral(pathNode);
      if (path === null) continue;
      out.push({
        role: 'consumer',
        framework: 'go-resty',
        method: methodNode.text.toUpperCase(),
        path,
        name: null,
        line: pathNode.startPosition.row + 1,
        confidence: 0.7,
      });
    }

    return out;
  },
};
