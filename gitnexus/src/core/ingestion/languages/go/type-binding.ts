import { makeScopeId, type CaptureMatch } from 'gitnexus-shared';
import { nodeToCapture, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';

const COMPOSITE_LITERAL_TYPE_NODE_TYPES = new Set([
  'type_identifier',
  'qualified_type',
  'generic_type',
]);

export interface GoVarInitializers {
  readonly names: readonly SyntaxNode[];
  readonly values: readonly SyntaxNode[];
}

export function goVarInitializers(spec: SyntaxNode): GoVarInitializers {
  return {
    names: spec.childrenForFieldName('name'),
    values:
      spec.childForFieldName('value')?.namedChildren.filter((child) => child.type !== 'comment') ??
      [],
  };
}

export function goMultiResultCall(
  spec: SyntaxNode,
  { names, values }: GoVarInitializers,
): SyntaxNode | undefined {
  if (names.length < 2 || values.length !== 1 || spec.childForFieldName('type') !== null)
    return undefined;
  const value = values[0];
  return value?.type === 'call_expression' ? value : undefined;
}

interface GoVarInference {
  readonly tag: string;
  readonly type: SyntaxNode;
  readonly spelling?: string;
}

function goVarInference(value: SyntaxNode, explicitlyTyped: boolean): GoVarInference | undefined {
  const constructor = extractCompositeLiteralTypeNode(value);
  if (constructor !== null) {
    return {
      tag: '@type-binding.constructor',
      type: constructor,
      spelling: extractSimpleTypeNameText(constructor),
    };
  }
  if (explicitlyTyped) return undefined;
  if (value.type === 'identifier') return { tag: '@type-binding.alias', type: value };
  if (value.type === 'type_assertion_expression') {
    const type = value.childForFieldName('type');
    return type === null ? undefined : { tag: '@type-binding.assertion', type };
  }
  if (value.type !== 'call_expression') return undefined;
  const fn = value.childForFieldName('function');
  const name = fn?.type === 'selector_expression' ? fn.childForFieldName('field') : fn;
  if (name?.type !== 'identifier' && name?.type !== 'field_identifier') return undefined;
  return { tag: '@type-binding.call-return', type: name };
}

/** Each Go VarSpec initializes names from expressions, or from the distinct
 * result slots of one call. The spec ends where its names enter block scope. */
function appendGoVarBindings(spec: SyntaxNode, out: CaptureMatch[]): void {
  const initializers = goVarInitializers(spec);
  const { names, values } = initializers;
  const call = goMultiResultCall(spec, initializers);
  if (call !== undefined) {
    const capturedCall = nodeToCapture('@call-result-assignment.call', call);
    for (const [index, name] of names.entries()) {
      if (name.text === '_') continue;
      out.push({
        '@call-result-assignment.call': capturedCall,
        '@call-result-assignment.lhs': nodeToCapture('@call-result-assignment.lhs', name),
        '@call-result-assignment.element': syntheticCapture(
          '@call-result-assignment.element',
          name,
          `result:${index}:${names.length}`,
        ),
      });
    }
    return;
  }
  if (names.length !== values.length) return;
  const explicitlyTyped = spec.childForFieldName('type') !== null;
  for (const [index, name] of names.entries()) {
    const value = values[index];
    if (value === undefined || name.text === '_') continue;
    const fact = goVarInference(value, explicitlyTyped);
    if (fact === undefined) continue;
    out.push({
      [fact.tag]:
        names.length === 1
          ? nodeToCapture(fact.tag, spec)
          : syntheticCapture(fact.tag, spec, name.text),
      '@type-binding.name': nodeToCapture('@type-binding.name', name),
      '@type-binding.type': syntheticCapture(
        '@type-binding.type',
        fact.type,
        fact.spelling ?? fact.type.text,
      ),
    });
  }
}

const GO_SIMPLE_TYPE_NODES = new Set(['type_identifier', 'qualified_type']);

function appendShortVarInitializers(node: SyntaxNode, out: CaptureMatch[]): void {
  const names =
    node.childForFieldName('left')?.namedChildren.filter((child) => child.type === 'identifier') ??
    [];
  const values = node.childForFieldName('right')?.namedChildren ?? [];
  const first = names[0];
  if (first === undefined) return;
  if (names.length < 2 || values.length < 2) {
    for (const value of values) appendFactoryBinding(node, first, value, out);
    return;
  }
  // The raw patterns otherwise produce all LHS/RHS combinations.
  for (const [index, name] of names.entries()) {
    const value = values[index];
    if (value === undefined) break;
    const type = extractTypeNode(value);
    if (type === null) continue;
    const spelling = makeCollectionNode(value)?.text ?? extractSimpleTypeNameText(type);
    out.push({
      '@type-binding.multi-assign': syntheticCapture('@type-binding.multi-assign', node, name.text),
      '@type-binding.name': nodeToCapture('@type-binding.name', name),
      '@type-binding.type': syntheticCapture('@type-binding.type', type, spelling),
    });
  }
}

function appendFactoryBinding(
  spec: SyntaxNode,
  name: SyntaxNode,
  value: SyntaxNode,
  out: CaptureMatch[],
): void {
  if (value.type !== 'call_expression') return;
  const fn = value.childForFieldName('function');
  if (fn?.type !== 'identifier') return;
  if (fn.text === 'new') {
    const type = value
      .childForFieldName('arguments')
      ?.namedChildren.find((node) => GO_SIMPLE_TYPE_NODES.has(node.type));
    if (type === undefined) return;
    out.push({
      '@type-binding.new': syntheticCapture('@type-binding.new', spec, 'new'),
      '@type-binding.name': nodeToCapture('@type-binding.name', name),
      '@type-binding.type': syntheticCapture(
        '@type-binding.type',
        type,
        extractSimpleTypeNameText(type),
      ),
    });
  } else if (fn.text === 'make') {
    const type = makeCollectionNode(value);
    if (!type?.namedChildren.some((node) => GO_SIMPLE_TYPE_NODES.has(node.type))) return;
    out.push({
      '@type-binding.make': syntheticCapture('@type-binding.make', spec, 'make'),
      '@type-binding.name': nodeToCapture('@type-binding.name', name),
      '@type-binding.type': nodeToCapture('@type-binding.type', type),
    });
  }
}

export function synthesizeGoTypeBindings(rootNode: SyntaxNode, filePath?: string): CaptureMatch[] {
  const out: CaptureMatch[] = [];
  for (const spec of rootNode.descendantsOfType('var_spec')) appendGoVarBindings(spec, out);
  for (const node of rootNode.descendantsOfType('short_var_declaration'))
    appendShortVarInitializers(node, out);

  synthesizeTypeSwitchCaseBindings(rootNode, out, filePath);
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

/**
 * The names each type-switch clause declares with the guard's type, keyed by
 * the clause node's id, for `@scope.lexical-names` on the clause's scope: the
 * clause's `l` hides an outer `l` even when the guard's type is unknown
 * (`switch l := h.Get().(type)`). See `synthesizeTypeSwitchCaseBindings`.
 */
export function goTypeSwitchClauseNames(rootNode: SyntaxNode): ReadonlyMap<number, string[]> {
  const names = new Map<number, string[]>();
  for (const entry of goTypeSwitchClauses(rootNode)) {
    if (entry.type === undefined) names.set(entry.clause.id, [entry.name.text]);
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
 * untyped there (`goTypeSwitchClauseNames`). In `switch l := l.(type)` the
 * new clause-local l gets its type from the enclosing switch scope. The
 * distinct scope anchors keep the alias from resolving to itself.
 *
 * Anchored inside the clause's scope, on the case's first type or the
 * `default` keyword; the clause node itself would hoist the fact to the switch.
 */
function synthesizeTypeSwitchCaseBindings(
  rootNode: SyntaxNode,
  out: CaptureMatch[],
  filePath?: string,
): void {
  for (const entry of goTypeSwitchClauses(rootNode)) {
    const { name, type } = entry;
    if (type !== undefined) {
      out.push({
        '@type-binding.assertion': syntheticCapture('@type-binding.assertion', type, type.text),
        '@type-binding.name': syntheticCapture('@type-binding.name', name, name.text),
        '@type-binding.type': syntheticCapture('@type-binding.type', type, type.text),
      });
      continue;
    }
    const alias = goTypeSwitchGuardAlias(entry, filePath);
    if (alias !== undefined) out.push(alias);
  }
}

function goTypeSwitchGuardAlias(
  { clause, name, guard }: GoTypeSwitchClause,
  filePath?: string,
): CaptureMatch | undefined {
  if (guard?.type !== 'identifier') return undefined;
  const anchor =
    clause.type === 'type_case' ? clause.childrenForFieldName('type')[0] : clause.child(0);
  if (anchor === undefined || anchor === null) return undefined;
  const alias = {
    '@type-binding.alias': syntheticCapture('@type-binding.alias', anchor, guard.text),
    '@type-binding.name': syntheticCapture('@type-binding.name', name, name.text),
    '@type-binding.type': syntheticCapture('@type-binding.type', anchor, guard.text),
  };
  if (name.text !== guard.text) return alias;
  const enclosingSwitch = clause.parent;
  if (filePath === undefined || enclosingSwitch === null) return undefined;
  const lookup = syntheticCapture('@type.lookup-scope', enclosingSwitch, '');
  const text = makeScopeId({ filePath, range: lookup.range, kind: 'Block' });
  return { ...alias, '@type.lookup-scope': { ...lookup, text } };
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
