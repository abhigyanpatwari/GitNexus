/**
 * C++17/20 Class Template Argument Deduction (CTAD) & user-defined deduction
 * guides (`[over.match.class.deduct]`, `[temp.deduct.guide]`, issue #1896).
 *
 * Per-file AST facts are captured once during `emitCppScopeCaptures` into plain
 * JSON-cloneable side-channel records (so worker-pool parsing and warm parse
 * caches replay without re-parsing). Workspace-wide synthesis runs in
 * `populateCppCtadBindings` during `populateNamespaceSiblings`, where headers,
 * class templates, constructors, and user deduction guides across `#include`s
 * are all visible and `Scope.typeBindings` is mutable (Invariant I6).
 */

import type {
  ParameterTypeClass,
  ParsedFile,
  Range,
  ReferenceSite,
  Scope,
  ScopeId,
  SymbolDefinition,
  TypeRef,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import { classifyCppParameterType } from './arity-metadata.js';
import { cppDeducedTemplateArgument, type CppSameType } from './constraint-filter.js';
import { normalizeCppTypeName } from './interpret.js';
import { CPP_DECLARATOR_LAYERS } from './query.js';
import { compareCppConversions, cppStandardConversionRank } from './standard-conversions.js';
import { characterLiteralType, stringLiteralElementType } from './string-literal.js';
import { mentionsBaseParameter } from './template-parameters.js';
import {
  canonicalCppTypeTerm,
  isCppPatternMoreSpecialized,
  parseCppTypeTerm,
  unifyCppTypePattern,
  type CppTypeTerm,
} from './template-specialization.js';
import { findReceiverTypeBinding, isClassLike } from '../../scope-resolution/scope/walkers.js';

type NumberLiteralClassifier = (raw: string) => ParameterTypeClass | undefined;

export interface CppCtadArgFact {
  readonly known: boolean;
  /** Type spelling used for deduction (`int`, `double`, `const char*`, `int*`, `const int*`, `User`). */
  readonly typeSpelling: string;
  readonly identName?: string;
}

export interface CppCtadSiteFact {
  readonly varName: string;
  readonly writtenType: string;
  /** Lexical namespace, including every component of a nested namespace definition. */
  readonly enclosingNamespace?: string;
  /** The initializer constructs a pointer with new. */
  readonly allocated?: true;
  readonly declRange: Range;
  readonly isBracedInit: boolean;
  readonly args: readonly CppCtadArgFact[];
}

export interface CppCtorPatternFact {
  readonly paramPatterns: readonly string[];
  readonly requiredParamCount: number;
}

export interface CppClassCtadShapeFact {
  readonly className: string;
  readonly enclosingNamespace: string;
  readonly templateParams: readonly string[];
  readonly templateParamDefaults: { readonly [paramName: string]: string };
  readonly constructors: readonly CppCtorPatternFact[];
  readonly aggregateFieldTypes: readonly string[];
}

export interface CppDeductionGuideFact {
  readonly className: string;
  readonly enclosingNamespace: string;
  readonly templateParams: readonly string[];
  readonly paramPatterns: readonly string[];
  readonly requiredParamCount: number;
  readonly targetTemplateArgs: readonly string[];
}

export interface CppCtadSideChannel {
  readonly sites: readonly CppCtadSiteFact[];
  readonly classShapes: readonly CppClassCtadShapeFact[];
  readonly deductionGuides: readonly CppDeductionGuideFact[];
}

const EMPTY_SIDE_CHANNEL: CppCtadSideChannel = {
  sites: [],
  classShapes: [],
  deductionGuides: [],
};

const capturedCtadByFile = new Map<string, CppCtadSideChannel>();

export function clearCppCtadState(): void {
  capturedCtadByFile.clear();
}

export function collectCppCtadSideChannel(filePath: string): CppCtadSideChannel {
  return capturedCtadByFile.get(filePath) ?? EMPTY_SIDE_CHANNEL;
}

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function validCtor(ctor: CppCtorPatternFact): boolean {
  return (
    stringList(ctor?.paramPatterns) &&
    Number.isInteger(ctor.requiredParamCount) &&
    ctor.requiredParamCount >= 0 &&
    ctor.requiredParamCount <= ctor.paramPatterns.length
  );
}

function validCtadSite(site: CppCtadSiteFact): boolean {
  return (
    typeof site?.varName === 'string' &&
    typeof site.writtenType === 'string' &&
    (site.enclosingNamespace === undefined || typeof site.enclosingNamespace === 'string') &&
    (site.allocated === undefined || site.allocated === true) &&
    typeof site.isBracedInit === 'boolean' &&
    Number.isInteger(site.declRange?.startLine) &&
    Number.isInteger(site.declRange?.startCol) &&
    Number.isInteger(site.declRange?.endLine) &&
    Number.isInteger(site.declRange?.endCol) &&
    Array.isArray(site.args) &&
    site.args.every(
      (arg: CppCtadArgFact) =>
        typeof arg?.known === 'boolean' &&
        typeof arg.typeSpelling === 'string' &&
        (arg.identName === undefined || typeof arg.identName === 'string'),
    )
  );
}

function validClassShape(shape: CppClassCtadShapeFact): boolean {
  return (
    typeof shape?.className === 'string' &&
    typeof shape.enclosingNamespace === 'string' &&
    stringList(shape.templateParams) &&
    stringList(shape.aggregateFieldTypes) &&
    !!shape.templateParamDefaults &&
    typeof shape.templateParamDefaults === 'object' &&
    !Array.isArray(shape.templateParamDefaults) &&
    stringList(Object.values(shape.templateParamDefaults)) &&
    Array.isArray(shape.constructors) &&
    shape.constructors.every(validCtor)
  );
}

function validGuide(guide: CppDeductionGuideFact): boolean {
  return (
    validCtor(guide) &&
    typeof guide.className === 'string' &&
    typeof guide.enclosingNamespace === 'string' &&
    stringList(guide.templateParams) &&
    stringList(guide.targetTemplateArgs)
  );
}

/** A missing or malformed worker result must also invalidate the previous file's facts. */
export function applyCppCtadSideChannel(
  filePath: string,
  data: CppCtadSideChannel | undefined,
): void {
  if (
    !data ||
    !Array.isArray(data.sites) ||
    !data.sites.every(validCtadSite) ||
    !Array.isArray(data.classShapes) ||
    !data.classShapes.every(validClassShape) ||
    !Array.isArray(data.deductionGuides) ||
    !data.deductionGuides.every(validGuide) ||
    (data.sites.length === 0 && data.classShapes.length === 0 && data.deductionGuides.length === 0)
  ) {
    capturedCtadByFile.delete(filePath);
    return;
  }
  capturedCtadByFile.set(filePath, data);
}

const PRIMITIVE_AND_PLACEHOLDER_TYPES = new Set([
  'auto',
  'decltype(auto)',
  'void',
  'bool',
  'char',
  'wchar_t',
  'char8_t',
  'char16_t',
  'char32_t',
  'short',
  'int',
  'long',
  'signed',
  'unsigned',
  'float',
  'double',
  'size_t',
  'ptrdiff_t',
  'nullptr_t',
]);

const STL_HOMOGENEOUS_CONTAINERS = new Set([
  'vector',
  'deque',
  'list',
  'forward_list',
  'set',
  'multiset',
  'unordered_set',
  'unordered_multiset',
]);

/**
 * Infer homogeneous/positional template arguments for a local declaration AST
 * statement (`std::vector v{1, 2, 3};` or in-file template `Box b{42};`), used
 * when `v` is immediately passed into a function call `g(v)` in the same file.
 */
export function inferLocalCppCtadTemplateArguments(
  declStmt: SyntaxNode,
  templates: ReadonlyMap<string, LocalTemplates>,
  lookupIdentifierSpelling: (identNode: SyntaxNode) => string,
  numberLiteralClass: NumberLiteralClassifier,
): string[] | undefined {
  const typeNode = declStmt.childForFieldName('type');
  const declarator = declStmt.childForFieldName('declarator');
  if (typeNode === null || declarator === null || declarator.type !== 'init_declarator') {
    return undefined;
  }
  const writtenType = typeNode.text.trim();
  if (writtenType.includes('<') || PRIMITIVE_AND_PLACEHOLDER_TYPES.has(writtenType)) {
    return undefined;
  }
  const parsedInit = extractDeclarationCtadInit(writtenType, declarator);
  if (parsedInit === null) return undefined;

  const args = parsedInit.argNodes.map((n) =>
    classifyCtadArgNode(n, lookupIdentifierSpelling, numberLiteralClass),
  );
  if (args.some((a) => !a.known)) return undefined;

  return localTemplateArguments(writtenType, args, parsedInit.isBracedInit, templates, declStmt);
}

function localTemplateArguments(
  writtenType: string,
  args: readonly CppCtadArgFact[],
  isBracedInit: boolean,
  templates: ReadonlyMap<string, LocalTemplates>,
  declaration: SyntaxNode,
): string[] | undefined {
  const { qualifier, tail } = splitQualifier(writtenType);
  const local = templates.get(tail);
  const enclosingNs = local ? declarationNamespace(declaration) : '';
  const namespaces = ctadNamespaces(qualifier, writtenType.startsWith('::') ? '' : enclosingNs);
  const visible = local && filterByNamespace(local.shapes, local.guides, namespaces);
  if (!visible) {
    const external = deduceExternalStlCtad(qualifier, tail, args);
    return external ? [...external] : undefined;
  }
  const { owner, shapes, guides } = visible;
  const selected = guideOrCopy(tail, owner, enclosingNs, args, local.shapes, guides);
  if (selected === 'ambiguous') return undefined;
  if (selected) return [...selected];
  if (args.length === 0) return defaultTemplateArguments(shapes[0])?.slice();
  const deduced = shapes.length === 1 && deduceFromPrimaryShape(shapes[0], args, isBracedInit);
  return deduced ? [...deduced] : undefined;
}

function declarationNamespace(node: SyntaxNode): string {
  const names: string[] = [];
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.type !== 'namespace_definition') continue;
    const name = parent.childForFieldName('name')?.text.replaceAll('::', '.').trim();
    if (name) names.push(name);
  }
  names.reverse();
  return names.join('.');
}

const CTAD_TYPE_CONTAINERS: ReadonlySet<string> = new Set([
  'translation_unit',
  'namespace_definition',
  'declaration_list',
  'linkage_specification',
  'preproc_if',
  'preproc_ifdef',
  'preproc_elif',
  'preproc_elifdef',
  'preproc_else',
  'template_declaration',
  'class_specifier',
  'struct_specifier',
  'field_declaration_list',
]);

const CTAD_WALK_CONTAINERS: ReadonlySet<string> = new Set([
  ...CTAD_TYPE_CONTAINERS,
  'function_definition',
  'compound_statement',
  'if_statement',
  'for_statement',
  'for_range_loop',
  'while_statement',
  'do_statement',
  'switch_statement',
  'case_statement',
  'try_statement',
  'catch_clause',
  'lambda_expression',
]);

interface CtadFrame {
  node: SyntaxNode;
  ns: string;
}

function pushCtadChildren(stack: CtadFrame[], node: SyntaxNode, ns: string): void {
  if (!CTAD_WALK_CONTAINERS.has(node.type)) return;
  const namespace = node.type === 'namespace_definition';
  if (namespace) {
    const segment = node.childForFieldName('name')?.text.replaceAll('::', '.').trim();
    if (segment) ns = ns ? `${ns}.${segment}` : segment;
  }
  for (let i = node.namedChildCount - 1; i >= 0; i--) {
    const child = node.namedChild(i);
    if (child === null) continue;
    const declaration =
      !namespace &&
      (child.type === 'declaration' ||
        child.type === 'ERROR' ||
        (child.type === 'expression_statement' && CTAD_TYPE_CONTAINERS.has(node.type)));
    if (declaration || CTAD_WALK_CONTAINERS.has(child.type)) stack.push({ node: child, ns });
  }
}

function captureCtadTemplate(
  node: SyntaxNode,
  ns: string,
  classShapes: CppClassCtadShapeFact[],
): CppDeductionGuideFact | null {
  const paramList = firstDirectChild(node, 'template_parameter_list');
  const { params, defaults } = extractTemplateParamsAndDefaults(paramList);
  const classSpec =
    firstDirectChild(node, 'class_specifier') ?? firstDirectChild(node, 'struct_specifier');
  const nameNode = classSpec?.childForFieldName('name');
  if (classSpec && nameNode?.type === 'type_identifier' && params.length > 0) {
    classShapes.push(extractClassCtadShape(classSpec, nameNode.text, ns, params, defaults));
  }

  // Templated deduction guide, e.g. `template<class T> Box(T) -> Box<T>;`.
  const declaration = firstDirectChild(node, 'declaration');
  if (declaration?.childForFieldName('type') !== null) return null;
  return extractDeductionGuideFromNode(declaration, ns, params);
}

// Tree-sitter reads Box() -> Box<long> and Box(Box<int>) -> Box<long>
// as calls followed by member access. Only recover this shape
// at namespace scope, where an expression statement cannot occur.
function expressionGuide(node: SyntaxNode, ns: string): CppDeductionGuideFact | null {
  let scope = node.parent;
  while (scope?.type.startsWith('preproc_')) scope = scope.parent;
  if (scope?.type !== 'translation_unit' && scope?.type !== 'declaration_list') return null;
  const access = node.firstNamedChild;
  if (access?.type !== 'field_expression' || access.childForFieldName('operator')?.text !== '->')
    return null;
  const call = access.childForFieldName('argument');
  const name = call?.childForFieldName('function');
  const args = call?.childForFieldName('arguments')?.namedChildren.filter((n) => !n.isExtra);
  const result = access.childForFieldName('field');
  if (name?.type !== 'identifier' || !args || args.length > 1 || result?.type !== 'template_method')
    return null;
  const target = parseCppTypeTerm(result.text);
  if (target?.kind !== 'app' || target.name !== name.text) return null;
  const paramPatterns = args.map((arg) => arg.text);
  if (paramPatterns.some((pattern) => !parseCppTypeTerm(pattern))) return null;
  return {
    className: name.text,
    enclosingNamespace: ns,
    templateParams: [],
    paramPatterns,
    requiredParamCount: paramPatterns.length,
    targetTemplateArgs: target.args.map(canonicalCppTypeTerm),
  };
}

function captureCtadGuide(
  node: SyntaxNode,
  ns: string,
  classShapes: CppClassCtadShapeFact[],
): CppDeductionGuideFact | null {
  if (node.type === 'template_declaration') return captureCtadTemplate(node, ns, classShapes);
  if (node.type === 'expression_statement') return expressionGuide(node, ns);
  // Non-template guides can be parsed as a declaration with no type or an
  // ERROR recovery around `ClassName(params) -> ClassName<Args>;`.
  const untyped = node.type === 'declaration' && node.childForFieldName('type') === null;
  if (!untyped && node.type !== 'ERROR') return null;
  if (node.parent?.type === 'template_declaration') return null;
  return extractDeductionGuideFromNode(node, ns, []);
}

interface LocalTemplates {
  shapes: CppClassCtadShapeFact[];
  guides: CppDeductionGuideFact[];
}

/** Collect the same template declarations for argument capture and the
 * workspace pass, even under conditional compilation or language linkage. */
export function collectCppCtadDeclarations(root: SyntaxNode) {
  const declarations: CtadFrame[] = [];
  const classShapes: CppClassCtadShapeFact[] = [];
  const deductionGuides: CppDeductionGuideFact[] = [];

  // Pre-order walk over statement/scope containers only (skipping expression
  // subtrees, enums, and anonymous punctuation tokens for O(declarations) cost).
  const stack: CtadFrame[] = [{ node: root, ns: '' }];
  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame === undefined) continue;
    const { node, ns } = frame;

    const guide = captureCtadGuide(node, ns, classShapes);
    if (guide !== null) {
      deductionGuides.push(guide);
      continue;
    }
    if (node.type === 'declaration') {
      declarations.push(frame);
      continue;
    }
    pushCtadChildren(stack, node, ns);
  }

  const templates = new Map<string, LocalTemplates>();
  for (const shape of classShapes) {
    const entry = templates.get(shape.className) ?? { shapes: [], guides: [] };
    entry.shapes.push(shape);
    templates.set(shape.className, entry);
  }
  for (const guide of deductionGuides) {
    const entry = templates.get(guide.className) ?? { shapes: [], guides: [] };
    entry.guides.push(guide);
    templates.set(guide.className, entry);
  }
  return { declarations, classShapes, deductionGuides, templates };
}

export function captureCppCtadFacts(
  { declarations, classShapes, deductionGuides }: ReturnType<typeof collectCppCtadDeclarations>,
  filePath: string,
  lookupIdentifierSpelling: (identNode: SyntaxNode) => string,
  numberLiteralClass: NumberLiteralClassifier,
): void {
  const sites: CppCtadSiteFact[] = [];
  for (const declaration of declarations) {
    collectDeclarationCtadSites(declaration, lookupIdentifierSpelling, numberLiteralClass, sites);
  }
  applyCppCtadSideChannel(filePath, { sites, classShapes, deductionGuides });
}

function collectDeclarationCtadSites(
  { node: declNode, ns }: CtadFrame,
  lookupIdentifierSpelling: (identNode: SyntaxNode) => string,
  numberLiteralClass: NumberLiteralClassifier,
  out: CppCtadSiteFact[],
): void {
  const typeNode = declNode.childForFieldName('type');
  if (typeNode === null) return;

  for (let i = 0; i < declNode.namedChildCount; i++) {
    const child = declNode.namedChild(i);
    if (child === null || child.type !== 'init_declarator') continue;

    const parsed = extractCtadCandidate(typeNode, child);
    if (parsed === null) continue;

    // Resolving prior same-scope CTAD variables (e.g. `Box b1{42}; Box b2{b1};`)
    // happens naturally when `b1` is concrete or handled at workspace pass; here
    // classify each argument AST node conservatively.
    const args = parsed.argNodes.map((argNode) =>
      classifyCtadArgNode(argNode, lookupIdentifierSpelling, numberLiteralClass),
    );
    out.push({
      varName: parsed.varName,
      writtenType: parsed.writtenType,
      ...(ns && { enclosingNamespace: ns }),
      ...(parsed.allocated ? { allocated: parsed.allocated } : {}),
      declRange: nodeRange(declNode),
      isBracedInit: parsed.isBracedInit,
      args,
    });
  }
}

interface CtadCandidate {
  varName: string;
  writtenType: string;
  argNodes: SyntaxNode[];
  isBracedInit: boolean;
  allocated?: true;
}

function extractAutoCtadCandidate(varName: string, value: SyntaxNode): CtadCandidate | null {
  if (value.type === 'call_expression') {
    const fn = value.childForFieldName('function');
    const args = value.childForFieldName('arguments');
    if (fn === null || args === null) return null;
    if (fn.type !== 'identifier' && fn.type !== 'qualified_identifier') return null;
    const writtenType = fn.text.trim();
    if (writtenType.includes('<') || PRIMITIVE_AND_PLACEHOLDER_TYPES.has(writtenType)) return null;
    return { varName, writtenType, argNodes: listArgumentNodes(args), isBracedInit: false };
  }

  const compound = value.type === 'compound_literal_expression';
  if (!compound && value.type !== 'new_expression') return null;
  const type = value.childForFieldName('type');
  const args = compound
    ? value.childForFieldName('value')
    : (value.childForFieldName('arguments') ?? firstDirectChild(value, 'initializer_list'));
  if (type === null || args === null) return null;
  const writtenType = type.text.trim();
  if (!isBareOrQualifiedClassType(type, writtenType)) return null;
  return {
    varName,
    writtenType,
    argNodes: listArgumentNodes(args),
    isBracedInit: compound || args.type === 'initializer_list',
    ...(compound ? {} : { allocated: true }),
  };
}

function extractCtadCandidate(
  typeNode: SyntaxNode,
  initDeclarator: SyntaxNode,
): CtadCandidate | null {
  const declField = initDeclarator.childForFieldName('declarator');
  if (declField === null) return null;

  // `auto b = Box{1}` / `auto b = Box(1)` / `auto* p = new Box(1)`
  if (typeNode.type === 'placeholder_type_specifier') {
    const varName = unwrapPlainOrPointerDeclaratorName(declField);
    if (varName === null) return null;
    const valueNode = initDeclarator.childForFieldName('value');
    return valueNode === null ? null : extractAutoCtadCandidate(varName, valueNode);
  }

  // `Box b{1}` / `Box b(1)` / `Box b = {1}` / `std::vector v{1, 2, 3}` / `ns::Box b{1}`
  if (declField.type !== 'identifier') return null;
  const writtenType = typeNode.text.trim();
  if (!isBareOrQualifiedClassType(typeNode, writtenType)) return null;

  const init = extractDeclarationCtadInit(writtenType, initDeclarator);
  if (init === null) return null;
  return {
    varName: declField.text,
    writtenType,
    argNodes: init.argNodes,
    isBracedInit: init.isBracedInit,
  };
}

function extractDeclarationCtadInit(
  writtenType: string,
  initDeclarator: SyntaxNode,
): { argNodes: SyntaxNode[]; isBracedInit: boolean } | null {
  const valueNode = initDeclarator.childForFieldName('value');
  if (valueNode === null) return null;

  if (valueNode.type === 'initializer_list') {
    return { argNodes: listArgumentNodes(valueNode), isBracedInit: true };
  }
  if (valueNode.type === 'argument_list') {
    return { argNodes: listArgumentNodes(valueNode), isBracedInit: false };
  }
  if (valueNode.type === 'compound_literal_expression') {
    const rhsType = valueNode.childForFieldName('type')?.text.trim();
    const initList = valueNode.childForFieldName('value');
    if (initList === null || (rhsType !== undefined && rhsType !== writtenType)) return null;
    return { argNodes: listArgumentNodes(initList), isBracedInit: true };
  }
  if (valueNode.type === 'call_expression') {
    const callee = valueNode.childForFieldName('function')?.text.trim();
    const argList = valueNode.childForFieldName('arguments');
    if (argList === null || callee !== writtenType) return null;
    return { argNodes: listArgumentNodes(argList), isBracedInit: false };
  }
  return null;
}

function isBareOrQualifiedClassType(typeNode: SyntaxNode, writtenType: string): boolean {
  if (typeNode.type !== 'type_identifier' && typeNode.type !== 'qualified_identifier') {
    return false;
  }
  if (writtenType.includes('<') || PRIMITIVE_AND_PLACEHOLDER_TYPES.has(writtenType)) {
    return false;
  }
  return true;
}

function unwrapPlainOrPointerDeclaratorName(decl: SyntaxNode): string | null {
  let cur: SyntaxNode | null = decl;
  let hops = 4;
  while (cur !== null && hops-- > 0) {
    if (cur.type === 'identifier') return cur.text;
    if (cur.type === 'pointer_declarator' || cur.type === 'reference_declarator') {
      cur = cur.childForFieldName('declarator') ?? cur.namedChild(0);
      continue;
    }
    return null;
  }
  return null;
}

function listArgumentNodes(listNode: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let i = 0; i < listNode.childCount; i++) {
    const child = listNode.child(i);
    if (child === null) continue;
    if (
      child.type === ',' ||
      child.type === '(' ||
      child.type === ')' ||
      child.type === '{' ||
      child.type === '}'
    ) {
      continue;
    }
    out.push(child);
  }
  return out;
}

// Reference expressions denote lvalues of the referenced type (`int& r` -> `int`).
function stripReferenceSuffix(spelling: string): string {
  const trimmed = spelling.trim();
  let end = trimmed.length;
  while (end > 0 && trimmed[end - 1] === '&') end--;
  return trimmed.slice(0, end).trimEnd();
}

function classifyCtadIdentifier(node: SyntaxNode, spelling: string): CppCtadArgFact {
  if (spelling === '' || spelling === 'auto' || spelling === 'unknown') {
    return { known: false, typeSpelling: '', identName: node.text };
  }
  const typeSpelling = stripReferenceSuffix(spelling);
  return { known: typeSpelling.length > 0, typeSpelling, identName: node.text };
}

function classifyUnaryCtadArgument(
  cur: SyntaxNode,
  lookupIdentifierSpelling: (identNode: SyntaxNode) => string,
  numberLiteralClass: NumberLiteralClassifier,
): CppCtadArgFact {
  const op = cur.childForFieldName('operator') ?? cur.child(0);
  const operand = cur.childForFieldName('argument') ?? cur.namedChild(cur.namedChildCount - 1);
  if (op?.text === '&' && operand?.type === 'identifier') {
    const base = stripReferenceSuffix(lookupIdentifierSpelling(operand));
    if (base !== '' && base !== 'auto' && base !== 'unknown') {
      return { known: true, typeSpelling: `${base}*` };
    }
  }
  if (
    (op?.text === '-' || op?.text === '+') &&
    operand !== null &&
    operand.type === 'number_literal'
  ) {
    return classifyCtadArgNode(operand, lookupIdentifierSpelling, numberLiteralClass);
  }
  return { known: false, typeSpelling: '' };
}

function classifyCtadArgNode(
  node: SyntaxNode,
  lookupIdentifierSpelling: (identNode: SyntaxNode) => string,
  numberLiteralClass: NumberLiteralClassifier,
): CppCtadArgFact {
  // Unwrap redundant parens `(42)` -> `42`.
  let cur = node;
  let depth = 4;
  while (cur.type === 'parenthesized_expression' && depth-- > 0) {
    const inner = cur.namedChild(0);
    if (inner === null) break;
    cur = inner;
  }

  switch (cur.type) {
    case 'number_literal': {
      const shape = numberLiteralClass(cur.text);
      const typeSpelling = shape?.typeIdentity ?? shape?.base;
      return typeSpelling ? { known: true, typeSpelling } : { known: false, typeSpelling: '' };
    }
    case 'char_literal':
      return { known: true, typeSpelling: characterLiteralType(cur) };
    case 'true':
    case 'false':
      return { known: true, typeSpelling: 'bool' };
    case 'string_literal':
    case 'raw_string_literal':
    case 'concatenated_string': {
      // By-value deduction applies array-to-pointer conversion before matching guides.
      const element = stringLiteralElementType(
        cur.type === 'concatenated_string' ? cur.namedChildren : [cur],
      );
      return element
        ? { known: true, typeSpelling: 'const ' + element + '*' }
        : { known: false, typeSpelling: '' };
    }
    case 'null':
    case 'nullptr':
      return { known: true, typeSpelling: 'nullptr_t' };
    case 'identifier':
      return classifyCtadIdentifier(cur, lookupIdentifierSpelling(cur));
    case 'unary_expression':
      return classifyUnaryCtadArgument(cur, lookupIdentifierSpelling, numberLiteralClass);
    case 'compound_literal_expression': {
      const tText = cur.childForFieldName('type')?.text.trim();
      // Only accept a temporary with a concrete type term.
      if (tText && parseCppTypeTerm(tText) !== null) return { known: true, typeSpelling: tText };
      return { known: false, typeSpelling: '' };
    }
    default:
      return { known: false, typeSpelling: '' };
  }
}

function defaultTypeSpelling(node: SyntaxNode): string | undefined {
  const value = node.childForFieldName('default_type')?.text.trim();
  // tree-sitter-cpp can split "const U*" after "const" or "T*" after "T".
  // The type parser must accept the whole spelling before we use a default.
  const tail = node.nextSibling;
  if (!value || tail?.type !== 'ERROR') return value;
  return value + ' ' + tail.text.trim();
}

function ctadParameter(node: SyntaxNode): { name: string; defaultValue?: string } | undefined {
  switch (node.type) {
    case 'type_parameter_declaration':
    case 'optional_type_parameter_declaration':
    case 'variadic_type_parameter_declaration': {
      const id = firstDescendant(node, 'type_identifier');
      if (id === null) return undefined;
      if (node.type === 'optional_type_parameter_declaration') {
        return { name: id.text, defaultValue: defaultTypeSpelling(node) };
      }
      return { name: id.text };
    }
    case 'parameter_declaration':
    case 'optional_parameter_declaration': {
      const declarator = node.childForFieldName('declarator');
      if (declarator === null) return undefined;
      const id = firstDescendant(declarator, 'identifier');
      if (id === null) return undefined;
      if (node.type === 'optional_parameter_declaration') {
        return {
          name: id.text,
          defaultValue: node.childForFieldName('default_value')?.text.trim(),
        };
      }
      return { name: id.text };
    }
    default:
      return undefined;
  }
}

function extractTemplateParamsAndDefaults(paramList: SyntaxNode | null): {
  params: string[];
  defaults: { [paramName: string]: string };
} {
  const params: string[] = [];
  const defaults: { [paramName: string]: string } = {};
  if (paramList === null) return { params, defaults };

  for (let i = 0; i < paramList.namedChildCount; i++) {
    const p = paramList.namedChild(i);
    if (p === null) continue;
    const param = ctadParameter(p);
    if (!param) continue;
    params.push(param.name);
    if (param.defaultValue) defaults[param.name] = param.defaultValue;
  }
  return { params, defaults };
}

function captureCtadConstructor(
  member: SyntaxNode,
  fnDecl: SyntaxNode,
  className: string,
  constructors: CppCtorPatternFact[],
): void {
  if (fnDecl.childForFieldName('declarator')?.text.trim() !== className) return;
  if (firstDirectChild(member, 'delete_method_clause') !== null) return;
  const ctor = extractParamPatternsFromFunctionDeclarator(fnDecl);
  if (ctor !== null && !isCopyOrMoveConstructor(className, ctor.paramPatterns)) {
    constructors.push(ctor);
  }
}

function captureAggregateFields(member: SyntaxNode, aggregateFieldTypes: string[]): void {
  if (member.type !== 'field_declaration' || hasStaticSpecifier(member)) return;
  const fieldType = member.childForFieldName('type');
  if (fieldType === null) return;
  for (let j = 0; j < member.namedChildCount; j++) {
    const sub = member.namedChild(j);
    if (sub === null || sub === fieldType || sub.type === 'type_qualifier') continue;
    if (sub.type === 'field_identifier' || sub.type.endsWith('_declarator')) {
      aggregateFieldTypes.push(formatMemberOrParamSpelling(member, fieldType, sub));
    }
  }
}

function extractClassCtadShape(
  classSpec: SyntaxNode,
  className: string,
  enclosingNamespace: string,
  templateParams: readonly string[],
  templateParamDefaults: { readonly [paramName: string]: string },
): CppClassCtadShapeFact {
  const constructors: CppCtorPatternFact[] = [];
  const aggregateFieldTypes: string[] = [];
  const body =
    classSpec.childForFieldName('body') ?? firstDirectChild(classSpec, 'field_declaration_list');

  if (body !== null) {
    for (let i = 0; i < body.namedChildCount; i++) {
      const member = body.namedChild(i);
      if (
        member?.type !== 'function_definition' &&
        member?.type !== 'declaration' &&
        member?.type !== 'field_declaration'
      )
        continue;
      const fnDecl = firstDirectChild(member, 'function_declarator');
      if (fnDecl !== null) captureCtadConstructor(member, fnDecl, className, constructors);
      else captureAggregateFields(member, aggregateFieldTypes);
    }
  }

  return {
    className,
    enclosingNamespace,
    templateParams,
    templateParamDefaults,
    constructors,
    aggregateFieldTypes,
  };
}

function isCopyOrMoveConstructor(className: string, paramPatterns: readonly string[]): boolean {
  if (paramPatterns.length !== 1) return false;
  const term = parseCppTypeTerm(paramPatterns[0]);
  if (term === null || (term.kind !== 'lvalue-ref' && term.kind !== 'rvalue-ref')) return false;
  const target = term.target;
  return (target.kind === 'named' || target.kind === 'app') && target.name === className;
}

function extractDeductionGuideFromNode(
  node: SyntaxNode,
  enclosingNamespace: string,
  templateParams: readonly string[],
): CppDeductionGuideFact | null {
  const fnDecl = firstDirectChild(node, 'function_declarator');
  if (fnDecl === null) return null;
  const trailing = firstDirectChild(fnDecl, 'trailing_return_type');
  if (trailing === null) return null;

  const declNameNode = fnDecl.childForFieldName('declarator');
  if (declNameNode === null) return null;
  const guideName = splitQualifier(declNameNode.text.trim()).tail;
  if (!/^[A-Za-z_]\w*$/.test(guideName)) return null;

  const returnTypeDesc = trailing.firstNamedChild;
  if (returnTypeDesc === null) return null;
  const returnTerm = parseCppTypeTerm(returnTypeDesc.text.trim());
  if (returnTerm?.kind !== 'app' || returnTerm.name !== guideName) {
    return null;
  }

  const ctorParams = extractParamPatternsFromFunctionDeclarator(fnDecl);
  if (ctorParams === null) return null;

  return {
    className: guideName,
    enclosingNamespace,
    templateParams,
    paramPatterns: ctorParams.paramPatterns,
    requiredParamCount: ctorParams.requiredParamCount,
    targetTemplateArgs: returnTerm.args.map(canonicalCppTypeTerm),
  };
}

function extractParamPatternsFromFunctionDeclarator(fnDecl: SyntaxNode): CppCtorPatternFact | null {
  const paramList = fnDecl.childForFieldName('parameters');
  if (paramList === null) return null;

  const paramPatterns: string[] = [];
  let requiredParamCount = 0;

  for (let i = 0; i < paramList.namedChildCount; i++) {
    const p = paramList.namedChild(i);
    if (p?.type === 'variadic_parameter_declaration') return null;
    if (p?.type !== 'parameter_declaration' && p?.type !== 'optional_parameter_declaration') {
      continue;
    }
    const typeNode = p.childForFieldName('type');
    if (typeNode === null) return null;
    if (
      paramList.namedChildCount === 1 &&
      p.type === 'parameter_declaration' &&
      typeNode.text.trim() === 'void' &&
      p.childForFieldName('declarator') === null
    ) {
      return { paramPatterns: [], requiredParamCount: 0 };
    }
    const declaratorNode = p.childForFieldName('declarator');
    paramPatterns.push(formatMemberOrParamSpelling(p, typeNode, declaratorNode));
    if (p.type === 'parameter_declaration') requiredParamCount++;
  }

  return { paramPatterns, requiredParamCount };
}

export function formatMemberOrParamSpelling(
  containerNode: SyntaxNode,
  typeNode: SyntaxNode,
  declaratorNode: SyntaxNode | null,
  includeArrayBounds = true,
): string {
  const quals: string[] = [];
  for (let i = 0; i < containerNode.childCount; i++) {
    const c = containerNode.child(i);
    if (c !== null && c.type === 'type_qualifier') {
      const t = c.text.trim();
      if (t === 'const' || t === 'volatile') quals.push(t);
    }
  }
  const prefix = quals.length > 0 ? `${quals.join(' ')} ` : '';
  const suffix =
    declaratorNode !== null ? extractDeclaratorTypeSuffix(declaratorNode, includeArrayBounds) : '';
  return `${prefix}${typeNode.text.trim()}${suffix}`.trim();
}

function pointerSpelling(node: SyntaxNode): string {
  let ptr = '*';
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (child?.type === 'type_qualifier') ptr += ` ${child.text.trim()}`;
  }
  return ptr;
}

function extractDeclaratorTypeSuffix(decl: SyntaxNode, includeArrayBounds: boolean): string {
  // Strip any leaf identifier name from `pointer_declarator` / `reference_declarator` / `array_declarator`
  // while keeping `*`, `const`, `&`, `&&`, and `[N]`.
  let cur: SyntaxNode | null = decl;
  // Prefix declarators are nested in source order. The first star owns
  // the const in int * const *f(), even though it is the outer AST node.
  const wrappers: string[] = [];
  let safety = CPP_DECLARATOR_LAYERS;
  while (cur !== null && safety-- > 0) {
    if (cur.type === 'pointer_declarator' || cur.type === 'abstract_pointer_declarator') {
      wrappers.push(pointerSpelling(cur));
      cur = cur.childForFieldName('declarator') ?? cur.namedChild(cur.namedChildCount - 1);
      continue;
    }
    if (cur.type === 'reference_declarator' || cur.type === 'abstract_reference_declarator') {
      const refTok = cur.text.trim().startsWith('&&') ? '&&' : '&';
      wrappers.push(refTok);
      cur = cur.childForFieldName('declarator') ?? cur.namedChild(0);
      continue;
    }
    if (
      includeArrayBounds &&
      (cur.type === 'array_declarator' || cur.type === 'abstract_array_declarator')
    ) {
      const size = cur.childForFieldName('size')?.text.trim() ?? '';
      wrappers.push(`[${size}]`);
      cur = cur.childForFieldName('declarator') ?? cur.namedChild(0);
      continue;
    }
    break;
  }
  return wrappers.join('');
}

function hasStaticSpecifier(node: SyntaxNode): boolean {
  for (let i = 0; i < node.childCount; i++) {
    const c = node.child(i);
    if (c !== null && c.type === 'storage_class_specifier' && c.text === 'static') return true;
  }
  return false;
}

function firstDirectChild(node: SyntaxNode, type: string): SyntaxNode | null {
  for (let i = 0; i < node.childCount; i++) {
    const c = node.child(i);
    if (c !== null && c.type === type) return c;
  }
  return null;
}

function firstDescendant(node: SyntaxNode, type: string): SyntaxNode | null {
  if (node.type === type) return node;
  for (let i = 0; i < node.childCount; i++) {
    const c = node.child(i);
    if (c === null) continue;
    const hit = firstDescendant(c, type);
    if (hit !== null) return hit;
  }
  return null;
}

function nodeRange(node: SyntaxNode): Range {
  return {
    startLine: node.startPosition.row + 1,
    startCol: node.startPosition.column,
    endLine: node.endPosition.row + 1,
    endCol: node.endPosition.column,
  };
}

function splitQualifier(text: string): { qualifier: string; tail: string } {
  const clean = text.startsWith('::') ? text.slice(2).trim() : text.trim();
  const idx = clean.lastIndexOf('::');
  if (idx < 0) return { qualifier: '', tail: clean };
  return {
    qualifier: clean.slice(0, idx).replace(/\s+/g, '').replaceAll('::', '.'),
    tail: clean.slice(idx + 2).trim(),
  };
}

// ─── Workspace CTAD Synthesis Pass ─────────────────────────────────────────

const comparePos = (
  a: Pick<Range, 'startLine' | 'startCol'>,
  b: Pick<Range, 'startLine' | 'startCol'>,
): number => a.startLine - b.startLine || a.startCol - b.startCol;

const rangeContains = (outer: Range, inner: Range): boolean =>
  comparePos(outer, inner) <= 0 &&
  comparePos(
    { startLine: inner.endLine, startCol: inner.endCol },
    { startLine: outer.endLine, startCol: outer.endCol },
  ) <= 0;

/**
 * Synthesize `Type<DeducedArgs...>` onto `Scope.typeBindings` for C++ CTAD
 * declarations across `parsedFiles`.
 */
export function populateCppCtadBindings(
  parsedFiles: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
): void {
  const allShapesByName = new Map<string, CppClassCtadShapeFact[]>();
  const allGuidesByName = new Map<string, CppDeductionGuideFact[]>();

  let anySites = false;
  for (const parsed of parsedFiles) {
    const facts = capturedCtadByFile.get(parsed.filePath);
    if (facts === undefined) continue;
    if (facts.sites.length > 0) anySites = true;
    for (const shape of facts.classShapes) {
      const bucket = allShapesByName.get(shape.className) ?? [];
      bucket.push(shape);
      allShapesByName.set(shape.className, bucket);
    }
    for (const guide of facts.deductionGuides) {
      const bucket = allGuidesByName.get(guide.className) ?? [];
      bucket.push(guide);
      allGuidesByName.set(guide.className, bucket);
    }
  }
  if (!anySites) return;

  for (const parsed of parsedFiles) {
    const facts = capturedCtadByFile.get(parsed.filePath);
    if (facts === undefined || facts.sites.length === 0) continue;

    bindCtadSites(parsed, facts.sites, indexes, allShapesByName, allGuidesByName);
  }
}

function bindCtadSites(
  parsed: ParsedFile,
  sites: readonly CppCtadSiteFact[],
  indexes: ScopeResolutionIndexes,
  allShapesByName: ReadonlyMap<string, readonly CppClassCtadShapeFact[]>,
  allGuidesByName: ReadonlyMap<string, readonly CppDeductionGuideFact[]>,
): void {
  // Resolve sites in declaration order so a subsequent local CTAD variable
  // (`Box b1{42}; Box b2{b1};`) can read `b1`'s synthesized type from scope.
  const scopeById = new Map<ScopeId, Scope>(parsed.scopes.map((s) => [s.id, s]));
  for (const site of sites) {
    const hostScope = findTargetBindingScope(
      parsed.scopes,
      scopeById,
      site.declRange,
      site.varName,
    );
    if (hostScope === undefined) continue;

    const resolvedArgs = site.args.map((arg) => resolveArgFromScopeIfNeeded(arg, hostScope));
    if (resolvedArgs.some((arg) => !arg.known)) {
      // Negative control (#1896 DoD): any unknown argument suppresses CTAD
      // synthesis so the variable stays bound to the primary template.
      continue;
    }

    const deducedArgs = deduceClassTemplateArguments(
      site,
      resolvedArgs,
      hostScope,
      indexes,
      allShapesByName,
      allGuidesByName,
    );
    if (deducedArgs === undefined || deducedArgs.length === 0) continue;

    const fullSpelling = `${site.writtenType}<${deducedArgs.join(', ')}>`;
    const normalized = normalizeCppTypeName(fullSpelling);
    const bindings = hostScope.typeBindings as Map<string, TypeRef>;
    const existing = bindings.get(site.varName);
    bindings.set(site.varName, {
      rawName: normalized,
      ...(site.allocated ? { declaredSpelling: fullSpelling + '*' } : {}),
      declaredAtScope: existing?.declaredAtScope ?? hostScope.id,
      lookupPosition: existing?.lookupPosition ?? {
        startLine: site.declRange.startLine,
        startCol: site.declRange.startCol,
      },
      lookupPurpose: existing?.lookupPurpose ?? 'value',
      ...(existing?.bindingRange !== undefined ? { bindingRange: existing.bindingRange } : {}),
      source: existing?.source ?? 'constructor-inferred',
    });
  }
}

function resolveArgFromScopeIfNeeded(arg: CppCtadArgFact, scope: Scope): CppCtadArgFact {
  if (arg.identName !== undefined && (!arg.known || !arg.typeSpelling.includes('<'))) {
    const binding = scope.typeBindings.get(arg.identName);
    const bound = binding?.declaredSpelling ?? binding?.rawName;
    if (bound !== undefined && bound.includes('<')) {
      return { known: true, typeSpelling: bound, identName: arg.identName };
    }
  }
  return arg;
}

function findTargetBindingScope(
  scopes: readonly Scope[],
  scopeById: ReadonlyMap<ScopeId, Scope>,
  target: Range,
  varName: string,
): Scope | undefined {
  let innermost: Scope | undefined;
  for (const s of scopes) {
    if (s.kind === 'Class') continue;
    if (!rangeContains(s.range, target)) continue;
    if (innermost === undefined || rangeContains(innermost.range, s.range)) {
      innermost = s;
    }
  }
  if (innermost === undefined) return undefined;

  // `cppBindingScopeFor` hoists function-body variable bindings onto the
  // enclosing `Function` scope; update the scope that already owns `varName`
  // (or the enclosing `Function` scope) rather than leaving a stale bare
  // binding above an inner `Block`.
  let cur: Scope | undefined = innermost;
  while (cur !== undefined) {
    if (cur.typeBindings.has(varName)) return cur;
    if (cur.kind === 'Function' || cur.kind === 'Namespace' || cur.kind === 'Module') break;
    cur = cur.parent === null ? undefined : scopeById.get(cur.parent);
  }
  return innermost;
}

/** The copy candidate belongs to the selected class template. A matching
 * tail in another namespace is an ordinary constructor argument. */
function copyCandidate(
  className: string,
  owner: string,
  enclosingNs: string,
  args: readonly CppCtadArgFact[],
  shapes: readonly CppClassCtadShapeFact[],
): readonly string[] | undefined {
  if (args.length !== 1) return undefined;
  const term = parseCppTypeTerm(args[0].typeSpelling);
  if (term?.kind !== 'app' || term.name !== className) return undefined;
  const qualifier = term.qualifier.replace(/^::/u, '').replaceAll('::', '.');
  const resolved = term.qualifier.startsWith('::')
    ? qualifier
    : (filterByNamespace(shapes, [], ctadNamespaces(qualifier, enclosingNs))?.owner ?? qualifier);
  return resolved === owner ? term.args.map(canonicalCppTypeTerm) : undefined;
}

function guideOrCopy(
  className: string,
  owner: string,
  enclosingNs: string,
  args: readonly CppCtadArgFact[],
  shapes: readonly CppClassCtadShapeFact[],
  guides: readonly CppDeductionGuideFact[],
): CtadDeductionResult {
  const copy = copyCandidate(className, owner, enclosingNs, args, shapes);
  if (!guides.length) return copy;
  const local = shapes.filter((shape) => shape.enclosingNamespace === owner);
  const primary = local.length === 1 ? local[0] : undefined;
  return deduceFromGuides(guides, args, copy, primary) ?? copy;
}

function deduceClassTemplateArguments(
  site: CppCtadSiteFact,
  args: readonly CppCtadArgFact[],
  hostScope: Scope,
  indexes: ScopeResolutionIndexes,
  allShapesByName: ReadonlyMap<string, readonly CppClassCtadShapeFact[]>,
  allGuidesByName: ReadonlyMap<string, readonly CppDeductionGuideFact[]>,
): readonly string[] | undefined {
  const { qualifier, tail: className } = splitQualifier(site.writtenType);
  const enclosingNs = site.enclosingNamespace ?? enclosingNamespacePath(hostScope.id, indexes);
  const namespaces = ctadNamespaces(
    qualifier,
    site.writtenType.startsWith('::') ? '' : enclosingNs,
  );

  // Locate class-like definitions in the workspace matching `(qualifier, className)`.
  const matchingDefs = findCandidateClassDefs(className, namespaces, indexes);
  const allShapes = allShapesByName.get(className) ?? [];
  const visible = filterByNamespace(allShapes, allGuidesByName.get(className) ?? [], namespaces);
  const { owner, shapes, guides } = visible ?? { owner: qualifier, shapes: [], guides: [] };

  const isKnownTemplateInWorkspace =
    shapes.length > 0 ||
    guides.length > 0 ||
    matchingDefs.some(
      (d) =>
        (d.typeParameters !== undefined && d.typeParameters.length > 0) ||
        (d.templateArguments !== undefined && d.templateArguments.length > 0),
    );

  if (!isKnownTemplateInWorkspace) {
    // Non-template workspace class (`User u("alice")`) — never attach template arguments.
    if (matchingDefs.length > 0) return undefined;
    // External / standard-library CTAD (`std::vector v{1, 2, 3}`).
    return deduceExternalStlCtad(qualifier, className, args);
  }

  const selected = guideOrCopy(className, owner, enclosingNs, args, allShapes, guides);
  if (selected === 'ambiguous') return undefined;
  if (selected) return selected;

  if (args.length === 0) return defaultTemplateArguments(shapes[0]);
  if (shapes.length === 1) return deduceFromPrimaryShape(shapes[0], args, site.isBracedInit);

  // Primary def from `indexes` when `shapes` had none (e.g. forward-declared primary + specializations).
  const primaryDef = matchingDefs.find(
    (d) =>
      d.typeParameters !== undefined &&
      d.typeParameters.length > 0 &&
      (d.templateArguments === undefined || d.templateArguments.length === 0),
  );
  if (primaryDef?.typeParameters !== undefined) {
    return deducePositionalFallback(primaryDef.typeParameters.length, site.isBracedInit, args);
  }
  return undefined;
}

function defaultTemplateArguments(
  shape: CppClassCtadShapeFact | undefined,
): readonly string[] | undefined {
  if (shape === undefined || shape.templateParams.length === 0) return undefined;
  return fillTemplateArgs(shape.templateParams, new Map(), shape.templateParamDefaults);
}

function deduceFromPrimaryShape(
  shape: CppClassCtadShapeFact,
  args: readonly CppCtadArgFact[],
  isBracedInit: boolean,
): readonly string[] | undefined {
  const { constructors, templateParams, templateParamDefaults, aggregateFieldTypes } = shape;
  if (constructors.length > 0) {
    const result = selectGuide(constructorGuides(shape, args));
    return result === 'ambiguous' ? undefined : result;
  }
  // A stub with no constructors or fields supplies only its template arity.
  if (aggregateFieldTypes.length === 0) {
    return deducePositionalFallback(templateParams.length, isBracedInit, args);
  }
  if (aggregateFieldTypes.length < args.length) return undefined;
  const bindings = new Map<string, CppTypeTerm>();
  const paramSet = new Set(templateParams);
  for (const [i, arg] of args.entries()) {
    if (!matchParamAgainstCtadArg(aggregateFieldTypes[i], arg, paramSet, bindings))
      return undefined;
  }
  return fillTemplateArgs(templateParams, bindings, templateParamDefaults);
}

function deducePositionalFallback(
  templateArity: number,
  isBracedInit: boolean,
  args: readonly CppCtadArgFact[],
): readonly string[] | undefined {
  if (templateArity <= 0) return undefined;
  if (args.length === templateArity) {
    return args.map((a) => a.typeSpelling);
  }
  if (
    templateArity === 1 &&
    isBracedInit &&
    args.length > 1 &&
    args.every((a) => a.typeSpelling === args[0].typeSpelling)
  ) {
    return [args[0].typeSpelling];
  }
  return undefined;
}

function deduceExternalStlCtad(
  qualifier: string,
  className: string,
  args: readonly CppCtadArgFact[],
): readonly string[] | undefined {
  if (args.length === 0) return undefined;
  if (qualifier !== 'std' && qualifier !== '') return undefined;

  if (STL_HOMOGENEOUS_CONTAINERS.has(className)) {
    const first = args[0].typeSpelling;
    return args.every((a) => a.typeSpelling === first) ? [first] : undefined;
  }
  if (className === 'optional' && args.length === 1) {
    return [args[0].typeSpelling];
  }
  if (className === 'pair' && args.length === 2) {
    return [args[0].typeSpelling, args[1].typeSpelling];
  }
  if (className === 'tuple') {
    return args.map((a) => a.typeSpelling);
  }
  if (className === 'array') {
    const first = args[0].typeSpelling;
    return args.every((a) => a.typeSpelling === first) ? [first, String(args.length)] : undefined;
  }
  return undefined;
}

type CtadDeductionResult = readonly string[] | 'ambiguous' | undefined;

function matchCtadParameters(
  patterns: readonly string[],
  args: readonly CppCtadArgFact[],
  paramSet: ReadonlySet<string>,
  guide = false,
): Map<string, CppTypeTerm> | undefined {
  const bindings = new Map<string, CppTypeTerm>();
  for (const [i, arg] of args.entries()) {
    if (!matchParamAgainstCtadArg(patterns[i], arg, paramSet, bindings, guide)) return undefined;
  }
  return bindings;
}

function deduceGuideTarget(
  guide: CppDeductionGuideFact,
  paramSet: ReadonlySet<string>,
  bindings: ReadonlyMap<string, CppTypeTerm>,
): readonly string[] | undefined {
  const substituted: string[] = [];
  for (const targetArg of guide.targetTemplateArgs) {
    const sub = substituteBindingsInRawType(targetArg, paramSet, bindings);
    if (sub === null) return undefined;
    substituted.push(sub);
  }
  return substituted;
}

/** A catch-all guide (T) loses to the more specialized (Box<T>). A
 * user-defined guide wins a tie against the generated copy candidate. */
function copyIsMoreSpecialized(
  guide: CppDeductionGuideFact,
  copy: readonly string[] | undefined,
): boolean {
  if (!copy) return false;
  const params = copy.map((_, i) => 'T' + i);
  return isCppPatternMoreSpecialized(
    [guide.className + '<' + params.join(',') + '>'],
    new Set(params),
    guide.paramPatterns.slice(0, 1),
    new Set(guide.templateParams),
    { adjustCallParam: true },
  );
}

/** A guide can name its own template without the namespace qualifier.
 * Strip it only after establishing that this is the same class template. */
function guideArguments(
  guide: CppDeductionGuideFact,
  args: readonly CppCtadArgFact[],
  copy: readonly string[] | undefined,
): readonly CppCtadArgFact[] {
  if (!copy || !guide.enclosingNamespace) return args;
  const type = parseCppTypeTerm(guide.paramPatterns[0]);
  const pattern = type?.kind === 'lvalue-ref' || type?.kind === 'rvalue-ref' ? type.target : type;
  if (pattern?.kind !== 'app' || pattern.qualifier || pattern.name !== guide.className) return args;
  const argument = parseCppTypeTerm(args[0].typeSpelling);
  if (argument?.kind !== 'app' || !argument.qualifier) return args;
  return [{ ...args[0], typeSpelling: canonicalCppTypeTerm({ ...argument, qualifier: '' }) }];
}

interface GuideConversion {
  readonly argument: ParameterTypeClass;
  readonly parameter: ParameterTypeClass;
  readonly rank: number;
}

interface GuideCandidate {
  readonly patterns: readonly string[];
  readonly params: ReadonlySet<string>;
  readonly conversions: readonly GuideConversion[];
  readonly targetArgs: readonly string[];
  readonly userDefined: boolean;
}

function acceptsGuideArity(guide: CppCtorPatternFact, arity: number): boolean {
  return arity >= guide.requiredParamCount && arity <= guide.paramPatterns.length;
}

/** Match the pattern first. Ranking uses the substituted parameter type,
 * including cv/ref qualifiers, never the guide's return type. */
function guideCandidate(
  guide: CppDeductionGuideFact | CppCtorPatternFact,
  args: readonly CppCtadArgFact[],
  templateParams: readonly string[],
  defaults?: CppClassCtadShapeFact['templateParamDefaults'],
): GuideCandidate | undefined {
  const userDefined = 'targetTemplateArgs' in guide;
  const patterns = guide.paramPatterns.slice(0, args.length);
  const params = new Set(templateParams);
  const bindings = matchCtadParameters(patterns, args, params, userDefined);
  if (!bindings) return undefined;
  const conversions: GuideConversion[] = [];
  for (const [i, arg] of args.entries()) {
    const spelling = substituteBindingsInRawType(patterns[i], params, bindings);
    if (!spelling) return undefined;
    const argument: ParameterTypeClass = {
      ...classifyCppParameterType(arg.typeSpelling),
      valueCategory: arg.identName === undefined ? 'rvalue' : 'lvalue',
    };
    const parameter = classifyCppParameterType(spelling);
    const rank = cppStandardConversionRank(argument.base, parameter.base, argument, parameter);
    if (!Number.isFinite(rank)) return undefined;
    conversions.push({ argument, parameter, rank });
  }
  const targetArgs = userDefined
    ? deduceGuideTarget(guide, params, bindings)
    : fillTemplateArgs(templateParams, bindings, defaults ?? {});
  return targetArgs && { patterns, params, conversions, targetArgs, userDefined };
}

/** [over.match.best.general] A better conversion on one argument cannot
 * compensate for a worse one on another. Only a tie reaches partial ordering. */
function betterGuide(left: GuideCandidate, right: GuideCandidate): boolean {
  let better = false;
  for (const [i, a] of left.conversions.entries()) {
    const b = right.conversions[i];
    const order = compareCppConversions(a.rank, b.rank, a.argument, a.parameter, b.parameter);
    if (order > 0) return false;
    if (order < 0) better = true;
  }
  if (better) return true;
  if (!left.params.size || !right.params.size) return left.params.size < right.params.size;
  const moreSpecialized = (a: GuideCandidate, b: GuideCandidate) =>
    isCppPatternMoreSpecialized(a.patterns, a.params, b.patterns, b.params, {
      adjustCallParam: true,
    });
  if (moreSpecialized(left, right)) return true;
  if (moreSpecialized(right, left)) return false;
  return left.userDefined && !right.userDefined;
}

function selectGuide(candidates: readonly GuideCandidate[]): CtadDeductionResult {
  if (candidates.length === 0) return undefined;
  // Equal targets do not break a tie. A winner must beat every other guide.
  const winner = candidates.find((a) => candidates.every((b) => a === b || betterGuide(a, b)));
  return winner?.targetArgs ?? 'ambiguous';
}

function deduceFromGuides(
  guides: readonly CppDeductionGuideFact[],
  args: readonly CppCtadArgFact[],
  copy: readonly string[] | undefined,
  primary: CppClassCtadShapeFact | undefined,
): CtadDeductionResult {
  const candidates: GuideCandidate[] = [];
  for (const guide of guides) {
    // A copy has one argument. Reject empty guides before reading its parameter.
    if (!acceptsGuideArity(guide, args.length)) continue;
    if (guide.templateParams.length && copyIsMoreSpecialized(guide, copy)) continue;
    const actual = guideArguments(guide, args, copy);
    const match = guideCandidate(guide, actual, guide.templateParams);
    if (match) candidates.push(match);
  }
  if (candidates.length === 0) return undefined;
  if (primary && !copy) candidates.push(...constructorGuides(primary, args));
  return selectGuide(candidates);
}

function constructorGuides(
  shape: CppClassCtadShapeFact,
  args: readonly CppCtadArgFact[],
): GuideCandidate[] {
  const candidates: GuideCandidate[] = [];
  for (const ctor of shape.constructors) {
    if (!acceptsGuideArity(ctor, args.length)) continue;
    const match = guideCandidate(ctor, args, shape.templateParams, shape.templateParamDefaults);
    if (match) candidates.push(match);
  }
  return candidates;
}

function matchParamAgainstCtadArg(
  paramPattern: string,
  arg: CppCtadArgFact,
  paramSet: ReadonlySet<string>,
  bindings: Map<string, CppTypeTerm>,
  guide = false,
): boolean {
  // A named variable is an lvalue even when declared T&&. During CTAD
  // only a guide's own cv-unqualified parameter can forward it [temp.deduct.call].
  if (arg.identName !== undefined && paramPattern.endsWith('&&')) {
    const pattern = parseCppTypeTerm(paramPattern);
    if (!guide || pattern?.kind !== 'rvalue-ref') return false;
    const target = pattern.target;
    if (target.kind !== 'named' || target.qualifier || target.cv.size || !paramSet.has(target.name))
      return false;
    return unifyCppTypePattern(
      target.name,
      stripReferenceSuffix(arg.typeSpelling) + '&',
      paramSet,
      bindings,
    );
  }
  return unifyCppTypePattern(paramPattern, arg.typeSpelling, paramSet, bindings, {
    adjustCallParam: true,
  });
}

// A built-in arrow or subscript consumes the pointer expression, even
// for T*&. Keep references on class results for ref-qualified members.
function factoryExpressionSpelling(spelling: string) {
  return spelling.lastIndexOf('*') > spelling.lastIndexOf('>')
    ? stripReferenceSuffix(spelling)
    : spelling;
}

// Box<T, Tag> is written in the factory's scope. Its substituted T can
// belong to the caller even when Tag and T end up with the same spelling.
// The T*& in Box<T*&> is a type argument and no expression.
function factoryDefaultRef(
  raw: string,
  spelling: string,
  declared: TypeRef,
  origins: ReadonlyMap<string, TypeRef>,
  isArgument = false,
): TypeRef {
  const normalized = (text: string) => normalizeCppTypeName(text, { preserveGlobal: true });
  const original = normalized(stripReferenceSuffix(raw));
  // The origin supplies the lookup scope, but a default such as U = T*
  // adds indirection to the expression even when T itself is a value.
  const declaredSpelling = isArgument ? spelling : factoryExpressionSpelling(spelling);
  const rawName = normalized(declaredSpelling);
  const args = typeApplicationArguments(original);
  if (!args) return { ...(origins.get(original) ?? declared), rawName, declaredSpelling };
  const types = typeApplicationArguments(rawName);
  const typeArgs = args.map((arg, i) =>
    factoryDefaultRef(arg, types?.[i] ?? arg, declared, origins, true),
  );
  return { ...declared, rawName, declaredSpelling, typeArgs };
}

// Bind supplied arguments at their source and defaults in the declaration
// that provided them, which may be an earlier declaration of the factory.
function factoryArgument(
  supplied: string | null | undefined,
  defaultType: string | undefined,
  context: FactoryBindings,
  declared: TypeRef,
  site: ReferenceSite,
  origin: TypeRef | undefined,
) {
  if (supplied === null) return;
  const raw = supplied ?? defaultType;
  if (!raw) return;
  const spelling =
    supplied ?? substituteBindingsInRawType(raw, context.names, context.bindings, 'source');
  // As in fillTemplateArgs, cap defaults such as Pair<T, T> that double.
  if (!spelling || spelling.length > 4096) return;
  if (!supplied)
    return { spelling, ref: factoryDefaultRef(raw, spelling, context.declared, context.origins) };
  // The Dog in Box<Dog> is found where the caller writes it, too.
  const written = {
    ...declared,
    declaredAtScope: origin?.declaredAtScope ?? site.inScope,
    lookupPosition: origin ? (origin.lookupPosition ?? origin.bindingRange) : site.atRange,
  };
  return { spelling, ref: factoryDefaultRef(supplied, supplied, written, new Map()) };
}

export interface CppDefaultSource {
  readonly previous: SymbolDefinition;
  readonly scope: TypeRef['declaredAtScope'] | undefined;
}

interface FactoryBindings {
  readonly names: ReadonlySet<string>;
  readonly bindings: ReadonlyMap<string, CppTypeTerm>;
  readonly origins: ReadonlyMap<string, TypeRef>;
  readonly declared: TypeRef;
}

// Two declarations can give the same slot different names. Evaluate a
// default in the source declaration with earlier arguments bound by position.
function factoryDefaultContext(
  source: CppDefaultSource | undefined,
  parameters: NonNullable<SymbolDefinition['typeParameters']>,
  slot: number,
  current: FactoryBindings,
): FactoryBindings {
  if (!source) return current;
  const { previous, scope } = source;
  const bindings = new Map<string, CppTypeTerm>();
  const origins = new Map<string, TypeRef>();
  const names = new Set<string>();
  for (let i = 0; i < slot; i++) {
    const name = previous.typeParameters?.[i]?.name;
    if (!name) continue;
    names.add(name);
    const local = parameters[i].name;
    const term = current.bindings.get(local);
    if (term) bindings.set(name, term);
    const origin = current.origins.get(local);
    if (origin) origins.set(name, origin);
  }
  const declared = {
    ...current.declared,
    declaredAtScope: scope ?? current.declared.declaredAtScope,
    bindingRange: previous.declarationRange,
    lookupPosition: previous.declarationRange,
  };
  return { names, bindings, origins, declared };
}

// An identifier's type was written where the identifier was declared.
// A local alias introduced before the call can hide that spelling. For
// repeated deductions sameDeducedType already selects a visible spelling.
function factoryArgumentOrigin(
  name: string,
  producer: SymbolDefinition,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes | undefined,
) {
  if (!scopes || !site.argumentDetails) return;
  let slot: number | undefined;
  for (const [i, param] of (producer.parameterTypeClasses ?? []).entries()) {
    if (i >= site.argumentDetails.length) break;
    if (
      param.base !== name &&
      !param.templateArguments?.some((arg) => mentionsBaseParameter(arg, name))
    )
      continue;
    if (slot !== undefined) return;
    slot = i;
  }
  const source = slot !== undefined && site.argumentDetails[slot]?.lookup;
  if (source)
    return findReceiverTypeBinding(site.inScope, source.name, scopes, { position: site.atRange });
}

/** Bind arguments in order. An earlier deduced parameter can be unknown
 * and still be irrelevant to the result, as in U = Product. */
export function cppFactoryTypeArgument(
  producer: SymbolDefinition & {
    readonly inheritedDefaults?: ReadonlyMap<number, CppDefaultSource>;
  },
  explicit: readonly string[],
  declared: TypeRef,
  site: ReferenceSite,
  sameType?: CppSameType,
  scopes?: ScopeResolutionIndexes,
): TypeRef | undefined {
  const parameters = producer.typeParameters;
  if (!parameters?.length) return declared;
  const names = new Set(parameters.map((p) => p.name));
  // Substitute through the return declarator so T&& can collapse to U&.
  const resultType = declared.declaredSpelling ?? declared.rawName;
  // A concrete result such as Box<decltype(1)> needs no substitution and
  // can be meaningful even when the term parser cannot represent it.
  if (
    !names.has(declared.rawName) &&
    (!declared.rawName.includes('<') ||
      !parameters.some(({ name }) => mentionsBaseParameter(declared.rawName, name)))
  )
    return declared;
  const bindings = new Map<string, CppTypeTerm>();
  const origins = new Map<string, TypeRef>();
  const current = { names, bindings, origins, declared };
  for (const [i, { name, defaultType }] of parameters.entries()) {
    const supplied = explicit[i] ?? cppDeducedTemplateArgument(name, producer, site, sameType);
    const context = factoryDefaultContext(
      producer.inheritedDefaults?.get(i),
      parameters,
      i,
      current,
    );
    const origin =
      supplied && explicit[i] === undefined
        ? factoryArgumentOrigin(name, producer, site, scopes)
        : undefined;
    const argument = factoryArgument(supplied, defaultType, context, declared, site, origin);
    if (!argument) continue;
    const { spelling, ref } = argument;
    if (name === resultType) return ref;
    const term = parseCppTypeTerm(spelling, 'source');
    if (term) bindings.set(name, term);
    origins.set(name, ref);
  }
  // A return declarator such as const T* adds layers to the caller's T,
  // just like a dependent default. Keep that argument's lookup scope.
  const result = substituteBindingsInRawType(resultType, names, bindings, 'source');
  if (result === null) return;
  if (result.length <= 4096) return factoryDefaultRef(resultType, result, declared, origins);
}

function fillTemplateArgs(
  templateParams: readonly string[],
  bindings: ReadonlyMap<string, CppTypeTerm>,
  defaults: { readonly [paramName: string]: string },
): readonly string[] | undefined {
  const out: string[] = [];
  const resolved = new Map(bindings);
  const params = new Set(templateParams);
  for (const name of templateParams) {
    let bound = resolved.get(name);
    if (!bound) {
      const raw = defaults[name];
      if (typeof raw !== 'string') return undefined;
      const term = parseCppTypeTerm(raw, params);
      if (!term) return undefined;
      const value = substituteTermBindings(term, params, resolved);
      if (!value) return undefined;
      // A later default may depend on this default, e.g. U = T, V = Box<U>.
      resolved.set(name, value);
      bound = value;
    }
    const spelling = canonicalCppTypeTerm(bound);
    // A chain of Pair<T,T> defaults doubles in size at every step.
    if (spelling.length > 4096) return undefined;
    out.push(spelling);
  }
  return out;
}

export function substituteBindingsInRawType(
  rawType: string,
  paramSet: ReadonlySet<string>,
  bindings: ReadonlyMap<string, CppTypeTerm>,
  spelling?: 'source',
): string | null {
  const term = parseCppTypeTerm(rawType, spelling);
  if (term === null) return null;
  const sub = substituteTermBindings(term, paramSet, bindings);
  return sub === null ? null : canonicalCppTypeTerm(sub);
}

function substituteNamedTerm(
  term: Extract<CppTypeTerm, { kind: 'named' }>,
  paramSet: ReadonlySet<string>,
  bindings: ReadonlyMap<string, CppTypeTerm>,
): CppTypeTerm | null {
  if (term.qualifier !== '' || !paramSet.has(term.name)) return term;
  const bound = bindings.get(term.name);
  if (bound === undefined) return null;
  if (term.cv.size === 0) return bound;
  if (bound.kind === 'named' || bound.kind === 'app' || bound.kind === 'pointer') {
    const merged = new Set(bound.cv);
    for (const flag of term.cv) merged.add(flag);
    return { ...bound, cv: merged };
  }
  return bound;
}

function substituteArrayTerm(
  term: Extract<CppTypeTerm, { kind: 'array' }>,
  paramSet: ReadonlySet<string>,
  bindings: ReadonlyMap<string, CppTypeTerm>,
): CppTypeTerm | null {
  const element = substituteTermBindings(term.element, paramSet, bindings);
  if (element === null) return null;
  let bound = term.bound;
  if (bound !== null && paramSet.has(bound)) {
    const bTerm = bindings.get(bound);
    if (bTerm?.kind !== 'named') return null;
    bound = bTerm.name;
  }
  return { kind: 'array', element, bound };
}

function substituteTermBindings(
  term: CppTypeTerm,
  paramSet: ReadonlySet<string>,
  bindings: ReadonlyMap<string, CppTypeTerm>,
): CppTypeTerm | null {
  switch (term.kind) {
    case 'named':
      return substituteNamedTerm(term, paramSet, bindings);
    case 'pointer': {
      const pointee = substituteTermBindings(term.pointee, paramSet, bindings);
      return pointee === null ? null : { kind: 'pointer', pointee, cv: term.cv };
    }
    case 'lvalue-ref':
    case 'rvalue-ref': {
      const target = substituteTermBindings(term.target, paramSet, bindings);
      if (target === null) return null;
      // Substituting T = U& into a forwarding reference T&& yields U&.
      if (target.kind === 'lvalue-ref' || target.kind === 'rvalue-ref') {
        return term.kind === 'lvalue-ref' ? { ...term, target: target.target } : target;
      }
      return { ...term, target };
    }
    case 'array':
      return substituteArrayTerm(term, paramSet, bindings);
    case 'app': {
      const args: CppTypeTerm[] = [];
      for (const a of term.args) {
        const sa = substituteTermBindings(a, paramSet, bindings);
        if (sa === null) return null;
        args.push(sa);
      }
      return { kind: 'app', name: term.name, qualifier: term.qualifier, cv: term.cv, args };
    }
  }
}

function enclosingNamespacePath(scopeId: ScopeId, indexes: ScopeResolutionIndexes): string {
  const parts: string[] = [];
  let cur = indexes.scopeTree.getScope(scopeId);
  const visited = new Set<ScopeId>();
  while (cur !== undefined && !visited.has(cur.id)) {
    visited.add(cur.id);
    if (cur.kind === 'Namespace') {
      const nsDef = cur.ownedDefs.find((d) => d.type === 'Namespace');
      const q = nsDef?.qualifiedName;
      if (q !== undefined) parts.unshift(q.slice(q.lastIndexOf('.') + 1));
    }
    cur = cur.parent === null ? undefined : indexes.scopeTree.getScope(cur.parent);
  }
  return parts.join('.');
}

/** Relative names start at the declaration, then search each enclosing namespace. */
function ctadNamespaces(qualifier: string, enclosingNs: string): string[] {
  const paths: string[] = [];
  let scope = enclosingNs;
  while (scope) {
    paths.push(qualifier ? `${scope}.${qualifier}` : scope);
    scope = scope.substring(0, scope.lastIndexOf('.'));
  }
  paths.push(qualifier);
  return paths;
}

/** A nearer template also hides any deduction guides of an outer namesake. */
function filterByNamespace(
  shapes: readonly CppClassCtadShapeFact[],
  guides: readonly CppDeductionGuideFact[],
  namespaces: readonly string[],
) {
  for (const owner of namespaces) {
    const localShapes = shapes.filter((shape) => shape.enclosingNamespace === owner);
    const localGuides = guides.filter((guide) => guide.enclosingNamespace === owner);
    if (localShapes.length || localGuides.length)
      return { owner, shapes: localShapes, guides: localGuides };
  }
  return undefined;
}

function findCandidateClassDefs(
  className: string,
  namespaces: readonly string[],
  indexes: ScopeResolutionIndexes,
): SymbolDefinition[] {
  const out: SymbolDefinition[] = [];
  const seen = new Set<string>();
  for (const namespace of namespaces) {
    const key = namespace ? `${namespace}.${className}` : className;
    for (const id of indexes.qualifiedNames.get(key)) {
      if (seen.has(id)) continue;
      const def = indexes.defs.get(id);
      if (def !== undefined && isClassLike(def.type)) {
        seen.add(id);
        out.push(def);
      }
    }
    if (out.length > 0) break;
  }
  return out;
}
