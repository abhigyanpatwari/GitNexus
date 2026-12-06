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
 * Strategy: read the range source parameter's declared type from the
 * enclosing function or lambda, extract the last template argument as the
 * element type, and inject a typeBinding for the loop variable on the loop's
 * own block scope.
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

      // Determine the range source variable name (handle dereference)
      const sourceVarName = extractSourceVarName(right);
      if (sourceVarName === null) continue;

      // Look up the source variable's full template type from the enclosing
      // function's own parameters (scope typeBindings have been normalized
      // and lost template params)
      const fullType = findParamTemplateType(rangeNode, sourceVarName);
      if (fullType === undefined) continue;

      // Extract element type from the container type
      const elementType = extractCppElementType(fullType);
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
  readonly startPosition: { readonly row: number; readonly column: number };
  readonly endPosition: { readonly row: number; readonly column: number };
  child(index: number): TsNode | null;
  descendantsOfType(type: string): readonly TsNode[];
  childForFieldName(name: string): TsNode | null;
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
 * The full (un-normalized) type text of parameter `name`, e.g.
 * `std::vector<User>`, from the nearest enclosing function or lambda that
 * declares it. This bypasses `normalizeCppTypeName`, which strips template
 * params. Walking outward lets a lambda read a captured outer parameter.
 */
function findParamTemplateType(node: TsNode, name: string): string | undefined {
  for (let fn = node.parent; fn !== null; fn = fn.parent) {
    if (!FUNCTION_LIKE_TYPES.has(fn.type)) continue;
    const params = parameterListOf(fn);
    if (params === null) continue;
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
  }
  return undefined;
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

  if (lastArg === '') return null;

  // Strip pointer/reference qualifiers and const
  let elementType = lastArg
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
