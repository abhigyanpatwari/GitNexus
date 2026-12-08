import type { ParsedFile, Scope, TypeRef } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { getCppParser } from './query.js';
import { getTreeSitterBufferSize } from '../../constants.js';
import { parseSourceSafe, ParseTimeoutError } from '../../../tree-sitter/safe-parse.js';
import { logger } from '../../../logger.js';

/**
 * Populate range-for loop variable type bindings for C++.
 *
 * Handles three patterns:
 *   1. `for (auto& user : users)` — simple range-for
 *   2. `for (auto& [key, user] : userMap)` — structured binding
 *   3. `for (auto& user : *usersPtr)` — dereference range-for
 *
 * Strategy: find the range source's nearest declaration (a local declared
 * before the loop, a declaration in an enclosing if / switch / while / for /
 * range-for header, a parameter of an enclosing function or lambda, a lambda
 * init-capture (which shadows the outer name without a written type), a data
 * member of the enclosing class, or a namespace-scope variable), extract the
 * last template argument of its type as the element type, and inject a
 * typeBinding for the loop variable on the loop's own block scope. A known
 * type written on the loop variable (`for (User& u : v)`) takes precedence.
 */
export function populateCppRangeBindings(
  parsedFiles: readonly ParsedFile[],
  _indexes: ScopeResolutionIndexes,
  ctx: {
    readonly fileContents: ReadonlyMap<string, string>;
    readonly treeCache?: { get(filePath: string): unknown };
  },
): void {
  const parser = getCppParser();

  for (const parsed of parsedFiles) {
    const sourceText = ctx.fileContents.get(parsed.filePath);
    if (sourceText === undefined) continue;

    const cachedTree = ctx.treeCache?.get(parsed.filePath) as
      | ReturnType<typeof parser.parse>
      | undefined;
    let tree: ReturnType<typeof parser.parse>;
    if (cachedTree !== undefined) {
      tree = cachedTree;
    } else {
      try {
        tree = parseSourceSafe(parser, sourceText, undefined, {
          bufferSize: getTreeSitterBufferSize(sourceText),
        });
      } catch (err) {
        if (err instanceof ParseTimeoutError) {
          logger.warn(
            { file: parsed.filePath },
            'cpp range-binding: parse timed out, skipping file',
          );
          continue;
        }
        throw err;
      }
    }

    const scopesByRange = new Map(parsed.scopes.map((s) => [rangeKeyOfScope(s), s]));

    for (const rangeNode of tree.rootNode.descendantsOfType('for_range_loop')) {
      // Get the declarator (loop variable)
      const declarator = rangeNode.childForFieldName('declarator');
      if (declarator === null) continue;

      // Get the range source expression (right side of ':')
      const right = rangeNode.childForFieldName('right');
      if (right === null) continue;

      // Determine the loop variable name(s) and whether this is a structured binding
      const varNames = extractLoopVarNames(declarator);
      if (varNames.length === 0) continue;

      // Use the type written on the loop variable, or infer it from the range
      // source's syntax tree (scope typeBindings have lost template params).
      const elementType = loopVariableType(rangeNode, right);
      if (elementType === null) continue;

      // The loop variable is scoped to the loop: bind it on the loop's own
      // block scope (`(for_range_loop) @scope.block`) so it neither replaces a
      // same-named parameter nor leaks into the function or module.
      const targetScope = scopesByRange.get(nodeRangeKey(rangeNode));
      if (targetScope === undefined) continue;
      const mutable = targetScope.typeBindings as Map<string, TypeRef>;

      // For structured binding [key, user], bind the last identifier to the element type
      // For simple range-for, bind the single variable
      const bindVar = varNames[varNames.length - 1];
      if (mutable.has(bindVar)) continue;
      mutable.set(bindVar, {
        rawName: elementType,
        declaredAtScope: targetScope.id,
        source: 'annotation',
      });
    }
  }
}

/** Minimal tree-sitter node shape needed by range-binding helpers. */
interface TsNode {
  readonly type: string;
  readonly text: string;
  readonly childCount: number;
  readonly isNamed: boolean;
  readonly parent: TsNode | null;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly startPosition: { readonly row: number; readonly column: number };
  readonly endPosition: { readonly row: number; readonly column: number };
  child(index: number): TsNode | null;
  descendantsOfType(type: string): readonly TsNode[];
  childForFieldName(name: string): TsNode | null;
  childrenForFieldName(name: string): readonly TsNode[];
}

const FUNCTION_LIKE_TYPES: ReadonlySet<string> = new Set([
  'function_definition',
  'lambda_expression',
]);
const PARAM_TYPES: ReadonlySet<string> = new Set([
  'parameter_declaration',
  'optional_parameter_declaration',
]);

/** Scope ranges use 1-based lines and 0-based columns; tree-sitter rows are 0-based. */
function nodeRangeKey(node: TsNode): string {
  return `${node.startPosition.row + 1}:${node.startPosition.column}-${node.endPosition.row + 1}:${node.endPosition.column}`;
}

function rangeKeyOfScope(scope: Scope): string {
  return `${scope.range.startLine}:${scope.range.startCol}-${scope.range.endLine}:${scope.range.endCol}`;
}

/** The `parameter_list` of a function definition or lambda, if any. */
function parameterListOf(fn: TsNode): TsNode | null {
  let decl = fn.childForFieldName('declarator');
  // Unwrap pointer/reference declarators around the function declarator
  // (`User* f(...)`, `const User& f(...)`).
  while (
    decl !== null &&
    decl.type !== 'function_declarator' &&
    decl.type !== 'abstract_function_declarator'
  ) {
    decl = innerDeclarator(decl);
  }
  return decl?.childForFieldName('parameters') ?? null;
}

/**
 * The declarator a pointer or reference declarator wraps. `pointer_declarator`
 * exposes it as the `declarator` field; `reference_declarator` has no fields,
 * so take its last named child (the one after `&` / `&&`).
 */
function innerDeclarator(decl: TsNode): TsNode | null {
  const field = decl.childForFieldName('declarator');
  if (field !== null || decl.type !== 'reference_declarator') return field;
  for (let i = decl.childCount - 1; i >= 0; i--) {
    const child = decl.child(i);
    if (child?.isNamed) return child;
  }
  return null;
}

/**
 * Use the loop variable's written type when known. Otherwise, infer the
 * element type from the range source's nearest declaration.
 *
 * A type that names a template parameter in scope where it is written
 * (`template <class Item> ... std::vector<Item>`) is no class, even when a
 * class shares its name, so it gives no type.
 */
function loopVariableType(rangeNode: TsNode, source: TsNode): string | null {
  const explicit = explicitLoopVariableType(rangeNode);
  if (explicit !== null) return explicit;
  const sourceVarName = extractSourceVarName(source);
  const declared = sourceVarName === null ? undefined : findDeclaredType(source, sourceVarName);
  const element = declared === undefined ? null : elementArgument(declared.type);
  return element === null ||
    declared === undefined ||
    namesTemplateParameter(element, declared.scope)
    ? null
    : stripTypeDecorations(element);
}

/** The type written on the loop variable, unless it is a placeholder such as `auto`. */
function explicitLoopVariableType(rangeNode: TsNode): string | null {
  const typeNode = rangeNode.childForFieldName('type');
  if (typeNode === null || typeNode.type === 'placeholder_type_specifier') return null;
  if (namesTemplateParameter(typeNode.text, rangeNode)) return null;
  return stripTypeDecorations(typeNode.text);
}

/**
 * Whether `typeText` (`Item`, `const Item&`, `typename Item::value_type`)
 * starts with a template parameter in scope at `at`: one of an enclosing
 * template or a template lambda. A leading `::` names a namespace-scope class.
 */
/** The template parameter list a template declaration or a template lambda introduces. */
function templateParameterList(node: TsNode): TsNode | null {
  if (node.type === 'template_declaration') return node.childForFieldName('parameters');
  if (node.type !== 'lambda_expression') return null;
  return namedChildren(node).find((child) => child.type === 'template_parameter_list') ?? null;
}

function namesTemplateParameter(typeText: string, at: TsNode): boolean {
  const head = /^(?:(?:const|volatile|typename)\s+)*([A-Za-z_]\w*)/.exec(typeText.trim())?.[1];
  if (head === undefined) return false;
  for (let node: TsNode | null = at; node !== null; node = node.parent) {
    const list = templateParameterList(node);
    if (list === null) continue;
    const names = namedChildren(list).map((param) =>
      templateParameterSpelling(param)?.replace(/\.\.\.$/, ''),
    );
    if (names.includes(head)) return true;
  }
  return false;
}

/**
 * The full (un-normalized) type text of the nearest declaration of `name`
 * visible at `node`, e.g. `std::vector<User>`. This bypasses
 * `normalizeCppTypeName`, which strips template params.
 *
 * Walks outward from the range source and stops at the first declaration of
 * the name, as C++ name lookup does: a local declared before `node`, a
 * declaration in the header of an enclosing if, switch, while, for or
 * range-for (including the loop's own init-statement), the variable of an
 * enclosing range-for, a parameter (a lambda can read a captured outer one), a
 * data member of the enclosing class, a namespace-scope variable. A
 * declaration whose type is not written out (`auto`, an enclosing loop
 * variable) is returned as-is, so an outer same-named declaration is never
 * used instead.
 */
function findDeclaredType(node: TsNode, name: string): DeclaredType | undefined {
  let inner = node;
  for (let scope = node.parent; scope !== null; scope = scope.parent) {
    const found = declaredTypeIn(scope, inner, name);
    if (found !== undefined) return found;
    inner = scope;
  }
  return undefined;
}

const BLOCK_TYPES: ReadonlySet<string> = new Set(['compound_statement']);
const MEMBER_LIST_TYPES: ReadonlySet<string> = new Set(['field_declaration_list']);
const NAMESPACE_TYPES: ReadonlySet<string> = new Set(['translation_unit', 'declaration_list']);
const VARIABLE_DECLARATION_TYPES: ReadonlySet<string> = new Set([
  'declaration',
  'field_declaration',
]);
const CLASS_TYPES: ReadonlySet<string> = new Set(['class_specifier', 'struct_specifier']);
/** Scopes whose classes are local: they have no out-of-line members. */
const LOCAL_SCOPE_TYPES: ReadonlySet<string> = new Set([
  'compound_statement',
  'function_definition',
  'lambda_expression',
]);
/** Node types of a plain (untemplated) namespace or class name in a qualifier. */
const SCOPE_NAME_TYPES: ReadonlySet<string> = new Set(['namespace_identifier', 'type_identifier']);
/**
 * Statements whose header can declare a variable for the statement alone: an
 * if or switch init-statement or condition declaration, a while condition
 * declaration, a for or range-for init-statement. `condition_clause` is the
 * if / switch / while header itself, reached from code inside it.
 */
const HEADER_SCOPE_TYPES: ReadonlySet<string> = new Set([
  'if_statement',
  'switch_statement',
  'while_statement',
  'condition_clause',
  'for_statement',
  'for_range_loop',
]);

/** A declaration's written type and a node of the scope it is declared in. */
interface DeclaredType {
  readonly type: string;
  readonly scope: TsNode;
}

/** The type `scope` itself declares for `name`, seen from its child `inner`. */
function declaredTypeIn(scope: TsNode, inner: TsNode, name: string): DeclaredType | undefined {
  const at = (type: string | undefined): DeclaredType | undefined =>
    type === undefined ? undefined : { type, scope };
  if (BLOCK_TYPES.has(scope.type)) return at(variableTypeIn(scope, name, inner.startIndex));
  if (MEMBER_LIST_TYPES.has(scope.type) || NAMESPACE_TYPES.has(scope.type)) {
    return at(variableTypeIn(scope, name));
  }
  if (HEADER_SCOPE_TYPES.has(scope.type)) {
    // A range-for's own variable is declared after its init-statement, so it
    // is the nearer of the two for the body.
    const loopVariable =
      scope.type === 'for_range_loop' ? enclosingLoopVariableType(scope, inner, name) : undefined;
    return at(loopVariable ?? headerVariableType(scope, name, inner.startIndex));
  }
  if (!FUNCTION_LIKE_TYPES.has(scope.type)) return undefined;
  return (
    at(parameterType(scope, name)) ??
    at(lambdaInitCaptureType(scope, inner, name)) ??
    outOfLineMemberType(scope, name)
  );
}

/** An init-capture declares a new, deduced local in the lambda body. */
function lambdaInitCaptureType(scope: TsNode, inner: TsNode, name: string): string | undefined {
  if (scope.type !== 'lambda_expression') return undefined;
  const body = scope.childForFieldName('body');
  if (body === null || inner.startIndex < body.startIndex) return undefined;
  const captures = scope.childForFieldName('captures');
  if (captures === null) return undefined;
  for (let i = 0; i < captures.childCount; i++) {
    const capture = captures.child(i);
    if (
      capture?.type === 'lambda_capture_initializer' &&
      capture.childForFieldName('left')?.text === name
    ) {
      // Like an auto local, stop lookup rather than bind to the outer name.
      return '';
    }
  }
  return undefined;
}

/**
 * The type of `name` when the header of `statement` declares it in a
 * declaration that ends before the source offset `before`. The outward walk
 * reaches a header only from inside its statement, so such a declaration is
 * never in effect after the statement.
 */
function headerVariableType(statement: TsNode, name: string, before: number): string | undefined {
  let found: string | undefined;
  for (const declaration of headerDeclarations(statement)) {
    if (declaration.endIndex > before) break;
    if (declaresVariable(declaration, name)) {
      found = declaration.childForFieldName('type')?.text ?? '';
    }
  }
  return found;
}

/**
 * The declarations in a statement header, in source order. if / switch /
 * while hold a `condition_clause` with an optional `initializer`
 * (init_statement) and a `value` that may itself be a declaration; for and
 * range-for hold an `initializer` that is a declaration or an init_statement
 * wrapping one.
 */
function headerDeclarations(statement: TsNode): TsNode[] {
  const clause =
    statement.type === 'condition_clause' ? statement : statement.childForFieldName('condition');
  const parts =
    clause?.type === 'condition_clause'
      ? [clause.childForFieldName('initializer'), clause.childForFieldName('value')]
      : [statement.childForFieldName('initializer')];
  const declarations: TsNode[] = [];
  for (const part of parts) {
    const declaration = part?.type === 'init_statement' ? firstDeclarationChild(part) : part;
    if (declaration?.type === 'declaration') declarations.push(declaration);
  }
  return declarations;
}

/** The `declaration` an init_statement wraps, if it wraps one. */
function firstDeclarationChild(node: TsNode): TsNode | null {
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (child?.type === 'declaration') return child;
  }
  return null;
}

/**
 * The type of a variable or data member `name` declared directly in `scope`;
 * with `before`, only declarations that end before that source offset.
 */
function variableTypeIn(scope: TsNode, name: string, before?: number): string | undefined {
  for (let i = 0; i < scope.childCount; i++) {
    const child = scope.child(i);
    if (child === null || !VARIABLE_DECLARATION_TYPES.has(child.type)) continue;
    if (before !== undefined && child.endIndex > before) break;
    if (declaresVariable(child, name)) return child.childForFieldName('type')?.text ?? '';
  }
  return undefined;
}

/**
 * Whether a declaration has a declarator that names the variable `name`. Only
 * the `declarator` fields count: a condition declaration (`if (T* p = xs)`)
 * keeps its initializer as a direct `value` child, which only reads `xs`.
 */
function declaresVariable(declaration: TsNode, name: string): boolean {
  return declaration
    .childrenForFieldName('declarator')
    .some((declarator) => declaratorDeclaresName(declarator, name));
}

const WRAPPING_DECLARATOR_TYPES: ReadonlySet<string> = new Set([
  'init_declarator',
  'pointer_declarator',
  'reference_declarator',
  'array_declarator',
]);
const NAME_TYPES: ReadonlySet<string> = new Set(['identifier', 'field_identifier']);

/** Check only names this variable declarator introduces, not its initializer. */
function declaratorDeclaresName(declarator: TsNode, name: string): boolean {
  let current: TsNode | null = declarator;
  while (current !== null && WRAPPING_DECLARATOR_TYPES.has(current.type)) {
    current = innerDeclarator(current);
  }
  if (current === null) return false;
  if (current.type === 'structured_binding_declarator') {
    // A deduced binding still shadows an outer declaration.
    return namedChildren(current).some(
      (child) => child.type === 'identifier' && child.text === name,
    );
  }
  return NAME_TYPES.has(current.type) && current.text === name;
}

/**
 * An enclosing range-for whose own variable is `name` declares it for its
 * body. Its element type is not derived here, so the answer is "declared,
 * type unknown" (an empty type), which stops the outward walk.
 */
function enclosingLoopVariableType(loop: TsNode, inner: TsNode, name: string): string | undefined {
  const declarator = loop.childForFieldName('declarator');
  const body = loop.childForFieldName('body');
  if (declarator === null || body?.startIndex !== inner.startIndex) {
    return undefined;
  }
  return extractLoopVarNames(declarator).includes(name) ? '' : undefined;
}

/** The type of parameter `name` of a function definition or lambda. */
function parameterType(fn: TsNode, name: string): string | undefined {
  const params = parameterListOf(fn);
  if (params === null) return undefined;
  for (let i = 0; i < params.childCount; i++) {
    const param = params.child(i);
    if (param === null || !PARAM_TYPES.has(param.type)) continue;
    const typeNode = param.childForFieldName('type');
    // The declarator may be: identifier, reference_declarator > identifier,
    // or pointer_declarator > identifier.
    const declNode = param.childForFieldName('declarator');
    if (typeNode === null || declNode === null) continue;
    const idents =
      declNode.type === 'identifier' ? [declNode] : declNode.descendantsOfType('identifier');
    if (idents.at(-1)?.text === name) return typeNode.text;
  }
  return undefined;
}

/**
 * For a member function defined outside its class (`void Repo::run() {}`),
 * the type of data member `name` of that class when the class is defined in
 * the same file.
 *
 * The class is the one the definition's qualifier names from the namespace
 * the definition is in, innermost first, as name lookup goes: `Repo::run`
 * inside namespace `B` is `B::Repo` when that is defined, else a `Repo` of an
 * enclosing namespace; a leading `::` starts at the global namespace. A class
 * with the same bare name anywhere else is never used. Inline and unnamed
 * namespaces may be left out of the qualifier. When more than one class
 * matches at the nearest level (an ambiguous name, or one class defined in
 * both arms of an `#if`), a member any of them declares gets no type rather
 * than one of theirs.
 */
function outOfLineMemberType(fn: TsNode, name: string): DeclaredType | undefined {
  const qualifier = outOfLineQualifier(fn);
  if (qualifier === undefined) return undefined;
  const enclosing = qualifier.global ? [] : scopePath(fn);
  if (enclosing === undefined) return undefined;
  const owner = qualifier.scopes.at(-1);
  if (owner === undefined) return undefined;
  let root = fn;
  while (root.parent !== null) root = root.parent;
  const classes = classesNamed(root, owner);
  for (let depth = enclosing.length; depth >= 0; depth--) {
    const target = [...enclosing.slice(0, depth).map((s) => s.name), ...qualifier.scopes];
    const matches = classes.filter((candidate) => pathMatches(candidate.path, target, 0, 0));
    if (matches.length === 0) continue;
    const types = matches.map((candidate) => variableTypeIn(candidate.body, name));
    // The member's type is read in its class, under the class's own
    // template parameters, not the definition's.
    if (types.length === 1) {
      return types[0] === undefined ? undefined : { type: types[0], scope: matches[0].body };
    }
    return types.some((type) => type !== undefined) ? { type: '', scope: fn } : undefined;
  }
  return undefined;
}

/**
 * One namespace or class of a scope path. An inline or unnamed namespace is
 * `transparent`: a qualifier may leave it out. An unnamed one has name `''`.
 */
interface ScopeSegment {
  readonly name: string;
  readonly transparent: boolean;
}

interface ClassCandidate {
  /** The class's full scope path, ending with its own name. */
  readonly path: readonly ScopeSegment[];
  readonly body: TsNode;
}

/**
 * A possibly qualified name split into its scope names, outermost first, and
 * its final name node. `global` is set by a leading `::`.
 */
interface QualifiedName {
  readonly global: boolean;
  readonly scopes: readonly string[];
  readonly last: TsNode;
}

/**
 * The qualifier of a definition declared as `Repo::run`, `ns::Repo::run`,
 * `::ns::Repo::run`, `Outer::Inner::run` or `Box<T>::run`.
 */
function outOfLineQualifier(fn: TsNode): QualifiedName | undefined {
  if (fn.type !== 'function_definition') return undefined;
  let decl = fn.childForFieldName('declarator');
  while (decl !== null && decl.type !== 'function_declarator') decl = innerDeclarator(decl);
  const declared = decl?.childForFieldName('declarator') ?? null;
  if (declared === null) return undefined;
  const qualified = splitQualifiedName(declared, templateParameterLists(fn));
  return qualified !== undefined && qualified.scopes.length > 0 ? qualified : undefined;
}

/** The classes defined in the file whose own name is `name`, with their scope paths. */
function classesNamed(root: TsNode, name: string): ClassCandidate[] {
  const found: ClassCandidate[] = [];
  for (const classType of CLASS_TYPES) {
    for (const classNode of root.descendantsOfType(classType)) {
      const body = classNode.childForFieldName('body');
      if (body === null) continue;
      const own = classNamePath(classNode);
      if (own?.at(-1)?.name !== name) continue;
      const outer = scopePath(classNode);
      if (outer !== undefined) found.push({ path: [...outer, ...own], body });
    }
  }
  return found;
}

/**
 * The namespaces and classes enclosing `node`, outermost first; undefined
 * inside a function body, where a class is local.
 */
function scopePath(node: TsNode): ScopeSegment[] | undefined {
  const path: ScopeSegment[] = [];
  for (let scope = node.parent; scope !== null; scope = scope.parent) {
    if (LOCAL_SCOPE_TYPES.has(scope.type)) return undefined;
    let segments: readonly ScopeSegment[] | undefined = [];
    if (scope.type === 'namespace_definition') segments = namespaceSegments(scope);
    else if (CLASS_TYPES.has(scope.type)) segments = classNamePath(scope);
    if (segments === undefined) return undefined;
    path.unshift(...segments);
  }
  return path;
}

/**
 * The segments a class's name adds to its scope path: `Repo`, or `Outer` and
 * `Inner` for `class Outer::Inner {}`. Undefined for an unnamed class.
 */
function classNamePath(classNode: TsNode): ScopeSegment[] | undefined {
  const nameNode = classNode.childForFieldName('name');
  if (nameNode === null) return undefined;
  const params = templateParameterLists(classNode);
  const qualified = splitQualifiedName(nameNode, params);
  if (qualified === undefined || qualified.global) return undefined;
  const own = scopeSegmentName(qualified.last, params);
  if (own === undefined) return undefined;
  return [...qualified.scopes, own].map((segment) => ({ name: segment, transparent: false }));
}

/**
 * The segments a namespace definition adds: one per name of `a::b` (C++17),
 * one unnamed segment for `namespace {}`. Inline and unnamed ones are
 * transparent.
 */
function namespaceSegments(namespace: TsNode): ScopeSegment[] {
  const nameNode = namespace.childForFieldName('name');
  if (nameNode === null) return [{ name: '', transparent: true }];
  if (nameNode.type !== 'nested_namespace_specifier') {
    return [{ name: nameNode.text, transparent: hasChildOfType(namespace, 'inline') }];
  }
  return nestedNamespaceSegments(nameNode);
}

/** `a::inline b::c` → `a`, inline `b`, `c` (the specifier nests to the right). */
function nestedNamespaceSegments(specifier: TsNode): ScopeSegment[] {
  const segments: ScopeSegment[] = [];
  let inline = false;
  for (let i = 0; i < specifier.childCount; i++) {
    const child = specifier.child(i);
    if (child === null) continue;
    if (child.type === 'inline') inline = true;
    else if (child.type === 'namespace_identifier') {
      segments.push({ name: child.text, transparent: inline });
      inline = false;
    } else if (child.type === 'nested_namespace_specifier') {
      segments.push(...nestedNamespaceSegments(child));
    }
  }
  return segments;
}

function hasChildOfType(node: TsNode, type: string): boolean {
  for (let i = 0; i < node.childCount; i++) {
    if (node.child(i)?.type === type) return true;
  }
  return false;
}

/** Whether `target` spells `path`, which may leave out transparent segments. */
function pathMatches(
  path: readonly ScopeSegment[],
  target: readonly string[],
  p: number,
  t: number,
): boolean {
  if (p === path.length) return t === target.length;
  if (t < target.length && path[p].name === target[t] && pathMatches(path, target, p + 1, t + 1)) {
    return true;
  }
  return path[p].transparent && pathMatches(path, target, p + 1, t);
}

/**
 * Split `a::b::c` (or `::a::b::c`) into its scope names and its final name.
 * Undefined when a scope is not a plain or templated name (`decltype(x)::`).
 */
function splitQualifiedName(
  node: TsNode,
  templateParams: readonly (readonly string[])[],
): QualifiedName | undefined {
  let global = false;
  const scopes: string[] = [];
  let current = node;
  while (current.type === 'qualified_identifier') {
    const scope = current.childForFieldName('scope');
    if (scope === null) {
      global = true;
    } else {
      const segment = scopeSegmentName(scope, templateParams);
      if (segment === undefined) return undefined;
      scopes.push(segment);
    }
    const rest = current.childForFieldName('name');
    if (rest === null) return undefined;
    current = rest;
  }
  return { global, scopes, last: current };
}

/**
 * The scope-path name of a namespace or class name. `Box<T>` whose arguments
 * are the parameters of an enclosing template, in order, names the primary
 * template, `Box`. Other arguments (`Box<int>`, `Box<T*>`) name a
 * specialization, which has its own members: it is spelled as written, so it
 * only matches the specialization's own definition (`class Box<int> {}`).
 */
function scopeSegmentName(
  node: TsNode,
  templateParams: readonly (readonly string[])[],
): string | undefined {
  if (SCOPE_NAME_TYPES.has(node.type)) return node.text;
  if (node.type !== 'template_type') return undefined;
  const base = node.childForFieldName('name');
  const args = node.childForFieldName('arguments');
  if (base === null || args === null) return undefined;
  const spelled = namedChildren(args).map((arg) => compactText(arg));
  const primary = templateParams.some(
    (params) =>
      params.length > 0 &&
      params.length === spelled.length &&
      params.every((param, i) => param === spelled[i]),
  );
  return primary ? base.text : compactText(node);
}

/**
 * The parameter spellings of each template header directly around `node`
 * (`template <typename T, int... Ns>` → `T`, `Ns...`), innermost first.
 */
function templateParameterLists(node: TsNode): string[][] {
  const lists: string[][] = [];
  for (let header = node.parent; header?.type === 'template_declaration'; header = header.parent) {
    const params = header.childForFieldName('parameters');
    if (params === null) continue;
    const spellings = namedChildren(params).map(templateParameterSpelling);
    if (spellings.every((spelling) => spelling !== undefined)) lists.push(spellings as string[]);
  }
  return lists;
}

/** How a template parameter is written as an argument: `T`, `N`, `Ts...`. */
function templateParameterSpelling(param: TsNode): string | undefined {
  let leaf =
    param.childForFieldName('name') ??
    param.childForFieldName('declarator') ??
    lastNamedChild(param);
  if (leaf?.type === 'variadic_declarator') leaf = lastNamedChild(leaf);
  // A template template parameter names itself in a nested type parameter.
  if (leaf?.type === 'type_parameter_declaration') return templateParameterSpelling(leaf);
  if (leaf?.type === 'variadic_type_parameter_declaration') return templateParameterSpelling(leaf);
  if (leaf?.type !== 'identifier' && leaf?.type !== 'type_identifier') return undefined;
  return param.type.startsWith('variadic_') ? `${leaf.text}...` : leaf.text;
}

/** Named children other than comments. */
function namedChildren(node: TsNode): TsNode[] {
  const children: TsNode[] = [];
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (child !== null && child.isNamed && child.type !== 'comment') children.push(child);
  }
  return children;
}

function lastNamedChild(node: TsNode): TsNode | null {
  const children = namedChildren(node);
  return children.at(-1) ?? null;
}

function compactText(node: TsNode): string {
  return node.text.replace(/\s+/g, '');
}

/**
 * Extract loop variable name(s) from the declarator node.
 * Handles both simple `identifier` and `structured_binding_declarator`.
 */
function extractLoopVarNames(declarator: TsNode): string[] {
  // The declarator is typically reference_declarator or pointer_declarator wrapping
  // either an identifier or a structured_binding_declarator.
  const structBindings = declarator.descendantsOfType('structured_binding_declarator');
  if (structBindings.length > 0) {
    // structured_binding_declarator contains identifiers like [key, user]
    const idents = structBindings[0].descendantsOfType('identifier');
    return idents.map((id) => id.text).filter((t) => t !== '_');
  }

  // Simple case: reference_declarator > identifier or just identifier
  const idents = declarator.descendantsOfType('identifier');
  if (idents.length > 0) {
    return [idents[idents.length - 1].text];
  }

  return [];
}

/**
 * Extract the source variable name from the range expression.
 * Handles plain identifiers and dereference expressions (*ptr).
 */
function extractSourceVarName(right: TsNode): string | null {
  if (right.type === 'identifier') {
    return right.text;
  }
  if (right.type === 'pointer_expression') {
    // *usersPtr → get the argument (usersPtr)
    const arg = right.childForFieldName('argument');
    if (arg !== null) return arg.text;
  }
  return null;
}

/**
 * The element type argument of a C++ container type string, as written.
 *
 * Examples:
 *   - `vector<User>` → `User`
 *   - `std::vector<const ns::User*>` → `const ns::User*`
 *   - `map<std::string, User>` → `User` (last template arg)
 *   - `map<string, User>` → `User`
 *
 * For structured bindings with maps, the last template arg is the value type.
 * For vectors/sets, the first (and only) template arg is the element type.
 */
function elementArgument(rawType: string): string | null {
  // Find the outermost template argument list
  const ltIdx = rawType.indexOf('<');
  if (ltIdx === -1) return null;

  // Extract the template argument string (handle nested templates)
  let depth = 0;
  let lastCommaOrStart = ltIdx + 1;
  let lastArg = '';

  for (let i = ltIdx; i < rawType.length; i++) {
    const ch = rawType[i];
    if (ch === '<') {
      depth++;
    } else if (ch === '>') {
      depth--;
      if (depth === 0) {
        lastArg = rawType.slice(lastCommaOrStart, i).trim();
        break;
      }
    } else if (ch === ',' && depth === 1) {
      lastCommaOrStart = i + 1;
    }
  }

  return lastArg === '' ? null : lastArg;
}

/** `const ns::User&` → `User`: drop const, pointer/reference marks and the namespace prefix. */
function stripTypeDecorations(typeText: string): string | null {
  // Strip pointer/reference qualifiers and const
  let elementType = typeText
    .replace(/^const\s+/, '')
    .replace(/\s*[*&]+\s*$/, '')
    .trim();

  // Strip namespace prefix (std::string → string)
  const lastColon = elementType.lastIndexOf('::');
  if (lastColon !== -1) {
    elementType = elementType.slice(lastColon + 2);
  }

  return elementType || null;
}
