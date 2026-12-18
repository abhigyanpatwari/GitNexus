/**
 * Shared planning orchestration and emission for synthetic JVM accessors.
 *
 * Language adapters discover accessor plans. This module owns method-collision
 * policy, graph emission, and scope captures without naming any language.
 */
import type Parser from 'tree-sitter';
import type { Capture, CaptureMatch } from 'gitnexus-shared';
import { EdgeConfidence } from 'gitnexus-shared';
import { toZeroBasedLine } from '../../utils/line-base.js';

export type SyntheticVisibility = 'public' | 'protected' | 'private' | 'package';
export type MethodNameMatching = 'exact' | 'case-folded';

export interface ExistingMethodIndex {
  readonly matching: MethodNameMatching;
  readonly aritiesByName: Map<string, Set<number>>;
  readonly arityRangesByName: Map<string, Array<{ min: number; max: number }>>;
}

export function createExistingMethodIndex(matching: MethodNameMatching): ExistingMethodIndex {
  return { matching, aritiesByName: new Map(), arityRangesByName: new Map() };
}

function methodKey(index: ExistingMethodIndex, name: string): string {
  return index.matching === 'case-folded' ? name.toLowerCase() : name;
}

export function rememberExistingMethod(
  index: ExistingMethodIndex,
  name: string,
  arity: number,
): void {
  const key = methodKey(index, name);
  let arities = index.aritiesByName.get(key);
  if (!arities) {
    arities = new Set();
    index.aritiesByName.set(key, arities);
  }
  arities.add(arity);
}

export function rememberExistingMethodRange(
  index: ExistingMethodIndex,
  name: string,
  min: number,
  max: number,
): void {
  if (min === max) {
    rememberExistingMethod(index, name, min);
    return;
  }
  const key = methodKey(index, name);
  const ranges = index.arityRangesByName.get(key) ?? [];
  ranges.push({ min, max });
  index.arityRangesByName.set(key, ranges);
}

export function hasExistingMethod(
  index: ExistingMethodIndex,
  name: string,
  arity: number,
): boolean {
  const key = methodKey(index, name);
  if (index.aritiesByName.get(key)?.has(arity) === true) return true;
  return (
    index.arityRangesByName.get(key)?.some((range) => range.min <= arity && arity <= range.max) ===
    true
  );
}

export interface SyntheticAccessorSymbol {
  filePath: string;
  name: string;
  nodeId: string;
  type: 'Method';
  ownerId: string;
  qualifiedName: string;
  parameterCount: number;
  requiredParameterCount: number;
  parameterTypes: string[];
  returnType: string;
  visibility: SyntheticVisibility;
  isStatic: boolean;
  isAbstract: boolean;
  isFinal: boolean;
}

export interface SyntheticAccessorNode {
  id: string;
  label: 'Method';
  properties: {
    name: string;
    filePath: string;
    startLine: number;
    endLine: number;
    language: string;
    isExported: boolean;
    synthetic: string;
    visibility: SyntheticVisibility;
    isStatic: boolean;
    returnType: string;
    parameterTypes: string[];
    parameterCount: number;
    qualifiedName: string;
  };
}

export interface SyntheticAccessorRelationship {
  id: string;
  sourceId: string;
  targetId: string;
  type: 'HAS_METHOD';
  confidence: number;
  reason: string;
}

export interface SyntheticAccessorResult {
  symbols: SyntheticAccessorSymbol[];
  nodes: SyntheticAccessorNode[];
  relationships: SyntheticAccessorRelationship[];
}

export interface PlannedJvmAccessor {
  kind: 'getter' | 'setter';
  name: string;
  returnType: string;
  parameterTypes: string[];
  visibility: SyntheticVisibility;
  isStatic: boolean;
  isAbstract: boolean;
  startLine: number;
  endLine: number;
  declaratorNode: Parser.SyntaxNode;
}

export interface PlannedJvmAccessorOwner {
  node: Parser.SyntaxNode;
  name: string;
  accessors: readonly PlannedJvmAccessor[];
}

interface JvmAccessorSynthesisConfig {
  language: string;
  synthetic: string;
  planOwners(rootNode: Parser.SyntaxNode): readonly PlannedJvmAccessorOwner[];
}

export interface JvmAccessorSynthesis {
  synthesize(
    tree: Parser.Tree,
    filePath: string,
    classOwnersById: ReadonlyMap<number, string>,
  ): SyntheticAccessorResult;
  captures(rootNode: Parser.SyntaxNode): CaptureMatch[];
}

export function createJvmAccessorSynthesis(
  config: JvmAccessorSynthesisConfig,
): JvmAccessorSynthesis {
  return {
    synthesize(tree, filePath, classOwnersById) {
      const result = emptySyntheticAccessorResult();
      for (const owner of config.planOwners(tree.rootNode)) {
        const ownerId = classOwnersById.get(owner.node.id);
        if (!ownerId) continue;
        emitPlannedAccessors({
          planned: owner.accessors,
          filePath,
          ownerId,
          idPrefix: ownerIdNamePrefix(ownerId, filePath, owner.name),
          language: config.language,
          synthetic: config.synthetic,
          result,
        });
      }
      return result;
    },
    captures(rootNode) {
      return capturesForPlannedAccessors(config.planOwners(rootNode));
    },
  };
}

function emptySyntheticAccessorResult(): SyntheticAccessorResult {
  return { symbols: [], nodes: [], relationships: [] };
}

function ownerIdNamePrefix(ownerId: string, filePath: string, fallback: string): string {
  const needle = `Class:${filePath}:`;
  if (ownerId.startsWith(needle)) return ownerId.slice(needle.length);
  const enumNeedle = `Enum:${filePath}:`;
  if (ownerId.startsWith(enumNeedle)) return ownerId.slice(enumNeedle.length);
  const ifaceNeedle = `Interface:${filePath}:`;
  if (ownerId.startsWith(ifaceNeedle)) return ownerId.slice(ifaceNeedle.length);
  return fallback;
}

export function jvmTypeSimpleName(node: Parser.SyntaxNode): string | undefined {
  const named = node.childForFieldName('name')?.text;
  if (named) return named;
  for (const child of node.namedChildren) {
    if (child.type === 'type_identifier' || child.type === 'simple_identifier') return child.text;
  }
  return undefined;
}

function emitPlannedAccessors(args: {
  planned: readonly PlannedJvmAccessor[];
  filePath: string;
  ownerId: string;
  idPrefix: string;
  language: string;
  synthetic: string;
  result: SyntheticAccessorResult;
}): void {
  const emittedIds = new Set<string>();
  for (const acc of args.planned) {
    const arity = acc.parameterTypes.length;
    const qualifiedName = `${args.idPrefix}.${acc.name}`;
    const nodeId = `Method:${args.filePath}:${qualifiedName}#${arity}`;
    if (emittedIds.has(nodeId)) continue;
    emittedIds.add(nodeId);
    args.result.nodes.push({
      id: nodeId,
      label: 'Method',
      properties: {
        name: acc.name,
        filePath: args.filePath,
        startLine: toZeroBasedLine(acc.startLine),
        endLine: toZeroBasedLine(acc.endLine),
        language: args.language,
        isExported: false,
        synthetic: args.synthetic,
        visibility: acc.visibility,
        isStatic: acc.isStatic,
        returnType: acc.returnType,
        parameterTypes: acc.parameterTypes,
        parameterCount: arity,
        qualifiedName,
      },
    });
    args.result.symbols.push({
      filePath: args.filePath,
      name: acc.name,
      nodeId,
      type: 'Method',
      ownerId: args.ownerId,
      qualifiedName,
      parameterCount: arity,
      requiredParameterCount: arity,
      parameterTypes: acc.parameterTypes,
      returnType: acc.returnType,
      visibility: acc.visibility,
      isStatic: acc.isStatic,
      isAbstract: acc.isAbstract,
      isFinal: false,
    });
    args.result.relationships.push({
      id: `HAS_METHOD:${args.ownerId}->${nodeId}`,
      sourceId: args.ownerId,
      targetId: nodeId,
      type: 'HAS_METHOD',
      confidence: EdgeConfidence.memberOwnership,
      reason: acc.kind === 'getter' ? `${args.synthetic}-getter` : `${args.synthetic}-setter`,
    });
  }
}

function accessorCapture(name: string, acc: PlannedJvmAccessor, text: string): Capture {
  const node = acc.declaratorNode;
  const startLine = node.startPosition.row + 1;
  const startCol = node.startPosition.column;
  const endLine = node.endPosition.row + 1;
  const endCol = acc.kind === 'getter' ? node.endPosition.column : startCol;
  return { name, range: { startLine, startCol, endLine, endCol }, text };
}

function capturesForPlannedAccessors(owners: readonly PlannedJvmAccessorOwner[]): CaptureMatch[] {
  const captures: CaptureMatch[] = [];
  for (const owner of owners) {
    const enclosing = owner.name;
    const emitted = new Set<string>();
    for (const acc of owner.accessors) {
      const arity = String(acc.parameterTypes.length);
      const qualifiedName = `${enclosing}.${acc.name}`;
      const identity = `${qualifiedName}#${arity}`;
      if (emitted.has(identity)) continue;
      emitted.add(identity);
      // Generated accessors have no lexical body. A getter and setter share
      // the field anchor; function scopes there would nest and hide their
      // bindings inside each other instead of exposing them on the class.
      captures.push({
        '@declaration.method': accessorCapture('@declaration.method', acc, acc.name),
        '@declaration.name': accessorCapture('@declaration.name', acc, acc.name),
        '@declaration.qualified_name': accessorCapture(
          '@declaration.qualified_name',
          acc,
          qualifiedName,
        ),
        '@declaration.parameter-count': accessorCapture('@declaration.parameter-count', acc, arity),
        '@declaration.required-parameter-count': accessorCapture(
          '@declaration.required-parameter-count',
          acc,
          arity,
        ),
        '@declaration.return-type': accessorCapture(
          '@declaration.return-type',
          acc,
          acc.returnType,
        ),
        '@declaration.is-synthetic': accessorCapture('@declaration.is-synthetic', acc, 'true'),
      });
    }
  }
  return captures;
}
