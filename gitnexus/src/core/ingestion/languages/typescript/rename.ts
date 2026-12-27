import type Parser from 'tree-sitter';
import { jsxComponentName } from './jsx.js';
import {
  CLASS_KINDS,
  getLanguageFromFilename,
  SupportedLanguages,
  type GraphNode,
  type Range,
  type ReferenceSite,
  type SymbolDefinition,
  type TypeRef,
} from 'gitnexus-shared';
import { indexedMemberColumn } from '../../rename-provider.js';
import type {
  RenameIssue,
  RenameOccurrence,
  RenameOccurrenceContext,
  RenameProvider,
  RenameSemanticContext,
  RenameSource,
} from '../../rename-provider.js';
import { lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import {
  containsRange,
  createTreeSitterRenameSource,
  innermostRenameScope,
  nodeRange,
  rangeKey,
  walkNamedNodes,
} from '../rename-tree-sitter.js';
import { graphRenameFamily } from '../rename-family.js';
import { resolveDefGraphId, simpleQualifiedName } from '../../scope-resolution/graph-bridge/ids.js';
import { buildGraphNodeLookup } from '../../scope-resolution/graph-bridge/node-lookup.js';
import { definitionIdPosition } from '../../scope-resolution/utils/definition-id.js';
import { positionQualifiedCallableName } from '../../workers/callable-id.js';
import type { KnowledgeGraph } from '../../../graph/types.js';
import { canonicalTypeScriptName, keywordNames } from './identifiers.js';
import {
  closureFieldInitializer,
  hasMethodModifier,
  isCallableFieldDefinition,
} from './callable-fields.js';
import { typescriptMethodConfig } from '../../method-extractors/configs/typescript-javascript.js';
import { canonicalizeEcmaBindings } from './canonicalize-bindings.js';
import { decodeReceiverChain } from '../../utils/receiver-chain-codec.js';

export { canonicalTypeScriptName } from './identifiers.js';

const receiverGraphLookups = new WeakMap<KnowledgeGraph, ReturnType<typeof buildGraphNodeLookup>>();
// Each rename plan owns one immutable source workspace and its lexical indexes.
const importedReceiverWrites = new WeakMap<
  RenameOccurrenceContext['files'],
  Map<string, boolean>
>();

const intermediateFieldSafety = new WeakMap<
  RenameOccurrenceContext['files'],
  Map<string, RenameIssue | null>
>();

const names = new Set([
  'identifier',
  'type_identifier',
  'property_identifier',
  'private_property_identifier',
  'shorthand_property_identifier',
  'shorthand_property_identifier_pattern',
  'statement_identifier',
]);
const issue = (message: string, code = 'unsupported_occurrence'): RenameIssue => ({
  code,
  message,
  status: 'unsupported',
});
const isReceiverIssue = (value: SymbolDefinition | RenameIssue | undefined): value is RenameIssue =>
  value !== undefined && 'code' in value;

function jsxTagRole(node: Parser.SyntaxNode): 'intrinsic' | 'component' | undefined {
  const parent = node.parent;
  if (
    parent &&
    ['jsx_opening_element', 'jsx_closing_element', 'jsx_self_closing_element'].includes(
      parent.type,
    ) &&
    parent.childForFieldName('name')?.id === node.id
  )
    return jsxComponentName.test(node.text) ? 'component' : 'intrinsic';
  return undefined;
}

function role(node: Parser.SyntaxNode): RenameOccurrence['role'] {
  const parent = node.parent;
  if (!parent) return 'name';
  if (parent.type === 'import_specifier')
    return parent.childForFieldName('alias')?.id === node.id ? 'alias' : 'imported';
  if (parent.type === 'export_specifier' && parent.parent?.parent?.childForFieldName('source'))
    return parent.childForFieldName('alias')?.id === node.id ? 'alias' : 'imported';
  if (
    node.type === 'statement_identifier' ||
    jsxTagRole(node) === 'intrinsic' ||
    (parent.type === 'jsx_attribute' && parent.firstNamedChild?.id === node.id) ||
    parent.childForFieldName('key')?.id === node.id ||
    (parent.type === 'export_specifier' && parent.childForFieldName('alias')?.id === node.id)
  )
    return 'unrelated';
  if (
    ((parent.type === 'required_parameter' || parent.type === 'optional_parameter') &&
      parent.childForFieldName('pattern')?.id === node.id) ||
    parent.type === 'formal_parameters' ||
    (parent.type === 'arrow_function' && parent.childForFieldName('parameter')?.id === node.id)
  )
    return 'binding';
  return 'name';
}

function bareReference(node: Parser.SyntaxNode, source: RenameSource) {
  if (node.type !== 'identifier' && node.type !== 'shorthand_property_identifier') return undefined;
  const parent = node.parent;
  if (
    !parent ||
    parent.type.includes('import') ||
    parent.type.includes('pattern') ||
    (parent.childForFieldName('name')?.id === node.id &&
      /declaration|definition|declarator/.test(parent.type))
  )
    return undefined;
  // An export specifier with a source names an imported symbol, handled by imports.
  if (parent.type === 'export_specifier' && parent.parent?.parent?.childForFieldName('source'))
    return undefined;
  const scope = innermostRenameScope(source.parsed, node);
  if (!scope) return undefined;
  const range = nodeRange(node);
  return {
    name: canonicalTypeScriptName(node.text),
    atRange: range,
    nameRange: range,
    inScope: scope,
    kind: 'read' as const,
  };
}

// A parse tree is immutable, so its declarators are indexed by range once
// instead of being rediscovered by a full walk for every checked call.
const declaratorsByRange = new WeakMap<Parser.Tree, Map<string, Parser.SyntaxNode[]>>();

function declaratorsAt(tree: Parser.Tree, range: Range): readonly Parser.SyntaxNode[] {
  let index = declaratorsByRange.get(tree);
  if (!index) {
    index = new Map();
    for (const node of walkNamedNodes(tree.rootNode)) {
      if (node.type !== 'variable_declarator') continue;
      const key = rangeKey(nodeRange(node));
      const group = index.get(key);
      if (group) group.push(node);
      else index.set(key, [node]);
    }
    declaratorsByRange.set(tree, index);
  }
  return index.get(rangeKey(range)) ?? [];
}

/** The constructor expression that initializes a receiver, with the facts every
 * call through that receiver would otherwise recompute from the syntax tree. */
interface ReceiverConstructor {
  readonly node: Parser.SyntaxNode;
  /** The declarator name this constructor initializes. */
  readonly declaredNameId: number | undefined;
  readonly hoistedScope: number | undefined;
}

const receiverConstructors = new WeakMap<Parser.Tree, Map<string, ReceiverConstructor | null>>();

function receiverConstructor(
  tree: Parser.Tree,
  name: string,
  type: TypeRef,
): ReceiverConstructor | undefined {
  if (!type.bindingRange) return undefined;
  let known = receiverConstructors.get(tree);
  if (!known) {
    known = new Map();
    receiverConstructors.set(tree, known);
  }
  const key = `${rangeKey(type.bindingRange)}\0${name}`;
  const cached = known.get(key);
  if (cached !== undefined) return cached ?? undefined;
  let found: ReceiverConstructor | undefined;
  for (const declarator of declaratorsAt(tree, type.bindingRange)) {
    const value = declarator.childForFieldName('value');
    if (
      canonicalTypeScriptName(declarator.childForFieldName('name')?.text ?? '') !== name ||
      value?.type !== 'new_expression'
    )
      continue;
    const node = value.childForFieldName('constructor');
    if (node)
      found = {
        node,
        declaredNameId: node.parent?.parent?.childForFieldName('name')?.id,
        hoistedScope: hoistedVarScope(node),
      };
    break;
  }
  known.set(key, found ?? null);
  return found;
}

function receiverWrite(token: Parser.SyntaxNode): boolean {
  for (let node = token.parent; node; node = node.parent) {
    if (node.type === 'member_expression' || node.type === 'subscript_expression') return false;
    if (node.type === 'variable_declarator') {
      const name = node.childForFieldName('name');
      return (
        !!name &&
        containsRange(nodeRange(name), nodeRange(token)) &&
        node.childForFieldName('value') !== null
      );
    }
    if (node.type.includes('assignment') || node.type === 'for_in_statement') {
      const left = node.childForFieldName('left');
      if (left && containsRange(nodeRange(left), nodeRange(token))) return true;
    }
    if (node.type === 'update_expression') return true;
    if (node.type.includes('statement') || node.type.includes('declaration')) return false;
  }
  return false;
}

function hoistedVarScope(token: Parser.SyntaxNode): number | undefined {
  let declaration: Parser.SyntaxNode | null = token;
  while (declaration && declaration.type !== 'variable_declarator') {
    if (/statement|declaration/.test(declaration.type)) return undefined;
    declaration = declaration.parent;
  }
  if (!declaration?.parent?.children.some((child) => child.type === 'var')) return undefined;
  for (let node: Parser.SyntaxNode | null = declaration.parent; node; node = node.parent)
    if (
      [
        'program',
        'function_declaration',
        'function_expression',
        'arrow_function',
        'generator_function_declaration',
        'generator_function',
        'method_definition',
        'class_static_block',
      ].includes(node.type)
    )
      return node.id;
  return undefined;
}

/** What one write to a receiver name means, whichever binding asks about it. */
interface ReceiverWrite {
  readonly nodeId: number;
  readonly hoistedScope: number | undefined;
  /** The scope owning the written binding; undefined when no declaration claims it. */
  readonly writtenScope: string | undefined;
}

interface ReceiverWriteIndex {
  readonly occurrencesByName: ReadonlyMap<string, readonly RenameOccurrence[]>;
  readonly writesByName: Map<string, readonly ReceiverWrite[]>;
}

// One immutable source and its lexical indexes serve a whole plan, so every
// checked call shares these instead of rescanning each occurrence of the file.
const receiverWriteIndexes = new WeakMap<
  RenameSemanticContext['indexes'],
  WeakMap<RenameSource, ReceiverWriteIndex>
>();

function receiverWritesOf(
  context: RenameSemanticContext,
  source: RenameSource,
  name: string,
): readonly ReceiverWrite[] {
  let bySource = receiverWriteIndexes.get(context.indexes);
  if (!bySource) {
    bySource = new WeakMap();
    receiverWriteIndexes.set(context.indexes, bySource);
  }
  let index = bySource.get(source);
  if (!index) {
    const occurrencesByName = new Map<string, RenameOccurrence[]>();
    for (const occurrence of source.occurrences) {
      const group = occurrencesByName.get(occurrence.name);
      if (group) group.push(occurrence);
      else occurrencesByName.set(occurrence.name, [occurrence]);
    }
    index = { occurrencesByName, writesByName: new Map() };
    bySource.set(source, index);
  }
  const known = index.writesByName.get(name);
  if (known) return known;
  const writes: ReceiverWrite[] = [];
  for (const occurrence of index.occurrencesByName.get(name) ?? []) {
    const node = occurrence.node;
    if (!node || !receiverWrite(node)) continue;
    const scope = innermostRenameScope(source.parsed, node);
    const written =
      scope &&
      lookupNameClaim(scope, name, context.indexes, {
        position: nodeRange(node),
        purpose: 'value',
      });
    writes.push({
      nodeId: node.id,
      hoistedScope: hoistedVarScope(node),
      writtenScope:
        written && written.scope && written.claims.length > 0 ? written.scope.id : undefined,
    });
  }
  index.writesByName.set(name, writes);
  return writes;
}

function importedReceiverIsReassigned(
  context: RenameSemanticContext & { readonly site?: ReferenceSite },
  source: RenameSource,
  declarationId: string,
): boolean {
  let cache = importedReceiverWrites.get(context.files);
  if (!cache) {
    cache = new Map();
    importedReceiverWrites.set(context.files, cache);
  }
  const cached = cache.get(declarationId);
  if (cached !== undefined) return cached;
  for (const other of context.files.values()) {
    if (other === source) continue;
    for (const occurrence of other.occurrences) {
      const node = occurrence.node;
      if (!node || !receiverWrite(node)) continue;
      const scope = innermostRenameScope(other.parsed, node);
      const written = scope
        ? lookupNameClaim(scope, occurrence.name, context.indexes, {
            position: nodeRange(node),
            // Resolve the written binding before this write invalidates its import proof.
            preservePosition: true,
            purpose: 'value',
          })
        : undefined;
      if (written && written.bindings.some(({ def }) => def.nodeId === declarationId)) {
        cache.set(declarationId, true);
        return true;
      }
    }
  }
  cache.set(declarationId, false);
  return false;
}

function constructorOwner(
  context: RenameSemanticContext & { readonly site?: ReferenceSite },
  source: RenameSource,
  constructor: Parser.SyntaxNode | undefined,
): SymbolDefinition | undefined {
  const scope = constructor && innermostRenameScope(source.parsed, constructor);
  const bindings =
    constructor?.type === 'identifier' && scope
      ? lookupNameClaim(scope, canonicalTypeScriptName(constructor.text), context.indexes, {
          position: nodeRange(constructor),
          purpose: 'value',
        }).bindings
      : [];
  const owners = new Map(
    bindings
      .filter(({ def }) => CLASS_KINDS.includes(def.type))
      .map(({ def }) => [def.nodeId, def]),
  );
  return owners.size === 1 ? owners.values().next().value : undefined;
}

function provesReceiverType(
  context: RenameSemanticContext & { readonly site?: ReferenceSite },
  constructedOwner: SymbolDefinition,
  type: TypeRef,
  position = context.site?.atRange,
): boolean {
  const expected = lookupNameClaim(type.declaredAtScope, type.rawName, context.indexes, {
    position: type.lookupPosition ?? position,
    purpose: 'type',
  }).bindings;
  const ancestry = new Set([
    constructedOwner.nodeId,
    ...context.indexes.methodDispatch.mroFor(constructedOwner.nodeId),
  ]);
  let provenAnnotation = expected.some(
    ({ def }) =>
      ancestry.has(def.nodeId) ||
      context.indexes.methodDispatch
        .implementorsOf(def.nodeId)
        .some((owner) => ancestry.has(owner)),
  );
  if (!provenAnnotation) {
    let lookup = receiverGraphLookups.get(context.graph);
    if (!lookup) {
      lookup = buildGraphNodeLookup(context.graph);
      receiverGraphLookups.set(context.graph, lookup);
    }
    const ancestors = new Set(
      context.definitions
        .filter((definition) => ancestry.has(definition.nodeId))
        .map((definition) => resolveDefGraphId(definition.filePath, definition, lookup)),
    );
    const declaredOwners = new Set(
      expected.map(({ def }) => resolveDefGraphId(def.filePath, def, lookup)),
    );
    ancestors.delete(undefined);
    declaredOwners.delete(undefined);
    // An annotation alone is structural. A constructor plus an explicit
    // implementation edge proves which declaration family owns this value.
    for (const edge of context.graph.iterRelationshipsByType('IMPLEMENTS')) {
      if (ancestors.has(edge.sourceId) && declaredOwners.has(edge.targetId)) {
        provenAnnotation = true;
        break;
      }
    }
  }
  return provenAnnotation;
}

function checkReceiverBinding(
  context: RenameSemanticContext & { readonly site?: ReferenceSite },
  name: string,
  site: Pick<ReferenceSite, 'inScope' | 'atRange'> | undefined = context.site,
): SymbolDefinition | RenameIssue | undefined {
  const { indexes, files } = context;
  if (!site) return;
  const claim = lookupNameClaim(site.inScope, name, indexes, {
    position: site.atRange,
    purpose: 'value',
  });
  const type = claim.typeBinding;
  if (!type) return;
  const imported =
    claim.imports.length > 0
      ? new Map(claim.bindings.map(({ def }) => [def.nodeId, def]))
      : undefined;
  if (imported && imported.size !== 1)
    return issue('The imported receiver has no unique declaration.', 'ambiguous_reference');
  const importedDefinition = imported?.values().next().value;
  const bindingName = importedDefinition
    ? canonicalTypeScriptName(simpleQualifiedName(importedDefinition) ?? '')
    : name;
  const sourcePath = importedDefinition?.filePath ?? claim.scope?.filePath;
  const source = sourcePath && files.get(sourcePath);
  if (!source?.tree)
    return issue('The receiver has no inspectable source binding.', 'ambiguous_reference');
  if (name === 'this' && type.source === 'self') {
    // Implicit receivers are anchored on the body. A TypeScript this parameter
    // or JSDoc @this is anchored on the parameters and only proves a shape.
    const span = type.bindingRange;
    const anchor =
      span &&
      source.tree.rootNode.namedDescendantForPosition(
        { row: span.startLine - 1, column: span.startCol },
        { row: span.endLine - 1, column: span.endCol },
      );
    if (!anchor || anchor.parent?.childForFieldName('body')?.id !== anchor.id)
      return {
        code: 'ambiguous_reference',
        message: 'A declared this type cannot prove the receiver constructor.',
      };
  }
  if (
    type.source === 'decorator-unknown' ||
    (type.declaredSpelling && type.declaredSpelling !== type.rawName)
  )
    return issue('The receiver type does not prove an object identity.', 'ambiguous_reference');
  const receiver = receiverConstructor(source.tree, bindingName, type);
  const constructor = receiver?.node;
  if (
    importedDefinition &&
    !constructor?.parent?.parent?.parent?.children.some((child) => child.type === 'const')
  )
    return issue('The imported receiver is not a constructor-proven const.', 'ambiguous_reference');
  const owner =
    type.source === 'self'
      ? lookupNameClaim(type.declaredAtScope, type.rawName, indexes, {
          position: type.lookupPosition ?? site.atRange,
          purpose: 'type',
        }).bindings.find(({ def }) => CLASS_KINDS.includes(def.type))?.def
      : constructorOwner(context, source, constructor);
  if (type.source !== 'self' && (!owner || !provesReceiverType(context, owner, type, site.atRange)))
    return issue(
      'A structural type annotation cannot prove the receiver constructor.',
      'ambiguous_reference',
    );
  const bindingScope = constructor
    ? innermostRenameScope(source.parsed, constructor)
    : claim.scope?.id;
  for (const write of receiverWritesOf(context, source, bindingName)) {
    if (write.nodeId === receiver?.declaredNameId) continue;
    if (
      constructor &&
      write.hoistedScope !== undefined &&
      write.hoistedScope === receiver?.hoistedScope
    )
      return issue('A hoisted receiver binding is reassigned.', 'ambiguous_reference');
    if (write.writtenScope === undefined || write.writtenScope === bindingScope)
      return issue('The receiver binding is reassigned.', 'ambiguous_reference');
  }
  if (
    importedDefinition &&
    importedReceiverIsReassigned(context, source, importedDefinition.nodeId)
  )
    return issue('The imported receiver binding is reassigned.', 'ambiguous_reference');
  return owner;
}

function ownedMembers(
  context: RenameSemanticContext & { readonly site?: ReferenceSite },
  owner: SymbolDefinition,
  name: string,
): readonly SymbolDefinition[] {
  for (const ownerId of [owner.nodeId, ...context.indexes.methodDispatch.mroFor(owner.nodeId)]) {
    const members = new Map(
      [
        ...context.model.fields.lookupAllByOwner(ownerId, name),
        ...context.model.methods.lookupAllByOwner(ownerId, name),
      ]
        .filter((def) => context.indexes.defs.has(def.nodeId))
        .map((def) => [def.nodeId, def]),
    );
    if (members.size) return [...members.values()];
  }
  return [];
}

function isMemberWrite(member: Parser.SyntaxNode): boolean {
  for (let parent = member.parent; parent; parent = parent.parent) {
    // Writing a descendant does not replace this receiver slot.
    if (parent.type === 'member_expression' || parent.type === 'subscript_expression') return false;
    if (parent.type.includes('assignment') || parent.type === 'for_in_statement') {
      const left = parent.childForFieldName('left');
      return !!left && containsRange(nodeRange(left), nodeRange(member));
    }
    if (parent.type === 'update_expression') return true;
    if (parent.type === 'unary_expression')
      return parent.children.some((child) => child.text === 'delete');
    if (parent.type.includes('statement') || parent.type.includes('declaration')) return false;
  }
  return false;
}

function hasUnrelatedConstructedReceiver(
  context: RenameOccurrenceContext,
  source: RenameSource,
  member: Parser.SyntaxNode,
  field: SymbolDefinition,
): boolean {
  const receiver = member.childForFieldName('object');
  if (!receiver || !['identifier', 'this', 'super'].includes(receiver.type)) return false;
  const inScope = innermostRenameScope(source.parsed, receiver);
  if (!inScope) return false;
  const owner = checkReceiverBinding(context, canonicalTypeScriptName(receiver.text), {
    inScope,
    atRange: nodeRange(receiver),
  });
  if (!owner || isReceiverIssue(owner)) return false;
  const members = ownedMembers(
    context,
    owner,
    canonicalTypeScriptName(simpleQualifiedName(field) ?? ''),
  );
  return members.length > 0 && members.every((candidate) => candidate.nodeId !== field.nodeId);
}

function checkIntermediateField(
  context: RenameOccurrenceContext,
  field: SymbolDefinition,
): RenameIssue | void {
  let cache = intermediateFieldSafety.get(context.files);
  if (!cache) {
    cache = new Map();
    intermediateFieldSafety.set(context.files, cache);
  }
  if (cache.has(field.nodeId)) return cache.get(field.nodeId) ?? undefined;
  const name = canonicalTypeScriptName(simpleQualifiedName(field) ?? '');
  // The same provider policy protects both selected members and the mutable
  // slots that establish a selected member's receiver identity.
  let problem = typescriptRenameProvider.checkSafety?.({
    ...context,
    target: field,
    newName: name,
  });
  for (const source of context.files.values()) {
    if (problem) break;
    if (source.tree) {
      for (const node of walkNamedNodes(source.tree.rootNode)) {
        if (node.type !== 'subscript_expression' || !isMemberWrite(node)) continue;
        const key = node.childForFieldName('index');
        if (key?.type === 'number') continue;
        if (key?.type === 'string' && !key.text.includes('\\') && key.text.slice(1, -1) !== name)
          continue;
        if (hasUnrelatedConstructedReceiver(context, source, node, field)) continue;
        problem = issue('A computed access may replace an intermediate receiver field.');
        break;
      }
    }
    if (problem) break;
    for (const occurrence of source.occurrences) {
      const member = occurrence.node?.parent;
      if (
        occurrence.name !== name ||
        member?.type !== 'member_expression' ||
        member.childForFieldName('property')?.id !== occurrence.node?.id ||
        !isMemberWrite(member)
      )
        continue;
      const binding =
        occurrence.referenceSite && context.referenceBindings.get(occurrence.referenceSite);
      if (
        binding?.status === 'resolved' &&
        binding.targetDefIds.length > 0 &&
        binding.targetDefIds.every((id) => id !== field.nodeId) &&
        hasUnrelatedConstructedReceiver(context, source, member, field)
      )
        continue;
      problem = issue(
        'An intermediate receiver field is reassigned or has an unproven write.',
        'ambiguous_reference',
      );
      break;
    }
  }
  cache.set(field.nodeId, problem ? problem : null);
  return problem;
}

function checkReceiver(context: RenameOccurrenceContext): RenameIssue | void {
  const { site } = context;
  if (!site?.explicitReceiver) return;
  const chain = decodeReceiverChain(site.receiverChain);
  const base = checkReceiverBinding(
    context,
    chain ? canonicalTypeScriptName(chain.baseReceiverName) : site.explicitReceiver.name,
  );
  if (isReceiverIssue(base)) return base;
  if (!chain) {
    const receiver = context.occurrence.node?.parent?.childForFieldName('object');
    if (
      site.receiverChain ||
      (receiver && !['identifier', 'this', 'super'].includes(receiver.type))
    )
      return issue('The receiver chain has no complete constructor proof.', 'ambiguous_reference');
    return;
  }
  if (!base || chain.truncated || chain.steps.some((step) => step.kind !== 'field'))
    return issue('The receiver chain has no complete constructor proof.', 'ambiguous_reference');
  let owner = base;
  for (const step of chain.steps) {
    if (step.kind !== 'field')
      return issue('The receiver chain has no complete constructor proof.', 'ambiguous_reference');
    const members = ownedMembers(context, owner, canonicalTypeScriptName(step.name));
    const field = members.length === 1 ? members[0] : undefined;
    const source = field && context.files.get(field.filePath);
    const declaration = source?.occurrences.find(
      (occurrence) => occurrence.definitionId === field?.nodeId,
    )?.node?.parent;
    const value = declaration?.childForFieldName('value');
    const constructor =
      value?.type === 'new_expression' ? value.childForFieldName('constructor') : undefined;
    const constructed = source && constructorOwner(context, source, constructor ?? undefined);
    const scope = source && declaration && innermostRenameScope(source.parsed, declaration);
    const type =
      scope &&
      context.indexes.scopeTree
        .getScope(scope)
        ?.typeBindings.get(canonicalTypeScriptName(step.name));
    if (
      !field ||
      !constructed ||
      !type ||
      declaration?.children.some((node) => node.text === 'static') ||
      (type.declaredSpelling && type.declaredSpelling !== type.rawName) ||
      !provesReceiverType(context, constructed, type)
    )
      return issue(
        'An intermediate receiver field has no proven constructor identity.',
        'ambiguous_reference',
      );
    if (
      step === chain.steps[0] &&
      (chain.baseReceiverName === 'this' || chain.baseReceiverName === 'super')
    ) {
      // An inherited method can run on a descendant whose field initializer
      // replaces this slot. Only a concrete constructor fixes the root owner.
      for (const [descendantId, ancestors] of context.indexes.methodDispatch.mroByOwnerDefId) {
        if (!ancestors.includes(base.nodeId)) continue;
        const descendant = context.indexes.defs.get(descendantId);
        const inherited =
          descendant && ownedMembers(context, descendant, canonicalTypeScriptName(step.name));
        if (!inherited || inherited.length !== 1 || inherited[0]?.nodeId !== field.nodeId)
          return issue(
            'A descendant replaces a polymorphic intermediate receiver field.',
            'ambiguous_reference',
          );
      }
    }
    const problem = checkIntermediateField(context, field);
    if (problem) return problem;
    owner = constructed;
  }
  const members = ownedMembers(context, owner, site.name);
  if (members.length > 0 && members.every((member) => context.targetDefIds.includes(member.nodeId)))
    return;
  // An explicit override/implementation family can have a different written
  // declaration from the concrete constructor's member.
  const family = context.selected && typescriptRenameProvider.symbolFamily?.(context);
  if (
    Array.isArray(family) &&
    members.length > 0 &&
    members.every((member) => family.some((def) => def.nodeId === member.nodeId))
  )
    return;
  return issue(
    'The receiver chain does not prove the written member identity.',
    'ambiguous_reference',
  );
}

function isConstantLiteralReceiver(
  node: Parser.SyntaxNode,
  source: RenameSource,
  context: Parameters<NonNullable<RenameProvider['checkSafety']>>[0],
): boolean {
  const scope = innermostRenameScope(source.parsed, node);
  if (!scope) return false;
  const claim = lookupNameClaim(scope, canonicalTypeScriptName(node.text), context.indexes, {
    position: nodeRange(node),
    purpose: 'value',
  });
  if (claim.bindings.length !== 1) return false;
  const def = claim.bindings[0]!.def;
  const bindingSource = context.files.get(def.filePath);
  const declaration = bindingSource?.occurrences.find(
    (occurrence) => occurrence.definitionId === def.nodeId,
  )?.node?.parent;
  return (
    declaration?.type === 'variable_declarator' &&
    declaration.parent?.children.some((child) => child.type === 'const') === true &&
    ['array', 'object', 'string', 'number', 'true', 'false', 'null'].includes(
      declaration.childForFieldName('value')?.type ?? '',
    )
  );
}

/** Keys carry a member identity independently of any value or local binding. */
function memberKey(node: Parser.SyntaxNode): Parser.SyntaxNode | undefined {
  if (node.type === 'pair' || node.type === 'pair_pattern')
    return node.childForFieldName('key') ?? undefined;
  if (node.type === 'method_definition' && node.parent?.type === 'object')
    return node.childForFieldName('name') ?? undefined;
  if (
    node.type === 'shorthand_property_identifier' ||
    node.type === 'shorthand_property_identifier_pattern'
  )
    return node;
  return undefined;
}

function keyMayMatch(key: Parser.SyntaxNode, names: ReadonlySet<string>): boolean {
  if (key.type === 'computed_property_name')
    return !key.firstNamedChild || keyMayMatch(key.firstNamedChild, names);
  if (key.type === 'number') return false;
  if (key.type === 'string') return key.text.includes('\\') || names.has(key.text.slice(1, -1));
  if (
    key.type === 'property_identifier' ||
    key.type === 'shorthand_property_identifier' ||
    key.type === 'shorthand_property_identifier_pattern'
  )
    return names.has(canonicalTypeScriptName(key.text));
  // A computed identifier/expression describes a runtime key, not its spelling.
  return true;
}

function unrelatedKeyOwner(
  context: RenameSemanticContext,
  source: RenameSource,
  key: Parser.SyntaxNode,
  family: ReadonlySet<string>,
): boolean {
  let container = key.parent;
  if (container?.type === 'computed_property_name') container = container.parent;
  if (
    ['pair', 'pair_pattern', 'method_definition', 'object_assignment_pattern'].includes(
      container?.type ?? '',
    )
  )
    container = container!.parent;
  const parent = container?.parent;
  let owner: SymbolDefinition | RenameIssue | undefined;
  if (container?.type === 'object_pattern') {
    const receiver =
      parent?.type === 'variable_declarator'
        ? parent.childForFieldName('value')
        : parent?.type === 'assignment_expression'
          ? parent.childForFieldName('right')
          : undefined;
    if (!receiver || !['identifier', 'this', 'super'].includes(receiver.type)) return false;
    const inScope = innermostRenameScope(source.parsed, receiver);
    if (!inScope) return false;
    owner = checkReceiverBinding(context, canonicalTypeScriptName(receiver.text), {
      inScope,
      atRange: nodeRange(receiver),
    });
  } else if (
    container?.type === 'object' &&
    parent?.childForFieldName('value')?.id === container.id
  ) {
    // A direct contextual annotation can establish an independent member owner.
    // Untyped literals and values passed through calls or aliases stay unproven.
    const type = parent.childForFieldName('type')?.firstNamedChild;
    const inScope = type && innermostRenameScope(source.parsed, type);
    if (!type || type.type !== 'type_identifier' || !inScope) return false;
    const owners = new Map(
      lookupNameClaim(inScope, canonicalTypeScriptName(type.text), context.indexes, {
        position: nodeRange(type),
        purpose: 'type',
      })
        .bindings.filter(({ def }) => CLASS_KINDS.includes(def.type))
        .map(({ def }) => [def.nodeId, def]),
    );
    if (owners.size !== 1) return false;
    owner = owners.values().next().value;
  }
  if (!owner || isReceiverIssue(owner)) return false;
  const members = ownedMembers(
    context,
    owner,
    canonicalTypeScriptName(simpleQualifiedName(context.target) ?? ''),
  );
  return members.length > 0 && members.every((member) => !family.has(member.nodeId));
}

/** The first occurrence with a span at each offset, as a linear-time `find`. */
function occurrencesBySpanStart(source: RenameSource): ReadonlyMap<number, RenameOccurrence> {
  const byStart = new Map<number, RenameOccurrence>();
  for (const occurrence of source.occurrences)
    for (const span of occurrence.spans)
      if (!byStart.has(span.start)) byStart.set(span.start, occurrence);
  return byStart;
}

/** Property IDs use a zero-based row. A method suffix records the declaration
 * line, even if its callable initializer starts on a later line. */
function memberColumn({ id, label, properties }: GraphNode): Parser.Point | undefined {
  if (label !== 'Method' && label !== 'Property') return;
  const { filePath, name, startLine } = properties;
  if (startLine === undefined || !id.startsWith(`${label}:${filePath}:`)) return;
  const method = label === 'Method';
  const tag = (method ? /#\d+@(\d+):(\d+)$/ : /@(\d+):(\d+)$/).exec(id);
  if (!tag || !id.endsWith('.' + name, tag.index)) return;
  const row = Number(tag[1]) - (method ? 1 : 0);
  const column = Number(tag[2]);
  if (row >= 0 && row <= startLine && Number.isSafeInteger(column)) return { row, column };
}

const methodLocations = new WeakMap<RenameSource, ReadonlyMap<string, SymbolDefinition | null>>();

function plainMethodId(def: SymbolDefinition) {
  if (!def.qualifiedName || (def.type !== 'Method' && def.type !== 'Property')) return;
  // Vue extracts the signature during scope resolution, after the worker
  // has assigned the method ID. Its IDs omit arity just like callable fields.
  const count =
    def.type === 'Method' &&
    !isCallableFieldDefinition(def) &&
    getLanguageFromFilename(def.filePath) !== SupportedLanguages.Vue
      ? def.parameterCount
      : undefined;
  const suffix = count === undefined ? '' : '#' + count;
  return `${def.type}:${def.filePath}:${def.qualifiedName}${suffix}`;
}

/** A local function can make line/name lookup ambiguous for two classes
 * on the same line. Use a unique owner and arity, never source order. */
function plainMethodPosition(node: GraphNode, source: RenameSource): Parser.Point | undefined {
  if (node.label !== 'Method' && node.label !== 'Property') return;
  let locations = methodLocations.get(source);
  if (!locations) {
    const byId = new Map<string, SymbolDefinition | null>();
    for (const def of source.parsed.localDefs) {
      const id = plainMethodId(def);
      if (!id) continue;
      byId.set(id, byId.has(id) ? null : def);
    }
    locations = byId;
    methodLocations.set(source, byId);
  }
  const match = locations.get(node.id);
  const at = match && definitionIdPosition(match.nodeId, match.filePath);
  if (at && at.line - 1 === node.properties.startLine)
    return { row: at.line - 1, column: at.column };
}

// Plain IDs encode neither the receiver side nor the field wrapper. Require
// the exact initializer or class member before restoring either receiver side.
function staticMethodAt(at: Parser.Point, source: RenameSource): boolean | undefined {
  const declaration = source.tree?.rootNode
    .descendantForPosition(at)
    .closest(['method_definition', 'field_definition', 'public_field_definition']);
  if (declaration?.parent?.type !== 'class_body') return;
  const anchor = closureFieldInitializer(declaration) ?? declaration;
  if (anchor.startPosition.row === at.row && anchor.startPosition.column === at.column)
    return hasMethodModifier(declaration, 'static');
}

function memberDeclaration(files: RenameSemanticContext['files'], def: SymbolDefinition) {
  return files
    .get(def.filePath)
    ?.occurrences.find((occurrence) => occurrence.definitionId === def.nodeId)?.node?.parent;
}

export const typescriptRenameProvider: RenameProvider = {
  acceptsSourceProvider: (provider) =>
    [SupportedLanguages.TypeScript, SupportedLanguages.JavaScript, SupportedLanguages.Vue].includes(
      provider.id,
    ),
  canonicalName(name, context) {
    // A local type keeps its position in the graph ID. The spelling compared
    // with the source has no position suffix. Preserve literal property keys.
    const def = context?.definition;
    if (
      def &&
      (def.type === 'TypeAlias' ||
        def.type === 'Class' ||
        def.type === 'Interface' ||
        def.type === 'Enum') &&
      name.includes('@')
    )
      return canonicalTypeScriptName(name.replace(/@\d+:\d+$/u, ''));
    return canonicalTypeScriptName(name);
  },
  graphMember(node, source) {
    if (
      indexedMemberColumn(node.properties) !== undefined &&
      node.properties.isStatic !== undefined
    )
      return;
    const at = memberColumn(node);
    if (!at) {
      const position = plainMethodPosition(node, source);
      if (!position) return;
      const isStatic = staticMethodAt(position, source);
      if (isStatic === undefined && node.label === 'Property') return;
      return { startColumn: position.column, isStatic };
    }
    if (!source.tree) return;
    for (
      let declaration: Parser.SyntaxNode | null = source.tree.rootNode.descendantForPosition(at);
      declaration &&
      declaration.startPosition.row === at.row &&
      declaration.startPosition.column === at.column;
      declaration = declaration.parent
    ) {
      if (declaration.parent?.type !== 'class_body') continue;
      // The graph ID uses the field wrapper. The scope and graph position
      // both follow the callable inside the field (boundCallableStartPosition).
      const anchor = closureFieldInitializer(declaration) ?? declaration;
      const { row, column } = anchor.startPosition;
      if (row !== node.properties.startLine) return;
      return { startColumn: column, isStatic: hasMethodModifier(declaration, 'static') };
    }
  },
  matchesGraphIdentity({ definition, node, files }) {
    if (node.label !== 'Method' && node.label !== 'Property') return;
    const positioned = memberColumn(node);
    const declaration = memberDeclaration(files, definition);
    if (!positioned && declaration?.parent?.type !== 'class_body') return;
    const position = definitionIdPosition(definition.nodeId, definition.filePath);
    if (!declaration || !position || definition.type !== node.label || !definition.qualifiedName)
      return false;
    const indexedColumn = indexedMemberColumn(node.properties);
    const anchor = closureFieldInitializer(declaration) ?? declaration;
    if (
      anchor.startPosition.row + 1 !== position.line ||
      anchor.startPosition.column !== position.column ||
      (indexedColumn !== undefined && indexedColumn !== position.column) ||
      (node.properties.isStatic !== undefined &&
        hasMethodModifier(declaration, 'static') !== node.properties.isStatic)
    )
      return false;
    // The planner also verifies the qualified name, which alone cannot prove the arity.
    if (!positioned) return node.id === plainMethodId(definition) ? undefined : false;
    // The worker counts written parameters even when a rest parameter
    // leaves the maximum accepted argument count unknown.
    const { row, column } = declaration.startPosition;
    const name = definition.qualifiedName;
    const id =
      node.label === 'Property'
        ? positionQualifiedCallableName(name, declaration.startPosition)
        : `${name}#${typescriptMethodConfig.extractParameters(declaration).length}@${row + 1}:${column}`;
    return node.id === `${node.label}:${definition.filePath}:${id}`;
  },
  symbolFamily(context) {
    const instance = (def: SymbolDefinition) => {
      const member = memberDeclaration(context.files, def);
      return member && !hasMethodModifier(member, 'static');
    };
    const isPrivate = (def: SymbolDefinition) =>
      (simpleQualifiedName(def) ?? '').startsWith('#') ||
      memberDeclaration(context.files, def)?.children.some((node) => node.text === 'private') ===
        true;
    return graphRenameFamily(context, {
      matches: (left, right) => {
        if (
          left.type !== 'Method' ||
          right.type !== 'Method' ||
          canonicalTypeScriptName(simpleQualifiedName(left) ?? '') !==
            canonicalTypeScriptName(simpleQualifiedName(right) ?? '') ||
          isPrivate(left) ||
          isPrivate(right)
        )
          return false;
        const a = instance(left);
        const b = instance(right);
        // Missing syntax still requires proof. Opposite receiver sides never override.
        return a === undefined || b === undefined || a === b;
      },
      canCouple: (left, right) => instance(left) === true && instance(right) === true,
    });
  },
  validateName(name) {
    const canonical = canonicalTypeScriptName(name);
    if (
      !/^[$_\p{ID_Start}][$_\u200c\u200d\p{ID_Continue}]*$/u.test(canonical) ||
      keywordNames.has(canonical)
    )
      return { code: 'invalid_name', message: 'Choose a valid nonreserved identifier.' };
  },
  parseSource: createTreeSitterRenameSource({
    isName: (node) => names.has(node.type),
    skip: (node) => node.type === 'comment',
    role,
    canonicalName: canonicalTypeScriptName,
    transformParsed: canonicalizeEcmaBindings,
    reference: bareReference,
  }),
  checkOccurrence(context) {
    for (let node = context.occurrence.node?.parent; node; node = node.parent)
      if (node.type === 'with_statement')
        return issue('A dynamic with environment prevents lexical rename proof.');
    return checkReceiver(context);
  },
  checkSafety(context) {
    const targetSource = context.files.get(context.target.filePath);
    const declaration = targetSource?.occurrences.find(
      (occurrence) => occurrence.definitionId === context.target.nodeId,
    )?.node?.parent;
    // Script-level function declarations also create global-object properties.
    const scriptGlobal =
      context.target.type === 'Function' &&
      declaration?.parent?.type === 'program' &&
      !targetSource?.tree?.rootNode.namedChildren.some(
        (node) => node.type === 'import_statement' || node.type === 'export_statement',
      );
    if (!context.target.ownerId && !scriptGlobal) return;
    const memberNames = new Set([
      canonicalTypeScriptName(simpleQualifiedName(context.target) ?? ''),
      canonicalTypeScriptName(context.newName),
    ]);
    let family: ReadonlySet<string> | undefined;
    for (const source of context.files.values()) {
      if (!source.tree) continue;
      for (const node of walkNamedNodes(source.tree.rootNode)) {
        const memberName = context.target.ownerId ? memberKey(node) : undefined;
        if (memberName && keyMayMatch(memberName, memberNames)) {
          if (!family) {
            const result = typescriptRenameProvider.symbolFamily!(context);
            if ('code' in result) return result;
            family = new Set(result.map((member) => member.nodeId));
          }
          if (!unrelatedKeyOwner(context, source, memberName, family))
            return issue(
              'An object or destructuring key has no proven unrelated member owner.',
              'ambiguous_reference',
            );
        }
        if (node.type !== 'subscript_expression') continue;
        const key = node.childForFieldName('index');
        if (key?.type === 'number') continue;
        if (key?.type === 'string' && !key.text.includes('\\')) {
          const value = key.text.slice(1, -1);
          if (
            value !== simpleQualifiedName(context.target) &&
            value !== canonicalTypeScriptName(context.newName)
          )
            continue;
        }
        const receiver = node.childForFieldName('object');
        if (!receiver || !['identifier', 'this'].includes(receiver.type))
          return issue('A computed member receiver cannot be proven unrelated.');
        if (isConstantLiteralReceiver(receiver, source, context)) continue;
        const scope = innermostRenameScope(source.parsed, receiver);
        const claim =
          scope &&
          lookupNameClaim(scope, receiver.text, context.indexes, {
            position: nodeRange(receiver),
            purpose: 'value',
          });
        const type = claim && claim.typeBinding;
        if (!type) return issue('A computed member receiver cannot be proven unrelated.');
        const owners = lookupNameClaim(type.declaredAtScope, type.rawName, context.indexes, {
          position: nodeRange(receiver),
          purpose: 'type',
        }).bindings;
        if (
          !owners.length ||
          owners.some(
            (owner) =>
              owner.def.nodeId === context.target.ownerId ||
              context.indexes.methodDispatch
                .mroFor(owner.def.nodeId)
                .some((ancestor) => ancestor === context.target.ownerId),
          )
        )
          return issue('A computed access may denote the selected member.');
      }
    }
  },
  rewrite({ source, occurrence, newName }) {
    return occurrence.spans.map((span) => ({
      ...span,
      oldText: source.content.slice(span.start, span.start + span.length),
      newText:
        occurrence.node?.type === 'private_property_identifier'
          ? `#${newName}`
          : occurrence.node?.type === 'shorthand_property_identifier' ||
              occurrence.node?.type === 'shorthand_property_identifier_pattern'
            ? `${source.content.slice(span.start, span.start + span.length)}: ${newName}`
            : newName,
    }));
  },
  validateRewrite({ source, updated, edits }) {
    const originalAt = occurrencesBySpanStart(source);
    const updatedAt = occurrencesBySpanStart(updated);
    let delta = 0;
    for (const edit of edits) {
      const original = originalAt.get(edit.start);
      const replacement = updatedAt.get(edit.start + delta);
      if (
        original?.node &&
        jsxTagRole(original.node) &&
        (!replacement?.node || jsxTagRole(original.node) !== jsxTagRole(replacement.node))
      )
        return {
          code: 'invalid_name',
          message: 'The name changes a JSX component into an intrinsic tag.',
        };
      delta += edit.newText.length - edit.length;
    }
  },
};
