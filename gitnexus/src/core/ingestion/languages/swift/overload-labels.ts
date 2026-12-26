import type { ParsedFile, Range, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { swiftMethodConfig } from '../../method-extractors/configs/swift.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { canonicalName } from './identifiers.js';
import {
  hasSwiftDefault,
  isVariadicParameter,
  swiftExternalParameterLabel,
} from './parameter-shape.js';

type ParameterKind = 'required' | 'default' | 'variadic';

interface SwiftOverloadLabels {
  readonly argumentsByPosition: Record<string, readonly string[]>;
  readonly argumentNamesByPosition?: Record<string, readonly string[]>;
  readonly specializedTypesByPosition?: Record<string, readonly string[]>;
  readonly parametersByPosition: Record<string, readonly string[]>;
  readonly kindsByPosition: Record<string, readonly ParameterKind[]>;
  readonly memberAccessByPosition?: Record<string, SwiftMemberAccess>;
  /** Explicit private members require an enclosing owner. A private
   * extension only supplies a file-level access default to its members. */
  readonly ownerPrivateByPosition?: Record<string, true>;
}

type SwiftMemberAccess = 'private' | 'fileprivate' | 'internal' | 'package' | 'public' | 'open';

// The scope extractor and its side-channel collector run synchronously for
// one file. Keep only that capture until the collector attaches it to ParsedFile.
let currentCapture: { filePath: string; labels: SwiftOverloadLabels } | undefined;

export function beginSwiftOverloadLabelCapture(filePath: string): SwiftOverloadLabels {
  const labels = {
    argumentsByPosition: {},
    argumentNamesByPosition: {},
    specializedTypesByPosition: {},
    parametersByPosition: {},
    kindsByPosition: {},
    memberAccessByPosition: {},
    ownerPrivateByPosition: {},
  };
  currentCapture = { filePath, labels };
  return labels;
}

export function collectSwiftOverloadLabels(filePath: string): SwiftOverloadLabels | undefined {
  const captured = currentCapture;
  currentCapture = undefined;
  if (captured?.filePath !== filePath) return undefined;
  const { labels } = captured;
  if (
    Object.keys(labels.argumentsByPosition).length > 0 ||
    Object.keys(labels.parametersByPosition).length > 0 ||
    Object.keys(labels.memberAccessByPosition ?? {}).length > 0
  )
    return labels;
  return undefined;
}

function parameterKind(node: SyntaxNode): ParameterKind {
  if (isVariadicParameter(node)) return 'variadic';
  return hasSwiftDefault(node) ? 'default' : 'required';
}

// Keep the full spelling for direct, fixed-arity generic overloads. The normal
// signature contains the nominal type only, e.g. Box for both Box<Int> and Box<String>.
function captureSpecializedTypes(
  labels: SwiftOverloadLabels,
  declaration: SyntaxNode,
  range: Range,
): void {
  if (!labels.specializedTypesByPosition || declaration.parent?.type !== 'source_file') return;
  if (declaration.namedChildren.some((child) => child.type === 'type_parameters')) return;
  const params = swiftMethodConfig.extractParameters?.(declaration) ?? [];
  const types = params.map((param) => param.rawType ?? '');
  if (types.some((type) => type.includes('<')) && types.every(Boolean))
    labels.specializedTypesByPosition[positionKey(range)] = types;
}

export function captureSwiftParameterLabels(
  labels: SwiftOverloadLabels,
  declaration: SyntaxNode,
  range: Range,
): void {
  const declared = explicitSwiftAccess(declaration);
  const access = swiftMemberAccess(declaration, declared);
  if (access !== undefined && labels.memberAccessByPosition !== undefined) {
    labels.memberAccessByPosition[positionKey(range)] = access;
  }
  if (labels.ownerPrivateByPosition && declared === 'private')
    labels.ownerPrivateByPosition[positionKey(range)] = true;
  const parameters: string[] = [];
  const kinds: ParameterKind[] = [];
  for (const node of declaration.namedChildren) {
    if (node.type !== 'parameter') continue;
    const label = swiftExternalParameterLabel(node);
    if (label === undefined) return;
    parameters.push(label);
    kinds.push(parameterKind(node));
  }
  if (kinds.some((kind) => kind !== 'required')) labels.kindsByPosition[positionKey(range)] = kinds;
  else if (parameters.length) captureSpecializedTypes(labels, declaration, range);
  if (parameters.length > 0) labels.parametersByPosition[positionKey(range)] = parameters;
}

function swiftMemberAccess(
  declaration: SyntaxNode,
  memberAccess: SwiftMemberAccess | undefined,
): SwiftMemberAccess | undefined {
  if (declaration.hasError) return undefined;
  const enclosing = declaration.parent?.parent;
  if (declaration.parent?.type === 'source_file') return memberAccess ?? 'internal';
  if (enclosing?.type !== 'class_declaration') return undefined;
  if (memberAccess !== undefined) return memberAccess;
  const enclosingAccess = explicitSwiftAccess(enclosing);
  const isExtension = enclosing.children.some((child) => child.type === 'extension');
  if (isExtension && enclosingAccess !== undefined) return enclosingAccess;
  if (enclosingAccess === 'private' || enclosingAccess === 'fileprivate') return enclosingAccess;
  // Members of public types are internal by default; public extensions can
  // supply a different default as handled above.
  return 'internal';
}

function explicitSwiftAccess(node: SyntaxNode): SwiftMemberAccess | undefined {
  const modifiers = node.namedChildren.find((child) => child.type === 'modifiers');
  const access = modifiers?.namedChildren.find(
    (child) => child.type === 'visibility_modifier',
  )?.text;
  switch (access) {
    case 'private':
    case 'fileprivate':
    case 'internal':
    case 'package':
    case 'public':
    case 'open':
      return access;
    default:
      return undefined;
  }
}

export function captureSwiftArgumentLabels(
  labels: SwiftOverloadLabels,
  call: SyntaxNode,
  range: Range,
): void {
  const suffix = call.namedChildren.find((child) => child.type === 'call_suffix');
  if (suffix === undefined || suffix.hasError) return;
  const parts = suffix.namedChildren.filter((child) => !child.isExtra);
  const args = parts[0];
  // Trailing closures can omit a label and do not have a positional match.
  if (parts.length !== 1 || args?.type !== 'value_arguments') return;
  const values = args.namedChildren.filter((child) => child.type === 'value_argument');
  if (!values.length) return;
  const key = positionKey(range);
  labels.argumentsByPosition[key] = values.map((arg) =>
    canonicalName(arg.childForFieldName('name')?.text ?? ''),
  );
  if (!labels.argumentNamesByPosition) return;
  const names: string[] = [];
  for (const arg of values) {
    const value = arg.childForFieldName('value');
    if (value?.type !== 'simple_identifier') return;
    names.push(canonicalName(value.text));
  }
  labels.argumentNamesByPosition[key] = names;
}

// The capture-side channel is also present on worker and parse-cache replay.
// Associate it with the live index so same-path files in other runs stay separate.
const labelsByIndex = new WeakMap<ScopeResolutionIndexes, Map<string, SwiftOverloadLabels>>();

export function indexSwiftOverloadLabels(
  parsedFiles: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
): void {
  const labelsByFile = new Map<string, SwiftOverloadLabels>();
  for (const file of parsedFiles) {
    const labels = file.captureSideChannel as SwiftOverloadLabels | undefined;
    if (labels?.argumentsByPosition !== undefined && labels.parametersByPosition !== undefined)
      labelsByFile.set(file.filePath, labels);
  }
  labelsByIndex.set(indexes, labelsByFile);
}

export function swiftArgumentLabels(
  indexes: ScopeResolutionIndexes,
  filePath: string,
  range: Range,
): readonly string[] | undefined {
  return labelsByIndex.get(indexes)?.get(filePath)?.argumentsByPosition[positionKey(range)];
}

export function swiftArgumentNames(
  indexes: ScopeResolutionIndexes,
  filePath: string,
  range: Range,
) {
  return labelsByIndex.get(indexes)?.get(filePath)?.argumentNamesByPosition?.[positionKey(range)];
}

/**
 * External argument labels of a declaration, one per parameter, with `_` as
 * an empty string (see `swiftExternalParameterLabel`). `undefined` when the
 * declaration has no parameters or its labels were not captured.
 */
export function swiftParameterLabels(
  indexes: ScopeResolutionIndexes,
  def: SymbolDefinition,
): readonly string[] | undefined {
  if (!def.declarationRange) return undefined;
  return labelsByIndex.get(indexes)?.get(def.filePath)?.parametersByPosition[
    positionKey(def.declarationRange)
  ];
}

export function swiftSpecializedTypes(indexes: ScopeResolutionIndexes, def: SymbolDefinition) {
  if (!def.declarationRange) return undefined;
  return labelsByIndex.get(indexes)?.get(def.filePath)?.specializedTypesByPosition?.[
    positionKey(def.declarationRange)
  ];
}

export function swiftRequiresPrivateOwner(
  indexes: ScopeResolutionIndexes,
  candidate: SymbolDefinition,
): boolean | undefined {
  const range = candidate.declarationRange;
  const owners = labelsByIndex.get(indexes)?.get(candidate.filePath)?.ownerPrivateByPosition;
  if (!range || !owners) return;
  return owners[positionKey(range)] === true;
}

export function swiftMemberAccessOf(
  indexes: ScopeResolutionIndexes,
  candidate: SymbolDefinition,
): SwiftMemberAccess | undefined {
  if (candidate.declarationRange === undefined) return undefined;
  return labelsByIndex.get(indexes)?.get(candidate.filePath)?.memberAccessByPosition?.[
    positionKey(candidate.declarationRange)
  ];
}

function nextLabelPositions(
  positions: ReadonlySet<number>,
  parameter: string,
  kind: ParameterKind,
  labels: readonly string[],
): Set<number> {
  const next = new Set<number>();
  for (const pos of positions) {
    if (kind !== 'required') next.add(pos);
    if (labels[pos] !== parameter) continue;
    next.add(pos + 1);
    if (kind === 'variadic') {
      for (let i = pos + 1; labels[i] === ''; i++) next.add(i + 1);
    }
  }
  return next;
}

export function swiftLabelsMatch(
  indexes: ScopeResolutionIndexes,
  candidate: SymbolDefinition,
  labels: readonly string[],
): boolean {
  const range = candidate.declarationRange;
  if (range === undefined) return true;
  const facts = labelsByIndex.get(indexes)?.get(candidate.filePath);
  if (!facts) return true;
  const key = positionKey(range);
  const parameters = facts.parametersByPosition[key];
  if (!parameters) return true;
  const kinds = facts.kindsByPosition?.[key];
  if (!kinds) {
    return (
      parameters.length === labels.length &&
      parameters.every((parameter, index) => parameter === labels[index])
    );
  }
  // Keep each possible argument position. Only a parameter with a written
  // default or a variadic parameter can be skipped. Additional variadic
  // arguments carry no label even when the first argument is labelled.
  let positions = new Set([0]);
  for (const [index, parameter] of parameters.entries()) {
    const next = nextLabelPositions(positions, parameter, kinds[index], labels);
    if (!next.size) return false;
    positions = next;
  }
  return positions.has(labels.length);
}

function positionKey(range: Range): string {
  return `${range.startLine}:${range.startCol}`;
}
