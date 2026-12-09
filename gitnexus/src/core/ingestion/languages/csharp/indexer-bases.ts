import type { ParsedFile, Scope, ScopeId, ScopeTree } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { canonicalName } from './identifiers.js';
import type { StaticIndexFacts } from './static-index-values.js';
import { firstBaseText } from './receiver-binding.js';

/** The first entry in a class base list is the only one that can be a class.
 * A null entry marks a partial declaration; an empty spelling marks a root. */
interface IndexerFacts extends StaticIndexFacts {
  indexerBases: Record<string, string | null>;
  conversionOwners: Record<string, true>;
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
  const constraints = new Set(
    owner.namedChildren
      .filter((child) => child.type === 'type_parameter_constraints_clause')
      .map((clause) => clause.namedChildren.find((child) => child.type === 'identifier')?.text),
  );
  const partial = owner.namedChildren.some(
    (child) => child.type === 'modifier' && child.text === 'partial',
  );
  const parameters = formals.namedChildren.filter((child) => child.type === 'type_parameter');
  facts.genericParameters[`${owner.startPosition.row + 1}:${owner.startPosition.column}`] =
    parameters.flatMap((parameter): [string, boolean][] => {
      const name =
        parameter.childForFieldName('name') ??
        parameter.namedChildren.find((child) => child.type === 'identifier');
      return name ? [[canonicalName(name.text), !partial && !constraints.has(name.text)]] : [];
    });
}

/** A preprocessor symbol is a build input. An indexer or conversion in a
 * conditional branch can be present in the compiler's active declaration. */
function containsMember(node: SyntaxNode, kind: string): boolean {
  return (
    node.type === kind ||
    (node.type.startsWith('preproc_') &&
      node.namedChildren.some((child) => containsMember(child, kind)))
  );
}

export function recordIndexerBase(
  facts: IndexerFacts,
  nodes: Readonly<Record<string, SyntaxNode>>,
): void {
  const local = nodes['@scope.function'];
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
  const members = owner.childForFieldName('body')?.namedChildren;
  if (
    members?.some(
      (member) =>
        member.type.startsWith('preproc_') && containsMember(member, 'indexer_declaration'),
    )
  )
    facts.indexerBases[key] = null;
  if (members?.some((member) => containsMember(member, 'conversion_operator_declaration')))
    facts.conversionOwners[key] = true;
}

export function collectCsharpIndexerBases(filePath: string): IndexerFacts | undefined {
  if (pending?.filePath !== filePath) return;
  const { facts } = pending;
  pending = undefined;
  if (Object.keys(facts.indexerBases).length) return facts;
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
  const files = basesByTree.get(tree);
  for (let at = tree.getScope(scope); at; at = tree.getParent(at.id)) {
    const parameters = files?.get(at.filePath)?.genericParameters?.[
      `${at.range.startLine}:${at.range.startCol}`
    ];
    const parameter = parameters?.find(([declared]) => declared === name);
    if (parameter) return parameter[1];
  }
  return false;
}
