import type { CaptureMatch } from 'gitnexus-shared';
import { syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';

const COMPOSITE_LITERAL_TYPE_NODE_TYPES = new Set([
  'type_identifier',
  'qualified_type',
  'generic_type',
]);

export function synthesizeGoTypeBindings(rootNode: SyntaxNode): CaptureMatch[] {
  const out: CaptureMatch[] = [];

  for (const node of rootNode.descendantsOfType('var_spec')) {
    const name = node.childForFieldName('name');
    const value = node.childForFieldName('value');
    if (name?.type !== 'identifier' || value === null) continue;

    const rhsExpr = value.namedChildren[0];
    if (rhsExpr === undefined) continue;
    const typeNode = extractCompositeLiteralTypeNode(rhsExpr);
    if (typeNode === null) continue;

    out.push({
      '@type-binding.constructor': syntheticCapture('@type-binding.constructor', node, node.text),
      '@type-binding.name': syntheticCapture('@type-binding.name', name, name.text),
      '@type-binding.type': syntheticCapture(
        '@type-binding.type',
        typeNode,
        extractSimpleTypeNameText(typeNode),
      ),
    });
  }

  for (const node of rootNode.descendantsOfType('short_var_declaration')) {
    const right = node.childForFieldName('right');
    if (right === null) continue;
    const lhs = node.childForFieldName('left');
    if (lhs === null) continue;

    // Multi-assignment: pair LHS identifiers positionally with RHS
    // expressions. The tree-sitter query produces all LHS/RHS
    // combinations; emit only the positions whose RHS carries an
    // inferable type.
    const lhsIds = lhs.namedChildren.filter((c) => c.type === 'identifier');
    const rhsExprs = right.namedChildren;
    if (lhsIds.length >= 2 && rhsExprs.length >= 2) {
      for (let i = 0; i < Math.min(lhsIds.length, rhsExprs.length); i++) {
        const lhsId = lhsIds[i]!;
        const rhsExpr = rhsExprs[i]!;
        const typeNode = extractTypeNode(rhsExpr);
        if (typeNode === null) continue;
        // A `make(...)` keeps its written collection, as the single form does.
        const typeName = makeCollectionNode(rhsExpr)?.text ?? extractSimpleTypeNameText(typeNode);
        out.push({
          '@type-binding.multi-assign': syntheticCapture(
            '@type-binding.multi-assign',
            node,
            lhsId.text,
          ),
          '@type-binding.name': syntheticCapture('@type-binding.name', lhsId, lhsId.text),
          '@type-binding.type': syntheticCapture(
            '@type-binding.type',
            typeNode ?? rhsExpr,
            typeName,
          ),
        });
      }
      continue; // synthesized matches replace tree-sitter combinations
    }

    // Walk the expression_list for call_expression function == "new" or "make"
    for (let i = 0; i < right.namedChildCount; i++) {
      const expr = right.namedChild(i);
      if (expr?.type === 'call_expression') {
        const fn = expr.childForFieldName('function');
        const args = expr.childForFieldName('arguments');
        if (fn?.type === 'identifier' && fn.text === 'new' && args !== null) {
          const typeArg = args.namedChildren.find((c) =>
            ['type_identifier', 'qualified_type'].includes(c.type),
          );
          if (typeArg !== undefined) {
            const typeName = extractSimpleTypeNameText(typeArg);
            const nameNodes = lhs.namedChildren.filter((c) => c.type === 'identifier');
            if (nameNodes.length > 0) {
              out.push({
                '@type-binding.new': syntheticCapture('@type-binding.new', node, 'new'),
                '@type-binding.name': syntheticCapture(
                  '@type-binding.name',
                  nameNodes[0],
                  nameNodes[0].text,
                ),
                '@type-binding.type': syntheticCapture('@type-binding.type', typeArg, typeName),
              });
            }
          }
        }
        if (fn?.type === 'identifier' && fn.text === 'make' && args !== null) {
          const sliceOrMap = args.namedChildren.find((c) =>
            // V1: channel_type not handled — make(chan T) produces no typeBinding.
            ['slice_type', 'map_type'].includes(c.type),
          );
          if (sliceOrMap !== undefined) {
            let typeName = '';
            if (sliceOrMap.type === 'slice_type') {
              const elem = sliceOrMap.namedChildren.find((c) =>
                ['type_identifier', 'qualified_type'].includes(c.type),
              );
              if (elem !== undefined) typeName = extractSimpleTypeNameText(elem);
            } else if (sliceOrMap.type === 'map_type') {
              const typeChildren = sliceOrMap.namedChildren.filter((c) =>
                ['type_identifier', 'qualified_type'].includes(c.type),
              );
              const valueType = typeChildren[1] ?? typeChildren[0];
              if (valueType !== undefined) typeName = extractSimpleTypeNameText(valueType);
            }
            if (typeName !== '') {
              const nameNodes = lhs.namedChildren.filter((c) => c.type === 'identifier');
              if (nameNodes.length > 0) {
                out.push({
                  '@type-binding.make': syntheticCapture('@type-binding.make', node, 'make'),
                  '@type-binding.name': syntheticCapture(
                    '@type-binding.name',
                    nameNodes[0],
                    nameNodes[0].text,
                  ),
                  // The written `map[K]V` / `[]T`: normalization reduces it to
                  // the element, and the spelling keeps the collection kind a
                  // range clause reads to pick key, index or element (#4483).
                  '@type-binding.type': syntheticCapture(
                    '@type-binding.type',
                    sliceOrMap,
                    sliceOrMap.text,
                  ),
                });
              }
            }
          }
        }
      }
    }
  }

  synthesizeTypeSwitchCaseBindings(rootNode, out);
  synthesizeVariadicParameterBindings(rootNode, out);

  // Synthesize typeBindings for for-range loop variables and index
  // expressions (sl[0], m["key"]) so member calls on them resolve.
  synthesizeElementAccessBindings(rootNode, out);

  return out;
}

/** One clause of a type switch that declares `name`, and the type it lists, if exactly one. */
interface GoTypeSwitchClause {
  readonly clause: SyntaxNode;
  readonly name: SyntaxNode;
  /** The switch's guard expression: `x` in `switch l := x.(type)`. */
  readonly guard: SyntaxNode | null;
  /** The clause's one listed type; `undefined` for several, `nil` or `default`. */
  readonly type: SyntaxNode | undefined;
}

function goTypeSwitchClauses(rootNode: SyntaxNode): GoTypeSwitchClause[] {
  const out: GoTypeSwitchClause[] = [];
  for (const node of rootNode.descendantsOfType('type_switch_statement')) {
    const alias = node.childForFieldName('alias')?.namedChildren ?? [];
    const name = alias.length === 1 ? alias[0] : undefined;
    if (name?.type !== 'identifier' || name.text === '_') continue;
    const guard = node.childForFieldName('value');
    for (const clause of node.namedChildren) {
      if (clause.type !== 'type_case' && clause.type !== 'default_case') continue;
      const types = clause.type === 'type_case' ? clause.childrenForFieldName('type') : [];
      const type = types.length === 1 && types[0]!.text !== 'nil' ? types[0] : undefined;
      out.push({ clause, name, guard, type });
    }
  }
  return out;
}

/** The clause lists no single type and its guard is not the declared name itself. */
function takesGuardType({ name, guard, type }: GoTypeSwitchClause): boolean {
  return type === undefined && !(guard?.type === 'identifier' && guard.text === name.text);
}

/**
 * The names each type-switch clause declares with the guard's type, keyed by
 * the clause node's id, for `@scope.lexical-names` on the clause's scope: the
 * clause's `l` hides an outer `l` even when the guard's type is unknown
 * (`switch l := h.Get().(type)`). See `synthesizeTypeSwitchCaseBindings`.
 */
export function goTypeSwitchClauseNames(rootNode: SyntaxNode): ReadonlyMap<number, string[]> {
  const names = new Map<number, string[]>();
  for (const entry of goTypeSwitchClauses(rootNode)) {
    if (takesGuardType(entry)) names.set(entry.clause.id, [entry.name.text]);
  }
  return names;
}

/**
 * `switch l := x.(type) { case T: ... }` declares `l` anew in every clause:
 * with the clause's type when it lists exactly one, else with the type of
 * `x` (Go spec, Type switches). Type the single-type clauses on the clause's
 * own scope (#4483), so `l` there is `T` rather than whatever an outer `l` is;
 * the guard `x.(type)` sits outside every clause and still reads the outer
 * name. A clause listing several types, `nil` or `default` aliases `l` to the
 * guard `x`, read from the clause as the guard reads it, so an outer `l` of
 * another type does not reach it; a guard that is no plain name leaves `l`
 * untyped there (`goTypeSwitchClauseNames`). In the common
 * `switch l := l.(type)` form such a clause gets nothing: the outer `l` it
 * reads is `x`.
 *
 * Anchored inside the clause's scope, on the case's first type or the
 * `default` keyword; the clause node itself would hoist the fact to the switch.
 */
function synthesizeTypeSwitchCaseBindings(rootNode: SyntaxNode, out: CaptureMatch[]): void {
  for (const entry of goTypeSwitchClauses(rootNode)) {
    const { clause, name, guard, type } = entry;
    if (type !== undefined) {
      out.push({
        '@type-binding.assertion': syntheticCapture('@type-binding.assertion', type, type.text),
        '@type-binding.name': syntheticCapture('@type-binding.name', name, name.text),
        '@type-binding.type': syntheticCapture('@type-binding.type', type, type.text),
      });
      continue;
    }
    if (!takesGuardType(entry) || guard?.type !== 'identifier') continue;
    const anchor =
      clause.type === 'type_case' ? clause.childrenForFieldName('type')[0] : clause.child(0);
    if (anchor === undefined || anchor === null) continue;
    out.push({
      '@type-binding.alias': syntheticCapture('@type-binding.alias', anchor, guard.text),
      '@type-binding.name': syntheticCapture('@type-binding.name', name, name.text),
      '@type-binding.type': syntheticCapture('@type-binding.type', anchor, guard.text),
    });
  }
}

/**
 * `func f(xs ...T)` (or a literal `func(xs ...T)`) declares `xs` with type
 * `[]T` (Go spec, Function types).
 * The query's parameter patterns match only a `parameter_declaration`, which
 * left a variadic parameter with no fact on the function's scope: a range
 * over it read a package variable of its name, and a short declaration that
 * reuses it (`xs, n := f(), 1`), whose claim sends the name to the function's
 * scope, found nothing there (#4483). Typed here as the patterns type the
 * others, anchored on the function.
 */
function synthesizeVariadicParameterBindings(rootNode: SyntaxNode, out: CaptureMatch[]): void {
  for (const fn of rootNode.descendantsOfType([
    'function_declaration',
    'method_declaration',
    'func_literal',
  ])) {
    for (const parameter of fn.childForFieldName('parameters')?.namedChildren ?? []) {
      if (parameter.type !== 'variadic_parameter_declaration') continue;
      const name = parameter.childForFieldName('name');
      const typeNode = parameter.childForFieldName('type');
      if (name?.type !== 'identifier' || name.text === '_' || typeNode === null) continue;
      out.push({
        '@type-binding.parameter': syntheticCapture('@type-binding.parameter', fn, name.text),
        '@type-binding.name': syntheticCapture('@type-binding.name', name, name.text),
        '@type-binding.type': syntheticCapture(
          '@type-binding.type',
          typeNode,
          `[]${typeNode.text}`,
        ),
      });
    }
  }
}

function synthesizeElementAccessBindings(rootNode: SyntaxNode, out: CaptureMatch[]): void {
  // Build a map of variable → element type from make/new/range.
  const varElementType = new Map<string, string>();

  for (const node of rootNode.descendantsOfType('short_var_declaration')) {
    const right = node.childForFieldName('right');
    const lhs = node.childForFieldName('left');
    if (right === null || lhs === null) continue;
    const lhsIds = lhs.namedChildren.filter((c) => c.type === 'identifier');
    if (lhsIds.length === 0) continue;

    for (const expr of right.namedChildren) {
      let typeName: string | undefined;
      if (expr.type === 'call_expression') {
        const fn = expr.childForFieldName('function');
        if (fn?.type === 'identifier' && (fn.text === 'make' || fn.text === 'new')) {
          const args = expr.childForFieldName('arguments');
          const typeNode = args?.namedChildren.find((c) =>
            ['type_identifier', 'qualified_type', 'slice_type', 'map_type'].includes(c.type),
          );
          if (typeNode) {
            if (typeNode.type === 'slice_type') {
              const elem = typeNode.namedChildren.find((c) =>
                ['type_identifier', 'qualified_type'].includes(c.type),
              );
              if (elem) typeName = extractSimpleTypeNameText(elem);
            } else if (typeNode.type === 'map_type') {
              const tc = typeNode.namedChildren.filter((c) =>
                ['type_identifier', 'qualified_type'].includes(c.type),
              );
              typeName = tc[1]
                ? extractSimpleTypeNameText(tc[1])
                : tc[0]
                  ? extractSimpleTypeNameText(tc[0])
                  : undefined;
            } else {
              typeName = extractSimpleTypeNameText(typeNode);
            }
          }
        }
      }
      if (typeName !== undefined && lhsIds.length > 0) {
        varElementType.set(lhsIds[0]!.text, typeName);
      }
    }
  }

  // Handle for-range: for _, user = range GetUsers() / range slice / range map
  for (const rangeClause of rootNode.descendantsOfType('range_clause')) {
    // `for k, v := range xs` declares its variables for the loop body only.
    // `populateGoRangeBindings` types them there; a fact from here would land
    // on the loop's own scope, which also covers the range expression,
    // evaluated before the variables exist (#4483).
    if (rangeClause.children.some((c) => c.type === ':=')) continue;
    const right = rangeClause.childForFieldName('right');
    if (right === null || right.namedChildren.length === 0) continue;
    const left = rangeClause.childForFieldName('left');
    if (left === null) continue;

    // The right side IS the range expression (call_expression, identifier, etc.)
    const rangeExpr = right;

    let elemType: string | undefined;
    // Call expression: range GetUsers()
    if (rangeExpr.type === 'call_expression') {
      const fn = rangeExpr.childForFieldName('function');
      if (fn !== null) {
        elemType = fn.text;
      }
    }
    // Identifier: range userMap / range users
    if (rangeExpr.type === 'identifier' || rangeExpr.type === 'selector_expression') {
      const existing = varElementType.get(rangeExpr.text);
      if (existing !== undefined) elemType = existing;
    }

    if (elemType === undefined) continue;

    // Capture the loop variable (skip blank_identifier like _)
    for (const child of left.namedChildren) {
      if (child.type === 'identifier') {
        // Create a typeBinding: loopVar → elemType
        out.push({
          '@type-binding.range': syntheticCapture('@type-binding.range', rangeClause, child.text),
          '@type-binding.name': syntheticCapture('@type-binding.name', child, child.text),
          '@type-binding.type': syntheticCapture('@type-binding.type', rangeExpr, elemType),
        });
      }
    }
  }

  // Handle index expressions: sl[0], m["key"]
  for (const node of rootNode.descendantsOfType('call_expression')) {
    const fn = node.childForFieldName('function');
    if (fn?.type !== 'selector_expression') continue;
    const operand = fn.childForFieldName('operand');
    if (operand === null) continue;

    if (operand.type === 'index_expression') {
      const base = operand.childForFieldName('operand');
      if (base?.type === 'identifier' && varElementType.has(base.text)) {
        const elemType = varElementType.get(base.text)!;
        out.push({
          '@type-binding.index': syntheticCapture('@type-binding.index', node, operand.text),
          '@type-binding.name': syntheticCapture('@type-binding.name', operand, operand.text),
          '@type-binding.type': syntheticCapture('@type-binding.type', operand, elemType),
        });
      }
    }
  }
}

export function extractSimpleTypeNameText(node: SyntaxNode): string {
  if (node.type === 'qualified_type') {
    const parts = node.text.split('.');
    return parts[parts.length - 1] ?? node.text;
  }
  if (node.type === 'generic_type') {
    const base = node.childForFieldName('type');
    return base === null ? node.text : extractSimpleTypeNameText(base);
  }
  return node.text;
}

/** The `[]T` or `map[K]V` node of a `make(...)` call, if `expr` is one. */
function makeCollectionNode(expr: SyntaxNode): SyntaxNode | undefined {
  if (expr.type !== 'call_expression') return undefined;
  const fn = expr.childForFieldName('function');
  if (fn?.type !== 'identifier' || fn.text !== 'make') return undefined;
  return expr
    .childForFieldName('arguments')
    ?.namedChildren.find((c) => c.type === 'slice_type' || c.type === 'map_type');
}

/** Extract the type/signature node from a RHS expression. */
function extractCompositeLiteralTypeNode(expr: SyntaxNode): SyntaxNode | null {
  if (expr.type === 'composite_literal') {
    return (
      expr.childForFieldName('type') ??
      expr.namedChildren.find((c) => COMPOSITE_LITERAL_TYPE_NODE_TYPES.has(c.type)) ??
      null
    );
  }
  if (expr.type === 'unary_expression') {
    const operand = expr.childForFieldName('operand');
    return operand === null ? null : extractCompositeLiteralTypeNode(operand);
  }
  return null;
}

function extractTypeNode(expr: SyntaxNode): SyntaxNode | null {
  if (expr.type === 'composite_literal') {
    return (
      expr.childForFieldName('type') ??
      expr.namedChildren.find((c) => COMPOSITE_LITERAL_TYPE_NODE_TYPES.has(c.type)) ??
      null
    );
  }
  if (expr.type === 'unary_expression') {
    const operand = expr.childForFieldName('operand');
    return operand === null ? null : extractTypeNode(operand);
  }
  if (expr.type === 'call_expression') {
    const fn = expr.childForFieldName('function');
    if (fn?.type === 'identifier' && fn.text === 'new') {
      const args = expr.childForFieldName('arguments');
      return (
        args?.namedChildren.find((c) =>
          ['type_identifier', 'qualified_type', 'pointer_type'].includes(c.type),
        ) ?? null
      );
    }
    if (fn?.type === 'identifier' && fn.text === 'make') {
      const args = expr.childForFieldName('arguments');
      const container = args?.namedChildren.find((c) =>
        ['slice_type', 'map_type'].includes(c.type),
      );
      if (container?.type === 'slice_type') {
        return (
          container.namedChildren.find((c) =>
            ['type_identifier', 'qualified_type'].includes(c.type),
          ) ?? null
        );
      }
      if (container?.type === 'map_type') {
        const typeChildren = container.namedChildren.filter((c) =>
          ['type_identifier', 'qualified_type'].includes(c.type),
        );
        return typeChildren[1] ?? typeChildren[0] ?? null;
      }
    }
    if (fn?.type === 'identifier') return fn;
    if (fn?.type === 'selector_expression') {
      return fn.childForFieldName('field') ?? fn;
    }
  }
  if (expr.type === 'type_assertion_expression') {
    return expr.childForFieldName('type');
  }
  return null;
}
