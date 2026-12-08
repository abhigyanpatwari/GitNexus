import type { IndexOperand, NameClaimResult, ParsedFile } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { extractTemplateArguments } from '../../utils/template-arguments.js';
import { CPP_STANDARD_INDEX_CONTAINER, stripCppSpecifiers } from './interpret.js';
import type { CppCaptureSideChannel } from './capture-side-channel.js';

const STRING_NODES = new Set(['string_literal', 'raw_string_literal']);

const RECEIVER_EXPRESSIONS = new Set([
  'subscript_expression',
  'field_expression',
  'call_expression',
  'parenthesized_expression',
  'argument_list',
  'expression_statement',
  'return_statement',
]);

/** Match only an expression in the function's outer block. An if-initializer,
 * nested block or lambda can introduce a distinct binding of the same name. */
function directFunctionParameters(subscript: SyntaxNode): SyntaxNode | undefined {
  let node = subscript;
  while (node.parent && RECEIVER_EXPRESSIONS.has(node.parent.type)) node = node.parent;
  const body = node.parent;
  if (body?.type !== 'compound_statement' || body.parent?.type !== 'function_definition') {
    return undefined;
  }
  const declaration = body.parent.childForFieldName('declarator');
  if (declaration?.type !== 'function_declarator') return undefined;
  return declaration.childForFieldName('parameters') ?? undefined;
}

/** Count built-in pointer/array dimensions, including references to arrays.
 * A class or a function declarator contributes no dimension of its own. */
function builtinParameterDepth(parameter: SyntaxNode, name: string): number {
  let node = parameter.childForFieldName('declarator');
  let depth = 0;
  while (node) {
    if (node.type === 'identifier') return node.text === name ? depth : 0;
    if (node.type === 'pointer_declarator' || node.type === 'array_declarator') {
      depth++;
    } else if (node.type !== 'parenthesized_declarator' && node.type !== 'reference_declarator') {
      return 0;
    }
    node = node.childForFieldName('declarator') ?? node.firstNamedChild;
  }
  return 0;
}

/** Array and multi-pointer parameters can lack a lexical type binding. Their
 * declarators still prove which subscript operations are built in. */
function cppLiteralIndex(subscript: SyntaxNode, value: string): IndexOperand {
  let receiver = subscript.childForFieldName('argument');
  let depth = 1;
  while (receiver?.type === 'subscript_expression') {
    depth++;
    receiver = receiver.childForFieldName('argument');
  }
  if (receiver?.type === 'identifier') {
    const name = receiver.text;
    const parameters = directFunctionParameters(subscript);
    if (parameters?.namedChildren.some((p) => builtinParameterDepth(p, name) >= depth)) {
      return { kind: 'rejected' };
    }
  }
  return { kind: 'literal', value };
}

export function cppIndexOperand(subscript: SyntaxNode): IndexOperand | undefined {
  const args = subscript.childForFieldName('indices');
  const operands = args?.namedChildren.filter((child) => !child.isExtra);
  if (operands?.length !== 1) return undefined;
  let operand = operands[0];
  while (operand.type === 'parenthesized_expression' && operand.namedChildCount === 1) {
    operand = operand.firstNamedChild;
  }
  if (operand.type === 'identifier') return { kind: 'binding', value: operand.text };
  if (operand.type === 'number_literal') {
    // Hex integers may contain e/E/f/F. Only p/P marks their exponent.
    const floating =
      operand.text.includes('.') ||
      (/^[+-]?0[xX]/.test(operand.text) ? /[pP]/.test(operand.text) : /[eE]/.test(operand.text));
    return floating ? cppLiteralIndex(subscript, 'double') : undefined;
  }
  if (
    STRING_NODES.has(operand.type) ||
    (operand.type === 'concatenated_string' &&
      operand.namedChildren.every((child) => STRING_NODES.has(child.type)))
  ) {
    return cppLiteralIndex(subscript, 'char*');
  }
  if (operand.type === 'null' || operand.type === 'nullptr')
    return cppLiteralIndex(subscript, 'nullptr');
  return undefined;
}

const FLOATING = /^(?:(?:long\s+)?double|float)$/;
const ARITHMETIC_MAP_KEY =
  /^(?:(?:signed|unsigned|long|short|int|char|float|double|wchar_t|char8_t|char16_t|char32_t)\b\s*)+,/;

export interface CppIndexSpecialization {
  readonly collection: string;
  readonly firstType?: string;
}

const fileSpecializations = new Map<string, CppIndexSpecialization[]>();
const workspaceSpecializations = new WeakMap<
  ScopeResolutionIndexes,
  Map<string, CppIndexSpecialization[]>
>();

function firstTypeName(written: string): string | undefined {
  const first = extractTemplateArguments(written)?.[0];
  return first && /^\w+$/.test(first) ? first : undefined;
}

export function resetCppIndexSpecializations(filePath: string): void {
  fileSpecializations.delete(filePath);
}

/** A project can explicitly specialize a standard class template and give it
 * another operator[]. The qualified declaration need not open namespace std. */
export function recordCppIndexSpecialization(node: SyntaxNode | undefined, filePath: string): void {
  if (node?.parent?.type !== 'template_declaration') return;
  const name = node.childForFieldName('name');
  if (!name) return;
  let written = name.text;
  const namespace = node.parent.parent?.parent;
  if (
    namespace?.type === 'namespace_definition' &&
    namespace.childForFieldName('name')?.text === 'std'
  ) {
    written = `std::${written}`;
  }
  const collection = CPP_STANDARD_INDEX_CONTAINER.exec(written)?.[1];
  if (!collection) return;
  const complete = node.parent.childForFieldName('parameters')?.namedChildCount === 0;
  const names = fileSpecializations.get(filePath) ?? [];
  names.push({ collection, firstType: complete ? firstTypeName(written) : undefined });
  fileSpecializations.set(filePath, names);
}

export function cppIndexSpecializations(filePath: string): readonly CppIndexSpecialization[] {
  return fileSpecializations.get(filePath) ?? [];
}

export function registerCppIndexSpecializations(
  parsed: ParsedFile,
  indexes: ScopeResolutionIndexes,
): void {
  const data = parsed.captureSideChannel as CppCaptureSideChannel | undefined;
  if (!data?.indexSpecializations) return;
  const names =
    workspaceSpecializations.get(indexes) ?? new Map<string, CppIndexSpecialization[]>();
  for (const spec of data.indexSpecializations) {
    const bucket = names.get(spec.collection) ?? [];
    bucket.push(spec);
    names.set(spec.collection, bucket);
  }
  workspaceSpecializations.set(indexes, names);
}

function mayUseCustomOperator(
  name: string,
  written: string,
  via: Extract<ElementAccessRoute, { kind: 'index' }>,
): boolean {
  const indexes = via.declarationContext?.indexes;
  if (hasCppStdShadow(via)) return true;
  const known = indexes && workspaceSpecializations.get(indexes)?.get(name);
  if (!known) return false;
  const item = firstTypeName(written);
  if (!item || !namesConcreteClass(item, via)) return true;
  // Distinct named classes cannot be the same specialization argument. An
  // alias, a partial specialization or an unbound name keeps the key unknown.
  return known.some(
    ({ firstType }) => !firstType || item === firstType || !namesConcreteClass(firstType, via),
  );
}

function namespaceShadowsStd(claim: NameClaimResult, indexes: ScopeResolutionIndexes): boolean {
  const owner = claim.scope;
  if (!owner || !claim.bindings.length) return true;
  return claim.bindings.some(({ def, origin }) => {
    if (def.type !== 'Namespace' || origin !== 'local' || owner.filePath !== def.filePath)
      return true;
    // Namespace bindings may also appear in the file-wide fallback. Only a
    // namespace declared at this lexical level is visible unqualified.
    const owns = (scope: typeof owner) => scope.ownedDefs.some((d) => d.nodeId === def.nodeId);
    if (owns(owner)) return true;
    return indexes.scopeTree.getChildren(owner.id).some((id) => {
      const child = indexes.scopeTree.getScope(id);
      return child?.kind === 'Namespace' && owns(child);
    });
  });
}

function hasCppStdShadow(via: Extract<ElementAccessRoute, { kind: 'index' }>): boolean {
  const indexes = via.declarationContext?.indexes;
  return (
    via.hasDeclaration?.('std', (claim) => !indexes || namespaceShadowsStd(claim, indexes)) === true
  );
}

function namesConcreteClass(
  name: string,
  via: Extract<ElementAccessRoute, { kind: 'index' }>,
): boolean {
  return (
    via.hasDeclaration?.(
      name,
      (claim) =>
        claim.bindings.length > 0 &&
        claim.bindings.every(
          ({ def }) =>
            (def.type === 'Class' || def.type === 'Struct') &&
            def.qualifiedName?.split('.').at(-1) === name,
        ),
    ) === true
  );
}

/** Drop trailing `&` characters and the whitespace before them. A plain scan:
 * the `\s*&+$` regex rescans every whitespace or `&` run quadratically. */
export function stripCppReferences(type: string): string {
  let end = type.length;
  while (end > 0 && type[end - 1] === '&') end--;
  return end === type.length ? type : type.slice(0, end).trimEnd();
}

export function incompatibleCppKey(
  container: string,
  via: Extract<ElementAccessRoute, { kind: 'index' }>,
): boolean {
  if (via.operand === undefined) return false;
  const type = stripCppReferences(stripCppSpecifiers(via.operand.value)).trim();
  const nullType = type === 'std::nullptr_t' && !hasCppStdShadow(via);
  const pointer = type.endsWith('*') || type === 'nullptr' || nullType;
  if (container.endsWith('*')) return pointer || FLOATING.test(type);
  // A standard container's size_type parameter accepts floating-point
  // conversions. Built-in pointer indexing instead requires an integral key.
  const standard = CPP_STANDARD_INDEX_CONTAINER.exec(container);
  if (!pointer || !standard || mayUseCustomOperator(standard[1], container, via)) return false;
  if (!standard[1].endsWith('map')) return true;
  // A bool key accepts an implicit pointer-to-bool conversion.
  return ARITHMETIC_MAP_KEY.test(container.slice(standard[0].length).trimStart());
}

/** Validation can follow a nested standard collection whose inner spelling
 * is not a class. A specialization may supply a different operator[]. */
export function cppIndexValidationElementType(
  type: string,
  via: ElementAccessRoute,
): string | undefined {
  if (via.kind !== 'index') return undefined;
  const written = stripCppSpecifiers(type);
  if (incompatibleCppKey(written, via)) return via.rejectOperand?.();
  if (written.endsWith('*')) return written.slice(0, -1).trim();
  const collection = CPP_STANDARD_INDEX_CONTAINER.exec(written)?.[1];
  if (!collection || mayUseCustomOperator(collection, written, via)) return undefined;
  const elements = extractTemplateArguments(written);
  return elements?.[collection.endsWith('map') ? 1 : 0];
}
