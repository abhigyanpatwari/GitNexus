/**
 * `emitScopeCaptures` for C#.
 *
 * Drives the C# scope query against tree-sitter-c-sharp and groups raw
 * matches into `CaptureMatch[]` for the central extractor. It decomposes
 * using directives and adds receiver, arity and argument-type captures.
 * The provider collects extension declaration and call facts after each
 * file so they travel with its ParsedFile through workers and the parse cache.
 */

import {
  SupportedLanguages,
  type Capture,
  type CaptureMatch,
  type IndexOperand,
} from 'gitnexus-shared';
import { csharpMethodConfig } from '../../method-extractors/configs/csharp.js';
import { declarationParameterTypes } from '../../method-extractors/declaration-facts.js';
import type { ParameterInfo } from '../../method-types.js';
import { withoutTypeComments } from '../../utils/type-parameters.js';
import {
  nodeIfType,
  nodeToCapture,
  syntheticCapture,
  walkNamedTree,
} from '../../utils/ast-helpers.js';
import { synthesizeCsharpLocalDeclarations } from './local-declarations.js';
import { splitUsingDirective } from './import-decomposer.js';
import { numericIndexOperand } from './numeric-index.js';
import { recordPrimitiveIndexValue, recordStaticIndexMembers } from './static-index-values.js';
import { beginIndexerBases, recordIndexerBase } from './indexer-bases.js';
import {
  captureMemberType,
  constantIntegerValue,
  positionKey,
  type ArgumentValue,
} from './argument-evidence.js';
import { extractSimpleTypeName } from '../../type-extractors/shared.js';
import { renderCsharpHeritageType } from './heritage-type-shape.js';
import { canonicalName, isCsharpReservedTypeKeyword } from './identifiers.js';
import { expressionEvidence, integerArgumentConstant } from './expression-evidence.js';
import { expressionVariableType } from './member-scope-types.js';
import { isLiftedValueType } from './conversion-rank.js';
import { csharpNominalConstraint, csharpNullableConstraints } from './nullable-heritage.js';
import {
  beginExtensionFacts,
  localStorage,
  recordExtensionCall,
  recordExtensionDeclaration,
  type ExtensionArgument,
} from './extension-facts.js';
import { computeCsharpArityMetadata } from './arity-metadata.js';
import {
  CsharpConstructorArguments,
  hasUtf8LiteralArgument,
  inferArgType as literalArgumentType,
  namedTupleConstruction,
} from './constructor-arguments.js';
import { bindCsharpCastReceiver } from './cast-receivers.js';
import { synthesizeCsharpReceiverBinding } from './receiver-binding.js';
import { captureExplicitInvocation, type ExplicitInvocationFacts } from './explicit-invocations.js';
import { recoverNativeTypeParameters } from './generic-parameter-recovery.js';
import { getCsharpParser, getCsharpScopeQuery } from './query.js';
import { recordCacheHit, recordCacheMiss } from './cache-stats.js';
import { getTreeSitterBufferSize } from '../../constants.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { synthesizeCallableFlowCaptures } from '../../utils/callable-flow-captures.js';
import { indexBindingDigest } from '../../utils/receiver-chain-codec.js';
import { synthesizeReceiverChainCapture } from '../../utils/receiver-chain-captures.js';
import { conditionalBindingReceiver, writtenExpression } from '../../utils/conditional-access.js';
import { unwrapTransparentReceiver } from '../../utils/call-analysis.js';
import { collectModifierTexts } from '../../field-extractors/configs/helpers.js';

const RESTRICTED_ACCESS = new Set(['private', 'protected', 'internal']);

/** Declaration anchors that carry function-like arity metadata. */
const FUNCTION_DECL_TAGS = [
  '@declaration.method',
  '@declaration.constructor',
  '@declaration.function',
] as const;

function hasModifier(node: SyntaxNode, name: string): boolean {
  return node.namedChildren.some((child) => child.type === 'modifier' && child.text === name);
}

function publicGetter(node: SyntaxNode): boolean {
  const interfaceMember = node.parent?.parent?.type === 'interface_declaration';
  if (
    !hasModifier(node, 'public') &&
    (!interfaceMember ||
      node.namedChildren.some(
        (child) => child.type === 'modifier' && RESTRICTED_ACCESS.has(child.text),
      ))
  )
    return false;
  if (node.childForFieldName('value')) return true;
  return !!node
    .childForFieldName('accessors')
    ?.namedChildren.some(
      (accessor) =>
        accessor.children.some((child) => child.type === 'get') &&
        !accessor.namedChildren.some((child) => child.type === 'modifier'),
    );
}

/** Every indexer participates in ambiguity checks, including unreadable or multi-key overloads. */
function captureCsharpIndexer(
  group: Record<string, Capture>,
  node: SyntaxNode | undefined,
  conditional: ReadonlySet<number>,
): void {
  if (node?.type !== 'indexer_declaration') return;
  const parameters =
    node
      .childForFieldName('parameters')
      ?.namedChildren.filter((child) => child.type !== 'comment') ?? [];
  const keys = parameters.map((p) => p.childForFieldName('type')?.text ?? '');
  group['@declaration.parameter-types'] = syntheticCapture(
    '@declaration.parameter-types',
    node,
    JSON.stringify(keys),
  );
  // A conditional branch can hide an alternative declaration. Partial
  // owners are checked as a group once every file has been captured.
  if (conditional.has(node.id)) return;
  const type = node.childForFieldName('type');
  if (type && publicGetter(node))
    group['@declaration.field-type'] = nodeToCapture('@declaration.field-type', type);
}

function indexValueName(node: SyntaxNode | undefined, prefix: string): string | undefined {
  if (node?.type !== 'identifier') return;
  const marker = prefix + canonicalName(node.text);
  if (!indexBindingDigest(marker)) return marker;
}

function specialIndexType(operand: SyntaxNode): string | undefined {
  if (operand.type === 'lambda_expression' || operand.type === 'anonymous_method_expression')
    return '<lambda>';
  if (operand.type === 'range_expression') return '<range>';
  if (operand.type === 'prefix_unary_expression' && operand.firstChild?.text === '^')
    return '<from-end>';
  if (operand.type === 'member_access_expression') {
    const receiver = operand.childForFieldName('expression');
    const owner =
      receiver?.text === 'this' ? '<member>.<this>' : indexValueName(receiver, '<member>.');
    return owner && indexValueName(operand.childForFieldName('name'), owner + '.');
  }
  if (
    operand.type === 'invocation_expression' &&
    operand.childForFieldName('arguments')?.namedChildren.every((n) => n.isExtra)
  )
    return indexValueName(operand.childForFieldName('function'), '<call>.');
}

function csharpExpressionType(expr: SyntaxNode): string {
  switch (expr.type) {
    case 'integer_literal':
      return 'int';
    case 'real_literal':
      return 'double';
    case 'string_literal':
    case 'verbatim_string_literal':
    case 'interpolated_string_expression':
    case 'raw_string_literal':
      return 'string';
    case 'character_literal':
      return 'char';
    case 'boolean_literal':
      return 'bool';
    case 'null_literal':
      return 'null';
    default:
      return '';
  }
}

/** Both a[k] and a?[k] carry an argument node. */
function csharpIndexOperand(subscript: SyntaxNode): IndexOperand | undefined {
  const list = subscript.childForFieldName('subscript') ?? subscript;
  const args = list.namedChildren.filter((child) => child.type === 'argument');
  if (args.length !== 1) return undefined;
  // A named indexer argument also has a name child before its value: take the
  // last child that is not a comment (the target library has no findLast).
  const children = args[0].namedChildren;
  let operand: SyntaxNode | undefined;
  for (let i = children.length - 1; i >= 0 && !operand; i--) {
    if (children[i].type !== 'comment') operand = children[i];
  }
  while (operand?.type === 'parenthesized_expression') {
    operand = operand.namedChildren.find((child) => child.type !== 'comment');
  }
  if (operand?.type === 'identifier')
    return { kind: 'binding', value: canonicalName(operand.text) };
  if (!operand || operand.type === 'object_creation_expression') return undefined;
  const type =
    specialIndexType(operand) ?? numericIndexOperand(operand) ?? csharpExpressionType(operand);
  return type ? { kind: 'literal', value: type } : undefined;
}

function synthesizeCsharpReceiverChain(grouped: Record<string, Capture>, receiver?: SyntaxNode) {
  synthesizeReceiverChainCapture(grouped, receiver, undefined, csharpIndexOperand);
}

/** tree-sitter-c-sharp node types that the method extractor accepts. */
const FUNCTION_NODE_TYPES = [
  'method_declaration',
  'constructor_declaration',
  'destructor_declaration',
  'operator_declaration',
  'conversion_operator_declaration',
  'local_function_statement',
] as const;

const CSHARP_CALLABLE_CAPTURE_OPTIONS = {
  functionNodeTypes: new Set([
    ...FUNCTION_NODE_TYPES,
    'lambda_expression',
    'anonymous_method_expression',
  ]),
  callNodeTypes: new Set(['invocation_expression']),
  parameterListNodeTypes: new Set(['parameter_list', 'argument_list']),
  parameterNodeTypes: new Set(['parameter']),
  bindingNodeTypes: new Set(['variable_declarator']),
  assignmentNodeTypes: new Set(['assignment_expression']),
  identifierNodeTypes: new Set(['identifier', 'generic_name']),
  callableProtocolMethods: new Set(['Invoke']),
  // Only a delegate can be invoked where it is constructed: `new Func<int, int>(f)(6)`.
  returnsItsCallable: (node: SyntaxNode) => node.type === 'object_creation_expression',
  extractAssignment: (node: SyntaxNode) => {
    if (node.type !== 'variable_declarator') return undefined;
    const destination = node.childForFieldName('name');
    const source = node.lastNamedChild;
    if (destination === null || source === null || source.id === destination.id) return undefined;
    return { destination, source };
  },
} as const;

const simpleTypeConstraints = new Set(['class', 'struct', 'constructor_constraint']);
const constructionModifiers = new Set([
  'public',
  'private',
  'protected',
  'internal',
  'file',
  'static',
  'abstract',
]);
const constructionDeclarations = new Set([
  'class_declaration',
  'interface_declaration',
  'struct_declaration',
  'record_declaration',
  'enum_declaration',
  'constructor_declaration',
  'conversion_operator_declaration',
]);

function captureParameterNames(
  group: Record<string, Capture>,
  owner: SyntaxNode,
  names: readonly string[],
): void {
  const tag = '@declaration.parameter-names';
  group[tag] = syntheticCapture(tag, owner, JSON.stringify(names.map(canonicalName)));
}

function captureConstructorParameterTypes(
  group: Record<string, Capture>,
  owner: SyntaxNode,
  params: readonly ParameterInfo[],
): void {
  const variadic = params.some((p) => p.isVariadic);
  const count = '@declaration.parameter-count';
  const required = '@declaration.required-parameter-count';
  if (!variadic) group[count] = syntheticCapture(count, owner, String(params.length));
  group[required] = syntheticCapture(
    required,
    owner,
    String(params.filter((p) => !p.isOptional && !p.isVariadic).length),
  );
  if (params.length === 0) return;
  const types = params.map((p) => withoutTypeComments(p.rawType ?? p.type ?? '').trim());
  const tag = '@declaration.declared-parameter-types';
  group[tag] = syntheticCapture(tag, owner, JSON.stringify(types));
  captureParameterNames(
    group,
    owner,
    params.map((p) => p.name),
  );
  const coarse = declarationParameterTypes(params);
  const coarseTag = '@declaration.parameter-types';
  group[coarseTag] = syntheticCapture(
    coarseTag,
    owner,
    JSON.stringify(variadic ? [...coarse, 'params'] : coarse),
  );
}

function hasRequiredMember(owner: SyntaxNode): boolean {
  return (
    owner
      .childForFieldName('body')
      ?.namedChildren.some(
        (member) =>
          (member.type === 'field_declaration' || member.type === 'property_declaration') &&
          member.namedChildren.some(
            (child) => child.type === 'modifier' && child.text === 'required',
          ),
      ) === true
  );
}

function captureEnumMembers(grouped: Record<string, Capture>, owner: SyntaxNode): void {
  const baseList = owner.namedChildren.find((child) => child.type === 'base_list');
  const base = baseList?.namedChildren.find((child) => child.type === 'predefined_type');
  const underlying = baseList ? base?.text : 'int';
  if (!owner.hasError && underlying && /^(?:s?byte|u?(?:short|int|long))$/u.test(underlying)) {
    const tag = '@declaration.field-type';
    grouped[tag] = syntheticCapture(tag, base ?? owner, underlying);
  }
  const names = owner
    .childForFieldName('body')
    ?.namedChildren.filter((member) => member.type === 'enum_member_declaration')
    .map((member) => canonicalName(member.childForFieldName('name')?.text ?? ''));
  if (names) {
    const tag = '@declaration.enum-members';
    grouped[tag] = syntheticCapture(tag, owner, JSON.stringify(names));
  }
}

/** Keep the declaration facts needed at a construction site across worker/cache boundaries. */
function captureConstructionModifiers(
  grouped: Record<string, Capture>,
  owner?: SyntaxNode | null,
): void {
  if (!owner || !constructionDeclarations.has(owner.type)) return;
  const modifiers = owner.namedChildren
    .filter((child) => child.type === 'modifier' && constructionModifiers.has(child.text))
    .map((child) => child.text);
  if (hasRequiredMember(owner)) modifiers.push('required members');
  if (owner.type === 'enum_declaration') captureEnumMembers(grouped, owner);
  if (owner.type === 'conversion_operator_declaration') {
    const operation = owner.children.find(
      (child) => child.type === 'implicit' || child.type === 'explicit',
    );
    const target = owner.childForFieldName('type');
    if (operation && target) {
      modifiers.push(operation.type + ' conversion');
      const returns = '@declaration.return-type';
      grouped[returns] = syntheticCapture(returns, target, withoutTypeComments(target.text).trim());
      const source = csharpMethodConfig.extractParameters(owner);
      const types = '@declaration.declared-parameter-types';
      grouped[types] = syntheticCapture(
        types,
        owner,
        JSON.stringify(source.map((p) => withoutTypeComments(p.rawType ?? p.type ?? '').trim())),
      );
    }
  }
  if (
    owner.type === 'struct_declaration' &&
    owner.children.some((c) => c.type === 'ref' || (c.type === 'modifier' && c.text === 'ref'))
  )
    modifiers.push('ref');
  if (owner.type === 'record_declaration' && owner.children.some((c) => c.type === 'struct'))
    modifiers.push('struct');
  if (
    owner.namedChildren.some(
      (clause) =>
        clause.type === 'type_parameter_constraints_clause' &&
        clause.namedChildren.some(
          (constraint) =>
            constraint.type === 'type_parameter_constraint' &&
            !simpleTypeConstraints.has(constraint.firstChild?.type ?? '') &&
            !csharpNominalConstraint(constraint),
        ),
    )
  )
    modifiers.push('other generic constraints');
  if (modifiers.length) {
    const tag = '@declaration.value-namespace-restrictions';
    grouped[tag] = syntheticCapture(tag, owner, JSON.stringify(modifiers));
  }
}

function unreadableStaticProperty(owner: SyntaxNode): boolean {
  const accessors = owner.childForFieldName('accessors');
  if (!accessors) return false;
  const getter = accessors.namedChildren.find((c) => c.childForFieldName('name')?.text === 'get');
  return getter?.namedChildren.every((c) => c.type !== 'modifier') !== true;
}

function captureConstantValue(
  group: Record<string, Capture>,
  owner: SyntaxNode,
  argumentsOf: CsharpConstructorArguments,
): void {
  const value = argumentsOf.fieldConstant(owner);
  if (value === undefined) return;
  const tag = '@declaration.constant-value';
  group[tag] = syntheticCapture(tag, owner, value);
}

/** An imported static operand must name a readable declaration on its owner. */
function captureStaticArgumentSource(
  group: Record<string, Capture>,
  owner: SyntaxNode,
  argumentsOf: CsharpConstructorArguments,
): void {
  const variables = owner.type === 'variable_declarator' ? owner.parent : null;
  const outer = variables?.parent;
  const field = outer?.type === 'field_declaration';
  const method = owner.type === 'method_declaration';
  if (!field && !method && owner.type !== 'property_declaration') return;
  const declaration = field ? outer : owner;
  const modifiers = declaration.namedChildren
    .filter(
      (child) =>
        child.type === 'modifier' &&
        (constructionModifiers.has(child.text) || child.text === 'const'),
    )
    .map((child) => child.text);
  if (!method && !modifiers.includes('static') && !modifiers.includes('const')) return;
  if (modifiers.includes('const')) {
    modifiers.push('static');
    captureConstantValue(group, owner, argumentsOf);
  }
  if (owner.type === 'property_declaration' && unreadableStaticProperty(owner))
    modifiers.push('unreadable');
  const visibility = '@declaration.value-namespace-restrictions';
  group[visibility] = syntheticCapture(visibility, owner, JSON.stringify(modifiers));
  // A file-level return binding can only retain one method of a given name.
  // Keep the annotation on the declaration too, including instance methods.
  const typeOwner = variables ?? owner;
  const type = typeOwner.childForFieldName(method ? 'returns' : 'type');
  if (type) {
    const tag = method ? '@declaration.return-type' : '@declaration.field-type';
    group[tag] = syntheticCapture(tag, type, withoutTypeComments(type.text).trim());
  }
}

function shouldEmitReadMember(memberNode: SyntaxNode): boolean {
  const parent = memberNode.parent;
  if (parent === null) return true;

  switch (parent.type) {
    case 'invocation_expression':
      return parent.childForFieldName('function')?.id !== memberNode.id;
    case 'assignment_expression':
      return parent.childForFieldName('left')?.id !== memberNode.id;
    default:
      return true;
  }
}

function captureGetterRestriction(captures: Record<string, Capture>, property?: SyntaxNode): void {
  const accessors = property?.childForFieldName('accessors');
  if (!accessors) return;
  const getter = accessors.namedChildren.find(
    (node) => node.childForFieldName('name')?.type === 'get',
  );
  if (!getter) {
    captures['@declaration.restricted-visibility'] = syntheticCapture(
      '@declaration.restricted-visibility',
      accessors,
      'no getter',
    );
    return;
  }
  const modifiers = collectModifierTexts(getter);
  if (modifiers.has('private') || (modifiers.has('internal') && !modifiers.has('protected')))
    captures['@declaration.restricted-visibility'] = syntheticCapture(
      '@declaration.restricted-visibility',
      getter,
      [...modifiers].join(' ') + ' get',
    );
}

/** A receiver after a `?` keeps the text it is written with: `a?.B()`, not `.B()`. */
function receiverCapture(node: SyntaxNode): Capture {
  const tag = '@reference.receiver';
  const capture = nodeToCapture(tag, node);
  const { start, text } = writtenExpression(node);
  if (start === node) return capture;
  const { startLine, startCol } = syntheticCapture(tag, start, '').range;
  return { ...capture, range: { ...capture.range, startLine, startCol }, text };
}

function groupCsharpCaptures(
  captures: readonly { name: string; node: SyntaxNode }[],
  declarations: ReturnType<typeof synthesizeCsharpLocalDeclarations>['declarations'],
) {
  const grouped: Record<string, Capture> = {};
  const nodeMap: Record<string, SyntaxNode> = {};
  for (const { name, node } of captures) {
    const tag = '@' + name;
    if (tag === '@type-binding.alias' && declarations.projectedForeach.has(node.id))
      return undefined;
    grouped[tag] = nodeToCapture(tag, node);
    nodeMap[tag] = node;
  }
  const callee = nodeMap['@reference.call.member']?.childForFieldName('function');
  const receiver = nodeMap['@reference.receiver'] ?? (callee && conditionalBindingReceiver(callee));
  if (receiver) {
    // `(c).M()` and `c!.M()` are read from `c`: the wrapper's text names no binding.
    const source =
      declarations.qualifiedReceivers.get(receiver.id) ?? unwrapTransparentReceiver(receiver);
    grouped['@reference.receiver'] = receiverCapture(source);
    nodeMap['@reference.receiver'] = source;
  }
  captureGetterRestriction(grouped, nodeMap['@declaration.property']);
  return captures.length ? { grouped, nodeMap } : undefined;
}

function appendCsharpDeclarationFacts(
  grouped: Record<string, Capture>,
  nodeMap: Record<string, SyntaxNode>,
  extensionFacts: ReturnType<typeof beginExtensionFacts>,
  indexerBases: ReturnType<typeof beginIndexerBases>,
  conditionalIndexers: ReadonlySet<number>,
): void {
  recordExtensionDeclaration(extensionFacts, nodeMap);
  const member = nodeMap['@declaration.method'] ?? nodeMap['@declaration.property'];
  const memberName = grouped['@declaration.name'];
  if (member && memberName) captureMemberType(extensionFacts.members, memberName.range, member);
  recordIndexerBase(indexerBases, nodeMap);
  recordStaticIndexMembers(indexerBases, nodeMap['@declaration.class']);
  const primitiveOwner = nodeMap['@declaration.variable'] ?? nodeMap['@declaration.property'];
  if (
    primitiveOwner &&
    (primitiveOwner.type === 'local_declaration_statement' ||
      primitiveOwner.type === 'field_declaration' ||
      primitiveOwner.type === 'property_declaration')
  )
    recordPrimitiveIndexValue(indexerBases, primitiveOwner, nodeMap['@declaration.name']);
  captureCsharpIndexer(grouped, nodeMap['@declaration.property'], conditionalIndexers);
}

export function emitCsharpScopeCaptures(
  sourceText: string,
  filePath: string,
  cachedTree?: unknown,
): readonly CaptureMatch[] {
  // Reuse a pre-parsed Tree when the caller passes one via `cachedTree`; a
  // miss re-parses. (The cache is currently always empty — its only producer,
  // the sequential parser, was removed — so this re-parses in practice.) The
  // cachedTree parameter is typed `unknown` at the LanguageProvider contract
  // layer; cast here at the use site.
  let tree = cachedTree as ReturnType<ReturnType<typeof getCsharpParser>['parse']> | undefined;
  if (tree === undefined) {
    tree = parseSourceSafe(getCsharpParser(), sourceText, undefined, {
      bufferSize: getTreeSitterBufferSize(sourceText),
    });
    recordCacheMiss();
  } else {
    recordCacheHit();
  }

  tree = recoverNativeTypeParameters(tree, sourceText);
  const extensionFacts = beginExtensionFacts(filePath);
  const indexerBases = beginIndexerBases(filePath);
  const localDeclarations = synthesizeCsharpLocalDeclarations(tree.rootNode, filePath);
  if (localDeclarations.lambdaInputs) extensionFacts.lambdaInputs = localDeclarations.lambdaInputs;
  const rawMatches = getCsharpScopeQuery().matches(tree.rootNode);
  const out: CaptureMatch[] = [];
  const constructorArguments = new CsharpConstructorArguments(
    CSHARP_CALLABLE_CAPTURE_OPTIONS.functionNodeTypes,
  );

  for (const m of rawMatches) {
    // Group captures by their tag name. Tree-sitter strips the leading
    // `@`; we put it back so the central extractor's prefix lookups
    // (`@scope.`, `@declaration.`, …) work.
    // Parallel tag -> captured SyntaxNode map: the query hands us each matched
    // node as c.node, so anchors resolve via a type-guarded lookup (nodeIfType)
    // instead of re-deriving them with findNodeAtRange(tree.rootNode, ...) per
    // match — the O(matches x rootChildren) root-walk fixed for go #1915 /
    // python #1918, mirrored here.
    const match = groupCsharpCaptures(m.captures, localDeclarations.declarations);
    if (!match) continue;
    const { grouped, nodeMap } = match;
    appendCsharpDeclarationFacts(
      grouped,
      nodeMap,
      extensionFacts,
      indexerBases,
      localDeclarations.declarations.conditionalIndexers,
    );
    extendFileNamespace(grouped, nodeMap, tree.rootNode);
    const callTag = (
      ['@reference.call.free', '@reference.call.member', '@reference.call.constructor'] as const
    ).find((t) => grouped[t] !== undefined);
    if (callTag !== undefined && grouped['@reference.arity'] === undefined) {
      const callNode = nodeIfType(
        nodeMap[callTag],
        'invocation_expression',
        'object_creation_expression',
      );
      if (callNode !== null) {
        localDeclarations.declarations.captureUnavailableReceiver(
          out,
          callNode,
          nodeMap['@reference.receiver'],
        );
      }
    }
    appendCsharpMatch(out, grouped, nodeMap, extensionFacts, constructorArguments, filePath);
  }

  out.push(
    ...localDeclarations.bindings,
    ...synthesizeGenericTypeArgumentReferences(tree.rootNode, extensionFacts),
    ...synthesizeCsharpInheritanceReferences(tree.rootNode),
    ...synthesizeCsharpConstructorInitializerReferences(tree.rootNode, constructorArguments),
    ...synthesizeCallableFlowCaptures(tree.rootNode, CSHARP_CALLABLE_CAPTURE_OPTIONS),
  );

  return out;
}

function captureProjectedReturn(
  captures: Record<string, Capture>,
  fn: SyntaxNode,
  parameters: readonly string[] | undefined,
): void {
  const type = fn.childForFieldName('returns') ?? fn.childForFieldName('type');
  if (!type) return;
  // A selected output needs a callable fact even when its own return type is void.
  const output = parameters?.some((parameter) => parameter.startsWith('out '));
  // A single constructed argument can instantiate an identity method or select a concrete-return overload.
  const unary = parameters?.length === 1 && type.type !== 'predefined_type';
  if (output || type.type === 'tuple_type' || unary)
    captures['@declaration.return-type'] = nodeToCapture('@declaration.return-type', type);
}

type CaptureGroup = Record<string, Capture>;
type CaptureNodes = Record<string, SyntaxNode>;

// A file-scoped namespace node ends at its last declaration. Its scope reaches the
// end of the file, as the comments and directives that follow still belong to it.
function extendFileNamespace(group: CaptureGroup, nodes: CaptureNodes, root: SyntaxNode): void {
  const namespace = group['@scope.namespace'];
  if (!namespace || nodes['@scope.namespace']?.type !== 'file_scoped_namespace_declaration') return;
  group['@scope.namespace'] = {
    ...namespace,
    range: {
      ...namespace.range,
      endLine: root.endPosition.row + 1,
      endCol: root.endPosition.column,
    },
  };
}

function appendWithReceiver(out: CaptureMatch[], group: CaptureGroup, nodes: CaptureNodes): void {
  const receiver = nodes['@reference.receiver'];
  const binding = bindCsharpCastReceiver(
    group,
    receiver,
    nodes['@reference.call.member'] ??
      nodes['@reference.read.member'] ??
      nodes['@reference.write.member'],
    csharpIndexOperand,
  );
  if (binding) out.push(binding);
  synthesizeCsharpReceiverChain(group, receiver);
  out.push(group);
}

// The source list names the parameters. A separate clause supplies each
// constraint. Keep only a single, simple nominal bound per parameter.
function captureScopeBounds(group: CaptureGroup, owner: SyntaxNode | undefined): void {
  if (!owner) return;
  const list = owner.namedChildren.find((node) => node.type === 'type_parameter_list');
  if (!list) return;
  const bounds = new Map<string, string>();
  for (const child of owner.namedChildren) {
    if (child.type !== 'type_parameter_constraints_clause' || child.hasError) continue;
    const parts = child.namedChildren.filter((node) => node.type !== 'comment');
    const bound = parts[1]?.childForFieldName('type');
    if (parts.length === 2 && parts[0].type === 'identifier' && bound?.type === 'identifier')
      bounds.set(canonicalName(parts[0].text), bound.text);
  }
  if (!bounds.size) return;
  const parameters = list.namedChildren.filter((node) => node.type === 'type_parameter');
  const entries = parameters.map((node) => {
    const name = canonicalName(node.childForFieldName('name')?.text ?? node.text);
    const bound = bounds.get(name);
    return bound ? `${name}: ${bound}` : name;
  });
  group['@scope.type-parameters'] = syntheticCapture(
    '@scope.type-parameters',
    list,
    `<${entries.join(', ')}>`,
  );
}

function appendCsharpMatch(
  out: CaptureMatch[],
  group: CaptureGroup,
  nodes: CaptureNodes,
  facts: ReturnType<typeof beginExtensionFacts>,
  constructors: CsharpConstructorArguments,
  filePath: string,
): void {
  if (group['@import.statement']) {
    const statement = nodeIfType(nodes['@import.statement'], 'using_directive');
    const decomposed = statement && splitUsingDirective(statement);
    if (decomposed) out.push(decomposed);
    else appendWithReceiver(out, group, nodes);
    return;
  }
  if (group['@reference.read.member']) {
    const member = nodeIfType(nodes['@reference.read.member'], 'member_access_expression');
    if (!member || !shouldEmitReadMember(member)) return;
  }
  captureScopeBounds(group, nodes['@scope.function'] ?? nodes['@scope.class']);
  if (group['@scope.function']) {
    appendWithReceiver(out, group, nodes);
    const fn = nodeIfType(nodes['@scope.function'], ...FUNCTION_NODE_TYPES);
    if (fn) out.push(...synthesizeCsharpReceiverBinding(fn));
    return;
  }
  captureDeclarationMetadata(group, nodes, constructors);
  captureQualifiedConstructor(group, nodes);
  captureCallArguments(group, nodes, facts, constructors);
  appendWithReceiver(out, group, nodes);
  const declaration =
    nodes['@declaration.class'] ?? nodes['@declaration.record'] ?? nodes['@declaration.struct'];
  if (!declaration) return;
  const owner = nodeIfType(
    declaration,
    'class_declaration',
    'record_declaration',
    'struct_declaration',
  );
  const primary = owner && synthesizePrimaryConstructor(owner, filePath);
  if (primary) out.push(primary);
}

function captureDeclarationMetadata(
  group: CaptureGroup,
  nodes: CaptureNodes,
  constructors: CsharpConstructorArguments,
): void {
  const declaration = nodes['@declaration.name']?.parent;
  captureConstructionModifiers(group, declaration);
  if (declaration) captureStaticArgumentSource(group, declaration, constructors);
  const constructor = nodes['@declaration.constructor'];
  if (constructor)
    captureConstructorParameterTypes(
      group,
      constructor,
      csharpMethodConfig.extractParameters?.(constructor) ?? [],
    );
  const formals = nodes['@declaration.type-parameters'];
  if (formals?.parent && !group['@declaration.method']) {
    const constraints = csharpNullableConstraints(
      formals.parent,
      constructionDeclarations.has(formals.parent.type),
    );
    if (constraints)
      group['@declaration.template-constraints'] = syntheticCapture(
        '@declaration.template-constraints',
        formals,
        JSON.stringify(constraints),
      );
  }
  const tag = FUNCTION_DECL_TAGS.find((t) => group[t] !== undefined);
  const fn = tag && nodeIfType(nodes[tag], ...FUNCTION_NODE_TYPES);
  if (!fn || constructor) return;
  const arity = computeCsharpArityMetadata(fn);
  captureProjectedReturn(group, fn, arity.parameterTypes);
  if (arity.parameterCount !== undefined)
    group['@declaration.parameter-count'] = syntheticCapture(
      '@declaration.parameter-count',
      fn,
      String(arity.parameterCount),
    );
  if (arity.requiredParameterCount !== undefined)
    group['@declaration.required-parameter-count'] = syntheticCapture(
      '@declaration.required-parameter-count',
      fn,
      String(arity.requiredParameterCount),
    );
  if (arity.parameterNames) captureParameterNames(group, fn, arity.parameterNames);
  if (arity.declaredParameterTypes)
    group['@declaration.declared-parameter-types'] = syntheticCapture(
      '@declaration.declared-parameter-types',
      fn,
      JSON.stringify(arity.declaredParameterTypes),
    );
  if (arity.parameterTypes !== undefined)
    group['@declaration.parameter-types'] = syntheticCapture(
      '@declaration.parameter-types',
      fn,
      JSON.stringify(arity.parameterTypes),
    );
}

// Qualified constructor patterns capture the written type but omit the bare
// name that the shared lookup needs, including for a generic or global:: tail.
function captureQualifiedConstructor(group: CaptureGroup, nodes: CaptureNodes): void {
  const qualified = nodes['@reference.call.constructor.qualified'];
  if (!qualified || group['@reference.name']) return;
  const name = terminalTypeNameNode(qualified);
  if (!name) return;
  group['@reference.name'] = nodeToCapture('@reference.name', name);
  const spelling = qualified.text.trim();
  if (spelling && spelling !== name.text)
    group['@reference.qualified-name'] = syntheticCapture(
      '@reference.qualified-name',
      qualified,
      spelling,
    );
}

function captureArgumentEvidence(
  match: CaptureGroup,
  node: SyntaxNode,
  args: readonly SyntaxNode[],
  constructors: CsharpConstructorArguments,
): void {
  const values = args.map((arg) => constructors.argument(arg));
  const types = values.map((value) => value.type);
  match['@reference.arity'] = syntheticCapture('@reference.arity', node, String(args.length));
  match['@reference.parameter-types'] = syntheticCapture(
    '@reference.parameter-types',
    node,
    JSON.stringify(types),
  );
  const details = values.map((value) => value.details);
  if (details.some((item) => Object.keys(item).length > 0)) {
    const tag = '@reference.argument-details';
    match[tag] = syntheticCapture(tag, node, JSON.stringify(details));
  }
}

/** A base initializer uses the type written on the declaration, including any
 * qualifier or type arguments. Only the first base-list entry can be a class. */
function firstBaseType(baseList?: SyntaxNode | null): SyntaxNode | null {
  const base = baseList?.namedChildren.find((child) => child.type !== 'comment');
  return base?.type === 'primary_constructor_base_type'
    ? base.childForFieldName('type')
    : (base ?? null);
}

function initializerReference(
  node: SyntaxNode,
  target: SyntaxNode | null,
  form: 'base' | 'self',
  argList: SyntaxNode,
  constructors: CsharpConstructorArguments,
  baseKeyword?: SyntaxNode,
): CaptureMatch | undefined {
  // Anchor the call at the initializer keyword. Constructor lookup reads the
  // declared type from @reference.qualified-name in the class declaration scope.
  const name = baseKeyword ?? (target && terminalTypeNameNode(target));
  if (!target || !name || isCsharpReservedTypeKeyword(name.text)) return undefined;
  const match: Record<string, Capture> = {
    '@reference.call.constructor': nodeToCapture('@reference.call.constructor', node),
    '@reference.name': nodeToCapture('@reference.name', name),
    '@reference.constructor-initializer': syntheticCapture(
      '@reference.constructor-initializer',
      node,
      form,
    ),
  };
  if (target.id !== name.id)
    match['@reference.qualified-name'] = nodeToCapture('@reference.qualified-name', target);
  captureArgumentEvidence(
    match,
    node,
    argList.namedChildren.filter((child) => child.type === 'argument'),
    constructors,
  );
  return match;
}

function explicitInitializer(
  node: SyntaxNode,
  constructors: CsharpConstructorArguments,
): CaptureMatch | undefined {
  const type = findEnclosingTypeDeclaration(node);
  const argList = findNamedChild(node, 'argument_list');
  const keyword = node.children.find((child) => child.type === 'this' || child.type === 'base');
  if (!type || !argList || !keyword) return undefined;
  const self = keyword.type === 'this';
  if (self)
    return initializerReference(
      node,
      type.childForFieldName('name'),
      'self',
      argList,
      constructors,
    );
  // The first entry is a lookup hint only. It can be an interface, with
  // the class base implicit or declared on another part of the type.
  const written = firstBaseType(findNamedChild(type, 'base_list'));
  return initializerReference(node, written ?? keyword, 'base', argList, constructors, keyword);
}

function primaryBaseInitializer(
  baseList: SyntaxNode,
  constructors: CsharpConstructorArguments,
): CaptureMatch[] {
  const primary = baseList.parent && findNamedChild(baseList.parent, 'parameter_list');
  if (!primary) return [];
  // The grammar puts the arguments directly on a class base list and inside
  // a primary_constructor_base_type on a record base list.
  const entry = findNamedChild(baseList, 'primary_constructor_base_type') ?? baseList;
  const args = findNamedChild(entry, 'argument_list');
  if (!args) return [];
  const reference = initializerReference(args, firstBaseType(baseList), 'base', args, constructors);
  if (!reference) return [];
  // A primary constructor executes the base arguments. Its callable scope
  // starts at its parameter declaration and ends before the type body.
  const scope = nodeToCapture('@scope.function', primary);
  return [
    {
      '@scope.function': {
        ...scope,
        range: {
          ...scope.range,
          endLine: args.endPosition.row + 1,
          endCol: args.endPosition.column,
        },
      },
    },
    reference,
  ];
}

function synthesizeCsharpConstructorInitializerReferences(
  root: SyntaxNode,
  constructors: CsharpConstructorArguments,
): CaptureMatch[] {
  const out: CaptureMatch[] = [];
  walkNamedTree(root, (node) => {
    if (node.type === 'base_list') out.push(...primaryBaseInitializer(node, constructors));
    if (node.type !== 'constructor_initializer') return;
    const match = explicitInitializer(node, constructors);
    if (match) out.push(match);
  });
  return out;
}

function findEnclosingTypeDeclaration(node: SyntaxNode): SyntaxNode | null {
  let cur: SyntaxNode | null = node.parent;
  while (cur !== null) {
    if (
      cur.type === 'class_declaration' ||
      cur.type === 'struct_declaration' ||
      cur.type === 'record_declaration'
    ) {
      return cur;
    }
    cur = cur.parent;
  }
  return null;
}

/**
 * Synthesize `@reference.inherits` captures from C# base lists so the
 * registry-primary scope-resolution path emits EXTENDS / IMPLEMENTS edges
 * (mirrors C++ `emitCppInheritanceCaptures`). Without this, C# inheritance
 * edges came only from the legacy heritage-capture leg (removed in #942),
 * which is dropped for registry-primary languages in the worker pipeline
 * (issue #1951).
 *
 * Scope covers every `base_list`-bearing declaration the legacy heritage
 * leg matched: `class_declaration`, `interface_declaration`,
 * `record_declaration`, and `struct_declaration`. Records and structs were
 * dropped before (#1951): a `record R(...) : Base(args), IFoo` or
 * `struct S : IFoo, ns.IBar` produced no registry-primary inheritance edge
 * even though the legacy heritage query covered them. The
 * EXTENDS-vs-IMPLEMENTS split is decided downstream from the resolved target's
 * symbol kind (`preEmitInheritanceEdges`), so all bases are emitted with the
 * same `inherits` kind here; the base lookup name is normalized to its bare
 * simple identifier (`IRepository<T>` → `IRepository`, `A.B.IFace` → `IFace`,
 * `Base(args)` primary-ctor base → `Base`, `MyAlias::Foo` → `Foo`) to match
 * the V1 simple-name `findClassBindingInScope` contract — exactly the bare
 * text `normalizeSupertypeName` (supertype-alternation.ts) reduces each shape
 * to on the legacy leg.
 */
function synthesizeCsharpInheritanceReferences(root: SyntaxNode): CaptureMatch[] {
  const out: CaptureMatch[] = [];
  walkNamedTree(root, (node) => {
    if (
      node.type !== 'class_declaration' &&
      node.type !== 'interface_declaration' &&
      node.type !== 'record_declaration' &&
      node.type !== 'struct_declaration'
    ) {
      return;
    }
    const baseList = findNamedChild(node, 'base_list');
    if (baseList === null) return;
    for (const base of baseList.namedChildren) {
      if (base === null) continue;
      const nameNode = terminalTypeNameNode(base);
      if (nameNode === null) continue;
      if (isCsharpReservedTypeKeyword(nameNode.text)) continue;
      const match: Record<string, Capture> = {
        '@reference.inherits': nodeToCapture('@reference.inherits', base),
        '@reference.name': nodeToCapture('@reference.name', nameNode),
      };
      // Base initializers and interface conversions need the exact construction
      // and qualifier as written in this declaration's scope.
      const written =
        base.type === 'primary_constructor_base_type' ? base.childForFieldName('type') : base;
      if (written !== null && written.id !== nameNode.id)
        match['@reference.qualified-name'] = nodeToCapture('@reference.qualified-name', written);
      out.push(match);
    }
  });
  return out;
}

function synthesizeGenericTypeArgumentReferences(
  root: SyntaxNode,
  facts: ExplicitInvocationFacts,
): CaptureMatch[] {
  const out: CaptureMatch[] = [];
  // Treat all generic type arguments as static type references, including
  // declaration signatures and call-site generic instantiations.
  walkNamedTree(root, (node) => {
    if (node.type !== 'generic_name') return;
    captureExplicitInvocation(node, facts);
    const args = findNamedChild(node, 'type_argument_list');
    if (args === null) return;

    for (const arg of args.namedChildren) {
      if (arg === null) continue;
      const nameNode = terminalTypeNameNode(arg);
      if (nameNode === null) continue;
      if (isCsharpReservedTypeKeyword(nameNode.text)) continue;
      out.push({
        '@reference.type': nodeToCapture('@reference.type', nameNode),
        '@reference.name': nodeToCapture('@reference.name', nameNode),
      });
    }
  });
  return out;
}

function terminalTypeNameNode(node: SyntaxNode): SyntaxNode | null {
  switch (node.type) {
    case 'identifier':
      return node;
    case 'nullable_type':
      return node.firstNamedChild === null ? null : terminalTypeNameNode(node.firstNamedChild);
    case 'qualified_name': {
      // `A.B.Base` -> tail identifier `Base`; `A.B.Base<T>` -> the tail is a
      // `generic_name`, so recurse to drop the type arguments and reach the
      // bare base identifier (#1951).
      const tail = node.lastNamedChild;
      return tail === null ? null : terminalTypeNameNode(tail);
    }
    case 'alias_qualified_name': {
      // `MyAlias::Foo` / `global::IDisposable` -> the `name` field is the bare
      // identifier (the `alias` is the qualifier). Mirrors
      // normalizeSupertypeName's `name`-field reduction for this shape (#1951).
      const name = node.childForFieldName('name');
      return name === null ? null : terminalTypeNameNode(name);
    }
    case 'primary_constructor_base_type': {
      // record base with a constructor call: `Base(args)` / `pkg.Base(id)` /
      // `Box<int>(id)`. The `type` field holds the supertype (identifier /
      // qualified_name / generic_name); the trailing argument_list is dropped.
      // Mirrors normalizeSupertypeName's `type`-field reduction (#1951).
      const type = node.childForFieldName('type');
      return type === null ? null : terminalTypeNameNode(type);
    }
    case 'generic_name':
      // generic_name has no `name` field (verified by real parse, #1920); the
      // base identifier is the first named child.
      return node.firstNamedChild;
    default:
      return null;
  }
}

function findNamedChild(node: SyntaxNode, type: string): SyntaxNode | null {
  for (const child of node.namedChildren) {
    if (child !== null && child.type === type) return child;
  }
  return null;
}

/** C# 12 primary constructor: `class X(a, b) { }` / `record X(a, b)`.
 *  The parameters are a bare `parameter_list` named child of the type
 *  declaration (no `constructor_declaration` node). Emit a synthetic
 *  @declaration.constructor match so the extractor creates a
 *  Constructor def in memberByOwner — free-call-fallback's
 *  `pickConstructorOrClass` then targets it for `new X(...)` calls. */
function synthesizePrimaryConstructor(typeNode: SyntaxNode, filePath: string): CaptureMatch | null {
  const paramList = findNamedChild(typeNode, 'parameter_list');
  if (paramList === null) return null;

  const nameNode = typeNode.childForFieldName('name');
  if (nameNode === null) return null;

  const primary = csharpMethodConfig.extractPrimaryConstructor?.(typeNode, {
    filePath,
    language: SupportedLanguages.CSharp,
  });
  if (!primary) return null;
  const params = primary.parameters;

  const m: Record<string, Capture> = {
    '@declaration.constructor': nodeToCapture('@declaration.constructor', paramList),
    '@declaration.name': syntheticCapture('@declaration.name', nameNode, nameNode.text),
  };
  captureConstructorParameterTypes(m, paramList, params);
  const visibility = '@declaration.value-namespace-restrictions';
  // The abstract modifier may be on a different declaration of this type.
  const defer =
    primary.visibility === 'public' &&
    typeNode.type !== 'struct_declaration' &&
    csharpMethodConfig.isPartial?.(typeNode);
  const access = defer ? 'partial-primary' : primary.visibility;
  m[visibility] = syntheticCapture(visibility, paramList, JSON.stringify([access]));
  return m;
}

function captureNewExpression(
  group: CaptureGroup,
  node: SyntaxNode,
  args: readonly SyntaxNode[],
  constructors: CsharpConstructorArguments,
): void {
  const recovered = namedTupleConstruction(node);
  if (recovered) {
    const tag = '@reference.call.constructor';
    group[tag] = nodeToCapture(tag, recovered.whole);
    group['@reference.qualified-name'] = syntheticCapture(
      '@reference.qualified-name',
      node,
      recovered.type,
    );
  }
  captureArgumentEvidence(group, node, recovered?.args ?? args, constructors);
}

function captureCallArguments(
  grouped: Record<string, Capture>,
  nodes: Record<string, SyntaxNode>,
  facts: ReturnType<typeof beginExtensionFacts>,
  constructors: CsharpConstructorArguments,
): void {
  if (grouped['@reference.arity']) return;
  const tag = [
    '@reference.call.member',
    '@reference.call.free',
    '@reference.call.constructor',
  ].find((kind) => nodes[kind] !== undefined);
  if (!tag) return;
  const call = nodes[tag];
  if (!['invocation_expression', 'object_creation_expression'].includes(call.type)) return;
  const args =
    call.childForFieldName('arguments')?.namedChildren.filter((c) => c.type === 'argument') ?? [];
  if (tag === '@reference.call.constructor') {
    captureNewExpression(grouped, call, args, constructors);
    return;
  }
  const values = args.map(argumentExpression);
  const types = callArgumentTypes(args, values, grouped[tag].range, facts);
  grouped['@reference.arity'] = syntheticCapture('@reference.arity', call, String(args.length));
  const positional = args.every((arg) => !arg.childForFieldName('name'));
  // A simple name cannot distinguish e.g. in N.Item<int> from in M.Item<int>.
  const typedReference = args.some(
    (arg) =>
      arg.children.some((child) => ARGUMENT_MODES.has(child.type)) &&
      /[<.:]/u.test(constructors.argument(arg).type),
  );
  if (typedReference || args.some(hasUtf8LiteralArgument)) {
    captureArgumentEvidence(grouped, call, args, constructors);
  } else if (positional) {
    grouped['@reference.parameter-types'] = syntheticCapture(
      '@reference.parameter-types',
      call,
      JSON.stringify(types),
    );
  }
  if (nodes['@reference.name']) {
    recordExtensionCall(
      facts,
      nodes['@reference.name'],
      args,
      types,
      values,
      (expr) => {
        const value = inferExpressionType(expr);
        return typeof value === 'string' ? value : '';
      },
      localReferenceArgument,
    );
  }
  if (positional) captureNumericLiteralShapes(grouped, call, values, types);
}

function callArgumentTypes(
  args: readonly SyntaxNode[],
  expressions: readonly (SyntaxNode | undefined)[],
  range: Capture['range'],
  facts: ReturnType<typeof beginExtensionFacts>,
): string[] {
  const values = args.map((arg, index) => inferArgType(arg, 0, expressions[index]));
  const types = values.map((value) => (typeof value === 'string' ? value : ''));
  if (values.some((value) => typeof value !== 'string')) {
    const key = positionKey(range);
    facts.members.calls[key] = values.map((value) => (typeof value === 'string' ? null : value));
  }
  return types;
}

// A newly typed literal and a construction such as new float() can have the
// same static type but different pre-existing overload evidence.
function captureNumericLiteralShapes(
  grouped: Record<string, Capture>,
  call: SyntaxNode,
  values: readonly (SyntaxNode | undefined)[],
  types: readonly string[],
): void {
  const changed = values.map((node, i) => {
    if (node?.type === 'real_literal') return types[i] !== 'double';
    if (node?.type === 'object_creation_expression' || node?.type === 'identifier')
      return types[i] === 'int' || types[i] === 'long';
    return node?.type === 'integer_literal' && types[i] !== 'int';
  });
  if (!changed.includes(true)) return;
  const shapes = types.map((type, i) => {
    const value = values[i];
    const runtime =
      value?.type === 'object_creation_expression' ||
      (value?.type === 'identifier' && localReferenceArgument(value)?.storage !== 'invalid');
    return {
      base: type,
      cv: runtime ? 'none' : 'unknown',
      pointerDepth: 0,
      indirection: changed[i] ? 'value' : 'unknown',
    };
  });
  grouped['@reference.parameter-type-classes'] = syntheticCapture(
    '@reference.parameter-type-classes',
    call,
    JSON.stringify(shapes),
  );
}

type SyntaxNode = ReturnType<ReturnType<typeof getCsharpParser>['parse']>['rootNode'];

/** A real literal's type from its suffix (C# §6.4.5.4): `m` is `decimal`,
 *  `f` is `float`, and `d` or no suffix is `double`. */
function realLiteralType(text: string): string {
  const suffix = text.at(-1)?.toLowerCase();
  const digits = text.replace(/[fmd]$/iu, '').replaceAll('_', '');
  if (suffix === 'm') return decimalFits(digits) ? 'decimal' : '';
  const value = Number(digits);
  if (suffix === 'f') return Number.isFinite(Math.fround(value)) ? 'float' : '';
  return Number.isFinite(value) ? 'double' : '';
}

// Compare decimal magnitudes as decimal digits: a binary double rounds both
// decimal.MaxValue and its successor to the same value.
function decimalFits(digits: string): boolean {
  const [mantissa, exponent = '0'] = digits.toLowerCase().split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  const significant = (whole + fraction).replace(/^0+/u, '');
  if (!significant) return true;
  const places = significant.length - fraction.length + Number(exponent);
  const max = '79228162514264337593543950335';
  if (places !== max.length) return places < max.length;
  const leading = significant.slice(0, places).padEnd(places, '0');
  return leading < max || (leading === max && !/[1-9]/u.test(significant.slice(places)));
}

const INT_MAX = 2_147_483_647n;
const UINT_MAX = 4_294_967_295n;
const LONG_MAX = 9_223_372_036_854_775_807n;

/** The value of an integer literal without its suffix (`0x1F`, `0b101`,
 *  `1_000`), or `undefined` when it cannot be read. */
function integerLiteralValue(digits: string): bigint | undefined {
  try {
    return BigInt(digits.replaceAll('_', ''));
  } catch {
    return undefined;
  }
}

/** An integer literal's type (C# §6.4.5.3): the first type its suffix allows
 *  that can hold its value. No suffix allows `int`, `uint`, `long`, `ulong`;
 *  `u` allows `uint`, `ulong`; `l` allows `long`, `ulong`; `ul` is `ulong`.
 *  An unreadable or out-of-range token has no usable type. */
function integerLiteralType(text: string): string {
  // Hex and binary digits never include `u` or `l`.
  const suffix = /[ul]{1,2}$/iu.exec(text)?.[0].toLowerCase() ?? '';
  const isLong = suffix.includes('l');
  const isUnsigned = suffix.includes('u');
  const value = integerLiteralValue(text.slice(0, text.length - suffix.length));
  if (value === undefined || value > 18_446_744_073_709_551_615n) return '';
  if (isLong && isUnsigned) return 'ulong';
  if (value > LONG_MAX) return 'ulong';
  if (isLong) return 'long';
  if (value > UINT_MAX) return isUnsigned ? 'ulong' : 'long';
  if (isUnsigned) return 'uint';
  return value > INT_MAX ? 'uint' : 'int';
}

/** Return the static spelling, a member expression for workspace lookup,
 * or an empty spelling when the argument is opaque to overload ranking. */
function argumentExpression(arg: SyntaxNode): SyntaxNode | undefined {
  let value = arg.lastNamedChild;
  while (value?.type === 'comment') value = value.previousNamedSibling;
  return value ?? undefined;
}

function inferArgType(
  argNode: SyntaxNode,
  depth = 0,
  expr = argumentExpression(argNode),
): ArgumentValue {
  // A `ref`/`out`/`in` argument matches a mode-prefixed parameter spelling.
  if (argNode.children.some((c) => !c.isNamed && ARGUMENT_MODES.has(c.type))) return '';
  // `argument > expression` — tree-sitter-c-sharp wraps the value.
  if (!expr) return '';
  if (expr.type === 'prefix_unary_expression') return literalArgumentType(argNode);
  return inferExpressionType(expr, depth);
}

const ARGUMENT_MODES: ReadonlySet<string> = new Set(['ref', 'out', 'in']);

const SPELLED_TYPE_NAMES: ReadonlySet<string> = new Set([
  'qualified_name',
  'alias_qualified_name',
  'generic_name',
]);

function explicitTypeSpelling(type: SyntaxNode | null): ArgumentValue {
  if (type && SPELLED_TYPE_NAMES.has(type.type)) return renderCsharpHeritageType(type.text) ?? '';
  return variableTypeSpelling(type);
}

function inferExpressionType(expr: SyntaxNode, depth = 0, asReceiver = false): ArgumentValue {
  if (depth > 12) return '';
  switch (expr.type) {
    case 'identifier':
      return (
        declaredIdentifierType(expr, depth) ?? {
          name: canonicalName(expr.text),
          ...(asReceiver && { typeReceiver: true }),
        }
      );
    case 'invocation_expression':
      return invocationResult(expr, depth);
    case 'member_access_expression':
      return memberExpression(expr, depth);
    case 'integer_literal':
      return integerLiteralType(expr.text);
    case 'real_literal':
      return realLiteralType(expr.text);
    case 'string_literal':
    case 'verbatim_string_literal':
    case 'interpolated_string_expression':
    case 'raw_string_literal':
      return 'string';
    case 'character_literal':
      return 'char';
    case 'boolean_literal':
      return 'bool';
    case 'null_literal':
      return 'null';
    case 'as_expression':
      return explicitTypeSpelling(expr.childForFieldName('right') ?? expr.lastNamedChild);
    case 'cast_expression':
      // Leave native conversions and constant ranges to the argument binder.
      // A cast cannot establish that the operand's constructor was applicable.
      if (
        expr.childForFieldName('value')?.type === 'object_creation_expression' ||
        expressionEvidence(expr)
      )
        return '';
      return explicitTypeSpelling(expr.childForFieldName('type') ?? expr.firstNamedChild);
    case 'default_expression':
      return explicitTypeSpelling(expr.childForFieldName('type') ?? expr.firstNamedChild);
    case 'object_creation_expression': {
      const typeNode = expr.childForFieldName('type');
      if (typeNode === null) return '';
      // Constructions have their written type and do not receive literal conversions.
      if (typeNode.type === 'predefined_type') return typeNode.text;
      // `new Right.Item()` and `new List<A>()` keep their qualifier and type
      // arguments: erased to `Item` or `List`, they would match an `Item` or
      // `List<B>` parameter of a different type. They are spelled like the
      // declared parameter types that ranking compares them with.
      if (SPELLED_TYPE_NAMES.has(typeNode.type)) {
        return renderCsharpHeritageType(typeNode.text) ?? '';
      }
      return csharpTypeSpelling(typeNode);
    }
    default:
      return '';
  }
}

function invocationResult(node: SyntaxNode, depth: number): ArgumentValue {
  const callee = node.childForFieldName('function');
  const list = node.childForFieldName('arguments');
  if (!callee || !list) return '';
  const args = list.namedChildren.filter((arg): arg is SyntaxNode => arg?.type === 'argument');
  if (args.some((arg) => arg.childForFieldName('name'))) return '';
  // Only a known ordinary argument can prove an inner method applicable.
  const types = args.map((arg) => {
    const value = inferArgType(arg, depth + 1);
    return typeof value === 'string' ? value : '';
  });
  const member = memberExpression(callee, depth, types);
  if (typeof member === 'string') return member;
  const integers = args.map((arg) => integerArgumentConstant(arg.firstNamedChild)?.integer ?? null);
  return integers.some((value) => value !== null) ? { ...member, integers } : member;
}

function memberExpression(node: SyntaxNode, depth: number, args?: string[]): ArgumentValue {
  if (node.type === 'identifier') {
    // A delegate parameter or local function can hide a member method.
    if (declaredIdentifierType(node, depth) !== undefined) return '';
    return { name: canonicalName(node.text), args };
  }
  if (node.type !== 'member_access_expression') return '';
  const name = node.childForFieldName('name');
  const owner = node.childForFieldName('expression');
  if (name?.type !== 'identifier' || !owner) return '';
  const receiver =
    owner.type === 'this' || owner.type === 'base'
      ? owner.type
      : inferExpressionType(owner, depth + 1, true);
  return receiver ? { receiver, name: canonicalName(name.text), args } : '';
}

/** The parameter-side spelling: simple name, generics and nullability erased. */
function csharpTypeSpelling(typeNode: SyntaxNode): string {
  return extractSimpleTypeName(typeNode) ?? typeNode.text.trim();
}

function nullableValueSpelling(type: SyntaxNode): string | undefined {
  if (type.type !== 'nullable_type') return undefined;
  const name = type.firstNamedChild?.text;
  if (name && isCsharpReservedTypeKeyword(name) && isLiftedValueType(name)) return name + '?';
  return undefined;
}

/** Local and parameter types used as values. Keep a constant's static type
 * even when its exact value is unavailable for a narrowing conversion. */
function variableTypeSpelling(
  typeNode: SyntaxNode | null,
  value: SyntaxNode | null = null,
  depth = 0,
): ArgumentValue {
  if (typeNode === null) return '';
  let spelling: ArgumentValue;
  if (typeNode.type === 'identifier' || typeNode.type === 'predefined_type') {
    spelling = csharpTypeSpelling(typeNode);
  } else if (
    typeNode.type === 'array_type' ||
    (typeNode.type === 'nullable_type' && typeNode.firstNamedChild?.type === 'array_type') ||
    SPELLED_TYPE_NAMES.has(typeNode.type)
  ) {
    spelling = renderCsharpHeritageType(typeNode.text) ?? '';
  } else if (typeNode.type !== 'implicit_type') return nullableValueSpelling(typeNode) ?? '';
  // `var x = new T()` / `var s = "x"`; anything else needs inference.
  else spelling = value && value.type !== 'identifier' ? inferExpressionType(value, depth + 1) : '';
  return typeof spelling === 'string' && UNTYPED_VARIABLE_SPELLINGS.has(spelling) ? '' : spelling;
}

const UNTYPED_VARIABLE_SPELLINGS: ReadonlySet<string> = new Set(['null', 'dynamic']);

const CALLABLE_SCOPE_TYPES: ReadonlySet<string> = new Set([
  'method_declaration',
  'constructor_declaration',
  'destructor_declaration',
  'operator_declaration',
  'conversion_operator_declaration',
  'local_function_statement',
  'lambda_expression',
  'anonymous_method_expression',
]);

/** Callables that capture the names of the callable enclosing them. */
const CAPTURING_SCOPE_TYPES: ReadonlySet<string> = new Set([
  'local_function_statement',
  'lambda_expression',
  'anonymous_method_expression',
]);

function isValueAccessor(node: SyntaxNode): boolean {
  if (node.type !== 'accessor_declaration') return false;
  const accessor = node.childForFieldName('name')?.text;
  return accessor === 'set' || accessor === 'init' || accessor === 'add' || accessor === 'remove';
}

function hasPrimaryConstructorParameter(identifier: SyntaxNode, name: string): boolean {
  const owner = findEnclosingTypeDeclaration(identifier);
  const primary = owner && findNamedChild(owner, 'parameter_list');
  return !!primary && parameterTypeOf(primary, name) !== undefined;
}

/** An empty spelling is a claimed but opaque value. Only a genuine lexical
 * miss may fall back to a member on the enclosing type. */
function declaredIdentifierType(identifier: SyntaxNode, depth: number): ArgumentValue | undefined {
  const name = canonicalName(identifier.text);
  let child: SyntaxNode = identifier;
  for (let node = identifier.parent; node !== null; child = node, node = node.parent) {
    const callable = CALLABLE_SCOPE_TYPES.has(node.type);
    const found = callable
      ? callableVariableType(node, name, identifier)
      : statementVariableType(node, child, name, identifier.startIndex, depth);
    if (found !== undefined) return found;
    if (name === 'value' && isValueAccessor(node))
      return variableTypeSpelling(node.parent?.parent?.childForFieldName('type') ?? null);
    if (node.type === 'indexer_declaration' || node.type === 'property_declaration') {
      return (
        parameterTypeOf(node.childForFieldName('parameters'), name) ??
        expressionVariableType(node, identifier, variableTypeSpelling)
      );
    }
    if (callable && !CAPTURING_SCOPE_TYPES.has(node.type)) break;
  }
  return hasPrimaryConstructorParameter(identifier, name) ? '' : undefined;
}

function callableVariableType(
  scope: SyntaxNode,
  name: string,
  identifier: SyntaxNode,
): ArgumentValue | undefined {
  const param = parameterTypeOf(scope.childForFieldName('parameters'), name);
  if (param !== undefined) return param;
  if (!shadowNames(scope).has(name)) return undefined;
  return expressionVariableType(scope, identifier, variableTypeSpelling) ?? '';
}

// Pattern/out variables and local functions can shadow a
// member. A claim elsewhere in this callable conservatively vetoes the fallback.
const shadowNamesByTree = new WeakMap<object, Map<number, Set<string>>>();
const callableAncestors = [...CALLABLE_SCOPE_TYPES];
function shadowNames(scope: SyntaxNode): ReadonlySet<string> {
  let scopes = shadowNamesByTree.get(scope.tree);
  if (!scopes) {
    scopes = new Map();
    shadowNamesByTree.set(scope.tree, scopes);
  }
  const cached = scopes.get(scope.id);
  if (cached) return cached;
  const names = new Set<string>();
  const claims = scope.descendantsOfType([
    'declaration_pattern',
    'declaration_expression',
    'recursive_pattern',
    'list_pattern',
    'parenthesized_variable_designation',
    'var_pattern',
    'local_function_statement',
    'type_parameter',
  ]);
  for (const claim of claims) {
    // A local function claims its own name here, but declarations inside
    // its body (or a lambda) belong to the nested callable.
    if (claim.closest(callableAncestors)?.id !== scope.id) continue;
    const name = claim.childForFieldName('name');
    const identifiers =
      name?.type === 'identifier' ? [name] : claim.descendantsOfType('identifier');
    for (const id of identifiers) names.add(canonicalName(id.text));
  }
  scopes.set(scope.id, names);
  return names;
}

function rangeName(clause: SyntaxNode): string | undefined {
  if (clause.type === 'identifier') return canonicalName(clause.text); // select/group ... into
  if (clause.type === 'from_clause')
    return canonicalName(clause.childForFieldName('name')?.text ?? '');
  if (!['let_clause', 'join_clause', 'join_into_clause'].includes(clause.type)) return;
  const type = clause.childForFieldName('type');
  const id = clause.namedChildren.find((n) => n.type === 'identifier' && n.id !== type?.id);
  return id && canonicalName(id.text);
}

/** A range variable starts after its source. The two keys of a join have
 * different scopes and a query continuation replaces all prior names. */
function queryClaims(query: SyntaxNode, use: SyntaxNode, name: string, at: number): boolean {
  if (use.type === 'join_clause') {
    const on = use.children.find((part) => part.type === 'on');
    const equals = use.children.find((part) => part.type === 'equals');
    if (equals && at >= equals.endIndex) return rangeName(use) === name;
    if (!on || at < on.endIndex) return false;
  }
  let claimed = false;
  for (const clause of query.namedChildren) {
    if (clause.id === use.id) break;
    if (clause.type === 'identifier') claimed = false;
    const into = clause.type === 'join_clause' && findNamedChild(clause, 'join_into_clause');
    if (rangeName(into || clause) === name) claimed = true;
  }
  return claimed;
}

/** A variable `node` declares and `use` (a child of `node`) can see. */
function statementVariableType(
  node: SyntaxNode,
  use: SyntaxNode,
  name: string,
  at: number,
  depth: number,
): ArgumentValue | undefined {
  switch (node.type) {
    case 'query_expression':
      return queryClaims(node, use, name, at) ? '' : undefined;
    case 'block':
    case 'switch_section':
      return localTypeBefore(node, name, at, depth);
    case 'using_statement':
      return declarationTypeOf(findNamedChild(node, 'variable_declaration'), name, depth);
    case 'for_statement':
      return declarationTypeOf(node.childForFieldName('initializer'), name, depth);
    case 'foreach_statement':
      // The iteration variable is in scope in the body, not the collection.
      return use.id === node.childForFieldName('body')?.id &&
        canonicalName(node.childForFieldName('left')?.text ?? '') === name
        ? variableTypeSpelling(node.childForFieldName('type'))
        : undefined;
    case 'catch_clause': {
      const declaration = findNamedChild(node, 'catch_declaration');
      return declaration &&
        canonicalName(declaration.childForFieldName('name')?.text ?? '') === name
        ? variableTypeSpelling(declaration.childForFieldName('type'))
        : undefined;
    }
    default:
      return undefined;
  }
}

/** A local of block `scope` whose declarator ends before offset `at`. An
 *  earlier declarator of the same statement counts: `T a = x, b = F(a);`. */
function localTypeBefore(
  scope: SyntaxNode,
  name: string,
  at: number,
  depth: number,
): ArgumentValue | undefined {
  const local = scopeLocals(scope).get(name);
  if (!local) return undefined;
  return local.end <= at ? variableTypeSpelling(local.type, local.value, depth) : '';
}

interface ScopeLocal {
  readonly end: number;
  readonly type: SyntaxNode | null;
  readonly value: SyntaxNode | null;
  readonly assignedAt?: number;
}

type LocalReference = Pick<ExtensionArgument, 'type' | 'storage' | 'integer'>;
const UNKNOWN_LOCAL: LocalReference = { type: '', storage: 'unknown' };

/** Only commas directly inside a rank count. A dimension expression
 * can contain its own argument list, as in new int[Max(a, b), 1]. */
function inferredLocalArray(expr: SyntaxNode): string {
  const ranks: string[] = [];
  let type = expr.childForFieldName('type');
  while (type?.type === 'array_type') {
    const rank = type.childForFieldName('rank');
    if (!rank) return '';
    const commas = rank.children.filter((node) => node.type === ',').length;
    ranks.push('[' + ','.repeat(commas) + ']');
    type = type.childForFieldName('type');
  }
  if (!type || ranks.length === 0) return '';
  ranks.reverse();
  return type.text + ranks.join('');
}

function localStorageEvidence(local: ScopeLocal, position: number): LocalReference {
  if (!local.type || local.end > position) return UNKNOWN_LOCAL;
  const type = local.type.type === 'ref_type' ? local.type.childForFieldName('type') : local.type;
  let spelling: ArgumentValue | undefined = type?.text;
  if (type?.type === 'implicit_type' && local.value) {
    spelling =
      local.value.type === 'array_creation_expression'
        ? inferredLocalArray(local.value)
        : inferExpressionType(local.value);
  }
  const declared = typeof spelling === 'string' ? spelling : '';
  const assigned = local.value || (local.assignedAt !== undefined && local.assignedAt <= position);
  const storage = assigned ? localStorage(local.type) : 'out-only';
  const integer = storage === 'invalid' ? constantIntegerValue(declared, local.value) : undefined;
  return { type: declared, storage, integer };
}

function callableStorageBoundary(node: SyntaxNode, name: string) {
  if (parameterTypeOf(node.childForFieldName('parameters'), name) !== undefined) return 'stop';
  if (shadowNames(node).has(name)) return 'shadowed';
  return CAPTURING_SCOPE_TYPES.has(node.type) ? 'continue' : 'stop';
}

/** A local shadows an enclosing field even when its type or assignment state is unknown. */
function localReferenceArgument(identifier: SyntaxNode): LocalReference | undefined {
  const name = canonicalName(identifier.text);
  let child = identifier;
  for (let node = identifier.parent; node; child = node, node = node.parent) {
    if (node.type === 'block' || node.type === 'switch_section') {
      const local = scopeLocals(node).get(name);
      if (local) return localStorageEvidence(local, identifier.startIndex);
      continue;
    }
    if (CALLABLE_SCOPE_TYPES.has(node.type)) {
      const boundary = callableStorageBoundary(node, name);
      if (boundary === 'shadowed') return UNKNOWN_LOCAL;
      if (boundary !== 'continue') break;
    } else if (statementVariableType(node, child, name, identifier.startIndex, 0) !== undefined) {
      return UNKNOWN_LOCAL;
    }
  }
  return undefined;
}

/** Locals per block, built once per block so each argument lookup is a map
 *  read rather than a scan of the statements before it. */
const scopeLocalsByTree = new WeakMap<object, Map<number, ReadonlyMap<string, ScopeLocal>>>();

function scopeLocals(scope: SyntaxNode): ReadonlyMap<string, ScopeLocal> {
  let byScope = scopeLocalsByTree.get(scope.tree);
  if (byScope === undefined) {
    byScope = new Map();
    scopeLocalsByTree.set(scope.tree, byScope);
  }
  let locals = byScope.get(scope.id);
  if (locals === undefined) {
    locals = collectScopeLocals(scope);
    byScope.set(scope.id, locals);
  }
  return locals;
}

function recordExpressionWrites(expr: SyntaxNode | null, writes: Set<string>): void {
  if (expr?.type === 'assignment_expression' && expr.children.some((c) => c.type === '=')) {
    const left = expr.childForFieldName('left');
    if (left?.type === 'identifier') writes.add(canonicalName(left.text));
  } else if (
    expr?.type === 'invocation_expression' ||
    expr?.type === 'object_creation_expression'
  ) {
    for (const arg of expr.childForFieldName('arguments')?.namedChildren ?? []) {
      if (arg?.type !== 'argument' || !arg.children.some((c) => c.type === 'out')) continue;
      const target = arg.lastNamedChild;
      if (target?.type === 'identifier') writes.add(canonicalName(target.text));
    }
  }
}

function recordBlockWrites(block: SyntaxNode, depth: number, writes: Set<string>): void {
  for (const inner of block.namedChildren) {
    if (!inner) continue;
    if (inner.type === 'goto_statement' || inner.type === 'labeled_statement') break;
    for (const name of statementWrites(inner, depth + 1)) writes.add(name);
  }
}

/** A direct assignment or out argument proves a write once the statement
 * completes. Conditional branches must agree before we use that evidence. */
function statementWrites(statement: SyntaxNode, depth = 0): Set<string> {
  const writes = new Set<string>();
  if (depth > 64) return writes;
  if (statement.type === 'if_statement') {
    const then = statement.childForFieldName('consequence');
    const otherwise = statement.childForFieldName('alternative');
    if (then && otherwise) {
      const other = statementWrites(otherwise, depth + 1);
      for (const name of statementWrites(then, depth + 1)) if (other.has(name)) writes.add(name);
    }
  } else if (statement.type === 'block') {
    recordBlockWrites(statement, depth, writes);
  } else if (statement.type === 'expression_statement') {
    recordExpressionWrites(statement.firstNamedChild, writes);
  }
  return writes;
}

function recordFirstAssignments(statement: SyntaxNode, locals: Map<string, ScopeLocal>): number {
  let assigned = 0;
  for (const name of statementWrites(statement)) {
    const local = locals.get(name);
    if (local && !local.value && local.assignedAt === undefined) {
      locals.set(name, { ...local, assignedAt: statement.endIndex });
      assigned++;
    }
  }
  return assigned;
}

function collectScopeLocals(scope: SyntaxNode): ReadonlyMap<string, ScopeLocal> {
  const locals = new Map<string, ScopeLocal>();
  let unassigned = 0;
  for (const statement of scope.namedChildren) {
    if (!statement) continue;
    if (statement.type === 'local_declaration_statement') {
      const declaration = findNamedChild(statement, 'variable_declaration');
      if (declaration !== null) unassigned += addDeclaredLocals(declaration, locals);
    } else if (unassigned) {
      unassigned -= recordFirstAssignments(statement, locals);
    }
  }
  return locals;
}

function addDeclaredLocals(declaration: SyntaxNode, locals: Map<string, ScopeLocal>): number {
  let unassigned = 0;
  for (const declarator of declaration.namedChildren) {
    if (declarator?.type !== 'variable_declarator') continue;
    const identifier = declarator.childForFieldName('name');
    const spelling = identifier?.text;
    const name = spelling && canonicalName(spelling);
    // C# forbids redeclaring a local in one block (CS0128): first wins.
    if (name === undefined || locals.has(name)) continue;
    const value =
      declarator.lastNamedChild?.id === identifier?.id ? null : declarator.lastNamedChild;
    if (!value) unassigned++;
    locals.set(name, {
      end: declarator.endIndex,
      type: declaration.childForFieldName('type'),
      value,
    });
  }
  return unassigned;
}

function declarationTypeOf(
  declaration: SyntaxNode | null,
  name: string,
  depth: number,
): ArgumentValue | undefined {
  if (declaration?.type !== 'variable_declaration') return undefined;
  for (const declarator of declaration.namedChildren) {
    if (declarator?.type !== 'variable_declarator') continue;
    const declared = declarator.childForFieldName('name');
    if (declared === null || canonicalName(declared.text) !== name) continue;
    const value = declarator.lastNamedChild;
    return variableTypeSpelling(
      declaration.childForFieldName('type'),
      value === null || value.id === declared.id ? null : value,
      depth,
    );
  }
  return undefined;
}

function parameterTypeOf(parameters: SyntaxNode | null, name: string): ArgumentValue | undefined {
  if (parameters === null) return undefined;
  // `x => ...` — a single implicitly typed parameter.
  if (parameters.type === 'implicit_parameter' || parameters.type === 'identifier') {
    return canonicalName(parameters.text) === name ? '' : undefined;
  }
  for (const parameter of parameters.namedChildren) {
    const found = parameter === null ? undefined : singleParameterType(parameter, name);
    if (found !== undefined) return found;
  }
  return undefined;
}

function singleParameterType(parameter: SyntaxNode, name: string): ArgumentValue | undefined {
  // `params T[] name` sits bare in the parameter list.
  if (parameter.type === 'identifier')
    return canonicalName(parameter.text) === name ? '' : undefined;
  if (
    parameter.type !== 'parameter' ||
    canonicalName(parameter.childForFieldName('name')?.text ?? '') !== name
  ) {
    return undefined;
  }
  // A `ref`/`out`/`in` modifier says how callers pass the argument (`ref x`,
  // already untyped in `inferArgType`); in the body the parameter has its
  // declared type. An untyped lambda parameter has no type node.
  return variableTypeSpelling(parameter.childForFieldName('type'));
}
