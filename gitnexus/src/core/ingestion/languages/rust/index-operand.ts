import type {
  DefId,
  ImportEdge,
  IndexOperand,
  NameClaimResult,
  ParsedFile,
  Range,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import { indexAccessRoute } from '../../scope-resolution/passes/index-access.js';
import { indexOnlyElementType } from '../../type-extractors/shared.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { extractTemplateArguments } from '../../utils/template-arguments.js';

const INDEX_LITERAL_TYPES: Readonly<Record<string, string>> = {
  string_literal: '&str',
  raw_string_literal: '&str',
  char_literal: 'char',
  boolean_literal: 'bool',
  float_literal: 'f64',
};
const INTEGER_SUFFIX = /(?:[iu](?:8|16|32|64|128|size))$/;
const NON_USIZE = /^(?:[iu](?:8|16|32|64|128)|isize|f32|f64|char|bool|&str|<negative>)$/;
const STANDARD_COLLECTION =
  /^(?:(?:::)?(std|alloc)::(?:vec|collections)::)?(Vec|VecDeque|HashMap|BTreeMap)\s*</;
const SLICE_REFERENCE = /^&\s*(?:'\w+\s+)?(?:mut\s+)?/;

function isNegativeNumber(node: SyntaxNode): boolean {
  if (node.type !== 'unary_expression' || node.firstChild?.type !== '-') return false;
  const literal = node.firstNamedChild?.type;
  return literal === 'integer_literal' || literal === 'float_literal';
}

export function rustIndexOperand(subscript: SyntaxNode): IndexOperand | undefined {
  const operand = subscript.lastNamedChild;
  if (!operand) return undefined;
  if (isNegativeNumber(operand)) return { kind: 'literal', value: '<negative>' };
  if (operand.type === 'identifier') return { kind: 'binding', value: operand.text };
  if (operand.type === 'reference_expression') {
    const inner = operand.childForFieldName('value');
    if (inner?.type === 'identifier') return { kind: 'literal', value: '<borrow>.' + inner.text };
  }
  if (operand.type === 'range_expression') {
    const field = subscript.parent?.childForFieldName('field');
    return { kind: 'literal', value: field ? `<range>.${field.text}` : '<range>' };
  }
  if (operand.type === 'integer_literal') {
    // An unsuffixed integer literal takes its type from the index operation.
    return { kind: 'literal', value: INTEGER_SUFFIX.exec(operand.text)?.[0] ?? '<integer>' };
  }
  const value = INDEX_LITERAL_TYPES[operand.type];
  return value === undefined ? undefined : { kind: 'literal', value };
}

const IMPORT_SCOPES = new Set(['source_file', 'declaration_list', 'block']);

/** A glob can shadow the prelude's Vec even when its external crate is absent
 * from the graph. Rust imports apply throughout their declaring block. */
export function rustIndexOperandForFile(root: SyntaxNode, source: string): typeof rustIndexOperand {
  if (!source.includes('*')) return rustIndexOperand;
  const wildcardScopes = new Set<number>();
  for (const wildcard of root.descendantsOfType('use_wildcard')) {
    let owner = wildcard.parent;
    while (owner && !IMPORT_SCOPES.has(owner.type)) owner = owner.parent;
    if (owner) wildcardScopes.add(owner.id);
  }
  if (wildcardScopes.size === 0) return rustIndexOperand;
  return (subscript) => {
    let scope: SyntaxNode | null = subscript;
    while (scope) {
      if (wildcardScopes.has(scope.id)) return undefined;
      scope = scope.parent;
    }
    return rustIndexOperand(subscript);
  };
}

const standardIndexImports = new WeakMap<ImportEdge, string>();
const STANDARD_COLLECTION_PATH =
  /^(?:::)?(std|alloc)::(?:vec::Vec|collections::(?:VecDeque|BTreeMap|HashMap))$/;
const importPosition = (name: string, range: Range) =>
  `${name}@${range.startLine}:${range.startCol}`;

function standardImportRoots(parsed: ParsedFile): Map<string, string> {
  const standard = new Map<string, string>();
  for (const imp of parsed.parsedImports) {
    const root = STANDARD_COLLECTION_PATH.exec(imp.targetRaw)?.[1];
    if (imp.kind === 'named' && imp.atRange && root) {
      standard.set(importPosition(imp.localName, imp.atRange), root);
    }
  }
  return standard;
}

/** An unresolved standard-library import and a foreign shadow have identical
 * finalized names. Match the raw use path to its original statement once. */
export function registerRustIndexImports(parsed: ParsedFile, scopes: ScopeResolutionIndexes): void {
  const standard = standardImportRoots(parsed);
  if (standard.size === 0) return;
  for (const scope of parsed.scopes) {
    for (const edge of scopes.imports.statementsAt(scope.id) ?? []) {
      if (!edge.atRange || edge.linkStatus !== 'unresolved') continue;
      const root = standard.get(importPosition(edge.localName, edge.atRange));
      if (root) standardIndexImports.set(edge, root);
    }
  }
}

function shadowsRustCollection(
  claim: NameClaimResult,
  via: Extract<ElementAccessRoute, { kind: 'index' }>,
): boolean {
  if (claim.bindings.length || !claim.imports.length) return true;
  return claim.imports.some((edge) => {
    const root = standardIndexImports.get(edge);
    return root === undefined || via.hasDeclaration?.(root);
  });
}

function isStandardCollection(
  match: RegExpExecArray,
  via: Extract<ElementAccessRoute, { kind: 'index' }>,
): boolean {
  if (match[1]) return !via.hasDeclaration?.(match[1]);
  return !via.hasDeclaration?.(match[2], (claim) => shadowsRustCollection(claim, via));
}

/** A range selects a slice. A visible trait can supply the same method to
 * the element and the slice, including one shared default implementation. */
function borrowsPrimitiveIndex(
  type: string,
  via: Extract<ElementAccessRoute, { kind: 'index' }>,
): boolean {
  const ctx = via.declarationContext;
  if (type.startsWith('<borrow>.') && ctx) {
    const bound = indexAccessRoute(
      { kind: 'binding', value: type.slice('<borrow>.'.length) },
      ctx.useSite,
      ctx.indexes,
      {
        declaredAtScope: ctx.scope,
        lookupPosition: ctx.position,
      },
    );
    if (bound.operand?.kind !== 'type') return false;
    type = '&' + bound.operand.value;
  }
  if (!type.startsWith('&')) return false;
  const pointee = type.replace(SLICE_REFERENCE, '');
  return (pointee === 'usize' || NON_USIZE.test(pointee)) && !via.hasDeclaration?.(pointee);
}

function incompatibleSequenceKey(
  container: string,
  type: string,
  via: Extract<ElementAccessRoute, { kind: 'index' }>,
): boolean {
  if (!type.startsWith('<range>.')) return NON_USIZE.test(type) || borrowsPrimitiveIndex(type, via);
  const indexes = via.declarationContext?.indexes;
  if (!indexes || !via.hasDeclaration) return false;
  const member = type.slice('<range>.'.length);
  const element = indexOnlyElementType(container, via);
  if (!element) return false;
  return via.hasDeclaration(member, (claim) => {
    if (claim.status !== 'resolved') return false;
    const owners = claim.bindings.map(({ def }) =>
      def.ownerId === undefined ? undefined : indexes.defs.get(def.ownerId as DefId),
    );
    if (owners.some((owner) => owner?.type === 'Trait')) return false;
    return owners.some((owner) => owner?.qualifiedName === element);
  });
}

function incompatibleRustKey(
  container: string,
  via: Extract<ElementAccessRoute, { kind: 'index' }>,
): boolean {
  const key = via.operand;
  if (key === undefined) return false;
  const type = key.value.trim();
  if (key.kind === 'type' && via.hasDeclaration?.(type.replace(/^&/, ''))) return false;
  // &[T], &mut [T], and a reference with an explicit lifetime still index a slice.
  const written = container.trim().replace(SLICE_REFERENCE, '');
  if (written.startsWith('[')) return incompatibleSequenceKey(written, type, via);
  const match = STANDARD_COLLECTION.exec(written);
  if (!match || !isStandardCollection(match, via)) return false;
  if (match[2] === 'Vec' || match[2] === 'VecDeque')
    return incompatibleSequenceKey(written, type, via);
  // Standard maps index by a borrowed key. String literals are already &str;
  // a numeric, character or boolean value does not acquire a borrow here.
  return (
    type.startsWith('<range>') ||
    /^(?:<integer>|<negative>|[iu](?:8|16|32|64|128|size)|f32|f64|char|bool)$/.test(type)
  );
}

export function rustElementType(type: string, via: ElementAccessRoute): string | undefined {
  if (via.kind === 'index' && !via.operandChecked && incompatibleRustKey(type, via)) {
    return via.rejectOperand?.();
  }
  return indexOnlyElementType(type, via);
}

function rustArrayElement(written: string): string {
  const content = written.slice(1, -1).trim();
  let depth = 0;
  for (let i = 0; i < content.length; i++) {
    if (content[i] === '[') depth++;
    if (content[i] === ']') depth--;
    if (content[i] === ';' && depth === 0) return content.slice(0, i).trim();
  }
  return content;
}

/** A usize index selects one element. A local Index implementation for
 * another operand can instead select an unrelated type. */
export function rustIndexValidationElementType(
  type: string,
  via: ElementAccessRoute,
): string | undefined {
  if (via.kind !== 'index') return undefined;
  if (incompatibleRustKey(type, via)) return via.rejectOperand?.();
  const key = via.operand;
  if (!key || (key.value !== '<integer>' && key.value !== 'usize')) return undefined;
  if (key.kind === 'type' && via.hasDeclaration?.(key.value)) return undefined;
  const written = type.trim().replace(SLICE_REFERENCE, '');
  if (written.startsWith('[') && written.endsWith(']')) {
    return rustArrayElement(written);
  }
  const match = STANDARD_COLLECTION.exec(written);
  if (!match || !isStandardCollection(match, via)) return undefined;
  if (match[2] !== 'Vec' && match[2] !== 'VecDeque') return undefined;
  return extractTemplateArguments(written)?.[0];
}
