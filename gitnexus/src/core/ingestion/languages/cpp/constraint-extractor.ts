/**
 * Extract C++ template constraint expressions for SFINAE-aware overload
 * narrowing (issue #1579). Recognizes 3 AST shapes:
 *
 *   F1 — unqualified non-type template param default:
 *        `template<class T, enable_if_t<P, int> = 0> void f(T);`
 *   F2 — `std::`-qualified variant (canonical ticket form):
 *        `template<class T, std::enable_if_t<P, int> = 0> void f(T);`
 *   F4 — C++20 leading requires-clause:
 *        `template<class T> requires P void f(T);`
 *
 * A trailing clause contributes to identity and to ordering when it
 * consists of supported named concepts:
 *   F5 — C++20 trailing requires-clause (#1897):
 *        `template<class T> void f(T) requires P;`
 *
 * Dependent defaults (including void_t), requirement sequences and other
 * substitution-dependent expressions carry identity but no truth value.
 *
 * The output payload is opaque to shared code. The provider filters
 * candidates before ordering them. See ISO `[temp.constr.normal]` /
 * `<https://en.cppreference.com/w/cpp/language/constraints>` for the
 * normalization the Kleene 3-valued evaluator implements.
 */

import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { associatedConstraintOrder } from './constraint-order.js';
import { localConceptCondition, type ConceptCondition } from './concept-conditions.js';
import { integerLiteralValue, splitIntegerLiteral } from './integer-literal.js';

export type ConstraintExpr =
  | {
      readonly kind: 'atomic';
      readonly name: string;
      readonly args: readonly string[];
      readonly condition?: ConceptCondition;
      /** Written without std:: in a return type. */
      readonly isUnqualified?: true;
    }
  | { readonly kind: 'and'; readonly children: readonly ConstraintExpr[] }
  | { readonly kind: 'or'; readonly children: readonly ConstraintExpr[] }
  | { readonly kind: 'not'; readonly child: ConstraintExpr }
  | {
      readonly kind: 'unknown';
      /** Substitution-dependent syntax distinguishes declarations without proving viability. */
      readonly defaultType?: readonly string[];
      readonly parameters?: readonly string[];
      readonly requirements?: readonly {
        readonly kind: string;
        readonly tokens: readonly string[];
      }[];
    };

export type CppTemplateParamUnwrap =
  | {
      readonly kind: 'pointer';
      readonly depth: number;
      /** Qualifiers supplied by the pattern (const T*), not deduced into T. */
      readonly qualifiers?: readonly ('const' | 'volatile')[];
    }
  | { readonly kind: 'lvalue-ref'; readonly qualifiers?: readonly ('const' | 'volatile')[] }
  | {
      readonly kind: 'template-arg';
      readonly containerBase: string;
      readonly argIndex: number;
      readonly pointerDepth: number;
    };

export interface CppConstraintPayload {
  /** Ordered template parameter names (type-params only — non-type defaults
   *  carrying enable_if predicates are folded into `expr`). */
  readonly templateParams: readonly string[];
  /** A type-only parameter list loses the type and position of non-type slots. */
  readonly parameterListTokens?: readonly string[];
  /** A leading requires-clause can distinguish overloads even when its
   * predicate is outside the evaluator's supported subset. */
  readonly leadingClauseTokens?: readonly string[];
  /**
   * Mapping from each uniquely-deducible template parameter name to the
   * call-site argument index where its deduced type lives. Parameters with
   * zero or multiple occurrences across the function signature are omitted so
   * evaluation yields `'unknown'` (#1896).
   */
  readonly paramArgIndex: { readonly [paramName: string]: number };
  /**
   * Optional per-parameter unwrap instructions for one-level peeled deduction
   * (`T*`, `const T&`, `std::vector<T>`, `std::pair<T, U>`). Omitted when all
   * deduced parameters are bare by-value `T`.
   */
  readonly paramUnwraps?: { readonly [paramName: string]: CppTemplateParamUnwrap };
  /** Root constraint expression. When multiple constraints (multiple
   *  enable_if defaults, requires clause, etc.) are present they are
   *  implicitly conjoined under a top-level `and` node. */
  readonly expr: ConstraintExpr;
  /** Bounded disjunction of conjunctions for ordering tied declarations.
   * Presence does not establish that a constraint is satisfied. */
  readonly constraintOrder?: readonly (readonly {
    readonly key: string;
    readonly opaque?: true;
  }[])[];
  /** A constructor call may omit a function parameter pack when the remaining
   * template arguments and constraints do not require independent evidence. */
  readonly emptyPackNeedsSelection?: boolean;
  /** The sole supplied argument deduces a by-value type before a trailing pack. */
  readonly deducedPackSource?: boolean;
  /**
   * The evaluator normalizes atomic names and arguments, losing qualifiers
   * and declarators. Preserve every trailing clause's tokens for identity.
   * A known false local concept can veto a trailing overload before ordering.
   */
  readonly trailingClause?: ConstraintExpr & { readonly tokens: readonly string[] };
}

/** Accept a qualified type name only when its scope is independent of template arguments. */
function independentQualifiedType(type: SyntaxNode): boolean {
  const firstScope = type.childForFieldName('scope');
  for (let name: SyntaxNode | null = type; name?.type === 'qualified_identifier'; ) {
    const scope = name.childForFieldName('scope');
    if (scope && scope.type !== 'namespace_identifier') return false;
    name = name.childForFieldName('name');
    if (name?.type === 'type_identifier') break;
    if (name?.type !== 'qualified_identifier') return false;
  }
  if (!firstScope) return true; // Explicit global qualification.
  for (let owner = type.parent; owner; owner = owner.parent) {
    if (owner.type !== 'template_declaration') continue;
    const parameters = owner.childForFieldName('parameters')?.namedChildren ?? [];
    if (
      parameters.some((p) => {
        const id =
          p.childForFieldName('name') ??
          p.childForFieldName('declarator') ??
          p.namedChildren.find((c) => c.type === 'type_identifier');
        return id?.text === firstScope.text;
      })
    )
      return false;
  }
  return true;
}

function integerDefaultFits(value: SyntaxNode, unsigned: boolean): boolean {
  let spelling = value.text;
  if (value.type === 'unary_expression') {
    const operand = value.childForFieldName('argument');
    const sign = value.childForFieldName('operator')?.text;
    if ((sign !== '-' && sign !== '+') || operand?.type !== 'number_literal') return false;
    spelling = sign + operand.text;
  } else if (value.type !== 'number_literal') return false;
  const literal = splitIntegerLiteral(spelling.replace(/^[+-]/, '').replaceAll("'", ''));
  if (!literal) return false;
  const magnitude = integerLiteralValue(literal.digits);
  if (magnitude === undefined) return false;
  const negative = spelling.startsWith('-');
  // Negating an unsigned operand can wrap before the template argument conversion.
  if (negative && /u/i.test(literal.suffix)) return false;
  const n = negative ? -magnitude : magnitude;
  return unsigned ? n >= 0n && n <= 4_294_967_295n : n >= -2_147_483_648n && n <= 2_147_483_647n;
}

/** These defaults need no substitution or deduction from a call argument. */
function acceptsEmptyTemplatePack(param: SyntaxNode): boolean {
  if (param.type === 'comment') return true;
  if (param.type === 'variadic_type_parameter_declaration') {
    return param.firstChild?.type === 'class' || param.firstChild?.type === 'typename';
  }
  if (param.type === 'optional_type_parameter_declaration') {
    const type = param.childForFieldName('default_type');
    return (
      type?.type === 'primitive_type' ||
      type?.type === 'type_identifier' ||
      (type?.type === 'qualified_identifier' && independentQualifiedType(type))
    );
  }
  if (param.type !== 'optional_parameter_declaration') return false;
  const type = param.childForFieldName('type')?.text;
  const value = param.childForFieldName('default_value');
  if (type === 'bool') return value?.type === 'true' || value?.type === 'false';
  const unsigned = type === 'unsigned' || type === 'unsigned int';
  if (!unsigned && type !== 'int') return false;
  return value !== null && integerDefaultFits(value, unsigned);
}

/** In Box(T value, Ts... rest), only T is deduced from the one supplied argument.
 * A dependent pattern such as T* or Box<T> still needs substitution and matching. */
function deducedPackSource(
  templateParams: SyntaxNode[],
  parameters: SyntaxNode,
): SyntaxNode | undefined {
  const params = parameters.namedChildren.filter((param) => param.type !== 'comment');
  if (params.length !== 2 || params[1].type !== 'variadic_parameter_declaration') return;
  const first = params[0];
  const type = first.childForFieldName('type');
  const declarator = first.childForFieldName('declarator');
  if (type?.type !== 'type_identifier' || (declarator && declarator.type !== 'identifier')) return;
  return templateParams.find(
    (param) =>
      (param.type === 'type_parameter_declaration' ||
        param.type === 'optional_type_parameter_declaration') &&
      (param.firstChild?.type === 'class' || param.firstChild?.type === 'typename') &&
      firstDescendantOfType(param, 'type_identifier')?.text === type.text,
  );
}

/**
 * Walk a `template_declaration` AST node and extract its constraint
 * payload. Caller is responsible for passing the OUTER `template_declaration`
 * — for class-member template functions, that means the enclosing
 * template_declaration of the class OR of the method, whichever
 * directly precedes the function definition.
 *
 * Returns `undefined` when the template declaration supplies neither
 * parameter identity nor constraints.
 * Returns a payload whose `expr.kind === 'unknown'` when constraints are
 * present but the extractor cannot model them — monotonicity guarantees
 * the filter keeps the candidate in that case.
 */
export function extractCppTemplateConstraints(
  templateDecl: SyntaxNode,
  funcDeclarator: SyntaxNode | null,
): CppConstraintPayload | undefined {
  const paramList = childOfType(templateDecl, 'template_parameter_list');
  if (paramList === null) return undefined;

  const { templateParams, exprs, typeParamsOnly, parameterListTokens } =
    templateParameterConstraints(paramList, funcDeclarator);

  // F4 — C++20 leading `requires` clause. Tree-sitter-cpp exposes it as a
  // `requires_clause` child of `template_declaration` (sibling of the
  // template_parameter_list).
  const requiresClause = childOfType(templateDecl, 'requires_clause');
  if (requiresClause !== null) {
    const parsed = parseRequiresClause(requiresClause);
    if (parsed !== undefined) exprs.push(parsed);
  }

  // F5 — C++20 trailing `requires` clause, a child of the function declarator.
  const trailingNode = funcDeclarator && childOfType(funcDeclarator, 'requires_clause');
  const trailing = trailingClauseField(trailingNode);

  if (
    !parameterListTokens &&
    templateParams.length === 0 &&
    exprs.length === 0 &&
    trailing.trailingClause === undefined
  ) {
    return undefined;
  }

  const { paramArgIndex, paramUnwraps } = buildParamDeductions(templateParams, funcDeclarator);
  const deductions = {
    paramArgIndex,
    ...(Object.keys(paramUnwraps).length && { paramUnwraps }),
    ...(parameterListTokens && { parameterListTokens }),
    ...(requiresClause && { leadingClauseTokens: trailingClauseTokens(requiresClause) }),
  };
  const expr: ConstraintExpr =
    exprs.length > 1 ? { kind: 'and', children: exprs } : (exprs[0] ?? { kind: 'unknown' });

  const clauses = trailing.trailingClause ? [...exprs, trailing.trailingClause] : exprs;
  const parameters = funcDeclarator?.childForFieldName('parameters');
  if (parameters?.namedChildren.some((param) => param.type === 'variadic_parameter_declaration')) {
    const params = paramList.namedChildren.filter((param) => !param.isExtra);
    const deduced = deducedPackSource(params, parameters);
    const acceptsEmptyPack = params.every((p) => p === deduced || acceptsEmptyTemplatePack(p));
    const fixed = fixedParametersBeforePack(params, parameters, templateParams);
    return {
      templateParams,
      ...deductions,
      expr,
      ...associatedConstraintOrder(fixed, clauses),
      ...(deduced && { deducedPackSource: true }),
      emptyPackNeedsSelection:
        !acceptsEmptyPack || requiresClause !== null || trailingNode !== null,
      ...trailing,
    };
  }
  const order = typeParamsOnly ? associatedConstraintOrder(templateParams, clauses) : {};
  return { templateParams, ...deductions, expr, ...trailing, ...order };
}

/** Two bare, trailing type packs have the same deduction pattern for
 * any number of arguments. Only the fixed prefix may occur in the
 * constraint formula. Pattern packs and folds require pack substitution. */
function fixedParametersBeforePack(
  params: readonly SyntaxNode[],
  parameters: SyntaxNode,
  names: readonly string[],
): readonly string[] {
  const args = parameters.namedChildren.filter((param) => !param.isExtra);
  const pack = args.at(-1);
  if (
    params.length !== names.length ||
    args.length !== names.length ||
    params.at(-1)?.type !== 'variadic_type_parameter_declaration' ||
    !params.slice(0, -1).every((param) => param.type === 'type_parameter_declaration') ||
    pack?.type !== 'variadic_parameter_declaration'
  )
    return [];
  const [type, dots, identifier, extra] = trailingClauseTokens(pack);
  if (type !== names.at(-1) || dots !== '...' || extra !== undefined) return [];
  if (
    identifier !== undefined &&
    pack.childForFieldName('declarator')?.firstNamedChild?.type !== 'identifier'
  )
    return [];
  return names.slice(0, -1);
}

function trailingClauseField(
  clause: SyntaxNode | null,
): Pick<CppConstraintPayload, 'trailingClause'> {
  if (clause === null) return {};
  const parsed = parseRequiresClause(clause);
  return {
    trailingClause: { ...(parsed ?? { kind: 'unknown' }), tokens: trailingClauseTokens(clause) },
  };
}

/** Keep token boundaries and literal contents while ignoring spacing and comments. */
function trailingClauseTokens(clause: SyntaxNode): string[] {
  const tokens: string[] = [];
  const pending = [clause];
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (node.isExtra) continue;
    if (node.childCount === 0) tokens.push(node.text);
    else {
      const children = node.children;
      for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]);
    }
  }
  return tokens;
}

function recordTypeParameter(param: SyntaxNode, names: string[], exprs: ConstraintExpr[]): void {
  // The first identifier in an unnamed default may be void_t, not a parameter.
  const optional = param.type === 'optional_type_parameter_declaration';
  const id = optional ? param.childForFieldName('name') : childOfType(param, 'type_identifier');
  if (id !== null) names.push(id.text);
  const defaultType = optional && param.childForFieldName('default_type');
  if (!defaultType) return;
  const tokens = trailingClauseTokens(defaultType);
  if (tokens.some((token) => names.includes(token)))
    exprs.push({ kind: 'unknown', defaultType: tokens });
}

/** A plain member can see its class template's parameters. Only a function
 * template uses its own parameter list to distinguish overloads. */
function functionTemplateTokens(parameters: SyntaxNode, fn: SyntaxNode | null) {
  const declaration = parameters.parent;
  if (
    !fn ||
    !declaration?.namedChildren.some(
      (child) => child.type === 'declaration' || child.type === 'function_definition',
    )
  )
    return;

  // In an out-of-class definition each templated owner consumes a template
  // header. Fixed<N>::select<M> needs another header beyond Fixed's.
  let outer = declaration.parent;
  for (
    let name = fn.childForFieldName('declarator');
    name?.type === 'qualified_identifier';
    name = name.childForFieldName('name')
  ) {
    if (name.childForFieldName('scope')?.type !== 'template_type') continue;
    if (outer?.type !== 'template_declaration') return;
    outer = outer.parent;
  }
  return trailingClauseTokens(parameters);
}

function templateParameterConstraints(paramList: SyntaxNode, fn: SyntaxNode | null) {
  const templateParams: string[] = [];
  const exprs: ConstraintExpr[] = [];
  let typeParamsOnly = true;
  let hasNonType = false;

  for (let i = 0; i < paramList.namedChildCount; i++) {
    const param = paramList.namedChild(i);
    if (!param || param.isExtra) continue;
    const typeParameter =
      param.type === 'type_parameter_declaration' ||
      param.type === 'optional_type_parameter_declaration';
    if (!typeParameter) typeParamsOnly = false;
    if (typeParameter || param.type === 'variadic_type_parameter_declaration') {
      recordTypeParameter(param, templateParams, exprs);
      continue;
    }
    hasNonType = true;
    // Non-type parameter — F1 / F2 default-value carries the enable_if
    // predicate. Shape: `optional_parameter_declaration` with field
    // `default_value`, whose value is a `template_type` named
    // `enable_if_t` (F1) or a qualified version (F2).
    if (param.type === 'optional_parameter_declaration') {
      const defaultVal = param.childForFieldName('default_value');
      const typeNode = param.childForFieldName('type');
      const candidate = extractEnableIfPredicate(typeNode);
      if (candidate !== undefined) {
        exprs.push(candidate);
      } else if (defaultVal !== null) {
        // Default-value-as-predicate not yet supported. Bail conservatively.
        exprs.push({ kind: 'unknown' });
      }
    }
  }
  // Preserve structural evidence through the worker and graph ID passes,
  // including when no enable_if or requires clause was present.
  const parameterListTokens = hasNonType ? functionTemplateTokens(paramList, fn) : undefined;
  return { templateParams, exprs, typeParamsOnly, parameterListTokens };
}

/**
 * Inspect a non-type template parameter's declared type to see whether
 * it's `enable_if_t<P, T>` (F1) or `std::enable_if_t<P, T>` (F2). When
 * matched, extract the predicate `P` and return it as a `ConstraintExpr`.
 *
 * Returns undefined when the parameter's type is not enable_if (so the
 * caller can decide whether to bail or ignore).
 */
function extractEnableIfPredicate(typeNode: SyntaxNode | null): ConstraintExpr | undefined {
  if (typeNode === null) return undefined;
  // Unwrap a type_descriptor wrapper (when present).
  let t: SyntaxNode | null = typeNode;
  if (t.type === 'type_descriptor') {
    t = t.childForFieldName('type') ?? firstDescendantOfType(t, 'template_type');
  }
  // F2 shape: tree-sitter-cpp models `std::enable_if_t<...>` as
  // `qualified_identifier` whose `name` field is the `template_type`.
  // F1 shape (unqualified `enable_if_t<...>`) is `template_type` directly.
  if (t !== null && t.type === 'qualified_identifier') {
    if (t.childForFieldName('scope')?.text !== 'std') return undefined;
    const inner = t.childForFieldName('name') ?? firstDescendantOfType(t, 'template_type');
    if (inner !== null && inner.type === 'template_type') {
      t = inner;
    }
  }
  if (t === null || t.type !== 'template_type') return undefined;

  const nameNode = t.childForFieldName('name');
  if (nameNode === null) return undefined;
  const tail = stripQualifiedPrefix(nameNode.text);
  if (tail !== 'enable_if_t' && tail !== 'enable_if') return undefined;

  // Predicate is the first template argument of enable_if_t.
  const argList = t.childForFieldName('arguments') ?? childOfType(t, 'template_argument_list');
  if (argList === null) return { kind: 'unknown' };
  for (let i = 0; i < argList.namedChildCount; i++) {
    const arg = argList.namedChild(i);
    if (arg === null) continue;
    if (arg.type !== 'type_descriptor') continue;
    const inner = arg.childForFieldName('type') ?? arg.namedChild(0);
    if (inner === null) continue;
    return parseAtomicOrBoolean(inner);
  }
  return { kind: 'unknown' };
}

/** Parse a requires-clause body. The body is a binary or unary expression
 *  over atomic predicates (variable templates like `is_integral_v<T>`). */
function parseRequiresClause(requiresClause: SyntaxNode): ConstraintExpr | undefined {
  // The constraint field can include anonymous parentheses. Comments are
  // named extras and must not become the predicate at either nesting level.
  const expr =
    requiresClause
      .childrenForFieldName('constraint')
      .find((child) => child.isNamed && !child.isExtra) ??
    requiresClause.namedChildren.find((child) => !child.isExtra && child.type !== 'requires');
  return expr && parseAtomicOrBoolean(expr);
}

/**
 * Recursively parse a constraint sub-expression. Recognizes:
 *   - `template_type` / `template_function` named `<predicate>_v` → atomic
 *   - binary_expression with `&&` / `||` → conjunction / disjunction
 *   - unary_expression with `!` → negation
 *   - parenthesized_expression → unwrap
 *   - anything else → `{kind:'unknown'}` (monotonicity-safe)
 *
 * Requirement sequences retain their syntax for identity. Substitution
 * would be necessary to decide whether each requirement is satisfied.
 */
function parseAtomicOrBoolean(node: SyntaxNode, readsValue = false): ConstraintExpr {
  const parse = (child: SyntaxNode) => parseAtomicOrBoolean(child, readsValue);
  // Unwrap parentheses.
  if (node.type === 'parenthesized_expression') {
    const inner = node.namedChildren.find((child) => !child.isExtra);
    return inner ? parse(inner) : { kind: 'unknown' };
  }
  // Boolean composition.
  if (
    node.type === 'binary_expression' ||
    node.type === 'constraint_conjunction' ||
    node.type === 'constraint_disjunction'
  ) {
    return parseConnective(node, parse);
  }
  if (node.type === 'unary_expression') return parseNegation(node, parse);
  // Atomic predicate — `template_type` is the typical shape for variable
  // templates like `is_integral_v<T>`. Some grammar variants surface it as
  // `template_function` or via a `qualified_identifier` wrapper.
  if (node.type === 'template_type' || node.type === 'template_function') {
    return parseUnqualifiedTrait(node, readsValue);
  }
  if (node.type === 'qualified_identifier') return parseQualifiedTrait(node, readsValue);
  if (node.type === 'requires_expression') return requirementIdentity(node);
  return { kind: 'unknown' };
}

type ParseOperand = (node: SyntaxNode) => ConstraintExpr;

function parseConnective(node: SyntaxNode, parse: ParseOperand): ConstraintExpr {
  // In a conjunction/disjunction the grammar assigns parentheses to
  // the same field as their contents. Only recurse into the expression.
  const operand = (side: string, index: number) =>
    node.childrenForFieldName(side).find((child) => child.isNamed && !child.isExtra) ??
    node.namedChildren.filter((child) => !child.isExtra)[index] ??
    null;
  const left = operand('left', 0);
  const right = operand('right', 1);
  const opText =
    node.childForFieldName('operator')?.text ?? findBinaryOperatorToken(node, left, right);
  if (left === null || right === null) return { kind: 'unknown' };
  if (opText === '&&') return { kind: 'and', children: [parse(left), parse(right)] };
  if (opText === '||') return { kind: 'or', children: [parse(left), parse(right)] };
  return { kind: 'unknown' };
}

function parseNegation(node: SyntaxNode, parse: ParseOperand): ConstraintExpr {
  const opNode = node.childForFieldName('operator') ?? node.namedChild(0);
  const arg = node.childForFieldName('argument') ?? node.namedChild(1) ?? node.namedChild(0);
  if (opNode?.text !== '!' || arg === null || arg === opNode) return { kind: 'unknown' };
  return { kind: 'not', child: parse(arg) };
}

/** `std::is_integral_v<T>` shape (without template_type wrapping). */
function parseQualifiedTrait(node: SyntaxNode, readsValue: boolean): ConstraintExpr {
  const inner = node.childForFieldName('name');
  if (inner?.type !== 'template_type' && inner?.type !== 'template_function')
    return (readsValue && traitValue(node)) || { kind: 'unknown' };
  const scope = node.childForFieldName('scope')?.text;
  const atom = parseAtomicTemplate(inner);
  if (atom.kind !== 'atomic' || (scope === 'std' && atom.name.endsWith('_v'))) return atom;
  return { ...atom, name: `${scope ?? ''}::${atom.name}` };
}

/** The part of a qualified name after std::. Other scopes are kept. */
function withoutStd(node: SyntaxNode | null | undefined) {
  const isStd =
    node?.type === 'qualified_identifier' && node.childForFieldName('scope')?.text === 'std';
  return isStd ? node.childForFieldName('name') : node;
}

/** The name can come from std or from the project. Only the whole workspace
 * shows which. The constraint payload names the graph node, so it has no mark. */
function parseUnqualifiedTrait(node: SyntaxNode, readsValue: boolean): ConstraintExpr {
  const atom = parseAtomicTemplate(node);
  return readsValue && atom.kind === 'atomic' ? { ...atom, isUnqualified: true } : atom;
}

/** is_integral<T>::value has the same meaning as is_integral_v<T>. */
function traitValue(node: SyntaxNode): ConstraintExpr | undefined {
  const member = withoutStd(node);
  const trait = member?.childForFieldName('scope');
  if (trait?.type !== 'template_type' || member?.childForFieldName('name')?.text !== 'value')
    return;
  const atom = parseAtomicTemplate(trait);
  if (atom.kind !== 'atomic') return;
  const isUnqualified = member === node && { isUnqualified: true as const };
  return { ...atom, name: atom.name + '_v', ...isUnqualified };
}

/** The condition of a return type such as enable_if_t<P, R>. */
export type CppReturnGuard = ConstraintExpr & {
  /** The name enable_if_t, if it is written without std::. It can be one of the project. */
  readonly guardName?: string;
};

/** P in a return type such as enable_if_t<P, R>. A false P removes the
 * overload from the call. The constraint payload names the graph node and
 * the return type is not part of that name, so keep the two apart. */
export function cppReturnGuard(
  declaration: SyntaxNode,
  fn: SyntaxNode,
): CppReturnGuard | undefined {
  const trailing = childOfType(fn, 'trailing_return_type');
  const written = trailing
    ? childOfType(trailing, 'type_descriptor')?.childForFieldName('type')
    : declaration.childForFieldName('type');
  const named = written?.type === 'dependent_type' ? written.firstNamedChild : written;
  const type = withoutStd(named);
  // The longer form is typename enable_if<P, R>::type.
  const isMember = type?.childForFieldName('name')?.text === 'type';
  const guard = isMember ? type.childForFieldName('scope') : type;
  if (guard?.type !== 'template_type') return;
  const name = guard.childForFieldName('name')?.text;
  if (name !== (isMember ? 'enable_if' : 'enable_if_t')) return;
  const first = guard.childForFieldName('arguments')?.namedChildren.find((arg) => !arg.isExtra);
  const condition = first?.type === 'type_descriptor' ? first.childForFieldName('type') : first;
  const expr = condition && parseAtomicOrBoolean(condition, true);
  if (!expr || expr.kind === 'unknown') return;
  return type === named ? { ...expr, guardName: name } : expr;
}

/** Cached facts can come from a damaged file. */
export function isConstraintExpr(value: unknown): value is ConstraintExpr {
  if (value === null || typeof value !== 'object') return false;
  const expr = value as Partial<Record<'kind' | 'name' | 'args' | 'child' | 'children', unknown>>;
  switch (expr.kind) {
    case 'unknown':
      return true;
    case 'atomic':
      return (
        typeof expr.name === 'string' &&
        Array.isArray(expr.args) &&
        expr.args.every((arg) => typeof arg === 'string')
      );
    case 'not':
      return isConstraintExpr(expr.child);
    case 'and':
    case 'or':
      return Array.isArray(expr.children) && expr.children.every(isConstraintExpr);
    default:
      return false;
  }
}

/** Preserve order, parameter declarations, noexcept and return constraints.
 * The grammar emits the semicolon of a type requirement as a separate node. */
function requirementIdentity(node: SyntaxNode): ConstraintExpr {
  const parameters = node.childForFieldName('parameters');
  const sequence = node.childForFieldName('requirements');
  const requirements = (sequence?.namedChildren ?? [])
    .filter((item) => !item.isExtra && item.text !== ';')
    .map((item) => ({
      kind: childOfType(item, 'requires_clause') ? 'nested_requirement' : item.type,
      tokens: trailingClauseTokens(item),
    }));
  return {
    kind: 'unknown',
    parameters: parameters ? trailingClauseTokens(parameters) : [],
    requirements,
  };
}

function parseAtomicTemplate(t: SyntaxNode): ConstraintExpr {
  const nameNode = t.childForFieldName('name');
  if (nameNode === null) return { kind: 'unknown' };
  const name = stripQualifiedPrefix(nameNode.text);
  const argList = t.childForFieldName('arguments') ?? childOfType(t, 'template_argument_list');
  const args: string[] = [];
  if (argList !== null) {
    for (let i = 0; i < argList.namedChildCount; i++) {
      const arg = argList.namedChild(i);
      if (!arg || arg.isExtra) continue;
      // Only a bare T may look up the deduction for T. Keep declarators,
      // qualifiers and nested arguments in the key for every other form.
      const separator = arg.childForFieldName('type')?.type === 'decltype' ? '' : ' ';
      args.push(trailingClauseTokens(arg).join(separator));
    }
  }
  const condition =
    args.length === 1 ? localConceptCondition(t, name, trailingClauseTokens) : undefined;
  return { kind: 'atomic', name, args, ...(condition && { condition }) };
}

const DEDUCTION_PARAMETER_TYPES = new Set([
  'parameter_declaration',
  'optional_parameter_declaration',
  'variadic_parameter_declaration',
]);

/**
 * Scan the function's parameter list to record unique one-level deduction
 * paths (`[temp.deduct.call]`, issue #1896):
 *   - bare `T` (by value) -> `paramArgIndex[T] = argIdx`
 *   - `T*` / `const T*`   -> `pointer` unwrap
 *   - `T&` / `const T&`   -> `lvalue-ref` unwrap (forwarding `T&&` stays unknown)
 *   - `C<..., T, ...>`    -> one-level `template-arg` unwrap when `T` is a
 *                            direct undecorated template argument
 *
 * Any template parameter appearing in multiple parameter positions (or
 * multiple times within a single parameter, e.g. `pair<T, T>`) is omitted so
 * evaluation conservatively yields `'unknown'`.
 */
function buildParamDeductions(
  templateParams: readonly string[],
  funcDeclarator: SyntaxNode | null,
): {
  paramArgIndex: { [paramName: string]: number };
  paramUnwraps: { [paramName: string]: CppTemplateParamUnwrap };
} {
  // Template names must survive JSON capture even when they name an Object property.
  const paramArgIndex: Record<string, number> = Object.create(null);
  const paramUnwraps: Record<string, CppTemplateParamUnwrap> = Object.create(null);
  const paramList = funcDeclarator?.childForFieldName('parameters');
  if (!paramList || templateParams.length === 0) return { paramArgIndex, paramUnwraps };

  const templateSet = new Set(templateParams);
  const occurrences = new Map<string, number>();
  const candidates = new Map<string, { argIdx: number; unwrap?: CppTemplateParamUnwrap }>();

  let argIdx = 0;
  let afterPack = false;
  for (let i = 0; i < paramList.childCount; i++) {
    const p = paramList.child(i);
    if (!p || !DEDUCTION_PARAMETER_TYPES.has(p.type)) continue;
    const index = argIdx;
    argIdx++;
    // A pack consumes a variable number of arguments. Keep counting
    // occurrences after it, but only use positions before the pack.
    afterPack ||= p.type === 'variadic_parameter_declaration';
    const typeNode = p.childForFieldName('type');
    if (typeNode === null) continue;
    countTemplateParamOccurrences(typeNode, templateSet, occurrences);
    if (!afterPack) {
      extractOneLevelDeductionsFromParameter(p, typeNode, index, templateSet, candidates);
    }
  }

  for (const tname of templateParams) {
    if (occurrences.get(tname) !== 1) continue;
    const cand = candidates.get(tname);
    if (cand === undefined) continue;
    paramArgIndex[tname] = cand.argIdx;
    if (cand.unwrap !== undefined) paramUnwraps[tname] = cand.unwrap;
  }

  return { paramArgIndex, paramUnwraps };
}

function countTemplateParamOccurrences(
  node: SyntaxNode,
  templateSet: ReadonlySet<string>,
  counts: Map<string, number>,
): void {
  if (
    (node.type === 'type_identifier' || node.type === 'identifier') &&
    templateSet.has(node.text)
  ) {
    // A qualified name can contain a parameter in its scope or template
    // arguments, but its last identifier names a member of that scope.
    if (
      node.parent?.type === 'qualified_identifier' &&
      node.parent.childForFieldName('name')?.id === node.id
    )
      return;
    counts.set(node.text, (counts.get(node.text) ?? 0) + 1);
    return;
  }
  for (let i = 0; i < node.childCount; i++) {
    const c = node.child(i);
    if (c !== null) countTemplateParamOccurrences(c, templateSet, counts);
  }
}

function deducibleCoreType(
  typeNode: SyntaxNode,
  templateSet: ReadonlySet<string>,
): SyntaxNode | null {
  // Unwrap namespace-qualified type (`std::vector<T>`) only when the qualifier
  // scope itself contains no template parameter; `typename T::value_type` and
  // `Box<T>::iterator` are ISO `[temp.deduct.type]/5` non-deduced contexts.
  let coreType = typeNode;
  while (coreType.type === 'qualified_identifier') {
    const scope = coreType.childForFieldName('scope');
    if (scope !== null && subtreeContainsTemplateParam(scope, templateSet)) return null;
    const name = coreType.childForFieldName('name');
    if (name === null) return null;
    coreType = name;
  }
  if (typeNode.type === 'qualified_identifier' && coreType.type === 'type_identifier') return null;
  return coreType;
}

function bareTemplateArgument(
  node: SyntaxNode,
  templateSet: ReadonlySet<string>,
): string | undefined {
  if (
    node.type !== 'type_descriptor' ||
    childOfType(node, 'type_qualifier') !== null ||
    node.childForFieldName('declarator') !== null
  )
    return undefined;
  const type = node.childForFieldName('type');
  if (type?.type !== 'type_identifier' || !templateSet.has(type.text)) return undefined;
  return type.text;
}

function extractOneLevelDeductionsFromParameter(
  paramNode: SyntaxNode,
  typeNode: SyntaxNode,
  argIdx: number,
  templateSet: ReadonlySet<string>,
  out: Map<string, { argIdx: number; unwrap?: CppTemplateParamUnwrap }>,
): void {
  const declShape = inspectParameterDeclarator(paramNode);
  if (declShape === null) return;

  const coreType = deducibleCoreType(typeNode, templateSet);
  if (coreType === null) return;

  if (coreType.type === 'type_identifier' && templateSet.has(coreType.text)) {
    const tname = coreType.text;
    if (declShape.pointerDepth > 0) {
      out.set(tname, {
        argIdx,
        unwrap: {
          kind: 'pointer',
          depth: declShape.pointerDepth,
          ...(declShape.qualifiers.length && { qualifiers: declShape.qualifiers }),
        },
      });
      return;
    }
    if (declShape.refKind === 'none') {
      out.set(tname, { argIdx });
      return;
    }
    // Forwarding reference (`T&&` without cv-qualifier) deduces `U&` on lvalues
    // and `U` on rvalues; leave unknown without expression value-category facts.
    if (declShape.refKind === 'rvalue-ref' && declShape.qualifiers.length === 0) {
      return;
    }
    out.set(tname, {
      argIdx,
      unwrap: {
        kind: 'lvalue-ref',
        ...(declShape.qualifiers.length && { qualifiers: declShape.qualifiers }),
      },
    });
    return;
  }

  if (coreType.type !== 'template_type') return;
  recordContainerDeductions(typeNode, coreType, declShape.pointerDepth, argIdx, templateSet, out);
}

function recordContainerDeductions(
  typeNode: SyntaxNode,
  coreType: SyntaxNode,
  pointerDepth: number,
  argIdx: number,
  templateSet: ReadonlySet<string>,
  out: Map<string, { argIdx: number; unwrap?: CppTemplateParamUnwrap }>,
): void {
  const nameNode = coreType.childForFieldName('name');
  const argList =
    coreType.childForFieldName('arguments') ?? childOfType(coreType, 'template_argument_list');
  if (nameNode === null || argList === null) return;
  // A matching tail alone cannot prove that two templates are the same type.
  const containerBase = typeNode.text
    .slice(0, argList.startIndex - typeNode.startIndex)
    .replaceAll(/\s+/g, '');
  if (containerBase === '') return;

  let slotIdx = 0;
  for (let i = 0; i < argList.namedChildCount; i++) {
    const argDesc = argList.namedChild(i);
    if (argDesc === null || argDesc.isExtra) continue;
    const name = bareTemplateArgument(argDesc, templateSet);
    if (name !== undefined) {
      out.set(name, {
        argIdx,
        unwrap: { kind: 'template-arg', containerBase, argIndex: slotIdx, pointerDepth },
      });
    }
    slotIdx++;
  }
}

function inspectParameterDeclarator(paramNode: SyntaxNode): {
  pointerDepth: number;
  refKind: 'none' | 'lvalue-ref' | 'rvalue-ref';
  qualifiers: readonly ('const' | 'volatile')[];
} | null {
  const qualifiers = paramNode.children
    .filter((child) => child.type === 'type_qualifier')
    .map((child) => child.text.trim())
    .filter((word) => word === 'const' || word === 'volatile');

  let pointerDepth = 0;
  let refKind: 'none' | 'lvalue-ref' | 'rvalue-ref' = 'none';
  let cur: SyntaxNode | null = paramNode.childForFieldName('declarator');
  // Each step descends one declarator. A partial count would leave extra
  // pointer levels on the deduced template argument.
  while (cur !== null) {
    if (cur.type === 'function_declarator' || cur.type === 'array_declarator') return null;
    if (cur.type === 'pointer_declarator' || cur.type === 'abstract_pointer_declarator') {
      pointerDepth++;
      cur = cur.childForFieldName('declarator') ?? cur.namedChild(cur.namedChildCount - 1);
      continue;
    }
    if (cur.type === 'reference_declarator' || cur.type === 'abstract_reference_declarator') {
      refKind = cur.text.trim().startsWith('&&') ? 'rvalue-ref' : 'lvalue-ref';
      cur = cur.childForFieldName('declarator') ?? cur.namedChild(0);
      continue;
    }
    break;
  }
  return { pointerDepth, refKind, qualifiers };
}

function subtreeContainsTemplateParam(node: SyntaxNode, templateSet: ReadonlySet<string>): boolean {
  if (
    (node.type === 'type_identifier' || node.type === 'identifier') &&
    templateSet.has(node.text)
  ) {
    return true;
  }
  for (let i = 0; i < node.childCount; i++) {
    const c = node.child(i);
    if (c !== null && subtreeContainsTemplateParam(c, templateSet)) return true;
  }
  return false;
}

function stripQualifiedPrefix(text: string): string {
  const idx = text.lastIndexOf('::');
  return idx >= 0 ? text.slice(idx + 2) : text;
}

function findBinaryOperatorToken(
  node: SyntaxNode,
  left: SyntaxNode | null,
  right: SyntaxNode | null,
): string | null {
  for (let i = 0; i < node.childCount; i++) {
    const c = node.child(i);
    if (c === null || c === left || c === right) continue;
    const t = c.text.trim();
    if (t === '&&' || t === '||') return t;
  }
  return null;
}

function childOfType(node: SyntaxNode, type: string): SyntaxNode | null {
  for (let i = 0; i < node.childCount; i++) {
    const c = node.child(i);
    if (c !== null && c.type === type) return c;
  }
  return null;
}

function firstDescendantOfType(node: SyntaxNode, type: string): SyntaxNode | null {
  if (node.type === type) return node;
  for (let i = 0; i < node.childCount; i++) {
    const c = node.child(i);
    if (c === null) continue;
    const hit = firstDescendantOfType(c, type);
    if (hit !== null) return hit;
  }
  return null;
}
