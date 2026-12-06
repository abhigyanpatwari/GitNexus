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
 * range-for header, a parameter of an enclosing function or lambda, a data
 * member of the enclosing class, or a namespace-scope variable), extract the
 * last template argument of its type as the element type, and inject a
 * typeBinding for the loop variable on the loop's own block scope. When that
 * gives no element type, a type written on the loop variable itself
 * (`for (User& u : v)`) is used.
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

      // The element type of the range source's nearest declaration, read from
      // the syntax tree (scope typeBindings have been normalized and lost
      // template params), or else the type written on the loop variable.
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
    if (child !== null && child.isNamed) return child;
  }
  return null;
}

/**
 * The loop variable's type name: the element type of the range source's
 * nearest declaration when that is a container whose type is written out,
 * otherwise the type written on the loop variable itself.
 */
function loopVariableType(rangeNode: TsNode, source: TsNode): string | null {
  const sourceVarName = extractSourceVarName(source);
  const sourceType = sourceVarName === null ? undefined : findDeclaredType(source, sourceVarName);
  const elementType = sourceType === undefined ? null : extractCppElementType(sourceType);
  return elementType ?? explicitLoopVariableType(rangeNode);
}

/** The type written on the loop variable, unless it is a placeholder such as `auto`. */
function explicitLoopVariableType(rangeNode: TsNode): string | null {
  const typeNode = rangeNode.childForFieldName('type');
  if (typeNode === null || typeNode.type === 'placeholder_type_specifier') return null;
  return stripTypeDecorations(typeNode.text);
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
function findDeclaredType(node: TsNode, name: string): string | undefined {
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
const CLASS_TYPES = ['class_specifier', 'struct_specifier'] as const;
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

/** The type `scope` itself declares for `name`, seen from its child `inner`. */
function declaredTypeIn(scope: TsNode, inner: TsNode, name: string): string | undefined {
  if (BLOCK_TYPES.has(scope.type)) return variableTypeIn(scope, name, inner.startIndex);
  if (MEMBER_LIST_TYPES.has(scope.type) || NAMESPACE_TYPES.has(scope.type)) {
    return variableTypeIn(scope, name);
  }
  if (HEADER_SCOPE_TYPES.has(scope.type)) {
    // A range-for's own variable is declared after its init-statement, so it
    // is the nearer of the two for the body.
    const loopVariable =
      scope.type === 'for_range_loop' ? enclosingLoopVariableType(scope, inner, name) : undefined;
    return loopVariable ?? headerVariableType(scope, name, inner.startIndex);
  }
  if (!FUNCTION_LIKE_TYPES.has(scope.type)) return undefined;
  return parameterType(scope, name) ?? outOfLineMemberType(scope, name);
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
    .some((declarator) => declaredVariableName(declarator) === name);
}

const WRAPPING_DECLARATOR_TYPES: ReadonlySet<string> = new Set([
  'init_declarator',
  'pointer_declarator',
  'reference_declarator',
  'array_declarator',
]);
const NAME_TYPES: ReadonlySet<string> = new Set(['identifier', 'field_identifier']);

/** The variable name a declarator introduces; undefined for a function or a type. */
function declaredVariableName(declarator: TsNode): string | undefined {
  let current: TsNode | null = declarator;
  while (current !== null && WRAPPING_DECLARATOR_TYPES.has(current.type)) {
    current = innerDeclarator(current);
  }
  return current !== null && NAME_TYPES.has(current.type) ? current.text : undefined;
}

/**
 * An enclosing range-for whose own variable is `name` declares it for its
 * body. Its element type is not derived here, so the answer is "declared,
 * type unknown" (an empty type), which stops the outward walk.
 */
function enclosingLoopVariableType(loop: TsNode, inner: TsNode, name: string): string | undefined {
  const declarator = loop.childForFieldName('declarator');
  const body = loop.childForFieldName('body');
  if (declarator === null || body === null || body.startIndex !== inner.startIndex) {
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
    if (idents.length > 0 && idents[idents.length - 1].text === name) return typeNode.text;
  }
  return undefined;
}

/**
 * For a member function defined outside its class (`void Repo::run() {}`),
 * the type of data member `name` of that class when the class is defined in
 * the same file.
 */
function outOfLineMemberType(fn: TsNode, name: string): string | undefined {
  const className = outOfLineClassName(fn);
  if (className === undefined) return undefined;
  let root = fn;
  while (root.parent !== null) root = root.parent;
  for (const classType of CLASS_TYPES) {
    for (const classNode of root.descendantsOfType(classType)) {
      const body = classNode.childForFieldName('body');
      if (body === null || classNode.childForFieldName('name')?.text !== className) continue;
      const found = variableTypeIn(body, name);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/**
 * `Repo` for a definition declared as `Repo::run`, `ns::Repo::run` or
 * `Repo<T>::run` (the innermost qualifier, without template arguments).
 */
function outOfLineClassName(fn: TsNode): string | undefined {
  if (fn.type !== 'function_definition') return undefined;
  let decl = fn.childForFieldName('declarator');
  while (decl !== null && decl.type !== 'function_declarator') decl = innerDeclarator(decl);
  let qualified = decl?.childForFieldName('declarator') ?? null;
  let className: string | undefined;
  while (qualified !== null && qualified.type === 'qualified_identifier') {
    const scope = qualified.childForFieldName('scope');
    if (scope !== null) {
      className =
        scope.type === 'template_type'
          ? (scope.childForFieldName('name')?.text ?? className)
          : scope.text;
    }
    qualified = qualified.childForFieldName('name');
  }
  return className;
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
 * Extract the element type from a C++ container type string.
 *
 * Examples:
 *   - `vector<User>` → `User`
 *   - `std::vector<User>` → `User`
 *   - `map<std::string, User>` → `User` (last template arg)
 *   - `map<string, User>` → `User`
 *
 * For structured bindings with maps, the last template arg is the value type.
 * For vectors/sets, the first (and only) template arg is the element type.
 */
function extractCppElementType(rawType: string): string | null {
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

  return lastArg === '' ? null : stripTypeDecorations(lastArg);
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
