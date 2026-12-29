import { makeScopeId, type CaptureMatch } from 'gitnexus-shared';
import {
  nodeToCapture,
  syntheticCapture,
  walkNamedTree,
  type SyntaxNode,
} from '../../utils/ast-helpers.js';
import { conditionalAccessResult, isConditionalAccess } from '../../utils/conditional-access.js';
import { canonicalName } from './identifiers.js';
import { conditionalMembers } from './indexer-bases.js';
import { dynamicWriteBinding } from './dynamic-write.js';
import type { beginExtensionFacts } from './extension-facts.js';

const FUNCTIONS = new Set([
  'method_declaration',
  'local_function_statement',
  'constructor_declaration',
  'operator_declaration',
  'conversion_operator_declaration',
  'destructor_declaration',
]);
const ANONYMOUS_FUNCTIONS = new Set(['lambda_expression', 'anonymous_method_expression']);
const BOUNDARIES = new Set([
  ...FUNCTIONS,
  ...ANONYMOUS_FUNCTIONS,
  'block',
  'switch_section',
  'for_statement',
  'foreach_statement',
  'while_statement',
  'do_statement',
  'using_statement',
  'fixed_statement',
  'catch_clause',
  'switch_expression_arm',
  'declaration_list',
]);
const NAMED_DECLARATIONS = new Set([
  'variable_declarator',
  'property_declaration',
  'parameter',
  'declaration_expression',
  'declaration_pattern',
  'catch_declaration',
]);
const BINDING_NODES = new Set([
  'variable_declarator',
  'declaration_expression',
  'assignment_expression',
  'catch_declaration',
  'foreach_statement',
]);
const LOCAL_DESIGNATIONS = new Set(['variable_declarator', 'declaration_expression', 'identifier']);
const WRAPPERS = new Set(['ref_expression', 'parenthesized_expression', 'argument']);
const INTEGRAL_TYPES = new Set([
  'int',
  'uint',
  'long',
  'ulong',
  'byte',
  'sbyte',
  'short',
  'ushort',
  'char',
  'nint',
  'nuint',
]);
const TUPLES = new Set(['parenthesized_variable_designation', 'tuple_expression']);

function owner(node: SyntaxNode): SyntaxNode | null {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (BOUNDARIES.has(parent.type)) return parent;
    // A standalone expression used as the body of an if/else introduces its own declaration space.
    if (parent.type === 'expression_statement' && parent.parent?.type === 'if_statement')
      return parent;
  }
  return null;
}

function enclosingFunction(node: SyntaxNode): SyntaxNode | null {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (FUNCTIONS.has(parent.type)) return parent;
  }
  return null;
}

function contents(node: SyntaxNode | null): SyntaxNode | null {
  while (node && WRAPPERS.has(node.type)) node = node.lastNamedChild;
  return node;
}

function children(node: SyntaxNode, type: string): SyntaxNode[] {
  return node.namedChildren.filter((child) => child.type === type);
}

function declaredType(node?: SyntaxNode): SyntaxNode | null {
  if (node?.type === 'variable_declarator') return node.parent?.childForFieldName('type') ?? null;
  return node?.childForFieldName('type') ?? null;
}

function lexicalScope(node: SyntaxNode, names: string[], anchor = node): CaptureMatch {
  return {
    '@scope.expression': syntheticCapture('@scope.expression', node, ''),
    '@scope.lexical-names': syntheticCapture('@scope.lexical-names', anchor, JSON.stringify(names)),
  };
}

/** Facts about declarations are indexed once. A nearer declaration shadows even when its type is unknown. */
class LocalDeclarations {
  readonly qualifiedReceivers = new Map<number, SyntaxNode>();
  readonly projectedForeach = new Set<number>();
  /** Indexers under `#if`: another branch may declare one with a different type. */
  readonly conditionalIndexers = new Set<number>();
  private readonly implicitArrayElements = new Map<number, SyntaxNode | null>();
  private readonly tupleMembers = new Map<number, Map<string, SyntaxNode>>();
  private readonly outputs = new Map<number, { call: SyntaxNode; route: string }>();
  private readonly names = new Map<number, Map<string, SyntaxNode>>();

  recordIndexers(members: readonly SyntaxNode[]): void {
    for (const indexer of conditionalMembers(members, 'indexer_declaration'))
      this.conditionalIndexers.add(indexer.id);
  }

  record(name: SyntaxNode, declaration: SyntaxNode, scope = owner(declaration)) {
    if (!scope) return;
    let names = this.names.get(scope.id);
    if (!names) {
      names = new Map();
      this.names.set(scope.id, names);
    }
    names.set(canonicalName(name.text), declaration);
  }

  lookup = (name: SyntaxNode): SyntaxNode | undefined => {
    const key = canonicalName(name.text);
    for (let scope = owner(name); scope; scope = owner(scope)) {
      const declaration = this.names.get(scope.id)?.get(key);
      if (
        declaration?.type === 'foreach_statement' &&
        name.startIndex < (declaration.childForFieldName('body')?.startIndex ?? 0)
      )
        continue;
      if (declaration) return declaration;
    }
    return undefined;
  };

  captureUnavailableReceiver(
    captures: CaptureMatch[],
    call: SyntaxNode,
    receiver: SyntaxNode | undefined,
  ): void {
    if (receiver?.type !== 'identifier') return;
    const declaration = this.lookup(receiver);
    if (!declaration || declaration.startIndex <= receiver.startIndex) return;
    if (
      declaration.type === 'variable_declarator' &&
      declaration.parent?.parent?.type !== 'local_declaration_statement'
    )
      return;
    if (!LOCAL_DESIGNATIONS.has(declaration.type)) return;
    // The local owns this name throughout its declaration space, including uses Roslyn rejects before it is declared.
    captures.push(lexicalScope(call, [canonicalName(receiver.text)], receiver));
  }

  project(name: SyntaxNode, call: SyntaxNode, route: string): CaptureMatch {
    this.outputs.set(name.id, { call, route });
    return {
      '@call-result-assignment.call': syntheticCapture('@call-result-assignment.call', call, ''),
      '@call-result-assignment.lhs': syntheticCapture(
        '@call-result-assignment.lhs',
        name,
        canonicalName(name.text),
      ),
      '@call-result-assignment.scope': syntheticCapture('@call-result-assignment.scope', name, ''),
      '@call-result-assignment.element': syntheticCapture(
        '@call-result-assignment.element',
        name,
        route,
      ),
    };
  }

  copyOutput(name: SyntaxNode, value: SyntaxNode, extent: SyntaxNode): CaptureMatch[] {
    if (this.outputs.size === 0) return [];
    const source = this.lookup(value);
    if (!source) return [];
    const key = source.childForFieldName('name') ?? source;
    const output = this.outputs.get(key.id);
    if (
      !output ||
      output.call.endIndex > name.startIndex ||
      enclosingFunction(output.call)?.id !== enclosingFunction(name)?.id
    )
      return [];
    // The exact callee supplies both aliases. This name begins at its own declaration.
    const binding = designation(name, output.call, extent, null);
    return [
      { ...binding, '@type-binding.resume': syntheticCapture('@type-binding.resume', value, '') },
      this.project(name, output.call, output.route),
    ];
  }

  tupleValue(expression: SyntaxNode | null): SyntaxNode | null {
    if (expression?.type !== 'identifier') return expression;
    const declaration = this.lookup(expression);
    if (
      !declaration ||
      declaredType(declaration)?.type !== 'implicit_type' ||
      declaration.endIndex > expression.startIndex
    )
      return null;
    return contents(declaration.lastNamedChild);
  }

  private implicitArrayElement(array: SyntaxNode, depth: number): SyntaxNode | null {
    if (this.implicitArrayElements.has(array.id))
      return this.implicitArrayElements.get(array.id) ?? null;
    const values =
      array.lastNamedChild?.namedChildren.filter((child) => child.type !== 'comment') ?? [];
    const first = this.expressionType(values[0] ?? null, depth + 1);
    const element =
      first && values.every((value) => this.expressionType(value, depth + 1)?.text === first.text)
        ? first
        : null;
    this.implicitArrayElements.set(array.id, element);
    return element;
  }

  private isIntegralIndex(arg: SyntaxNode, depth: number): boolean {
    const value = contents(arg);
    if (!value) return false;
    if (value.type === 'integer_literal') return true;
    const type = this.expressionType(value, depth + 1);
    return !!type && INTEGRAL_TYPES.has(type.text);
  }

  foreachElement(sequence: SyntaxNode): SyntaxNode | null | undefined {
    const type = this.expressionType(sequence);
    if (type?.type === 'array_type') return type.childForFieldName('type');
    if (type?.type === 'implicit_array_creation_expression')
      return this.implicitArrayElement(type, 0);
    // A named sequence by itself does not establish its enumerator's Current type.
    // Leave generic collections to the existing type-argument and dictionary projections.
    if (type && !type.text.includes('<')) return null;
    const alias =
      sequence.type === 'identifier' ||
      sequence.type === 'member_access_expression' ||
      sequence.childForFieldName('function')?.type === 'identifier';
    return alias ? undefined : null;
  }

  private arrayElement(node: SyntaxNode, depth: number): SyntaxNode | null {
    const array = this.expressionType(node.childForFieldName('expression'), depth + 1);
    const indices = node.childForFieldName('subscript');
    if (!array || !indices) return null;
    const rank = array.type === 'array_type' ? array.childForFieldName('rank') : array;
    const args = children(indices, 'argument');
    if (
      !rank ||
      rank.children.filter((child) => child.type === ',').length + 1 !== args.length ||
      !args.every((arg) => this.isIntegralIndex(arg, depth))
    )
      return null;
    if (array.type === 'array_type') return array.childForFieldName('type');
    return array.type === 'implicit_array_creation_expression'
      ? this.implicitArrayElement(array, depth)
      : null;
  }

  private tupleMember(tuple: SyntaxNode | null, name: string): SyntaxNode | null {
    if (tuple?.type !== 'tuple_type') return null;
    let members = this.tupleMembers.get(tuple.id);
    if (!members) {
      members = new Map();
      for (const [i, element] of children(tuple, 'tuple_element').entries()) {
        const type = element.childForFieldName('type');
        if (!type) continue;
        members.set('Item' + (i + 1), type);
        const label = element.childForFieldName('name');
        if (label) members.set(canonicalName(label.text), type);
      }
      this.tupleMembers.set(tuple.id, members);
    }
    return members.get(name) ?? null;
  }

  expressionType(expression: SyntaxNode | null, depth = 0): SyntaxNode | null {
    const node = contents(expression);
    if (!node || depth > 16) return null;
    switch (node.type) {
      case 'identifier': {
        const declaration = this.lookup(node);
        const type = declaredType(declaration);
        if (
          type?.type !== 'implicit_type' ||
          !declaration ||
          declaration.endIndex > node.startIndex
        )
          return type;
        return this.expressionType(declaration.lastNamedChild, depth + 1);
      }
      case 'as_expression':
        return node.childForFieldName('right');
      case 'implicit_array_creation_expression':
        return node;
      case 'array_creation_expression':
      case 'cast_expression':
      case 'object_creation_expression':
        return node.childForFieldName('type');
      case 'conditional_expression': {
        const first = this.expressionType(node.childForFieldName('consequence'), depth + 1);
        const second = this.expressionType(node.childForFieldName('alternative'), depth + 1);
        return first && first.text === second?.text ? first : null;
      }
      case 'element_access_expression':
        return this.arrayElement(node, depth);
      case 'member_access_expression': {
        const tuple = this.expressionType(node.childForFieldName('expression'), depth + 1);
        return this.tupleMember(tuple, canonicalName(node.childForFieldName('name')?.text ?? ''));
      }
      default:
        return null;
    }
  }
}

function designation(
  name: SyntaxNode,
  declaration: SyntaxNode,
  extent: SyntaxNode,
  type: SyntaxNode | null,
): CaptureMatch {
  return {
    '@type-binding.annotation': syntheticCapture('@type-binding.annotation', declaration, ''),
    '@type-binding.name': nodeToCapture('@type-binding.name', name),
    '@type-binding.type': syntheticCapture('@type-binding.type', type ?? name, type?.text ?? ''),
    '@type-binding.extent': syntheticCapture('@type-binding.extent', extent, ''),
    ...(type
      ? {}
      : { '@type-binding.untyped': syntheticCapture('@type-binding.untyped', name, '') }),
  };
}

function constructedArgument(
  value: SyntaxNode | null,
  filePath: string,
): [string, string] | undefined {
  if (value?.type !== 'object_creation_expression') return undefined;
  const type = value.childForFieldName('type');
  const fn = enclosingFunction(value);
  if (!type || !fn) return undefined;
  return [
    type.text,
    makeScopeId({ filePath, kind: 'Function', range: syntheticCapture('', fn, '').range }),
  ];
}

function argumentKey(argument: SyntaxNode, index: number): string | number {
  const name = argument.childForFieldName('name');
  return name ? canonicalName(name.text) : index;
}

function outputRoute(arg: SyntaxNode, argumentsNode: SyntaxNode, filePath: string): string {
  const args = children(argumentsNode, 'argument');
  const position = args.findIndex((child) => child.id === arg.id);
  const output = argumentKey(arg, position);
  const inputIndex = 1 - position;
  const input = args.length === 2 ? args[inputIndex] : undefined;
  if (input) {
    const constructed = constructedArgument(contents(input), filePath);
    if (constructed)
      return JSON.stringify({ output, input: argumentKey(input, inputIndex), constructed });
  }
  return typeof output === 'number' ? 'out:' + output : 'named-out:' + output;
}

function outBinding(
  node: SyntaxNode,
  extent: SyntaxNode,
  facts: LocalDeclarations,
  filePath: string,
): CaptureMatch[] {
  const name = node.childForFieldName('name');
  const type = node.childForFieldName('type');
  const arg = node.parent;
  const args = arg?.parent;
  const call = args?.parent;
  if (
    !name ||
    name.text === '_' ||
    arg?.type !== 'argument' ||
    call?.type !== 'invocation_expression' ||
    !arg.children.some((c) => c.type === 'out') ||
    !args
  )
    return [];
  const explicit = type?.type === 'implicit_type' ? null : type;
  const binding = designation(name, call, extent, explicit);
  if (explicit) return [binding];
  return [binding, facts.project(name, call, outputRoute(arg, args, filePath))];
}

interface TupleSlot {
  node: SyntaxNode;
  positions: number[];
  value: SyntaxNode | null;
  type: SyntaxNode | null;
}

/** The names of `var (a, b)`, which a deconstruction assigns to. */
function deconstruction(target: SyntaxNode | null): SyntaxNode | undefined {
  if (target?.type !== 'declaration_expression') return undefined;
  return children(target, 'parenthesized_variable_designation')[0];
}

function* tupleSlots(
  pattern: SyntaxNode,
  rhs: SyntaxNode,
  facts: LocalDeclarations,
): Generator<TupleSlot> {
  const value = contents(rhs);
  const pending: TupleSlot[] = [
    {
      node: pattern,
      positions: [],
      value: facts.tupleValue(value),
      type: facts.expressionType(value),
    },
  ];
  for (let slot = pending.pop(); slot; slot = pending.pop()) {
    if (!TUPLES.has(slot.node.type)) {
      yield slot;
      continue;
    }
    if (slot.positions.length >= 64) continue;
    const parts = slot.node.namedChildren.filter((child) => child.type !== 'comment');
    const elements =
      slot.value?.type === 'tuple_expression' ? children(slot.value, 'argument') : [];
    const types = slot.type?.type === 'tuple_type' ? children(slot.type, 'tuple_element') : [];
    for (const [i, part] of parts.entries()) {
      const node = contents(part);
      const type = types[i]?.childForFieldName('type') ?? null;
      if (node)
        pending.push({
          node,
          positions: [...slot.positions, i],
          value: contents(elements[i] ?? null),
          type,
        });
    }
  }
}

function tupleBindings(
  pattern: SyntaxNode,
  rhs: SyntaxNode,
  extent: SyntaxNode,
  facts: LocalDeclarations,
): CaptureMatch[] {
  const result: CaptureMatch[] = [];
  for (const { node, positions, value, type: element } of tupleSlots(pattern, rhs, facts)) {
    const explicit = node.childForFieldName('type');
    const name = node.type === 'declaration_expression' ? node.childForFieldName('name') : node;
    if (name?.type !== 'identifier' || name.text === '_') continue;
    // A plain identifier in an assignment tuple is an existing variable.
    if (node.type === 'identifier' && node.parent?.type !== 'parenthesized_variable_designation')
      continue;
    const type =
      explicit && explicit.type !== 'implicit_type'
        ? explicit
        : (element ?? facts.expressionType(value));
    result.push(designation(name, rhs, extent, type));
    if (!type && rhs.type === 'invocation_expression')
      result.push(facts.project(name, rhs, 'tuple:' + positions.join('.')));
  }
  return result;
}

const INFERRED_INITIALIZERS = new Set([
  'as_expression',
  'cast_expression',
  'element_access_expression',
  'conditional_expression',
  'member_access_expression',
  'parenthesized_expression',
  'ref_expression',
]);

/** `var u = a?.B.GetUser()`: the query reads the callee of a plain call only. */
function conditionalCallAlias(name: SyntaxNode, initializer: SyntaxNode): CaptureMatch[] {
  const value = initializer.type === 'await_expression' ? initializer.lastNamedChild : initializer;
  if (!value || !isConditionalAccess(value)) return [];
  const callee = conditionalAccessResult(value).childForFieldName('function');
  const member =
    callee?.type === 'member_access_expression' ? callee.childForFieldName('name') : null;
  if (member?.type !== 'identifier') return [];
  return [
    {
      '@type-binding.alias': syntheticCapture('@type-binding.alias', initializer, ''),
      '@type-binding.name': nodeToCapture('@type-binding.name', name),
      '@type-binding.type': nodeToCapture('@type-binding.type', member),
    },
  ];
}

function inferredLocal(
  node: SyntaxNode,
  extent: SyntaxNode,
  facts: LocalDeclarations,
  filePath: string,
): CaptureMatch[] {
  const name = node.childForFieldName('name');
  const type = declaredType(node);
  const initializer = node.lastNamedChild;
  if (!name || !initializer) return [];
  const rhs = conditionalAccessResult(initializer);
  if (type?.type === 'nullable_type') return [designation(name, node, extent, type)];
  const base = type?.type === 'ref_type' ? type.childForFieldName('type') : type;
  if (base?.type !== 'implicit_type')
    return type?.type === 'ref_type' ? [designation(name, node, extent, base)] : [];
  if (rhs.type === 'identifier') return facts.copyOutput(name, rhs, extent);
  if (INFERRED_INITIALIZERS.has(rhs.type)) {
    const inferred = facts.expressionType(rhs);
    const concrete = inferred?.type === 'implicit_type' ? null : inferred;
    return [designation(name, node, extent, concrete)];
  }
  const alias = conditionalCallAlias(name, initializer);
  if (rhs.type !== 'invocation_expression') return alias;
  const args = rhs.childForFieldName('arguments');
  const actual = args && children(args, 'argument');
  const argument = actual?.length === 1 ? contents(actual[0] ?? null) : null;
  const constructed = constructedArgument(argument, filePath);
  if (!constructed) return alias;
  return [
    ...alias,
    designation(name, rhs, extent, null),
    facts.project(name, rhs, JSON.stringify(constructed)),
  ];
}

function headerBinding(
  node: SyntaxNode,
  extent: SyntaxNode,
  facts: LocalDeclarations,
): CaptureMatch[] {
  const name = node.childForFieldName('name');
  if (!name) return [];
  const declared = declaredType(node);
  const type =
    declared?.type === 'implicit_type' ? facts.expressionType(node.lastNamedChild) : declared;
  return [designation(name, node, extent, type)];
}

function bindingsFor(node: SyntaxNode, facts: LocalDeclarations, filePath: string): CaptureMatch[] {
  if (node.type === 'foreach_statement') return foreachBinding(node, facts);
  const extent = owner(node);
  if (!extent || extent.type === 'declaration_list') return [];
  if (node.type === 'catch_declaration') return headerBinding(node, extent, facts);
  if (node.type === 'declaration_expression') return outBinding(node, extent, facts, filePath);
  if (node.type === 'variable_declarator') {
    if (extent.type === 'for_statement') return headerBinding(node, extent, facts);
    return inferredLocal(node, extent, facts, filePath);
  }
  const left = node.childForFieldName('left');
  const right = node.childForFieldName('right');
  const pattern = left?.type === 'tuple_expression' ? left : deconstruction(left);
  if (pattern && right)
    return tupleBindings(pattern, conditionalAccessResult(right), extent, facts);
  return dynamicWriteBinding(node, facts.lookup, facts.qualifiedReceivers);
}

function foreachBinding(loop: SyntaxNode, facts: LocalDeclarations): CaptureMatch[] {
  const name = loop.childForFieldName('left');
  const sequence = loop.childForFieldName('right');
  if (name?.type !== 'identifier' || !sequence || declaredType(loop)?.type !== 'implicit_type')
    return [];
  const element = facts.foreachElement(sequence);
  if (element === undefined) return [];
  facts.projectedForeach.add(loop.id);
  if (!element) {
    const body = loop.childForFieldName('body');
    return body ? [lexicalScope(body, [canonicalName(name.text)], name)] : [];
  }
  return [designation(name, sequence, loop, element)];
}

type LambdaInputs = NonNullable<ReturnType<typeof beginExtensionFacts>['lambdaInputs']>;

/** A direct initializer supplies a target delegate. Its framework identity
 * is checked later, with aliases and other source files in scope. */
function implicitDelegate(fn: SyntaxNode, parameters: SyntaxNode | undefined): string | undefined {
  const parent = fn.parent;
  if (parent?.type !== 'variable_declarator' || fn.type !== 'lambda_expression') return;
  if (parameters?.namedChildren.some((p) => p.childForFieldName('type'))) return;
  const type = declaredType(parent);
  if (!type || type.type === 'implicit_type') return;
  return type.text;
}

function anonymousScope(
  fn: SyntaxNode,
  filePath: string,
  inputs: LambdaInputs,
): CaptureMatch | undefined {
  const parameters = fn.namedChildren.find((child) => child.type === 'parameter_list');
  const explicit = parameters?.namedChildren
    .filter((child) => child.type === 'parameter')
    .map((child) => child.childForFieldName('name'));
  const named = explicit ?? children(fn, 'implicit_parameter');
  // The grammar puts a params array's final name directly on the parameter list.
  const arrayName = parameters?.childForFieldName('name');
  if (arrayName) named.push(arrayName);
  const names = named.flatMap((name) => (name ? [canonicalName(name.text)] : []));
  const delegate = names.length && implicitDelegate(fn, parameters);
  if (delegate) {
    const range = syntheticCapture('', fn, '').range;
    const id = makeScopeId({ filePath, kind: 'Expression', range });
    inputs[id] = { delegate, parameters: [...names] };
  }
  if (fn.namedChildren.some((node) => node.type === 'modifier' && node.text === 'static'))
    names.push('this');
  if (!names.length) return undefined;
  return lexicalScope(fn, names);
}

export function synthesizeCsharpLocalDeclarations(root: SyntaxNode, filePath: string) {
  const declarations = new LocalDeclarations();
  const work: SyntaxNode[] = [];
  const scopes: CaptureMatch[] = [];
  const lambdaInputs: LambdaInputs = {};
  walkNamedTree(root, (node) => {
    if (node.type === 'foreach_statement') {
      const name = node.childForFieldName('left');
      if (name?.type === 'identifier') declarations.record(name, node, node);
    }
    if (ANONYMOUS_FUNCTIONS.has(node.type)) {
      const scope = anonymousScope(node, filePath, lambdaInputs);
      if (scope) scopes.push(scope);
    }
    if (node.type === 'implicit_parameter') declarations.record(node, node);
    if (NAMED_DECLARATIONS.has(node.type)) {
      const name = node.childForFieldName('name');
      if (name) declarations.record(name, node);
    }
    if (node.type === 'identifier' && node.parent?.type === 'parenthesized_variable_designation')
      declarations.record(node, node);
    if (node.type === 'declaration_list') declarations.recordIndexers(node.namedChildren);
    if (BINDING_NODES.has(node.type)) work.push(node);
  });
  const bindings = work.flatMap((node) => bindingsFor(node, declarations, filePath));
  return {
    bindings: [...scopes, ...bindings],
    declarations,
    lambdaInputs: Object.keys(lambdaInputs).length ? lambdaInputs : undefined,
  };
}
