import type Parser from 'tree-sitter';
import { buildPositionIndex, buildScopeTree, lookupLexicalName } from 'gitnexus-shared';
import type { NameClaimResult, ParsedFile, ParsedImport } from 'gitnexus-shared';
import { FUNCTION_NODE_TYPES } from '../languages/typescript/captures.js';

type Node = Parser.SyntaxNode;
export interface LexicalBindings {
  ownership(node: Node, name?: string, atUse?: boolean): NameClaimResult | undefined;
  bindingId(node: Node, name?: string, atUse?: boolean): string | undefined;
  /** Whether a use runs before the `let`, `const` or `class` declaration of the name (it throws). */
  inDeadZone(node: Node, name?: string): boolean;
  isGlobal(node: Node, name: string): boolean;
  ambiguous(bindingId: string): boolean;
}

// The pipeline builds this scope view before extracting decorators. A standalone
// AST consumer can request the same value-name claims without a ParsedFile.
const ownersByTree = new WeakMap<Parser.Tree, LexicalBindings['ownership'] | null>();

/** Whether a bare value reference reaches a declaration or import in the module. */
export function isModuleValueBinding(
  reference: Node,
  filePath: string,
  standaloneOwnership: (tree: Parser.Tree, filePath: string) => LexicalBindings['ownership'],
): boolean {
  const tree = reference.tree;
  let ownership = ownersByTree.get(tree);
  if (ownership === undefined) {
    try {
      ownership = standaloneOwnership(tree, filePath);
    } catch {
      // An incomplete scope tree cannot establish the identity of this value.
      ownersByTree.set(tree, null);
      return false;
    }
  }
  return ownership?.(reference, reference.text, true)?.scope?.kind === 'Module';
}

/** Callable boundaries: the TypeScript function scopes, which cover JavaScript's. */
export const LEXICAL_FUNCTION_TYPES: ReadonlySet<string> = new Set(FUNCTION_NODE_TYPES);
const LEXICAL_FUNCTION_TYPE_LIST: string[] = [...FUNCTION_NODE_TYPES];

/** Expressions that wrap a value or an assignment target without changing it. */
export const TRANSPARENT_EXPRESSION_TYPES: ReadonlySet<string> = new Set([
  'parenthesized_expression',
  'as_expression',
  'satisfies_expression',
  'non_null_expression',
  'type_assertion',
]);

/** The expression a transparent wrapper holds; `<T>x` keeps it after its type arguments. */
export const transparentInner = (node: Node): Node | null => {
  let child = node.firstNamedChild;
  while (child && (child.type === 'comment' || child.type === 'type_arguments'))
    child = child.nextNamedSibling;
  return child;
};

/** Lexical binding identity: the declaring scope and the declared name. */
export const bindingKey = (scopeId: string, name: string): string => `${scopeId}\0${name}`;

/** The binding an import declares in its file. */
export const importBindingKey = (
  parsedFile: ParsedFile,
  imported: Extract<ParsedImport, { localName: string }>,
): string => bindingKey(imported.declaredAtScope ?? parsedFile.moduleScope, imported.localName);

/** An unshadowed CommonJS `module` or `exports` reference. */
export const isCommonJsGlobal = (
  bindings: LexicalBindings,
  node: Node | null | undefined,
  name: 'module' | 'exports',
): boolean => node?.type === 'identifier' && node.text === name && bindings.isGlobal(node, name);

/** `module.exports` through an unshadowed `module`. */
export const isModuleExports = (
  bindings: LexicalBindings,
  node: Node | null | undefined,
): boolean =>
  node?.type === 'member_expression' &&
  node.childForFieldName('property')?.text === 'exports' &&
  isCommonJsGlobal(bindings, node.childForFieldName('object'), 'module');

/** The pattern a formal parameter declares, without its type or default value. */
export function parameterPattern(node: Node | null): Node | null {
  if (node?.type === 'required_parameter' || node?.type === 'optional_parameter')
    node = node.childForFieldName('pattern');
  if (node?.type === 'assignment_pattern') node = node.childForFieldName('left');
  return node;
}

/** Visit binding positions only: property keys and default RHSs are expressions. */
export function patternBindingNames(root: Node | null): Node[] {
  const names: Node[] = [];
  const stack = root ? [root] : [];
  while (stack.length > 0) {
    const node = stack.pop()!;
    let next: readonly (Node | null)[] = [];
    if (TRANSPARENT_EXPRESSION_TYPES.has(node.type))
      // Assignment targets may be wrapped: `(app) = x`, `(app as T) = x`, `(<T>app) = x`, `app! = x`.
      next = [transparentInner(node)];
    else
      switch (node.type) {
        case 'identifier':
        case 'shorthand_property_identifier_pattern':
          names.push(node);
          break;
        case 'required_parameter':
        case 'optional_parameter':
          next = [node.childForFieldName('pattern')];
          break;
        case 'pair_pattern':
          next = [node.childForFieldName('value')];
          break;
        case 'assignment_pattern':
        case 'object_assignment_pattern':
          next = [node.childForFieldName('left')];
          break;
        case 'rest_pattern':
          next = [node.firstNamedChild];
          break;
        case 'object_pattern':
        case 'array_pattern':
        case 'formal_parameters':
          next = node.namedChildren;
          break;
      }
    // Reverse pushes keep source order.
    for (let i = next.length - 1; i >= 0; i--) {
      const child = next[i];
      if (child) stack.push(child);
    }
  }
  return names;
}

const TYPE_SUBTREES: ReadonlySet<string> = new Set([
  'type_annotation',
  'type_parameters',
  'type_arguments',
]);

/** Whether formals contain a default value or computed key (ECMAScript ContainsExpression). */
function containsParameterExpression(parameters: Node): boolean {
  // Plain identifier parameters, the common case, need no subtree search.
  if (parameters.type === 'identifier') return false;
  const plain = parameters.namedChildren.every(
    (parameter) =>
      parameter.type === 'comment' ||
      parameter.type === 'identifier' ||
      ((parameter.type === 'required_parameter' || parameter.type === 'optional_parameter') &&
        parameter.childForFieldName('value') === null &&
        ['identifier', 'this'].includes(parameter.childForFieldName('pattern')?.type ?? '')),
  );
  if (plain) return false;
  return (
    parameters.descendantsOfType([
      'assignment_pattern',
      'object_assignment_pattern',
      'computed_property_name',
    ]).length > 0 ||
    parameters
      .descendantsOfType(['required_parameter', 'optional_parameter'])
      .some((parameter) => parameter.childForFieldName('value') !== null)
  );
}

/** `var` and function declarations of one function body, excluding nested callables. */
function bodyDeclarations(body: Node | null): Node[] {
  const declarations: Node[] = [];
  const pending = body ? [body] : [];
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (node.type === 'comment' || node.type === 'ERROR') continue;
    if (LEXICAL_FUNCTION_TYPES.has(node.type)) {
      const name = node.childForFieldName('name');
      if (
        name &&
        (node.type === 'function_declaration' || node.type === 'generator_function_declaration')
      )
        declarations.push(name);
      continue;
    }
    if (node.type === 'variable_declaration') {
      for (const declarator of node.namedChildren)
        if (declarator.type === 'variable_declarator')
          // Loops, not spread arguments: a huge pattern exceeds the argument limit.
          for (const name of patternBindingNames(declarator.childForFieldName('name')))
            declarations.push(name);
    } else if (node.type === 'for_in_statement' && node.childForFieldName('kind')?.text === 'var')
      for (const name of patternBindingNames(node.childForFieldName('left')))
        declarations.push(name);
    for (const child of node.namedChildren) pending.push(child);
  }
  return declarations;
}

/**
 * Per-file lexical identity shared by HTTP analyses. ParsedFile owns declarations;
 * the AST only identifies the parameter/body environment collapse it cannot model.
 */
export function createLexicalBindings(
  parsedFile: ParsedFile,
  lineOffset: number,
  rootNode: Node,
): LexicalBindings {
  const scopes = buildScopeTree(parsedFile.scopes);
  const positions = buildPositionIndex(parsedFile.scopes);
  const nodeScopes = new Map<number, ReturnType<typeof positions.atPosition>>();
  // Native node getters are costly; each lookup reads `id` and `startPosition` once.
  const scopeAt = (node: Node, id = node.id, start = node.startPosition) => {
    if (nodeScopes.has(id)) return nodeScopes.get(id);
    const scope = positions.atPosition(
      parsedFile.filePath,
      start.row + 1 + lineOffset,
      start.column,
      'exclusive',
    );
    nodeScopes.set(id, scope);
    return scope;
  };
  const owners = new Map<number, Map<string, NameClaimResult | undefined>>();
  const ownership: LexicalBindings['ownership'] = (node, name = node.text, atUse = false) => {
    const id = node.id;
    const key = `${atUse ? 'use' : 'owner'}\0${name}`;
    let cached = owners.get(id);
    if (cached?.has(key)) return cached.get(key);
    if (!cached) owners.set(id, (cached = new Map()));
    const start = node.startPosition;
    const scope = scopeAt(node, id, start);
    const owner =
      scope === undefined
        ? undefined
        : lookupLexicalName(
            scope,
            name,
            { scopes },
            atUse
              ? {
                  purpose: 'value',
                  position: { startLine: start.row + 1 + lineOffset, startCol: start.column },
                }
              : { purpose: 'value' },
          );
    cached.set(key, owner);
    return owner;
  };
  type Claim = NameClaimResult['claims'][number];
  const becomesAvailableAfter = (claim: Claim, start: Parser.Point) =>
    claim.availableFrom !== undefined &&
    (claim.availableFrom.startLine > start.row + 1 + lineOffset ||
      (claim.availableFrom.startLine === start.row + 1 + lineOffset &&
        claim.availableFrom.startCol > start.column));
  // A future claim or an explicit blocked claim is a TDZ/availability barrier.
  const blockedBefore = (claims: NameClaimResult['claims'], start: Parser.Point) =>
    claims.some(
      (claim) =>
        claim.kind === 'blocked' ||
        (claim.kind === 'binding' && becomesAvailableAfter(claim, start)),
    );
  // What a read of a name before its declaration runs does depends on the declaration. A `var`
  // reads `undefined`, and a `const enum` is inlined or throws by compiler settings (`isolatedModules`,
  // `preserveConstEnums`) the tool does not read; an ambient `declare` emits nothing and the runtime
  // may supply the name: for these the read cannot be said to throw. `let`, `const` and `class` throw
  // a ReferenceError, and a regular `enum` or `namespace` (a `var` its function fills) a TypeError.
  const readCannotBeSaidToThrow = ({ range }: Claim) => {
    const start = { row: range.startLine - 1 - lineOffset, column: range.startCol };
    const end = { row: range.endLine - 1 - lineOffset, column: range.endCol };
    let declaration = rootNode.descendantForPosition(start, end);
    if (declaration.type === 'export_statement')
      declaration = declaration.childForFieldName('declaration') ?? declaration;
    if (
      declaration.type === 'ambient_declaration' ||
      declaration.parent?.type === 'ambient_declaration'
    )
      return true;
    if (declaration.type === 'enum_declaration')
      return declaration.children.some((child) => child.type === 'const');
    return declaration.type === 'variable_declaration';
  };
  const inDeadZone: LexicalBindings['inDeadZone'] = (node, name = node.text) => {
    const owner = ownership(node, name, true);
    return (
      owner?.status === 'blocked' &&
      owner.claims.some(
        (claim) =>
          claim.kind === 'binding' &&
          becomesAvailableAfter(claim, node.startPosition) &&
          !readCannotBeSaidToThrow(claim),
      )
    );
  };
  const bindingId: LexicalBindings['bindingId'] = (node, name = node.text, atUse = false) => {
    const owner = ownership(node, name, atUse);
    // Imports and untyped parameters can have no BindingRef. A future claim or
    // explicit blocked claim is different: it remains a TDZ/availability barrier.
    if (atUse && owner?.status === 'blocked' && blockedBefore(owner.claims, node.startPosition))
      return undefined;
    return owner?.scope ? bindingKey(owner.scope.id, name) : undefined;
  };

  // A default or computed key can read a name before a body variable
  // shadows it. The body may have its own variable environment. Only
  // walk the formals and bodies of functions with parameter expressions.
  const ambiguous = new Set<string>();
  for (const fn of rootNode.descendantsOfType(LEXICAL_FUNCTION_TYPE_LIST)) {
    const parameters = fn.childForFieldName('parameters') ?? fn.childForFieldName('parameter');
    if (!parameters || !containsParameterExpression(parameters)) continue;
    let functionScope = scopes.getScope(scopeAt(parameters) ?? '');
    while (functionScope && functionScope.kind !== 'Function')
      functionScope =
        functionScope.parent === null ? undefined : scopes.getScope(functionScope.parent);
    if (!functionScope) continue;
    const parameterNames = new Set(patternBindingNames(parameters).map((name) => name.text));
    const formals = [parameters];
    while (formals.length > 0) {
      const node = formals.pop()!;
      if (node.type === 'comment' || node.type === 'ERROR' || TYPE_SUBTREES.has(node.type))
        continue;
      if (node.type === 'identifier' || node.type === 'shorthand_property_identifier') {
        // The default can use a global before the body declares a local
        // of the same name. A parameter of a nested closure is independent.
        const owner = ownership(node);
        if (owner?.status === 'absent' || owner?.scope?.id === functionScope.id)
          parameterNames.add(node.text);
      }
      for (const child of node.namedChildren) formals.push(child);
    }
    const body = fn.childForFieldName('body');
    const bodyScope = body && scopeAt(body);
    for (const declaration of bodyDeclarations(body)) {
      // Ignore vars in static blocks and block-local functions below the body.
      const id = ownership(declaration)?.scope?.id;
      if (!id || (id !== functionScope.id && id !== bodyScope)) continue;
      const name = declaration.text;
      if (parameterNames.has(name)) ambiguous.add(bindingKey(id, name));
    }
  }
  ownersByTree.set(rootNode.tree, ownership);
  return {
    ownership,
    bindingId,
    inDeadZone,
    isGlobal: (node, name) => ownership(node, name)?.status === 'absent',
    ambiguous: (id) => ambiguous.has(id),
  };
}
