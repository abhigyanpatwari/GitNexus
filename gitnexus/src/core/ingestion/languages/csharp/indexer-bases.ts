import { recordSpanCaptures, type SpanCaptureFacts } from './span-captures.js';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import type { ParsedFile, Scope, ScopeId, ScopeTree } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { canonicalName, isCsharpReservedTypeKeyword } from './identifiers.js';
import type { StaticIndexFacts } from './static-index-values.js';
import { firstBaseText } from './receiver-binding.js';
import { publicMember } from './argument-evidence.js';

const LENGTH_PROPERTIES = new Set(['Length', 'Count']);

/** The first entry in a class base list is the only one that can be a class.
 * Null means the owner's members are incomplete, undefined stops after the
 * known direct members, and an empty spelling marks a known root. */
interface IndexerFacts extends StaticIndexFacts, SpanCaptureFacts {
  indexerBases: Record<string, string | null | undefined>;
  conversionOwners: Record<string, true>;
  rootSlices?: Record<string, string>;
  implicitResults?: Record<string, string[]>;
  genericParameters: Record<string, [string, boolean][]>;
}
const basesByTree = new WeakMap<ScopeTree, Map<string, IndexerFacts>>();
let pending: { filePath: string; facts: IndexerFacts } | undefined;

export function beginIndexerBases(filePath: string): IndexerFacts {
  const facts: IndexerFacts = { indexerBases: {}, conversionOwners: {}, genericParameters: {} };
  pending = { filePath, facts };
  return facts;
}

function recordGenericParameters(facts: IndexerFacts, formals?: SyntaxNode): void {
  const owner = formals?.parent;
  if (!owner || !formals) return;
  const constraints = new Set<string>();
  for (const clause of owner.namedChildren) {
    if (clause.type !== 'type_parameter_constraints_clause') continue;
    const name = clause.namedChildren.find((child) => child.type === 'identifier');
    if (name) constraints.add(canonicalName(name.text));
  }
  const partial = owner.namedChildren.some(
    (child) => child.type === 'modifier' && child.text === 'partial',
  );
  const parameters = formals.namedChildren.filter((child) => child.type === 'type_parameter');
  facts.genericParameters[`${owner.startPosition.row + 1}:${owner.startPosition.column}`] =
    parameters.flatMap((parameter): [string, boolean][] => {
      const name =
        parameter.childForFieldName('name') ??
        parameter.namedChildren.find((child) => child.type === 'identifier');
      if (!name) return [];
      const key = canonicalName(name.text);
      return [[key, !partial && !constraints.has(key)]];
    });
}

/** The `kind` members between `#if` and `#endif`. A preprocessor symbol is a build
 * input, so the compiler's active declaration may lack them. The grammar lists
 * directives beside the members they enclose. */
export function conditionalMembers(members: readonly SyntaxNode[], kind: string): SyntaxNode[] {
  let depth = 0;
  return members.filter((member) => {
    if (member.type === 'preproc_if') depth++;
    else if (member.type === 'preproc_endif') depth--;
    return depth > 0 && member.type === kind;
  });
}

export function recordIndexerBase(
  facts: IndexerFacts,
  nodes: Readonly<Record<string, SyntaxNode>>,
): void {
  const local = nodes['@scope.function'];
  recordSpanCaptures(facts, local);
  const formals =
    nodes['@declaration.type-parameters'] ??
    (local?.type === 'local_function_statement'
      ? local.namedChildren.find((node) => node.type === 'type_parameter_list')
      : undefined);
  recordGenericParameters(facts, formals);
  const owner =
    nodes['@declaration.class'] ??
    nodes['@declaration.record'] ??
    nodes['@declaration.struct'] ??
    nodes['@declaration.interface'];
  if (!owner) return;
  const key = `${owner.startPosition.row + 1}:${owner.startPosition.column}`;
  if (owner.namedChildren.some((child) => child.type === 'modifier' && child.text === 'partial')) {
    facts.indexerBases[key] = null;
    return;
  }
  const struct =
    owner.type === 'struct_declaration' || owner.children.some((child) => child.type === 'struct');
  facts.indexerBases[key] = struct ? '' : (firstBaseText(owner) ?? '');
  if (owner.type === 'interface_declaration') {
    // The interface's own indexer is usable before the base paths diverge.
    const bases = owner.namedChildren.find((child) => child.type === 'base_list');
    if (bases && bases.namedChildren.filter((child) => !child.isExtra).length > 1)
      facts.indexerBases[key] = undefined;
  }
  const members = owner.childForFieldName('body')?.namedChildren;
  if (members && conditionalMembers(members, 'indexer_declaration').length)
    facts.indexerBases[key] = null;
  recordConversions(facts, key, members);
  if (facts.indexerBases[key] === '' && members) {
    const result = rootSliceResult(members);
    if (result) {
      facts.rootSlices ??= {};
      facts.rootSlices[key] = result;
    }
  }
}

function publicInstance(member: SyntaxNode): boolean {
  const modifiers = new Set(
    member.namedChildren.filter((n) => n.type === 'modifier').map((n) => n.text),
  );
  return (
    publicMember(member, modifiers) &&
    !modifiers.has('static') &&
    !member.namedChildren.some((child) => child.type === 'explicit_interface_specifier')
  );
}

function sliceLengthProperty(node: SyntaxNode): boolean {
  if (
    node.type !== 'property_declaration' ||
    node.childForFieldName('type')?.text !== 'int' ||
    !publicInstance(node)
  )
    return false;
  if (node.namedChildren.some((n) => n.type === 'arrow_expression_clause')) return true;
  const accessors = node.childForFieldName('accessors');
  return (
    accessors?.namedChildren.some(
      (a) =>
        a.children.some((c) => c.type === 'get') &&
        !a.namedChildren.some((c) => c.type === 'modifier'),
    ) === true
  );
}

/** A public, unique instance Slice(int,int) on a closed root is a known range result. */
function rootSliceResult(members: readonly SyntaxNode[]): string | undefined {
  if (members.some((m) => m.type.startsWith('preproc_'))) return;
  const length = members.filter((m) => LENGTH_PROPERTIES.has(m.childForFieldName('name')?.text));
  if (length.length !== 1 || !sliceLengthProperty(length[0])) return;
  const slices = members.filter((m) => m.childForFieldName('name')?.text === 'Slice');
  if (slices.length !== 1) return;
  const slice = slices[0];
  if (
    slice.type !== 'method_declaration' ||
    !publicInstance(slice) ||
    slice.childForFieldName('type_parameters')
  )
    return;
  const args = slice.childForFieldName('parameters')?.namedChildren;
  if (
    args?.length !== 2 ||
    !args.every(
      (p) =>
        p.type === 'parameter' &&
        p.childForFieldName('type')?.text === 'int' &&
        !p.namedChildren.some((n) => n.type === 'modifier'),
    )
  )
    return;
  return slice.childForFieldName('returns')?.text;
}

export function csharpRootSliceResult(scope: Scope, tree: ScopeTree): string | undefined {
  return basesByTree.get(tree)?.get(scope.filePath)?.rootSlices?.[
    `${scope.range.startLine}:${scope.range.startCol}`
  ];
}

function recordConversions(
  facts: IndexerFacts,
  owner: string,
  members: readonly SyntaxNode[] = [],
): void {
  const kind = 'conversion_operator_declaration';
  const conversions = members.filter((node) => node.type === kind);
  if (!conversions.length) return;
  facts.conversionOwners[owner] = true;
  if (conditionalMembers(members, kind).length) return;
  const results: string[] = [];
  for (const node of conversions) {
    if (!node.children.some((child) => child.type === 'implicit')) continue;
    const target = node.childForFieldName('type')?.text;
    if (!target || !isCsharpReservedTypeKeyword(target)) return;
    results.push(target);
  }
  facts.implicitResults ??= {};
  facts.implicitResults[owner] = results;
}

export function csharpImplicitIndexResults(
  scope: Scope,
  tree: ScopeTree,
): readonly string[] | undefined {
  return basesByTree.get(tree)?.get(scope.filePath)?.implicitResults?.[
    `${scope.range.startLine}:${scope.range.startCol}`
  ];
}

export function collectCsharpIndexerBases(filePath: string): IndexerFacts | undefined {
  if (pending?.filePath !== filePath) return;
  const { facts } = pending;
  pending = undefined;
  if (
    Object.keys(facts.indexerBases).length ||
    Object.keys(facts.genericParameters).length ||
    facts.capturedSpanSites ||
    facts.staticIndexMembers ||
    facts.primitiveIndexValues
  )
    return facts;
}

/** Bind capture facts to this finalized workspace. Canonicalization can replace
 * Scope objects between capture and lookup; declaration coordinates are stable. */
export function indexCsharpIndexerBases(files: readonly ParsedFile[], tree: ScopeTree): void {
  const byFile = new Map<string, IndexerFacts>();
  for (const file of files) {
    const facts = file.captureSideChannel as IndexerFacts | undefined;
    if (facts?.indexerBases) byFile.set(file.filePath, facts);
  }
  basesByTree.set(tree, byFile);
}

export function csharpIndexerBase(scope: Scope, tree: ScopeTree): string | null | undefined {
  return basesByTree.get(tree)?.get(scope.filePath)?.indexerBases[
    `${scope.range.startLine}:${scope.range.startCol}`
  ];
}

export function hasCsharpConversion(scope: Scope, tree: ScopeTree): boolean {
  const owners = basesByTree.get(tree)?.get(scope.filePath)?.conversionOwners;
  return !owners || owners[`${scope.range.startLine}:${scope.range.startCol}`] === true;
}

/** The nearest declaration wins, including a constrained parameter hiding an outer one. */
export function isUnconstrainedCsharpParameter(
  name: string,
  scope: ScopeId,
  tree: ScopeTree,
): boolean {
  const key = canonicalName(name);
  const files = basesByTree.get(tree);
  for (let at = tree.getScope(scope); at; at = tree.getParent(at.id)) {
    const parameters = files?.get(at.filePath)?.genericParameters?.[
      `${at.range.startLine}:${at.range.startCol}`
    ];
    const parameter = parameters?.find(([declared]) => declared === key);
    if (parameter) return parameter[1];
  }
  return false;
}

export function isCapturedSpanUse(
  via: Extract<ElementAccessRoute, { kind: 'index' }>,
  isFrameworkSpan: (type: string) => boolean,
): boolean {
  const ctx = via.declarationContext;
  if (!ctx) return false;
  const tree = ctx.indexes.scopeTree,
    site = ctx.useSite;
  const file = tree.getScope(site.inScope)?.filePath,
    pos = site.atRange;
  if (!file || !pos) return false;
  const spelling = basesByTree.get(tree)?.get(file)?.capturedSpanSites?.[
    `${pos.startLine}:${pos.startCol}`
  ];
  return !!spelling && isFrameworkSpan(spelling);
}
