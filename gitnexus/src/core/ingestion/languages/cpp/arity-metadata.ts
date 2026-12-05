import type { SyntaxNode } from '../../utils/ast-helpers.js';
import type { ParameterTypeClass } from 'gitnexus-shared';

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
  const requiredCount = params.filter(
    (p) =>
      p.type === 'parameter_declaration' ||
      // variadic_parameter_declaration with a name is a parameter pack — counts as one
      p.type === 'variadic_parameter_declaration',
  ).length;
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
      typeClasses.push(
        classifyCppParameterType(rawType, p.childForFieldName('declarator')?.text, p.text),
      );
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

function classifyParameterIndirection(
  source: string,
  pointerDepth: number,
): ParameterTypeClass['indirection'] {
  if (pointerDepth > 0) return 'pointer';
  if (/&&/.test(source)) return 'rvalue-ref';
  return /&/.test(source) ? 'lvalue-ref' : 'value';
}

export function classifyCppParameterType(
  rawType: string,
  declaratorText?: string,
  fullParameterText?: string,
): ParameterTypeClass {
  if (rawType === 'unknown') return unknownTypeClass('unknown');
  const source = fullParameterText ?? `${rawType} ${declaratorText ?? ''}`.trim();
  const pointerDepth = (source.match(/\*/g) ?? []).length;

  return {
    base: normalizeCppParamType(rawType),
    cv: classifyParameterCv(source, pointerDepth),
    indirection: classifyParameterIndirection(source, pointerDepth),
    pointerDepth,
    ...templateArgumentsFor(`${source} ${rawType} ${declaratorText ?? ''}`),
  };
}

function unknownTypeClass(base: string): ParameterTypeClass {
  return {
    base,
    cv: 'unknown',
    indirection: 'unknown',
    pointerDepth: 0,
  };
}

function templateArgumentsFor(rawType: string): Pick<ParameterTypeClass, 'templateArguments'> {
  const args = parseTopLevelTemplateArguments(rawType);
  return args === undefined ? {} : { templateArguments: args };
}

function parseTopLevelTemplateArguments(rawType: string): string[] | undefined {
  const start = rawType.indexOf('<');
  if (start < 0) return undefined;

  const args: string[] = [];
  let depth = 0;
  let argStart = start + 1;
  for (let i = start + 1; i < rawType.length; i++) {
    const ch = rawType[i];
    if (ch === '<') {
      depth++;
    } else if (ch === '>') {
      if (depth === 0) {
        const finalArg = rawType.slice(argStart, i).trim();
        if (finalArg.length > 0) args.push(normalizeCppParamType(finalArg));
        return args.length > 0 ? args : undefined;
      }
      depth--;
    } else if (ch === ',' && depth === 0) {
      const arg = rawType.slice(argStart, i).trim();
      if (arg.length > 0) args.push(normalizeCppParamType(arg));
      argStart = i + 1;
    }
  }

  return undefined;
}

function findFuncDeclarator(node: SyntaxNode): SyntaxNode | null {
  let decl = node.childForFieldName('declarator');
  if (decl === null) {
    for (let i = 0; i < node.childCount; i++) {
      const c = node.child(i);
      if (c?.type === 'function_declarator') return c;
    }
    return null;
  }
  // Unwrap declarator wrappers. Deleted free functions are represented as
  // `init_declarator(function_declarator, delete_expression)` by
  // tree-sitter-cpp 0.23.
  while (
    decl.type === 'pointer_declarator' ||
    decl.type === 'reference_declarator' ||
    decl.type === 'init_declarator'
  ) {
    const next = decl.childForFieldName('declarator');
    if (next === null) {
      // reference_declarator may not use field name
      for (let i = 0; i < decl.childCount; i++) {
        const c = decl.child(i);
        if (c?.type === 'function_declarator') return c;
      }
      break;
    }
    decl = next;
  }
  if (decl.type === 'function_declarator') return decl;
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
  const addedCount =
    ((added & CV_CONST_BIT) !== 0 ? 1 : 0) + ((added & CV_VOLATILE_BIT) !== 0 ? 1 : 0);
  return addedCount * 0.25;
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
