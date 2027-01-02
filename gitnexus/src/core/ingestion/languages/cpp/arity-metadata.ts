import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { parameterDelimiters, ungroupedOffsets } from '../../utils/type-parameters.js';
import type { ParameterTypeClass } from 'gitnexus-shared';
import { ParseTimeoutError, parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { getTreeSitterBufferSize } from '../../constants.js';
import { getCppParser } from './query.js';
import { canonicalArrayExtent } from './integer-literal.js';
import { canonicalCppTypeTerm, parseCppTypeTerm } from './template-specialization.js';

export interface CppArityInfo {
  parameterCount?: number;
  requiredParameterCount?: number;
  parameterTypes?: string[];
  parameterTypeClasses?: ParameterTypeClass[];
}

/**
 * Compute declaration arity from a C++ function definition or declaration node.
 * Extends the C arity computation with support for:
 *   - optional_parameter_declaration (default parameters)
 *   - variadic_parameter_declaration / parameter packs
 *   - (void) explicit zero-parameter form
 */
export function computeCppDeclarationArity(node: SyntaxNode): CppArityInfo {
  const funcDecl = findFuncDeclarator(node);
  if (funcDecl === null) {
    if (findCppOperatorCast(node) !== null) {
      return {
        parameterCount: 0,
        requiredParameterCount: 0,
        parameterTypes: [],
        parameterTypeClasses: [],
      };
    }
    return {};
  }

  const paramList = funcDecl.childForFieldName('parameters');
  if (paramList === null) return {};

  const params: SyntaxNode[] = [];
  // Track whether a C-style variadic `...` anonymous token appears.
  // tree-sitter-cpp emits `...` as an anonymous (non-named) child of
  // parameter_list, not as `variadic_parameter`.
  let hasEllipsis = false;
  for (let i = 0; i < paramList.childCount; i++) {
    const child = paramList.child(i);
    if (child === null) continue;
    if (
      child.type === 'parameter_declaration' ||
      child.type === 'optional_parameter_declaration' ||
      child.type === 'variadic_parameter_declaration'
    ) {
      params.push(child);
    } else if (child.type === '...' || (!child.isNamed && child.text === '...')) {
      hasEllipsis = true;
    }
  }

  // Empty parameter list: C++ `void foo()` means zero params (unlike C)
  if (params.length === 0 && !hasEllipsis) {
    return { parameterCount: 0, requiredParameterCount: 0, parameterTypes: [] };
  }

  // (void) means zero parameters
  if (params.length === 1 && params[0].type === 'parameter_declaration') {
    const typeNode = params[0].childForFieldName('type');
    const hasDeclarator = params[0].childForFieldName('declarator') !== null;
    if (typeNode !== null && typeNode.text === 'void' && !hasDeclarator) {
      return { parameterCount: 0, requiredParameterCount: 0, parameterTypes: [] };
    }
  }

  // C-style variadic: `void foo(int x, ...)` — the `...` is an anonymous
  // token in tree-sitter-cpp, detected via `hasEllipsis` above.
  // C++ parameter packs: `template<typename... Ts> void foo(Ts... args)` —
  // detected as `variadic_parameter_declaration`.
  const isVariadic = hasEllipsis || params.some((p) => p.type === 'variadic_parameter_declaration');
  const optionalCount = params.filter((p) => p.type === 'optional_parameter_declaration').length;
  // A parameter pack can bind zero arguments.
  const requiredCount = params.filter((p) => p.type === 'parameter_declaration').length;
  const totalNonVariadic = requiredCount + optionalCount;

  const types: string[] = [];
  const typeClasses: ParameterTypeClass[] = [];
  for (const p of params) {
    if (p.type === 'variadic_parameter_declaration') {
      // Parameter pack: treated as variadic
      types.push('...');
      typeClasses.push(unknownTypeClass('...'));
    } else {
      const typeNode = p.childForFieldName('type');
      const rawType = typeNode?.text ?? 'unknown';
      types.push(normalizeCppParamType(rawType));
      typeClasses.push(classifyCppParameterDeclaration(p, rawType));
    }
  }
  // Append '...' for C-style variadic if not already in types
  if (hasEllipsis && !types.includes('...')) {
    types.push('...');
    typeClasses.push(unknownTypeClass('...'));
  }

  return {
    parameterCount: isVariadic ? undefined : totalNonVariadic,
    requiredParameterCount: requiredCount,
    parameterTypes: types,
    parameterTypeClasses: typeClasses,
  };
}

/**
 * Compute call-site arity from a call_expression node.
 */
export function computeCppCallArity(node: SyntaxNode): number {
  const argList = node.childForFieldName('arguments');
  if (argList === null) return 0;

  let count = 0;
  for (let i = 0; i < argList.childCount; i++) {
    const child = argList.child(i);
    if (child === null) continue;
    if (child.type !== ',' && child.type !== '(' && child.type !== ')') {
      count++;
    }
  }
  return count;
}

/**
 * Normalize a C++ parameter type for overload disambiguation.
 * Maps common qualified/aliased types to their canonical short forms
 * so that `narrowOverloadCandidates` can match against literal-inferred
 * argument types (e.g. `inferCppLiteralType` returns `'string'` for
 * string literals, not `'std::string'`).
 *
 * This intentionally remains coarse and graph-ID-stable: cv-qualifiers,
 * reference markers, and pointer markers are stripped here. C++ callers
 * that need those distinctions should read `parameterTypeClasses`, which
 * is an additive sidecar and does not participate in overload node ID
 * hashing.
 */
export function normalizeCppParamType(raw: string): string {
  let t = raw.trim();
  // Strip const, volatile, etc.
  t = t.replace(/\b(const|volatile|restrict|mutable|constexpr)\b/g, '').trim();
  // Strip reference/pointer markers
  t = t.replace(/[&*]+\s*$/, '').trim();
  // Strip template parameters (loop handles nested: Map<List<int>> → Map)
  while (t.includes('<')) {
    const stripped = t.replace(/<[^<>]*>/g, '');
    if (stripped === t) break; // avoid infinite loop on malformed input
    t = stripped;
  }
  t = t.trim();
  // Map std:: types to canonical short forms
  const STD_MAP: Record<string, string> = {
    'std::string': 'string',
    'std::wstring': 'string',
    'std::string_view': 'string',
    string: 'string',
    char: 'char',
    int: 'int',
    long: 'int',
    short: 'int',
    unsigned: 'int',
    'unsigned int': 'int',
    'long long': 'int',
    size_t: 'int',
    'std::size_t': 'int',
    float: 'double',
    double: 'double',
    bool: 'bool',
    nullptr_t: 'null',
    'std::nullptr_t': 'null',
  };
  return STD_MAP[t] ?? t;
}

function classifyParameterCv(source: string, pointerDepth: number): ParameterTypeClass['cv'] {
  const lastStar = pointerDepth > 0 ? source.lastIndexOf('*') : -1;
  // For pointer parameters passed by value (`int* const p` vs `const int* p`),
  // C++ discards top-level pointer cv-qualifiers; when a reference follows `*`
  // (`int* const& p`), the cv-qualifier binds the referenced pointer and stays.
  const hasRefAfterLastStar =
    lastStar >= 0 && /&/.test(source.slice(lastStar + 1).split('=', 1)[0] ?? '');
  const cvSource = lastStar >= 0 && !hasRefAfterLastStar ? source.slice(0, lastStar) : source;
  const hasConst = /\bconst\b/.test(cvSource);
  const hasVolatile = /\bvolatile\b/.test(cvSource);
  if (hasConst && hasVolatile) return 'const volatile';
  if (hasConst) return 'const';
  return hasVolatile ? 'volatile' : 'none';
}

type CvLevel = NonNullable<ParameterTypeClass['cvLevels']>[number];

function cvLevelOf(segment: string): CvLevel {
  const hasConst = /\bconst\b/.test(segment);
  const hasVolatile = /\bvolatile\b/.test(segment);
  if (hasConst && hasVolatile) return 'const volatile';
  if (hasConst) return 'const';
  return hasVolatile ? 'volatile' : 'none';
}

/**
 * `source` without its template argument lists, nested ones included. A `>`
 * that closes nothing is kept; `undefined` when a `<` is never closed.
 */
function withoutTemplateArguments(source: string): string | undefined {
  let depth = 0;
  let kept = '';
  for (const char of source) {
    if (char === '<') depth++;
    else if (char === '>' && depth > 0) depth--;
    else if (depth === 0) kept += char;
  }
  return depth === 0 ? kept : undefined;
}

/**
 * Qualifiers of each level of a written multi-level pointer, innermost first
 * (the base type, then the level after each `*` except the last; a qualifier
 * after the last `*` is top-level and not a level). Only plain pointer chains
 * are split: references, arrays, function pointers, several declarators, or a
 * star count that disagrees with `pointerDepth` (stars inside template
 * arguments) leave it undefined, and readers fall back to `cv`.
 */
function classifyParameterCvLevels(
  source: string,
  pointerDepth: number,
): ParameterTypeClass['cvLevels'] {
  if (pointerDepth < 2) return undefined;
  const withoutTemplates = withoutTemplateArguments(source.split('=', 1)[0] ?? '');
  // An unclosed `<` is no plain pointer chain.
  if (withoutTemplates === undefined) return undefined;
  let text = withoutTemplates;
  // A grouped pointer at the end of the declarator has identical levels.
  // A following parameter list or array suffix gives the parentheses meaning.
  const finalPointerGroup = /\((\s*\*[\w\s*]*)\)(?=[\s)]*$)/;
  while (finalPointerGroup.test(text)) text = text.replace(finalPointerGroup, '$1');
  if (/[&()[\],<>]/.test(text)) return undefined;
  const segments = text.split('*');
  if (segments.length - 1 !== pointerDepth) return undefined;
  return segments.slice(0, pointerDepth).map(cvLevelOf);
}

function classifyParameterIndirection(
  source: string,
  pointerDepth: number,
): ParameterTypeClass['indirection'] {
  if (pointerDepth > 0) return 'pointer';
  if (/&&/.test(source)) return 'rvalue-ref';
  return /&/.test(source) ? 'lvalue-ref' : 'value';
}

/** Grouped declarators need their grammar layers: a star in a function parameter or
 * return type is not a pointer level on the function itself. */
function classifyGroupedParameter(source: string): ParameterTypeClass {
  const probe = 'void probe(' + source + ');';
  try {
    const root = parseSourceSafe(getCppParser(), probe, undefined, {
      bufferSize: getTreeSitterBufferSize(probe),
    }).rootNode;
    const params = root.firstNamedChild
      ?.childForFieldName('declarator')
      ?.childForFieldName('parameters');
    const param = params?.firstNamedChild;
    if (
      !root.hasError &&
      params?.namedChildCount === 1 &&
      param?.type === 'parameter_declaration' &&
      param.text === source.trim()
    ) {
      return classifyCppDeclaredType(param);
    }
  } catch (error) {
    if (!(error instanceof ParseTimeoutError)) throw error;
  }
  return unknownTypeClass('unknown');
}

// Strip only the outer declarator. Template arguments keep their own cv and pointers.
function parameterBaseSpelling(rawType: string) {
  const stripIndirection = (spelling: string) =>
    spelling.replace(/\b(const|volatile|restrict)\b|[&*]/g, ' ');
  const open = rawType.indexOf('<');
  const close = rawType.lastIndexOf('>');
  if (open < 0 || close <= open) return stripIndirection(rawType);
  return (
    stripIndirection(rawType.slice(0, open)) +
    rawType.slice(open, close + 1) +
    stripIndirection(rawType.slice(close + 1))
  );
}

export function classifyCppParameterType(
  rawType: string,
  declaratorText?: string,
  fullParameterText?: string,
): ParameterTypeClass {
  if (rawType === 'unknown') return unknownTypeClass('unknown');
  const source = fullParameterText?.split('=', 1)[0] ?? `${rawType} ${declaratorText ?? ''}`;
  if (source.includes('(')) return classifyGroupedParameter(source);
  // This string entry point also accepts a conversion operator's written return type.
  let outerType = source;
  while (/<[^<>]*>/.test(outerType)) outerType = outerType.replace(/<[^<>]*>/g, '');
  const pointerDepth = (outerType.match(/\*/g) ?? []).length;
  const lastStar = outerType.lastIndexOf('*');
  const outerPointer = lastStar < 0 ? '' : outerType.slice(lastStar + 1);
  const reference = /&&?/.exec(outerPointer)?.[0];
  // Use the declared layers for **& and **&& too. The last pointer's
  // qualifiers belong to the referenced object, outside the pointee levels.
  if (reference && pointerDepth > 1) return classifyGroupedParameter(source);
  const referenceKind = reference === '&&' ? 'rvalue-ref' : 'lvalue-ref';
  const pointerCv = cvLevelOf(outerPointer);
  const base = normalizeCppParamType(rawType);
  const bareType = parameterBaseSpelling(rawType);
  const typeIdentity = scalarIdentity(bareType, base);

  return {
    base,
    cv: classifyParameterCv(outerType, pointerDepth),
    indirection: classifyParameterIndirection(outerType, pointerDepth),
    pointerDepth,
    ...cvLevelsFor(outerType, pointerDepth),
    ...(reference !== undefined ? { referenceKind } : {}),
    ...(reference !== undefined && pointerCv !== 'none' ? { pointerCv } : {}),
    ...(reference !== undefined && pointerCv !== 'none' && pointerDepth === 1
      ? { cvLevels: [cvLevelOf(outerType.slice(0, lastStar))] }
      : {}),
    ...templateArgumentsFor(bareType.includes('<') ? bareType : source),
    ...(typeIdentity !== undefined ? { typeIdentity } : {}),
  };
}

function cvLevelsFor(source: string, pointerDepth: number): Pick<ParameterTypeClass, 'cvLevels'> {
  const cvLevels = classifyParameterCvLevels(source, pointerDepth);
  return cvLevels === undefined ? {} : { cvLevels };
}

type DeclaratorLayer =
  | { kind: 'pointer'; cv: CvLevel; adjustedArray?: string }
  | { kind: 'lvalue-ref' | 'rvalue-ref' }
  | { kind: 'array'; spelling: string; cv: CvLevel }
  | { kind: 'function' | 'member'; spelling: string };

function declaredCv(node: SyntaxNode): CvLevel {
  let qualifiers = '';
  for (const child of node.namedChildren) {
    if (child?.type === 'type_qualifier') qualifiers += ` ${child.text}`;
  }
  return qualifiers === '' ? 'none' : cvLevelOf(qualifiers);
}

/** [dcl.constexpr] A constexpr variable is const, and so are the elements of an array.
 * For a pointer that is the const of the pointer itself, which has its own layer. A
 * constexpr function says nothing about its result. */
function objectCv(declaration: SyntaxNode, layers: readonly DeclaratorLayer[]): CvLevel {
  const cv = declaredCv(declaration);
  const isConstexpr = declaration.namedChildren.some(
    (child) => child?.type === 'type_qualifier' && child.text === 'constexpr',
  );
  const isArray = (layer: DeclaratorLayer) =>
    layer.kind === 'array' || (layer.kind === 'pointer' && layer.adjustedArray !== undefined);
  return isConstexpr && layers.every(isArray) ? cvLevelOf(`const ${cv}`) : cv;
}

export function typeSpelling(rawType: string): string {
  const spelling = rawType.trim().replace(/\s+/g, ' ');
  if (!/^(?:(?:long|short|unsigned|signed|int)(?: |$))+$/.test(spelling)) return spelling;
  const words = spelling.split(' ');
  const width = words.filter((word) => word === 'short' || word === 'long').join(' ') || 'int';
  return words.includes('unsigned') ? `unsigned ${width}` : width;
}

/**
 * The element of `std::vector<element>` when it is a plain word list. Spaces
 * alone count as an element, the empty list does not. A linear scan: the
 * equivalent pattern with a lazy group before `\s*>` backtracks quadratically.
 */
function vectorElement(spelling: string): string | undefined {
  const prefix = 'std::vector';
  if (!spelling.startsWith(prefix) || !spelling.endsWith('>')) return undefined;
  const opening = spelling.slice(prefix.length, -1).trimStart();
  if (!opening.startsWith('<')) return undefined;
  const inner = opening.slice(1);
  const trimmed = inner.trim();
  const element = trimmed === '' ? inner.slice(0, 1) : trimmed;
  return /^[\w ]+$/.test(element) ? element : undefined;
}

function scalarIdentity(rawType: string, base: string): string | undefined {
  const spelling = typeSpelling(rawType);
  if (base === 'std::vector') {
    const element = vectorElement(spelling);
    if (element) return `std::vector<${typeSpelling(element)}>`;
  }
  if (base === 'string' && spelling.startsWith('std::')) return spelling;
  // Only add an identity where overload normalization combines different scalars.
  return spelling !== base &&
    /^(?:float|(?:(?:long|short|unsigned|signed|int)\s*)+)$/.test(spelling)
    ? spelling
    : undefined;
}

/** A member layer already spells the `*` of the pointer to member that follows it. */
function pointerSpelling(cv: CvLevel, afterMember: boolean): string {
  const star = afterMember ? '' : '*';
  return cv === 'none' ? star : `${star} ${cv}`;
}

function spellType(base: string, cv: CvLevel, layers: readonly DeclaratorLayer[]): string {
  let text = cv === 'none' ? base : `${cv} ${base}`;
  let dimensions = '';
  let previous: DeclaratorLayer['kind'] | undefined;
  for (const layer of layers) {
    if (layer.kind === 'array') {
      // Array suffixes are written outermost first.
      dimensions = layer.spelling + dimensions;
      continue;
    }
    text += dimensions;
    dimensions = '';
    switch (layer.kind) {
      case 'pointer':
        text += pointerSpelling(layer.cv, previous === 'member');
        break;
      case 'lvalue-ref':
        text += '&';
        break;
      case 'rvalue-ref':
        text += '&&';
        break;
      default:
        text += layer.spelling;
    }
    previous = layer.kind;
  }
  return text + dimensions;
}

/** One parameter of a function type, with the top-level cv of a by-value parameter dropped. */
function parameterTypeSpelling(param: SyntaxNode): string {
  const layers = declaratorLayers(param.childForFieldName('declarator'));
  // Top-level cv disappears on by-value function parameters.
  for (const outermost of layers.slice(-1)) {
    if (outermost.kind === 'pointer') outermost.cv = 'none';
  }
  const cv = layers.length === 0 ? 'none' : declaredCv(param);
  return spellType(typeSpelling(param.childForFieldName('type')?.text ?? '?'), cv, layers);
}

function functionTypeSpelling(node: SyntaxNode): string {
  const parameters = node.childForFieldName('parameters');
  if (parameters === null) return '()';
  const types: string[] = [];
  for (const param of parameters.children) {
    if (param === null) continue;
    // An ellipsis is an anonymous `...` token in one grammar and a named node
    // in the other; its text is the same in both.
    if (param.text === '...') types.push('...');
    else if (param.type.endsWith('parameter_declaration')) types.push(parameterTypeSpelling(param));
  }
  if (types.length === 1 && types[0] === 'void') types.length = 0;
  const suffix = node.namedChildren
    .flatMap((child) =>
      child !== null && child.startIndex >= parameters.endIndex && child.type !== 'comment'
        ? [child.text]
        : [],
    )
    .join(' ');
  return `(${types.join(',')})${suffix}`;
}

const TRANSPARENT_DECLARATORS = new Set([
  'init_declarator',
  'parenthesized_declarator',
  'attributed_declarator',
]);

interface MemberPointerParts {
  readonly owner: string;
  readonly pointer: SyntaxNode;
}

/**
 * A pointer-to-member declarator `Owner::*name`: the written owner (`N::Owner`
 * for a nested one) and the pointer declarator that follows its scopes.
 */
function memberPointerParts(node: SyntaxNode): MemberPointerParts | undefined {
  const scopes: string[] = [];
  let cursor: SyntaxNode | null = node;
  while (cursor?.type === 'qualified_identifier') {
    const scope: SyntaxNode | null = cursor.childForFieldName('scope');
    const name: SyntaxNode | null = cursor.childForFieldName('name');
    if (scope === null || name === null) return undefined;
    scopes.push(scope.text);
    if (name.type === 'pointer_type_declarator') return { owner: scopes.join('::'), pointer: name };
    cursor = name;
  }
  return undefined;
}

/**
 * Add the member layer and the pointer layer of a pointer to member, and return
 * the declarator inside it: the name, or a reference to the member pointer.
 */
function appendMemberPointerLayers(
  layers: DeclaratorLayer[],
  member: MemberPointerParts,
): SyntaxNode | null {
  layers.push(
    { kind: 'member', spelling: ` ${member.owner}::*` },
    { kind: 'pointer', cv: declaredCv(member.pointer) },
  );
  return (
    member.pointer.namedChildren.find(
      (child) => child.type.endsWith('declarator') || child.type.endsWith('identifier'),
    ) ?? null
  );
}

/** Append the layers one declarator node contributes; false when the walk ends at it. */
function appendDeclaratorLayers(
  layers: DeclaratorLayer[],
  node: SyntaxNode,
  kind: string,
): boolean {
  switch (kind) {
    case 'pointer_declarator':
      layers.push({ kind: 'pointer', cv: declaredCv(node) });
      return true;
    case 'reference_declarator':
      layers.push({ kind: node.firstChild?.type === '&&' ? 'rvalue-ref' : 'lvalue-ref' });
      return true;
    case 'array_declarator':
      layers.push({
        kind: 'array',
        cv: declaredCv(node),
        spelling: `[${canonicalArrayExtent(node.childForFieldName('size')?.text ?? '')}]`,
      });
      return true;
    case 'function_declarator':
      layers.push({ kind: 'function', spelling: functionTypeSpelling(node) });
      return true;
    default:
      return TRANSPARENT_DECLARATORS.has(kind);
  }
}

/** Follow only the declared name's type operators, from the base type outwards. */
function declaratorLayers(first: SyntaxNode | null): DeclaratorLayer[] {
  const layers: DeclaratorLayer[] = [];
  for (let node = first; node !== null; ) {
    const member = memberPointerParts(node);
    if (member !== undefined) {
      node = appendMemberPointerLayers(layers, member);
      continue;
    }
    const kind = node.type.replace(/^abstract_/, '');
    if (!appendDeclaratorLayers(layers, node, kind)) break;
    node =
      node.childForFieldName('declarator') ??
      node.namedChildren.find(
        (child) => child?.type.endsWith('declarator') || child?.type.endsWith('identifier'),
      ) ??
      null;
  }
  // An outer array or function in a parameter is adjusted to a pointer. A
  // named local array undergoes the same decay when used as a call argument.
  const last = layers.at(-1);
  if (last?.kind === 'array') {
    layers[layers.length - 1] = { kind: 'pointer', cv: last.cv, adjustedArray: last.spelling };
  }
  if (last?.kind === 'function') layers.push({ kind: 'pointer', cv: 'none' });
  return layers;
}

/**
 * A named array can bind a reference to the original array or decay at the
 * call. An array parameter has already been adjusted to a pointer.
 */
function sourceArrayTypeOf(
  declaration: SyntaxNode,
  rawType: string,
  baseCv: CvLevel,
  layers: readonly DeclaratorLayer[],
): string | undefined {
  const last = layers.at(-1);
  if (
    declaration.type !== 'declaration' ||
    last?.kind !== 'pointer' ||
    last.adjustedArray === undefined
  ) {
    return undefined;
  }
  return spellType(typeSpelling(rawType), baseCv, [
    ...layers.slice(0, -1),
    { kind: 'array', cv: last.cv, spelling: last.adjustedArray },
  ]);
}

interface LayerSummary {
  pointeeKind: ParameterTypeClass['pointeeKind'];
  typeIdentity: string | undefined;
  levels: CvLevel[];
  referenceKind: ParameterTypeClass['referenceKind'];
}

/** Fold the declarator layers into pointer cv levels, reference kind and pointee kind. */
function summarizeLayers(
  rawType: string,
  base: string,
  baseCv: CvLevel,
  layers: readonly DeclaratorLayer[],
): LayerSummary {
  let pointeeKind: ParameterTypeClass['pointeeKind'];
  let typeIdentity = scalarIdentity(rawType, base);
  let levels = [baseCv];
  let referenceKind: ParameterTypeClass['referenceKind'];
  for (const [index, layer] of layers.entries()) {
    if (layer.kind === 'pointer') {
      levels.push(layer.cv);
    } else if (layer.kind === 'rvalue-ref' || layer.kind === 'lvalue-ref') {
      referenceKind = layer.kind;
    } else {
      pointeeKind = layer.kind;
      typeIdentity = spellType(typeSpelling(rawType), baseCv, layers.slice(0, index + 1));
      // Array elements supply the array's cv. A function's return type does
      // not qualify that function or add pointer levels to its address.
      levels = [layer.kind === 'array' ? (levels.at(-1) ?? 'none') : 'none'];
    }
  }
  return { pointeeKind, typeIdentity, levels, referenceKind };
}

/** The class cv: the pointee's cv levels for a pointer, or all levels when a reference is present. */
function declaredTypeCv(
  baseCv: CvLevel,
  levels: readonly CvLevel[],
  referenceKind: ParameterTypeClass['referenceKind'],
): CvLevel {
  const pointerDepth = levels.length - 1;
  if (pointerDepth === 0) return baseCv;
  const source = referenceKind === undefined ? levels.slice(0, pointerDepth) : levels;
  return cvLevelOf(source.join(' '));
}

/** The pointer-related optional fields of a declared type class. */
function pointerFields(
  levels: readonly CvLevel[],
  referenceKind: ParameterTypeClass['referenceKind'],
): Pick<ParameterTypeClass, 'cvLevels' | 'referenceKind' | 'pointerCv'> {
  const pointerDepth = levels.length - 1;
  const pointerCv = levels[pointerDepth];
  return {
    ...(pointerDepth > 1 ||
    (referenceKind !== undefined && pointerDepth > 0 && pointerCv !== 'none')
      ? { cvLevels: levels.slice(0, pointerDepth) }
      : {}),
    ...(pointerDepth > 0 && referenceKind !== undefined ? { referenceKind } : {}),
    ...(pointerDepth > 0 && pointerCv !== 'none' ? { pointerCv } : {}),
  };
}

/** Classify a variable or parameter from its type and selected declarator. */
export function classifyCppDeclaredType(
  declaration: SyntaxNode,
  declarator = declaration.childForFieldName('declarator'),
): ParameterTypeClass {
  const type = declaration.childForFieldName('type');
  if (type === null) return unknownTypeClass('unknown');
  const rawType = type.text;
  const base = normalizeCppParamType(rawType);
  const layers = declaratorLayers(declarator);
  const baseCv = objectCv(declaration, layers);
  const sourceArrayType = sourceArrayTypeOf(declaration, rawType, baseCv, layers);
  const { pointeeKind, typeIdentity, levels, referenceKind } = summarizeLayers(
    rawType,
    base,
    baseCv,
    layers,
  );
  const pointerDepth = levels.length - 1;
  return {
    base,
    cv: declaredTypeCv(baseCv, levels, referenceKind),
    indirection: pointerDepth > 0 ? 'pointer' : (referenceKind ?? 'value'),
    pointerDepth,
    ...pointerFields(levels, referenceKind),
    ...(pointeeKind !== undefined ? { pointeeKind } : {}),
    ...(sourceArrayType !== undefined ? { sourceArrayType } : {}),
    ...templateArgumentsFor(rawType),
    ...(typeIdentity !== undefined ? { typeIdentity } : {}),
  };
}

/**
 * Classify one `parameter_declaration`. An rvalue reference to a bare generic
 * type parameter of an enclosing template, or to `auto`, is a forwarding
 * reference (`template <class T> void f(T&&)`) and is marked as such.
 */
export function classifyCppParameterDeclaration(
  param: SyntaxNode,
  rawType: string,
): ParameterTypeClass {
  const typeClass = classifyCppDeclaredType(param);
  // Drop the outermost cv from by-value function parameter types.
  // Its uses inside the body still get the written qualifiers from the declaration.
  if (typeClass.indirection === 'value') typeClass.cv = 'none';
  if (typeClass.referenceKind === undefined) delete typeClass.pointerCv;
  const mayForward =
    typeClass.indirection === 'rvalue-ref' &&
    typeClass.cv === 'none' &&
    typeClass.pointerDepth === 0;
  if (!mayForward || !isDeducedTypeName(param, rawType)) return typeClass;
  typeClass.forwardingReference = true;
  if (simpleForwardingTemplate(param)) typeClass.singleArgumentDeduction = true;
  return typeClass;
}

/** The sole plain type parameter supplies the entire signature's deduction.
 * Returning that same parameter adds no lookup, unlike typename T::member. */
function simpleForwardingTemplate(param: SyntaxNode): boolean {
  const args = param.parent;
  const fn = args?.parent;
  const declaration = fn?.parent;
  const template = declaration?.parent;
  if (args?.namedChildCount !== 1 || template?.type !== 'template_declaration') return false;
  const parameters = template.childForFieldName('parameters')?.namedChildren;
  if (parameters?.length !== 1 || parameters[0].type !== 'type_parameter_declaration') return false;
  const result = declaration?.childForFieldName('type');
  return (
    (result?.type === 'primitive_type' ||
      (result?.type === 'type_identifier' &&
        result.text === param.childForFieldName('type')?.text)) &&
    fn?.childForFieldName('declarator')?.type === 'identifier' &&
    fn.namedChildren.every(
      (child) => child.type === 'identifier' || child.type === 'parameter_list',
    ) &&
    !template.namedChildren.some((child) => child.type === 'requires_clause')
  );
}

function isDeducedTypeName(param: SyntaxNode, name: string): boolean {
  if (name === 'auto') return true;
  const fn = param.parent?.parent;
  if (fn?.type !== 'function_declarator') return false;
  let declaration = fn.parent;
  while (declaration?.type.endsWith('_declarator')) declaration = declaration.parent;
  const template = declaration?.parent;
  if (template?.type !== 'template_declaration') return false;
  // Out-of-class members also have the owner's template head. Its parameters
  // are fixed by the qualifying type in Holder<T>::f, never deduced by f.
  const owner = fn.childForFieldName('declarator')?.childForFieldName('scope');
  if (owner?.descendantsOfType('type_identifier').some((id) => id.text === name)) return false;
  return (
    template.childForFieldName('parameters')?.namedChildren.some((child) => {
      if (!child?.type.endsWith('type_parameter_declaration')) return false;
      const declaredName =
        child.type === 'optional_type_parameter_declaration'
          ? child.childForFieldName('name')
          : child.namedChildren.find((id) => id?.type === 'type_identifier');
      return declaredName?.text === name;
    }) === true
  );
}

function unknownTypeClass(base: string): ParameterTypeClass {
  return {
    base,
    cv: 'unknown',
    indirection: 'unknown',
    pointerDepth: 0,
  };
}

// Only the final component owns the argument list. A scope separator in
// Wrap<q::Cat> belongs to the argument, unlike the one in Outer<int>::Wrap.
function terminalTemplateOpen(rawType: string): number {
  const first = rawType.indexOf('<');
  if (first < 0 || !rawType.includes('::', first)) return first;
  let start = -1;
  let depth = 0;
  for (const i of ungroupedOffsets(rawType, first)) {
    if (rawType[i] === '<') {
      if (depth === 0) start = i;
      depth++;
    } else if (rawType[i] === '>') depth--;
    else if (depth === 0 && rawType.startsWith('::', i)) start = -1;
  }
  return start;
}

export function templateArgumentsFor(
  rawType: string,
): Partial<Pick<ParameterTypeClass, 'templateArguments' | 'base' | 'typeIdentity'>> {
  const start = terminalTemplateOpen(rawType);
  if (start < 0 || (start !== rawType.indexOf('<') && /^<\s*>/.test(rawType.slice(start)))) {
    // Outer<int>::Plain and Outer<int>::Inner<> have no written terminal
    // arguments to deduce. Both still depend on the enclosing specialization.
    return rawType.includes('<') ? { typeIdentity: normalizeCppTemplateArgType(rawType) } : {};
  }
  const templateArguments = parseTopLevelTemplateArguments(rawType, start);
  if (!templateArguments) return {};
  // Keep the specialized qualifier in the container name. The final arguments
  // participate in deduction, so Wrap<T> can still match Wrap<Cat>.
  return start === rawType.indexOf('<')
    ? { templateArguments }
    : { base: normalizeCppTemplateArgType(rawType.slice(0, start)), templateArguments };
}

function parseTopLevelTemplateArguments(rawType: string, start: number) {
  const args: string[] = [];
  let argStart = start + 1;
  for (const i of parameterDelimiters(rawType, argStart)) {
    const arg = rawType.slice(argStart, i).trim();
    if (arg.length > 0) args.push(normalizeCppTemplateArgType(arg));
    if (rawType[i] === '>') return args.length ? args : undefined;
    argStart = i + 1;
  }
}

// Pointer and array layers recurse too, even without a nested template.
export const MAX_CPP_TEMPLATE_ARG_LENGTH = 512;

/** Template deduction must retain which pointer level owns each qualifier. */
export function normalizeCppTemplateArgType(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length > MAX_CPP_TEMPLATE_ARG_LENGTH) return trimmed;
  // Declared types and argument shapes retain token boundaries, even in
  // enclosing specializations such as Outer<constUser>::Wrap<int>.
  const term = parseCppTypeTerm(trimmed, 'source');
  return term ? canonicalCppTypeTerm(term) : trimmed;
}

export function findFuncDeclarator(node: SyntaxNode): SyntaxNode | null {
  if (node.type === 'function_declarator') return node;
  let parent = node;
  let decl = parent.childForFieldName('declarator');
  // Unwrap declarator wrappers. Deleted free functions are represented as
  // `init_declarator(function_declarator, delete_expression)` by
  // tree-sitter-cpp 0.23.
  while (
    decl?.type === 'pointer_declarator' ||
    decl?.type === 'reference_declarator' ||
    decl?.type === 'init_declarator'
  ) {
    parent = decl;
    decl = parent.childForFieldName('declarator');
  }
  if (decl) return decl.type === 'function_declarator' ? decl : null;
  // Both a declaration and a reference wrapper can omit the field name.
  for (let i = 0; i < parent.childCount; i++) {
    const child = parent.child(i);
    if (child?.type === 'function_declarator') return child;
  }
  return null;
}

const CV_CONST_BIT = 1;
const CV_VOLATILE_BIT = 2;

export function isCppPointerTypeClass(typeClass: ParameterTypeClass | undefined): boolean {
  return typeClass?.indirection === 'pointer' && typeClass.pointerDepth > 0;
}

function cvQualifierMask(cv: ParameterTypeClass['cv']): number | undefined {
  switch (cv) {
    case 'none':
      return 0;
    case 'const':
      return CV_CONST_BIT;
    case 'volatile':
      return CV_VOLATILE_BIT;
    case 'const volatile':
      return CV_CONST_BIT | CV_VOLATILE_BIT;
    case 'unknown':
      return undefined;
  }
}

function countCvBits(mask: number): number {
  return ((mask & CV_CONST_BIT) !== 0 ? 1 : 0) + ((mask & CV_VOLATILE_BIT) !== 0 ? 1 : 0);
}

/**
 * Qualification conversion between two multi-level pointers ([conv.qual]),
 * levels innermost first: no level may lose a qualifier, and once a qualifier
 * is added at some level every level above it (up to the outermost pointer)
 * must be `const` in the target. 0.25 per added qualifier.
 */
function cvLevelsConversionCost(
  argLevels: readonly CvLevel[],
  paramLevels: readonly CvLevel[],
): number {
  let cost = 0;
  let addedBelow = false;
  for (let i = 0; i < paramLevels.length; i++) {
    const argMask = cvQualifierMask(argLevels[i]) ?? 0;
    const paramMask = cvQualifierMask(paramLevels[i]) ?? 0;
    if ((argMask & ~paramMask) !== 0) return Infinity;
    if (addedBelow && (paramMask & CV_CONST_BIT) === 0) return Infinity;
    const added = paramMask & ~argMask;
    if (added !== 0) {
      addedBelow = true;
      cost += countCvBits(added) * 0.25;
    }
  }
  return cost;
}

/**
 * Qualification-adjustment cost when binding `argTypeClass` to an indirect
 * parameter (`pointer` / `lvalue-ref` / `rvalue-ref`):
 *   - 0 when cv-qualifiers match or either side is unknown / by-value
 *   - 0.25 per added cv-qualifier (`int` -> `const int&` = 0.25, strictly `< 1`)
 *   - Infinity when any cv-qualifier is discarded (`const` -> non-const)
 */
export function cvConversionCost(
  argTypeClass: ParameterTypeClass | undefined,
  paramTypeClass: ParameterTypeClass | undefined,
): number {
  if (argTypeClass === undefined || paramTypeClass === undefined) return 0;
  if (paramTypeClass.indirection === 'value' || paramTypeClass.indirection === 'unknown') {
    return 0;
  }
  if (
    argTypeClass.cvLevels !== undefined &&
    paramTypeClass.cvLevels !== undefined &&
    argTypeClass.cvLevels.length === paramTypeClass.cvLevels.length
  ) {
    return cvLevelsConversionCost(argTypeClass.cvLevels, paramTypeClass.cvLevels);
  }
  const argMask = cvQualifierMask(argTypeClass.cv);
  const paramMask = cvQualifierMask(paramTypeClass.cv);
  if (argMask === undefined || paramMask === undefined) return 0;
  if ((argMask & ~paramMask) !== 0) return Infinity;
  const added = paramMask & ~argMask;
  if (added === 0) return 0;
  // Adding cv at multi-level pointer depth (e.g. `int**` -> `const int**`)
  // is invalid in C++ [conv.qual] unless intermediate pointer levels are const.
  if (
    paramTypeClass.pointerDepth > 1 &&
    argTypeClass.pointerDepth === paramTypeClass.pointerDepth
  ) {
    return Infinity;
  }
  return countCvBits(added) * 0.25;
}

/** Locate the inner `operator_cast` declarator on a C++ declaration or definition. */
export function findCppOperatorCast(node: SyntaxNode): SyntaxNode | null {
  const decl = node.childForFieldName('declarator');
  if (decl === null) return null;
  if (decl.type === 'operator_cast') return decl;
  let cur: SyntaxNode | null = decl;
  while (cur?.type === 'qualified_identifier') {
    const next = cur.childForFieldName('name');
    if (next === null) break;
    if (next.type === 'operator_cast') return next;
    cur = next;
  }
  return null;
}

/**
 * Extract the written conversion target type from a tree-sitter `operator_cast`
 * node (e.g. `operator const char*() const` -> `'const char*'`).
 */
export function extractCppOperatorCastTargetType(opCastNode: SyntaxNode): string | undefined {
  let absFnDecl: SyntaxNode | null = null;
  const stack: SyntaxNode[] = [opCastNode];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (cur === undefined) continue;
    if (cur.type === 'abstract_function_declarator') {
      absFnDecl = cur;
      break;
    }
    for (let i = cur.namedChildCount - 1; i >= 0; i--) {
      const child = cur.namedChild(i);
      if (child !== null) stack.push(child);
    }
  }
  if (absFnDecl !== null) {
    const prefix = opCastNode.text.slice(0, absFnDecl.startIndex - opCastNode.startIndex);
    const extracted = prefix.replace(/^operator\b/, '').trim();
    if (extracted.length > 0) return extracted;
  }
  const typeText = opCastNode.childForFieldName('type')?.text.trim();
  return typeText !== undefined && typeText.length > 0 ? typeText : undefined;
}
