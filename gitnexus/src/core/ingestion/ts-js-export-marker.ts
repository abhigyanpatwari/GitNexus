/**
 * Export evidence for ECMAScript declarations — the `@declaration.is-exported`
 * marker both the TypeScript and the JavaScript capture emitters synthesize.
 *
 * `SymbolDefinition.isExported` is tri-state, and this is where the three
 * states are decided for TS/JS:
 *
 *  - `true`  — the declaration sits under an `export_statement` (`export
 *              function f`, `export const x`, `export default class`), or the
 *              file names it in an `export { f }` / `export { f as g }` clause
 *              or an `export default f` / `export = f` statement, or wraps a
 *              local function or class in `export default memo(f)`.
 *  - `false` — an ESM-shaped file (no CommonJS export assignment) that does
 *              neither. The declaration is module-private: `export *` cannot
 *              republish it and it must not be counted as a wildcard provider.
 *  - no verdict — the file exports through CommonJS (`module.exports = …`,
 *              `exports.x = …`, top-level `this.x = …`) or is an ambient
 *              `.d.ts`, where "not under `export`" says nothing about what the
 *              module publishes. Nothing is emitted, and the reader keeps its
 *              prior behavior. One CommonJS shape IS decidable and gets `true`:
 *              a method or property declared directly in the object literal
 *              assigned to `module.exports` (`module.exports = { alpha() {} }`)
 *              is that module's export of `alpha`.
 *
 * Only a declaration reached from the top level through DECLARATION nodes can
 * be a module export. The walk therefore stops with `false` at the first
 * nesting boundary — a class body, an interface/enum body, a function body, an
 * object literal that is not the `module.exports` value: `export class C {
 * m() {} }` exports `C`, not `m`; `function w() { function s() {} }` exports
 * nothing even when the file has `export { s }` for a different `s`.
 *
 * The ancestor walk here is deliberately NOT `tsExportChecker`
 * (`export-detection.ts`): that checker's text fallback (`text.startsWith('export ')`)
 * fires on the `program` node of any file whose first token is `export`, which
 * would mark every declaration in such a file exported.
 */

import type { Capture, SymbolDefinition } from 'gitnexus-shared';
import { canonicalModuleExportName, decodeIdentifierEscapes } from './utils/ecmascript-literals.js';
import { sourceRangeKey, syntheticCapture, type SyntaxNode } from './utils/ast-helpers.js';
import { unwrapComponentWrappers, unwrapTransparentExpression } from './ts-js-hoc-utils.js';

export interface LocalExportSpecifier {
  readonly publicName: SyntaxNode;
  readonly createsBinding?: true;
  readonly typeOnly: boolean;
}

type EsmPublication = Pick<
  SymbolDefinition,
  'namedExports' | 'typeOnlyExports' | 'isDefaultExport' | 'independentExport'
>;

export type ConditionalEsmExports = {
  readonly hasModuleSyntax: boolean;
  readonly declarations: Record<string, EsmPublication>;
};

export interface EsmExportEvidence {
  /** Local names published by `export { … }`, `export default <id>`, `export = <id>`. */
  readonly namedLocals: ReadonlySet<string>;
  /** Source-less export specifiers, keyed by the canonical local binding. */
  readonly localSpecifiers?: ReadonlyMap<string, readonly LocalExportSpecifier[]>;
  /** The file exports through a CommonJS assignment: a plain "not under
   *  `export`" is no verdict there. */
  readonly commonJs: boolean;
  /** Positive ESM declarations for a mixed file whose package or compiler determines the format. */
  readonly conditionalEsmExports?: ConditionalEsmExports;
  /** Local published as the default export by `export default <id>`,
   *  `export default wrapper(<id>)` or `export { <id> as default }`. */
  readonly defaultLocal: string | undefined;
  /** Top-level function or class published as the default only through a
   *  wrapper call (`export default memo(<id>)`): exported as a runtime value,
   *  so a type of the same name stays private. */
  readonly wrappedDefaultLocal?: string;
  /** Outermost first, excluding unrelated calls and comparator arguments. */
  readonly defaultWrappers?: readonly SyntaxNode[];
  /** The local an aliased default names (`const Wrapped = memo(Card); export
   *  default Wrapped`): exported, as the default's value, but under no name. */
  readonly defaultAlias?: string;
}

/** Read binding patterns, never initializer expressions or property keys. */
function bindsReceiver(node: SyntaxNode | null, name: string): boolean {
  if (node === null) return false;
  if (node.type === 'identifier' || node.type === 'shorthand_property_identifier_pattern') {
    return decodeIdentifierEscapes(node.text) === name;
  }
  if (node.type === 'variable_declarator')
    return bindsReceiver(node.childForFieldName('name'), name);
  if (node.type === 'assignment_pattern')
    return bindsReceiver(node.childForFieldName('left'), name);
  if (node.type === 'pair_pattern') return bindsReceiver(node.childForFieldName('value'), name);
  if (node.type === 'import_specifier') {
    return bindsReceiver(node.childForFieldName('alias') ?? node.childForFieldName('name'), name);
  }
  if (node.type === 'required_parameter' || node.type === 'optional_parameter') {
    return bindsReceiver(node.childForFieldName('pattern'), name);
  }
  return (
    [
      'formal_parameters',
      'object_pattern',
      'array_pattern',
      'rest_pattern',
      'import_clause',
      'named_imports',
      'namespace_import',
    ].includes(node.type) && node.namedChildren.some((child) => bindsReceiver(child, name))
  );
}

/** Does `node` (a function or class, declared or as an expression) carry the name `name`? */
function declaresName(node: SyntaxNode, name: string): boolean {
  return decodeIdentifierEscapes(node.childForFieldName('name')?.text ?? '') === name;
}

/** Is `node` a `let` / `const` / `var` declaration with a declarator binding `name`? */
function variableDeclarationBinds(node: SyntaxNode, name: string): boolean {
  return (
    (node.type === 'lexical_declaration' || node.type === 'variable_declaration') &&
    node.namedChildren.some((child) => bindsReceiver(child, name))
  );
}

/** `for (let x of …)` binds a new `x`; `for (x of …)` and `for (var x of …)` write the enclosing one. */
function loopDeclaresBlockBinding(loop: SyntaxNode): boolean {
  const kind = loop.childForFieldName('kind');
  return kind !== null && kind.type !== 'var';
}

/** Does `scope` itself bind `name`: its own expression name, a parameter, a `let` loop variable? */
function scopeHeaderBinds(scope: SyntaxNode, name: string): boolean {
  if (
    ['function_expression', 'generator_function', 'class'].includes(scope.type) &&
    declaresName(scope, name)
  )
    return true;
  if (
    bindsReceiver(scope.childForFieldName('parameters'), name) ||
    bindsReceiver(scope.childForFieldName('parameter'), name)
  )
    return true;
  if (scope.type === 'for_in_statement' || scope.type === 'for_of_statement')
    return loopDeclaresBlockBinding(scope) && bindsReceiver(scope.childForFieldName('left'), name);
  if (scope.type !== 'for_statement') return false;
  const initializer = scope.childForFieldName('initializer');
  return initializer?.type === 'lexical_declaration' && variableDeclarationBinds(initializer, name);
}

/** Owners of a body a `var` is hoisted to; any other block leaves it to the enclosing one. */
const VAR_SCOPE_OWNERS: ReadonlySet<string> = new Set([
  'function_declaration',
  'generator_function_declaration',
  'function_expression',
  'generator_function',
  'arrow_function',
  'method_definition',
  'class_static_block',
  'internal_module',
]);

/**
 * Does `statement` hold a `var` binding `name` outside nested functions:
 * `var name`, `if (x) var name`, `{ var name }`, `for (var name of …)`?
 */
function hoistedVarDeclares(statement: SyntaxNode, name: string): boolean {
  if (statement.type === 'variable_declaration') return variableDeclarationBinds(statement, name);
  if (
    statement.type === 'for_in_statement' &&
    statement.childForFieldName('kind')?.type === 'var' &&
    bindsReceiver(statement.childForFieldName('left'), name)
  )
    return true;
  // The control flow a top-level `this` export is read through: none starts a function.
  return (
    TOP_LEVEL_THIS_WALK.has(statement.type) &&
    statement.namedChildren.some((child) => hoistedVarDeclares(child, name))
  );
}

/**
 * Does a statement directly inside a block or the program declare `name`? A
 * `var` binds in the program or function body it is hoisted to (`varScope`),
 * never in a nested block.
 */
function statementDeclares(statement: SyntaxNode, name: string, varScope: boolean): boolean {
  const declaration =
    statement.type === 'export_statement' ? statement.childForFieldName('declaration') : statement;
  if (declaration === null) return false;
  if (declaration.type === 'import_statement') {
    return declaration.namedChildren.some(
      (child) => child.type === 'import_clause' && bindsReceiver(child, name),
    );
  }
  if (varScope && hoistedVarDeclares(declaration, name)) return true;
  return (
    (declaration.type === 'lexical_declaration' && variableDeclarationBinds(declaration, name)) ||
    (['function_declaration', 'generator_function_declaration', 'class_declaration'].includes(
      declaration.type,
    ) &&
      declaresName(declaration, name))
  );
}

/**
 * A locally bound `module`/`exports` is not Node's export receiver. With
 * `belowProgram`, only nested scopes count: is `name` at `node` some binding
 * other than the top-level one?
 */
function isExportReceiverShadowed(node: SyntaxNode, name: string, belowProgram = false): boolean {
  for (let scope = node.parent; scope !== null; scope = scope.parent) {
    if (belowProgram && scope.type === 'program') return false;
    if (scopeHeaderBinds(scope, name)) return true;
    if (scope.type !== 'program' && scope.type !== 'statement_block') continue;
    const varScope = scope.type === 'program' || VAR_SCOPE_OWNERS.has(scope.parent?.type ?? '');
    if (scope.namedChildren.some((statement) => statementDeclares(statement, name, varScope)))
      return true;
  }
  return false;
}

const CALLABLE_DECLARATIONS: ReadonlySet<string> = new Set([
  'function_declaration',
  'generator_function_declaration',
  'class_declaration',
  'abstract_class_declaration',
]);
const CALLABLE_VALUES: ReadonlySet<string> = new Set([
  'arrow_function',
  'function_expression',
  'class',
]);

/**
 * Each write and the pattern it writes: `x = …`, `x += …`, `x++`,
 * `({ x } = …)`, `for (x of …)`, `var x = …`.
 */
function writeTargets(root: SyntaxNode): [write: SyntaxNode, target: SyntaxNode | null][] {
  const targetOf = (field: string) => (write: SyntaxNode) =>
    [write, write.childForFieldName(field)] as [SyntaxNode, SyntaxNode | null];
  return [
    ...root.descendantsOfType('assignment_expression').map(targetOf('left')),
    ...root.descendantsOfType('augmented_assignment_expression').map(targetOf('left')),
    ...root.descendantsOfType('update_expression').map(targetOf('argument')),
    // `for (x of …)` and `for (var x of …)` write x; `for (const x of …)` declares a new one.
    ...root
      .descendantsOfType('for_in_statement')
      .filter((loop) => !loopDeclaresBlockBinding(loop))
      .map(targetOf('left')),
    // A `var` with an initializer writes the binding it (re)declares.
    ...root
      .descendantsOfType('variable_declarator')
      .filter(
        (declarator) =>
          declarator.parent?.type === 'variable_declaration' &&
          declarator.childForFieldName('value') !== null,
      )
      .map(targetOf('name')),
  ];
}

/**
 * Is the top-level binding `name` written anywhere but by its `declaration`? A
 * write to a nested binding of the same name (a parameter, a local `let`, a
 * catch parameter, a function's `var`) is not one.
 */
function isReassigned(
  [write, target]: [SyntaxNode, SyntaxNode | null],
  name: string,
  declaration?: SyntaxNode,
): boolean {
  return (
    write.id !== declaration?.id &&
    target !== null &&
    bindsReceiver(unwrapTransparentExpression(target), name) &&
    !isExportReceiverShadowed(write, name, true)
  );
}

/** Eager module code runs in source order. A later function declaration
 * can be called before the snapshot, and an earlier closure or instance
 * field can write after the initializer. Keep those writes opaque. */
function outsideSnapshot(write: SyntaxNode, start: number, end: number): boolean {
  const earlier = write.startIndex < start;
  if (!earlier && write.startIndex <= end) return false;
  for (let scope = write.parent; scope; scope = scope.parent) {
    if (
      (scope.type === 'function_declaration' || scope.type === 'generator_function_declaration') &&
      (scope.parent?.type === 'program' || scope.parent?.type === 'export_statement')
    )
      return false;
    if (earlier && (VAR_SCOPE_OWNERS.has(scope.type) || scope.type.endsWith('field_definition')))
      return false;
  }
  return true;
}

/** Undefined if outside the snapshot interval, null if the write is opaque. */
function assignedIdentifier(
  [write, target]: [SyntaxNode, SyntaxNode | null],
  start: number,
  end: number,
): string | null | undefined {
  if (outsideSnapshot(write, start, end)) return;
  if (write.parent?.type !== 'expression_statement' || write.parent.parent?.type !== 'program')
    return null;
  if (write.type !== 'assignment_expression' || target?.type !== 'identifier') return null;
  const right = write.childForFieldName('right');
  return (right && exportedIdentifier(right)) ?? null;
}

// A nested var still belongs to the module, but only a statement we know
// executes can supply a callable for an unconditional default export.
function eagerVarInitializer(write: SyntaxNode): boolean {
  let statement = write.parent;
  while (statement) {
    const parent = statement.parent;
    if (!parent) return false;
    if (parent.type === 'program') return true;
    if (parent.type === 'statement_block' || parent.type === 'export_statement') {
      statement = parent;
      continue;
    }
    const alternate = parent.type === 'else_clause';
    const branch = alternate ? parent.parent : parent;
    if (branch?.type !== 'if_statement') return false;
    const test = branch.childForFieldName('condition');
    if (!test || unwrapTransparentExpression(test).type !== (alternate ? 'false' : 'true'))
      return false;
    statement = branch;
  }
  return false;
}

/** A bare var declares a binding without writing it. Reuse the recorded
 * writes to find its first initializer, including in the same statement. */
function initializedBinding(
  declaration: SyntaxNode | undefined,
  writes: ReturnType<typeof writeTargets>,
  name: string,
) {
  if (
    declaration &&
    (declaration.type !== 'variable_declarator' || declaration.childForFieldName('value'))
  )
    return declaration;
  for (const [node, target] of writes) {
    if (node.type !== 'variable_declarator' || target?.type !== 'identifier') continue;
    if (decodeIdentifierEscapes(target.text) !== name || isExportReceiverShadowed(node, name, true))
      continue;
    return eagerVarInitializer(node) ? node : null;
  }
  return declaration;
}

/** The assignment copies the source just once. A hoisted variable can
 * still be undefined then, and later writes cannot change the copy. */
function copiedIdentifier(
  writes: ReturnType<typeof writeTargets>,
  name: string,
  write: SyntaxNode,
) {
  const source = initializedBinding(
    topLevelDeclaration(write.tree.rootNode, name, true),
    writes,
    name,
  );
  if (!source) return null;
  const value = source.childForFieldName('value');
  if (!value && source.type === 'variable_declarator') return null;
  const start = value?.endIndex ?? 0;
  if (start > write.startIndex) return null;
  return writes.some(
    (pair) =>
      isReassigned(pair, name, source) && !outsideSnapshot(pair[0], start, write.startIndex),
  )
    ? null
    : name;
}

/** An expression snapshots the current value. Only sequential top-level
 * assignments of an unchanged identifier provide a replacement we can name. */
function snapshotReplacement(
  writes: ReturnType<typeof writeTargets>,
  name: string,
  declaration: SyntaxNode,
  statement: SyntaxNode,
): string | null | undefined {
  // A var declaration is hoisted, its initializer is not. An earlier
  // assignment is overwritten only if we have reached the initializer.
  const initial = declaration.childForFieldName('value');
  const initialized = initial && initial.endIndex <= statement.startIndex;
  let replacement: { name: string; write: SyntaxNode } | null | undefined =
    initial && !initialized ? null : undefined;
  for (const pair of writes) {
    if (!isReassigned(pair, name, declaration)) continue;
    const value = assignedIdentifier(
      pair,
      initialized ? initial.endIndex : 0,
      statement.startIndex,
    );
    if (value === null) return null;
    if (value && value !== name) replacement = { name: value, write: pair[0] };
  }
  return replacement && copiedIdentifier(writes, replacement.name, replacement.write);
}

/** The top-level function / class declaration or variable declarator binding `name`. */
function topLevelDeclaration(
  root: SyntaxNode,
  name: string,
  allowImport = false,
): SyntaxNode | undefined {
  for (const stmt of root.namedChildren) {
    const declaration =
      stmt.type === 'export_statement' ? stmt.childForFieldName('declaration') : stmt;
    if (declaration === null) continue;
    if (
      (allowImport &&
        declaration.type === 'import_statement' &&
        statementDeclares(declaration, name, false)) ||
      (CALLABLE_DECLARATIONS.has(declaration.type) && declaresName(declaration, name))
    )
      return declaration;
    if (declaration.type === 'lexical_declaration' || declaration.type === 'variable_declaration') {
      const declarator = declaration.namedChildren.find((child) => {
        const binding = child.childForFieldName('name');
        return binding?.type === 'identifier' && decodeIdentifierEscapes(binding.text) === name;
      });
      if (declarator !== undefined) return declarator;
    }
  }
  return undefined;
}

/** An opaque initializer still names a variable. A displaced arrow cannot
 * stand for an unknown value just because it shared its name. */
function displacedComponent(declaration: SyntaxNode, replacement: string | null) {
  const initial = declaration.childForFieldName('value');
  if (
    replacement === null &&
    initial &&
    !CALLABLE_VALUES.has(unwrapTransparentExpression(initial).type)
  )
    return;
  return { name: replacement ?? undefined };
}

/**
 * The top-level function or class `name` stands for: one declared directly,
 * bound to a function or class expression (bare or inside component wrappers:
 * `const Field = forwardRef((p, r) => …)`), or reached through a local alias
 * (`const Card = memo(Bar)`, `const Card = Bar` → `Bar`). Any other
 * initializer (`createStore(() => …)`, `{ … }`, an import) is not a local
 * component; an alias cycle resolves to nothing.
 */
function resolveLocalComponent(
  root: SyntaxNode,
  name: string,
  wrappers: SyntaxNode[],
  snapshot?: SyntaxNode,
  seen: Set<string> = new Set(),
  writes?: ReturnType<typeof writeTargets>,
): { name: string | undefined } | undefined {
  if (seen.has(name)) return undefined;
  seen.add(name);
  const direct = topLevelDeclaration(root, name, snapshot?.type === 'variable_declarator');
  if (!direct && !root.namedChildren.some((stmt) => TOP_LEVEL_THIS_WALK.has(stmt.type))) return;
  writes ??= writeTargets(root);
  const declaration = initializedBinding(direct, writes, name);
  if (declaration === null) return { name: undefined };
  if (declaration === undefined) return;
  if (!snapshot && writes.some((pair) => isReassigned(pair, name, declaration))) return;
  const replacement = snapshot && snapshotReplacement(writes, name, declaration, snapshot);
  if (replacement !== undefined) return displacedComponent(declaration, replacement);
  if (declaration.type !== 'variable_declarator') return { name };
  const value = declaration.childForFieldName('value');
  if (!value) return;
  const target = unwrapComponentWrappers(value, wrappers);
  if (CALLABLE_VALUES.has(target?.type ?? '')) return { name };
  if (target?.type !== 'identifier') return;
  return resolveLocalComponent(
    root,
    decodeIdentifierEscapes(target.text),
    wrappers,
    // Even a live export of an alias read its source once, at initialization.
    wrappers.length ? undefined : declaration,
    seen,
    writes,
  );
}

/**
 * The top-level function or class a wrapper call exports: `memo(Card)`,
 * `React.memo(Card, areEqual)`, `memo(forwardRef(Card))` and
 * `connect(mapState)(Card)` all name `Card`, the first argument unwrapped
 * through nested component wrappers and local aliases. An inline first
 * argument is not a name: the synthesized HOC default owns it.
 */
function wrappedDefaultLocal(call: SyntaxNode, root: SyntaxNode): PublishedDefault | undefined {
  const wrappers: SyntaxNode[] = [];
  const wrapped = unwrapComponentWrappers(call, wrappers);
  if (!wrappers.length) return;
  const local =
    wrapped?.type === 'identifier'
      ? resolveLocalComponent(root, decodeIdentifierEscapes(wrapped.text), wrappers)?.name
      : undefined;
  return { local, wrapped: local !== undefined, wrappers };
}

/** A local published as the default. `wrapped`: only its runtime value is. */
interface PublishedDefault {
  readonly local: string | undefined;
  readonly wrapped: boolean;
  /** The spelled local when it is an alias of `local`. */
  readonly alias?: string;
  readonly wrappers?: SyntaxNode[];
}

/**
 * A default naming `name` (`export default Wrapped`, `export { Wrapped as
 * default }`) publishes the local component it is an alias of
 * (`const Wrapped = memo(Card)` → `Card`), or else `name` itself.
 */
function namedDefault(root: SyntaxNode, name: string, snapshot?: SyntaxNode): PublishedDefault {
  const wrappers: SyntaxNode[] = [];
  const component = resolveLocalComponent(root, name, wrappers, snapshot);
  const calls = wrappers.length ? wrappers : undefined;
  return component === undefined || component.name === name
    ? { local: name, wrapped: false, wrappers: calls }
    : { local: component.name, wrapped: true, alias: name, wrappers: calls };
}

/** `f` in `export default f`, `(f)`, `f as T` and TS `export = f`. */
function exportedIdentifier(value: SyntaxNode): string | undefined {
  const target = unwrapTransparentExpression(value);
  return target.type === 'identifier' ? decodeIdentifierEscapes(target.text) : undefined;
}

/**
 * The local `export default <value>` publishes: `f` or what it is an alias
 * of, or the top-level component a wrapper call stands for (`memo(Card)` →
 * `Card`). Also under `as` / `satisfies` / parentheses.
 */
function defaultExportLocal(stmt: SyntaxNode, root: SyntaxNode): PublishedDefault | undefined {
  const value = stmt.childForFieldName('value');
  if (value === null || !isDefaultExportStatement(stmt)) return undefined;
  const target = unwrapTransparentExpression(value);
  if (target.type === 'call_expression') return wrappedDefaultLocal(target, root);
  const name = exportedIdentifier(target);
  return name === undefined ? undefined : namedDefault(root, name, stmt);
}

/** Static dot and bracket spellings of the same CommonJS export object. */
function isModuleExportsReference(node: SyntaxNode): boolean {
  const object = node.childForFieldName('object');
  if (
    object?.type !== 'identifier' ||
    object.text !== 'module' ||
    isExportReceiverShadowed(node, 'module')
  )
    return false;
  if (node.type === 'member_expression') {
    return node.childForFieldName('property')?.text === 'exports';
  }
  if (node.type !== 'subscript_expression') return false;
  const index = node.childForFieldName('index');
  return index?.type === 'string' && (index.text === "'exports'" || index.text === '"exports"');
}

/**
 * Does the file touch a CommonJS export object anywhere — `module.exports` or
 * `exports.x` / `exports[x]` — as an actual expression? Read from AST nodes,
 * not source text, so a comment or string mentioning `module.exports` does not
 * disable the file's verdicts.
 */
function hasCommonJsExportSurface(root: SyntaxNode): boolean {
  // Both supported spellings require the exact token, even in bracket notation.
  if (!root.text.includes('exports')) return false;
  for (const member of root.descendantsOfType(['member_expression', 'subscript_expression'])) {
    const object = member.childForFieldName('object');
    if (
      object?.type === 'identifier' &&
      object.text === 'exports' &&
      !isExportReceiverShadowed(member, 'exports')
    )
      return true;
    if (isModuleExportsReference(member)) return true;
  }
  return false;
}

/**
 * Top-level control-flow wrappers around `this.x =` / `this['x'] =`.
 * Recurse through these only — a function or class body is a different `this`.
 */
const TOP_LEVEL_THIS_WALK: ReadonlySet<string> = new Set([
  'if_statement',
  'else_clause',
  'for_statement',
  'for_in_statement',
  'for_of_statement',
  'while_statement',
  'do_statement',
  'switch_statement',
  'switch_body',
  'switch_case',
  'switch_default',
  'try_statement',
  'catch_clause',
  'finally_clause',
  'labeled_statement',
  'statement_block',
]);

/** Module-wrapper `this.x =` / `this['x'] =` as a statement. */
function isThisExportAssignment(stmt: SyntaxNode): boolean {
  if (stmt.type !== 'expression_statement') return false;
  const assignment = stmt.namedChildren[0];
  const left =
    assignment?.type === 'assignment_expression' ? assignment.childForFieldName('left') : null;
  return (
    left !== null &&
    (left.type === 'member_expression' || left.type === 'subscript_expression') &&
    left.childForFieldName('object')?.type === 'this'
  );
}

/**
 * A top-level `this` export, including `if (enabled) this.api = api` and the
 * braced form. Does not walk into function or class bodies.
 */
function hasTopLevelThisExportAssignment(stmt: SyntaxNode): boolean {
  if (isThisExportAssignment(stmt)) return true;
  if (!TOP_LEVEL_THIS_WALK.has(stmt.type)) return false;
  return stmt.namedChildren.some(hasTopLevelThisExportAssignment);
}

/** Type-only declarations: no runtime value a wrapper call could export. */
const ERASED_DECLARATIONS: ReadonlySet<string> = new Set([
  'interface_declaration',
  'type_alias_declaration',
]);

/** Node types below which a declaration is nested, not module-level. */
const NESTING_BOUNDARIES: ReadonlySet<string> = new Set([
  'class_body',
  'interface_body',
  'enum_body',
  'object_type',
  'statement_block',
  'arrow_function',
  'function_expression',
  'function_declaration',
  'generator_function',
  'generator_function_declaration',
  'method_definition',
  // `export namespace NS { export function f() {} }` / `declare module 'x' {
  // export function q(): void }`: an `export` inside these bodies is an export
  // of the namespace/ambient module, not of the file.
  'internal_module',
  'module',
  // `ambient_declaration` only wraps `declare`: an exported class/function
  // under it is still a file export. Ambient module bodies remain bounded by
  // their `module`/`internal_module` and `statement_block` nodes above.
]);

/** Static module declarations and import.meta are module syntax; import() also runs in scripts. */
export function hasEsmSyntax(root: SyntaxNode, sourceText?: string): boolean {
  return (
    root.namedChildren.some(
      (stmt) => stmt.type === 'import_statement' || stmt.type === 'export_statement',
    ) ||
    ((sourceText === undefined || sourceText.includes('import')) &&
      root.descendantsOfType('meta_property').some((meta) => meta.firstChild?.type === 'import'))
  );
}

/** Source-less export clauses bind each public spelling to a local declaration. */
export function* localExportSpecifiers(statement: SyntaxNode, clause: SyntaxNode) {
  const erased = statement.children.some((token) => token.type === 'type');
  for (const spec of clause.namedChildren) {
    if (spec.type !== 'export_specifier') continue;
    const local = spec.childForFieldName('name');
    if (!local) continue;
    yield {
      name: decodeIdentifierEscapes(local.text),
      publicName: spec.childForFieldName('alias') ?? local,
      typeOnly: erased || spec.children.some((token) => token.type === 'type'),
    };
  }
}

/** Collect top-level declarations and forwarding clauses for an explicit export surface. */
export function collectEsmExportEvidence(
  root: SyntaxNode,
  sourceText?: string,
  format?: 'commonjs' | 'esm',
): EsmExportEvidence {
  const namedLocals = new Set<string>();
  let localSpecifiers: Map<string, LocalExportSpecifier[]> | undefined;
  const addSpecifier = (name: string, specifier: LocalExportSpecifier) => {
    localSpecifiers ??= new Map();
    const entries = localSpecifiers.get(name);
    if (entries) entries.push(specifier);
    else localSpecifiers.set(name, [specifier]);
  };
  let defaultToken: SyntaxNode | undefined;
  // Every local named as the default; two different ones (invalid input) name none.
  const defaults: PublishedDefault[] = [];
  const collectClause = (stmt: SyntaxNode, clause: SyntaxNode) => {
    for (const { name, publicName, typeOnly } of localExportSpecifiers(stmt, clause)) {
      namedLocals.add(name);
      if (!typeOnly && canonicalModuleExportName(publicName.text) === 'default') {
        const published = namedDefault(root, name);
        defaults.push(published);
        // A copied value has its own binding. All names of that copy
        // must agree with its default, including in a star diamond.
        if (published.alias) {
          defaultToken = publicName;
          addSpecifier(name, { publicName, typeOnly, createsBinding: true });
          continue;
        }
      }
      addSpecifier(name, { publicName, typeOnly });
    }
  };
  // Any CommonJS export surface anywhere in the file — a direct `module.exports
  // = …`, an alias (`const m = module.exports; m.x = …`), an `exports.x` — means
  // "not under `export`" says nothing.
  let commonJs = format !== 'esm' && hasCommonJsExportSurface(root);
  for (const stmt of root.namedChildren) {
    if (stmt.type === 'export_statement') {
      // `export { a } from './x'` / `export type { T } from './t'` re-export
      // ANOTHER module's names: they say nothing about a local `a`, and adding
      // them here marked a private local of the same name exported.
      if (stmt.childForFieldName('source') !== null) continue;
      for (const child of stmt.namedChildren) {
        if (child.type === 'export_clause') {
          collectClause(stmt, child);
        } else {
          // `export default f;` and TS `export = f;`. Only the former names a
          // default: `export =` binds `import X from` only under esModuleInterop.
          const name = exportedIdentifier(child);
          if (name !== undefined) namedLocals.add(name);
        }
      }
      const published = defaultExportLocal(stmt, root);
      if (published !== undefined) {
        defaults.push(published);
        // Resolving a local alias preserves the declaration of the value.
        // The default expression still creates a distinct module binding.
        defaultToken = stmt.children.find((child) => child.type === 'default');
      }
    } else if (format !== 'esm' && hasTopLevelThisExportAssignment(stmt)) {
      commonJs = true;
    }
  }
  const defaultLocals = new Set(defaults.map(({ local }) => local));
  const [defaultLocal] = defaultLocals.size === 1 ? defaultLocals : [];
  // An imported identifier has no local declaration to mark as the default.
  // The expression creates its own binding even if the value came from an import.
  if (defaultLocal !== undefined && defaultToken) {
    addSpecifier(defaultLocal, { publicName: defaultToken, typeOnly: false, createsBinding: true });
  }
  const selected = defaults.find((published) => published.local === defaultLocal);
  return {
    namedLocals,
    localSpecifiers,
    commonJs,
    defaultLocal,
    defaultWrappers: selected?.wrappers,
    ...(selected?.wrapped && {
      wrappedDefaultLocal: selected.local,
      defaultAlias: selected.alias,
    }),
    ...(commonJs &&
      format !== 'commonjs' && {
        conditionalEsmExports: {
          hasModuleSyntax: hasEsmSyntax(root, sourceText),
          declarations: {},
        },
      }),
  };
}

function isDefaultExportStatement(stmt: SyntaxNode): boolean {
  return stmt.children.some((child) => child.type === 'default');
}

/**
 * Is the declaration named by `nameNode` the module's default export — either
 * written as `export default function f` / `export default class C`, or named
 * by `export default f` / `export { f as default }`? Call it only for
 * declarations whose export verdict is `true`, which keeps class members and
 * nested functions of the same name out.
 */
export function isEsmDefaultExport(nameNode: SyntaxNode, evidence: EsmExportEvidence): boolean {
  if (nameNode.type === 'default' && nameNode.parent?.type === 'export_statement') return true;
  if (
    evidence.defaultLocal !== undefined &&
    evidence.defaultLocal === decodeIdentifierEscapes(nameNode.text)
  )
    return true;
  const declaration = nameNode.parent;
  const statement = declaration?.parent;
  return (
    statement?.type === 'export_statement' &&
    statement.childForFieldName('declaration')?.id === declaration?.id &&
    isDefaultExportStatement(statement)
  );
}

function hasNamedExportDeclaration(nameNode: SyntaxNode): boolean {
  for (let declaration = nameNode.parent; declaration !== null; declaration = declaration.parent) {
    const statement = declaration.parent;
    if (
      statement?.type === 'export_statement' &&
      statement.childForFieldName('declaration')?.id === declaration.id
    ) {
      return !isDefaultExportStatement(statement);
    }
  }
  return false;
}

function removeValueExports(erased: Set<string>, names: ReadonlySet<string>): void {
  if (erased.size === 0) return;
  for (const spelling of names) {
    const canonical = canonicalModuleExportName(spelling);
    if (canonical !== null) erased.delete(canonical);
  }
}

/** Explicit public spellings for an aliased or default binding. */
export function namedEsmPublications(
  nameNode: SyntaxNode,
  evidence: EsmExportEvidence,
  isDefault: boolean,
): { namedExports: string[]; typeOnlyExports?: string[]; independentExport?: string } | undefined {
  const name = decodeIdentifierEscapes(nameNode.text);
  const specifiers = evidence.localSpecifiers?.get(name);
  // An aliased default publishes its value as the default, not its own name.
  const defaultOnly = isDefault || evidence.defaultAlias === name;
  if (!defaultOnly && !specifiers) return undefined;
  const names = new Set<string>();
  const erased = new Set<string>();
  let independentExport: string | undefined;
  for (const { publicName, typeOnly, createsBinding } of specifiers ?? []) {
    const canonical = canonicalModuleExportName(publicName.text);
    if (canonical === null) continue;
    if (typeOnly) erased.add(canonical);
    else if (createsBinding) independentExport = canonical;
    else if (canonical !== 'default') names.add(publicName.text);
  }
  if (hasNamedExportDeclaration(nameNode)) names.add(nameNode.text);
  if (isDefault) erased.delete('default');
  removeValueExports(erased, names);
  if (!defaultOnly && erased.size === 0 && names.size === 1 && names.has(nameNode.text))
    return undefined;
  return {
    namedExports: [...names],
    ...(independentExport && { independentExport }),
    ...(erased.size ? { typeOnlyExports: [...erased] } : {}),
  };
}

/** Is `object` the value of a top-level `module.exports = { … }` assignment? */
function isModuleExportsObject(object: SyntaxNode): boolean {
  const assignment = object.parent;
  if (assignment === null || assignment.type !== 'assignment_expression') return false;
  if (assignment.childForFieldName('right')?.id !== object.id) return false;
  const left = assignment.childForFieldName('left');
  if (left === null || !isModuleExportsReference(left)) return false;
  return (
    assignment.parent?.type === 'expression_statement' &&
    assignment.parent.parent?.type === 'program'
  );
}

/**
 * The export verdict for a declaration whose NAME node is `nameNode`:
 * `true` / `false` as documented in the header, `undefined` when this file's
 * export surface cannot decide it (CommonJS, other than the `module.exports`
 * object literal itself).
 */
export function esmExportVerdict(
  nameNode: SyntaxNode,
  evidence: EsmExportEvidence,
  commonJs = evidence.commonJs,
): boolean | undefined {
  // The name node's own declaration node is where the walk starts; the
  // declaration itself (a `method_definition`, a `function_declaration`) must
  // not count as its own nesting boundary.
  let current: SyntaxNode | null = nameNode.parent;
  // An `export` keyword is only a FILE-level export when the walk reaches the
  // program without crossing a nesting boundary — one inside a namespace or
  // ambient-module body is that container's export (see NESTING_BOUNDARIES).
  let underExport = false;
  let functionScopedVariable = false;
  while (current !== null && current.type !== 'program') {
    if (current.type === 'variable_declaration') functionScopedVariable = true;
    if (current.type === 'export_statement') {
      underExport = true;
      current = current.parent;
      continue;
    }
    if (current.type === 'object') {
      // `module.exports = { alpha() {} }`: the literal's own members are the
      // module's exports. Any other object literal is a nesting boundary.
      if (commonJs && nameNode.parent?.parent?.id === current.id && isModuleExportsObject(current))
        return true;
      return commonJs ? undefined : false;
    }
    if (NESTING_BOUNDARIES.has(current.type) && current.id !== nameNode.parent?.id) {
      // `var` crosses blocks but never a function/namespace boundary. A
      // module-scoped `var` can therefore be exported by a later clause.
      if (current.type === 'statement_block' && functionScopedVariable) {
        current = current.parent;
        continue;
      }
      return commonJs ? undefined : false;
    }
    current = current.parent;
  }
  if (underExport) return true;
  if (commonJs) return undefined;
  if (
    evidence.wrappedDefaultLocal === decodeIdentifierEscapes(nameNode.text) &&
    !ERASED_DECLARATIONS.has(nameNode.parent?.type ?? '')
  )
    return true;
  return (
    evidence.namedLocals.size > 0 &&
    evidence.namedLocals.has(decodeIdentifierEscapes(nameNode.text))
  );
}

/** Synthetic ESM defaults have no lexical name for the ordinary declaration walk. */
export function recordEsmDefault(evidence: EsmExportEvidence | undefined, name?: Capture): void {
  if (name && evidence?.conditionalEsmExports) {
    evidence.conditionalEsmExports.declarations[sourceRangeKey(name.range)] = {
      isDefaultExport: true,
      namedExports: [],
    };
  }
}

/** A position-qualified class ID cannot supply the public spelling of its binding. */
function classPublication(
  grouped: Record<string, Capture>,
  nameNode?: SyntaxNode,
): ReturnType<typeof namedEsmPublications> {
  if (grouped['@class.expression']) return { namedExports: [] };
  if (grouped['@declaration.class'] && nameNode?.parent?.type === 'variable_declarator')
    return { namedExports: [nameNode.text] };
}

/** Attach the same module export evidence to both grammar providers' declarations. */
export function addEsmExportMarkerCaptures(
  grouped: Record<string, Capture>,
  nameNode: SyntaxNode | undefined,
  evidence: EsmExportEvidence | undefined,
): void {
  if (!evidence) return;
  const name = grouped['@declaration.name'];
  const binding = classPublication(grouped, nameNode);
  const esm = evidence.conditionalEsmExports;
  if (esm?.hasModuleSyntax && name) {
    if (grouped['@declaration.is-default-export']?.text === 'true') {
      recordEsmDefault(evidence, name);
    } else if (nameNode && esmExportVerdict(nameNode, evidence, false)) {
      const isDefault = isEsmDefaultExport(nameNode, evidence);
      esm.declarations[sourceRangeKey(name.range)] = {
        ...(isDefault && { isDefaultExport: true }),
        ...(namedEsmPublications(nameNode, evidence, isDefault) ?? binding),
      };
    }
  }
  if (!nameNode) return;
  const verdict = esmExportVerdict(nameNode, evidence);
  if (verdict === undefined) return;
  grouped['@declaration.is-exported'] = syntheticCapture(
    '@declaration.is-exported',
    nameNode,
    String(verdict),
  );
  if (!verdict) return;
  const isDefault = isEsmDefaultExport(nameNode, evidence);
  if (isDefault)
    grouped['@declaration.is-default-export'] = syntheticCapture(
      '@declaration.is-default-export',
      nameNode,
      'true',
    );
  const names = namedEsmPublications(nameNode, evidence, isDefault) ?? binding;
  if (names === undefined) return;
  grouped['@declaration.named-exports'] = syntheticCapture(
    '@declaration.named-exports',
    nameNode,
    JSON.stringify(names.namedExports),
  );
  if (names.independentExport)
    grouped['@declaration.independent-export'] = syntheticCapture(
      '@declaration.independent-export',
      nameNode,
      names.independentExport,
    );
  if (names.typeOnlyExports)
    grouped['@declaration.type-only-exports'] = syntheticCapture(
      '@declaration.type-only-exports',
      nameNode,
      JSON.stringify(names.typeOnlyExports),
    );
}
