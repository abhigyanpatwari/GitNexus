/**
 * TS/JS def/use harvester (#2082 M2 U1).
 *
 * Runs in the parse worker next to the CFG visitor, extracting per-statement
 * variable definition/use facts that ride the side channel for the
 * reaching-defs solver (`cfg/reaching-defs.ts`). Output is the per-function
 * binding table ({@link BindingEntry}[]) plus {@link StatementFacts} records
 * the visitor attaches to blocks as it walks.
 *
 * TWO-PHASE, ORDER-INDEPENDENT (load-bearing): the CFG walk is NOT source-order
 * — `visitTry` builds the finally body before the protected body, `visitFor`
 * creates the init block after walking the body, `visitDoWhile` the condition
 * before the body. Resolving names against a scope stack populated *during*
 * that walk would mis-resolve common code (`try { var v = 1; } finally
 * { use(v); }` keys the use synthetically while the def gets the real binding —
 * the def→use fact silently never forms, a taint false negative). So phase 1
 * pre-scans the whole function subtree once, collecting every declaration into
 * a completed lexical scope tree (also resolving `var` hoisting and multi-decl
 * canonicalization order-independently, eslint-scope style); phase 2 resolves
 * defs/uses against that finished tree from any walk order.
 *
 * v1 def-semantics scope (plan KTD4): var/let/const declarations, assignments
 * (plain/compound/destructuring), update expressions, function/class
 * declarations, parameters (incl. defaults/rest/destructured), catch params,
 * for-in/of heads. EXCLUDED, deliberately: property/member writes (`this.x=`,
 * `obj.p=` — TypeScript-CFA precedent), and BOTH directions of nested-function
 * capture — writes to outer variables from nested bodies AND reads of captured
 * variables inside nested bodies are invisible (nested functions are opaque
 * blocks in the enclosing CFG; callback flows like `arr.forEach(() => sink(y))`
 * register no use of `y` — closure/callback dataflow is M4 territory and the
 * M3 consumer contract must name it).
 *
 * Identifiers with no in-function declaration (implicit globals, imports,
 * variables captured from an enclosing function) resolve to a SYNTHETIC
 * module-level binding (`name@module`), applied identically by def and use
 * harvesting so `notDeclared = 1; use(notDeclared)` still forms a fact.
 *
 * NOTE: nothing serialized here may carry a field named `nodeId` — the durable
 * parsedfile-store reviver dedups objects keyed on that field name.
 */
import {
  hasDefaultShellArguments,
  readPredicate,
  readValueExpression,
  type RefinementFileContext,
} from './typescript-refinement.js';
import type { FunctionCfg } from '../types.js';
import { readBarrierEffects } from '../../languages/typescript/barrier-effects.js';
import type {
  BarrierEffects,
  StatementValueFacts,
  ValueExpression,
} from '../../taint/value-refinement.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import type { BindingEntry, SiteArgOccurrence, SiteRecord, StatementFacts } from '../types.js';
import { alphabetFromAnchoredPattern, barrierRegexFlagsOk } from '../../taint/barrier-alphabet.js';

/** Node types that own a nested CFG — their subtrees are opaque to harvesting. */
const NESTED_FUNCTION_TYPES = new Set([
  'function_declaration',
  'function_expression',
  'arrow_function',
  'method_definition',
  'generator_function_declaration',
  'generator_function',
]);

/** Function-ish declaration statements whose NAME still binds in the enclosing scope. */
const FUNCTION_DECL_TYPES = new Set(['function_declaration', 'generator_function_declaration']);

/**
 * Nodes that open a lexical scope for `let`/`const`/`class`/catch bindings.
 * A `switch` BODY is deliberately ONE scope shared by all case arms (JS
 * semantics: `case 1: let x = 1; case 2: use(x)` is the same binding).
 */
const SCOPE_TYPES = new Set([
  'statement_block',
  'for_statement',
  'for_in_statement',
  'for_of_statement',
  'catch_clause',
  'switch_body',
]);

/** Type-position subtrees — identifiers inside them are not value uses. */
const TYPE_CONTEXT_TYPES = new Set([
  'type_annotation',
  'type_arguments',
  'type_parameters',
  'type_predicate_annotation',
  'asserts_annotation',
]);

/**
 * Wrappers that don't change which VALUE flows through them (#2083 M3 U1) —
 * unwrapped when resolving call-result attribution (`const b = (await
 * escape(t))!` still attaches `resultDefs: [b]` to the escape site) and
 * member-chain roots. Distinct from {@link TsHarvester.unwrapLvalue}, which is
 * the narrower LVALUE set.
 */
const VALUE_WRAPPER_TYPES = new Set([
  'parenthesized_expression',
  'non_null_expression',
  'as_expression',
  'satisfies_expression',
  'await_expression',
]);

/** Literal text of a `string` node (concatenated fragments; raw escapes kept). */
const stringLiteralText = (node: SyntaxNode): string => {
  let out = '';
  for (let i = 0; i < node.namedChildCount; i++) {
    const c = node.namedChild(i);
    if (c?.type === 'string_fragment' || c?.type === 'escape_sequence') out += c.text;
  }
  return out;
};

interface Scope {
  readonly parent: Scope | null;
  /** name → binding index */
  readonly table: Map<string, number>;
}

const UNSAFE_REFINEMENT_NODES = new Set([
  'try_statement',
  'await_expression',
  'yield_expression',
  'with_statement',
]);
const PREDICATE_NODES = new Set([
  'parenthesized_expression',
  'unary_expression',
  'binary_expression',
  'call_expression',
]);

export class TsHarvester {
  private refinementSafe = true;
  private primitiveBindings?: Set<number>;
  private hasRefinementFacts = false;
  private needsValueFacts = false;
  private shapeCount = 0;
  private predicateCount = 0;
  private captureShapes = false;
  private readonly checkDynamicNames: boolean;
  private readonly hasGuardCandidate: boolean;
  private readonly hasBarrierCandidate: boolean;
  private activeShapes?: {
    sites?: Map<number, number>;
    definitions?: NonNullable<StatementValueFacts['definitions']>[number][];
    calls?: NonNullable<StatementValueFacts['calls']>[number][];
  };
  private readonly bindings: BindingEntry[] = [];
  /** Scope-opening node id → its scope. */
  private readonly scopeByNode = new Map<number, Scope>();
  private readonly root: Scope = { parent: null, table: new Map() };
  /** name → synthetic binding index (implicit global / import / captured). */
  private readonly synthetic = new Map<string, number>();
  private readonly fnId: number;
  /**
   * Innermost enclosing scope per identifier id, filled during the prescan
   * (which already touches every named node once). Makes phase-2 resolution
   * O(scope-chain) instead of O(AST-depth) per identifier — a deeply-chained
   * single-statement expression (generated code) otherwise turns the
   * parent-chain walk quadratic (tri-review perf finding).
   */
  private readonly nearestScopeCache = new Map<number, Scope>();
  /** Adjacent def/use and value-shape reads share the completed scope tables. */
  private lastResolvedNodeId?: number;
  private lastResolvedBinding?: number;
  /**
   * >0 while walking a conditionally-evaluated subexpression (short-circuit
   * right operand, ternary arm, logical-assignment target, case test). Defs
   * found there are MAY-defs — gen without kill (tri-review P1: a must-def
   * here falsely kills the prior def on the not-taken path).
   */
  private conditionalDepth = 0;
  /**
   * Call/new node id → bindings whose declarator/assignment VALUE is exactly
   * that call (#2083 M3 U1). Registered by the declarator/assignment handlers
   * BEFORE the value walk, consumed by {@link visitCall} when it reaches the
   * node — the indirection keeps result-def attribution per-declarator
   * (`const a = t, b = escape(t)` attaches `[b]` to the escape site only) and
   * top-level-only (`const c = cond ? escape(b) : b` attaches nothing — the
   * bypass occurrence must keep `c` taintable, plan KTD4a).
   */
  private readonly resultDefTargets = new Map<number, number[]>();

  constructor(
    private readonly fnNode: SyntaxNode,
    private readonly refinementContext?: RefinementFileContext,
  ) {
    const source = fnNode.text;
    this.checkDynamicNames =
      source.includes('eval') || source.includes('arguments') || source.includes('\\');
    // All supported alphabet validator names contain this stem. Most functions
    // need no additional operand facts or call-end anchors.
    this.hasBarrierCandidate = /valid/i.test(source);
    this.hasGuardCandidate =
      source.includes('test') || source.includes('===') || source.includes('!==');
    if (
      fnNode.type.includes('generator') ||
      (source.includes('async') && fnNode.children.some((child) => child.type === 'async'))
    )
      this.refinementSafe = false;
    this.fnId = fnNode.id;
    this.scopeByNode.set(this.fnId, this.root);
    this.declareParams(fnNode);
    const body = fnNode.childForFieldName('body');
    if (body)
      this.prescan(
        body,
        body.type === 'statement_block' ? this.openScope(body, this.root) : this.root,
      );
  }

  /** The completed binding table — pass to `CfgBuilder.finish`. */
  table(): readonly BindingEntry[] {
    return this.bindings;
  }

  decorate(cfg: FunctionCfg): FunctionCfg {
    const functionName = resolveTsFunctionName(this.fnNode);
    // Async/generator bodies are not synchronous validators — a call returns a
    // Promise/iterator, so `if (!isValid(x))` does not reject bad input.
    const barrierAlphabet = harvestTsBarrierAlphabet(this.fnNode);
    const extras = {
      ...(functionName ? { functionName } : {}),
      ...(barrierAlphabet ? { barrierAlphabet } : {}),
    };
    if (!this.refinementSafe) return { ...cfg, ...extras, refinementSafe: false };
    if (!this.hasRefinementFacts) {
      return Object.keys(extras).length > 0 ? { ...cfg, ...extras } : cfg;
    }
    return {
      ...cfg,
      ...extras,
      refinementSafe: this.refinementSafe,
      ...(this.primitiveBindings?.size ? { primitiveBindings: [...this.primitiveBindings] } : {}),
    };
  }

  private addPrimitiveBinding(binding: number): void {
    if ((this.primitiveBindings?.size ?? 0) >= 256) this.refinementSafe = false;
    else (this.primitiveBindings ??= new Set()).add(binding);
  }

  // ── phase 1: declaration pre-scan ────────────────────────────────────────

  private openScope(node: SyntaxNode, parent: Scope): Scope {
    const id = node.id;
    const existing = this.scopeByNode.get(id);
    if (existing) return existing;
    const scope: Scope = { parent, table: new Map() };
    this.scopeByNode.set(id, scope);
    return scope;
  }

  private declare(
    nameNode: SyntaxNode,
    kind: BindingEntry['kind'],
    scope: Scope,
    hoistToRoot: boolean,
    formalIndex?: number,
  ): void {
    const target = hoistToRoot ? this.root : scope;
    // Parameters are outside the body prescan. Their scope is already known;
    // retain it so parameter facts need not climb through their AST wrappers.
    if (kind === 'param') this.nearestScopeCache.set(nameNode.id, this.root);
    const name = nameNode.text;
    // `var` multi-declaration (and a param + `var` of the same name) is ONE
    // binding — first declaration in source order is canonical. The dedup is
    // scoped to the single target table, so an inner `let x` shadowing a root
    // `var x` still gets its own entry in its own scope.
    if (target.table.has(name)) return;
    target.table.set(name, this.bindings.length);
    const position = nameNode.startPosition;
    this.bindings.push({
      name,
      declLine: position.row + 1,
      declColumn: position.column,
      kind,
      // Carry the enclosing formal position for params so the PDG call-summary
      // consumer joins by FORMAL slot, never the flattened binding ordinal. A
      // destructured/rest formal hands the SAME index to every inner name.
      ...(formalIndex !== undefined ? { formalIndex } : {}),
    });
  }

  private declareParams(fnNode: SyntaxNode): void {
    const params = fnNode.childForFieldName('parameters') ?? fnNode.childForFieldName('parameter');
    if (!params) return;
    if (params.type === 'identifier') {
      this.declare(params, 'param', this.root, true, 0); // `x => …` single-param arrow ⇒ formal 0
      return;
    }
    // Each NAMED child of the parameter list is one top-level formal — its index
    // here is the 0-based formal position. Destructured/rest formals fan out to
    // several inner names, but ALL inherit this one formal index, so the PDG
    // call-summary never misattributes an inner name to a later formal's slot.
    let formalIndex = 0;
    for (let i = 0, count = params.namedChildCount; i < count; i++) {
      const p = params.namedChild(i);
      if (!p) continue;
      // TS wraps each param (required_parameter/optional_parameter, field
      // `pattern`); plain JS puts the pattern directly in formal_parameters.
      const pattern = p.childForFieldName('pattern') ?? p;
      this.declarePattern(pattern, 'param', this.root, true, formalIndex);
      // A formal index identifies the argument slot, not a value extracted
      // from it. Extraction/default/rest effects are not modeled as identity.
      if (pattern.type !== 'identifier') this.refinementSafe = false;
      if (
        this.hasGuardCandidate &&
        pattern.type === 'identifier' &&
        p.type === 'required_parameter' &&
        p.childForFieldName('type')?.text.replace(/\s/g, '') === ':string'
      ) {
        this.addPrimitiveBinding(this.root.table.get(pattern.text)!);
      }
      if (p.childForFieldName('value')) this.refinementSafe = false;
      formalIndex++;
    }
  }

  /**
   * Declare every name bound by a (possibly destructuring) pattern. When
   * `formalIndex` is supplied (param patterns), EVERY name the pattern binds
   * carries that one enclosing-formal position (the recursion never reassigns
   * it), so `function f({a, b}, c)` records a:0, b:0, c:1.
   */
  private declarePattern(
    node: SyntaxNode,
    kind: BindingEntry['kind'],
    scope: Scope,
    hoistToRoot: boolean,
    formalIndex?: number,
  ): void {
    switch (node.type) {
      case 'identifier':
      case 'shorthand_property_identifier_pattern':
        this.declare(node, kind, scope, hoistToRoot, formalIndex);
        return;
      case 'rest_pattern':
      case 'object_pattern':
      case 'array_pattern':
        for (let i = 0; i < node.namedChildCount; i++) {
          const c = node.namedChild(i);
          if (c) this.declarePattern(c, kind, scope, hoistToRoot, formalIndex);
        }
        return;
      case 'pair_pattern': {
        const value = node.childForFieldName('value');
        if (value) this.declarePattern(value, kind, scope, hoistToRoot, formalIndex);
        return;
      }
      case 'assignment_pattern':
      case 'object_assignment_pattern': {
        const left = node.childForFieldName('left');
        if (left) this.declarePattern(left, kind, scope, hoistToRoot, formalIndex);
        return;
      }
      default:
        // Type annotations / unknown wrappers — descend defensively.
        for (let i = 0; i < node.namedChildCount; i++) {
          const c = node.namedChild(i);
          if (c && !TYPE_CONTEXT_TYPES.has(c.type)) {
            this.declarePattern(c, kind, scope, hoistToRoot, formalIndex);
          }
        }
    }
  }

  private prescan(node: SyntaxNode, scope: Scope): void {
    const t = node.type;
    // Only names are resolved. Reading native ids and caching scopes for
    // structural/literal nodes adds work without helping either fact walk.
    if (t.includes('identifier')) this.nearestScopeCache.set(node.id, scope);
    if (UNSAFE_REFINEMENT_NODES.has(t)) this.refinementSafe = false;
    if (this.checkDynamicNames && t === 'identifier') {
      const name = node.text;
      // The legacy binding table does not canonicalize escaped identifier spellings.
      if (name === 'arguments' || name === 'eval' || name.includes('\\'))
        this.refinementSafe = false;
    }
    // Well-formed literal internals contain no declarations/references. Error
    // recovery can place identifiers inside them; retain that ordinary walk.
    if (t === 'identifier' || ((t === 'string' || t === 'regex') && !node.hasError)) return;
    if (NESTED_FUNCTION_TYPES.has(t) && node.id !== this.fnId) {
      this.refinementSafe = false;
      // A nested function's NAME binds in the enclosing scope; its body is opaque.
      if (FUNCTION_DECL_TYPES.has(t)) {
        const name = node.childForFieldName('name');
        if (name) this.declare(name, 'function', scope, false);
      }
      return;
    }

    let childScope = scope;
    if (SCOPE_TYPES.has(t)) childScope = this.openScope(node, scope);

    switch (t) {
      case 'lexical_declaration': {
        const kind = node.child(0)?.type === 'const' ? 'const' : 'let';
        if (kind === 'const') this.needsValueFacts = true;
        this.declareDeclarators(node, kind, childScope, false);
        break;
      }
      case 'variable_declaration':
        this.declareDeclarators(node, 'var', childScope, true);
        break;
      case 'class_declaration': {
        const name = node.childForFieldName('name');
        if (name) this.declare(name, 'class', childScope, false);
        break;
      }
      case 'catch_clause': {
        const param = node.childForFieldName('parameter');
        if (param) this.declarePattern(param, 'catch', childScope, false);
        break;
      }
      case 'for_in_statement':
      case 'for_of_statement': {
        // `for (const x of xs)` — the `kind` keyword marks a declaration; a bare
        // `for (x of xs)` left is an assignment, resolved at use time instead.
        const kindNode = node.childForFieldName('kind');
        const left = node.childForFieldName('left');
        if (kindNode && left) {
          const k = kindNode.type === 'var' ? 'var' : kindNode.type === 'const' ? 'const' : 'let';
          this.declarePattern(left, k, childScope, k === 'var');
        }
        break;
      }
      default:
        break;
    }

    const childCount = node.namedChildCount;
    if (t === 'arguments' && childCount > 0) this.needsValueFacts = true;
    for (let i = 0; i < childCount; i++) {
      const c = node.namedChild(i);
      if (c) this.prescan(c, childScope);
    }
  }

  private declareDeclarators(
    declNode: SyntaxNode,
    kind: 'var' | 'let' | 'const',
    scope: Scope,
    hoistToRoot: boolean,
  ): void {
    for (let i = 0, count = declNode.namedChildCount; i < count; i++) {
      const d = declNode.namedChild(i);
      if (d?.type !== 'variable_declarator') continue;
      const name = d.childForFieldName('name');
      if (name) this.declarePattern(name, kind, scope, hoistToRoot);
    }
  }

  // ── phase 2: per-statement fact extraction ───────────────────────────────

  private accumulator(node: SyntaxNode): FactAccumulator {
    const line = node.startPosition.row + 1;
    if (!this.hasBarrierCandidate) return new FactAccumulator(line);
    return new FactAccumulator(
      line,
      () =>
        readBarrierEffects(node, {
          resolve: (id) => this.resolve(id),
          key: staticTsKeyName,
          opaque: (n) => NESTED_FUNCTION_TYPES.has(n.type) || TYPE_CONTEXT_TYPES.has(n.type),
          external: (id) => this.bindings[this.resolve(id)]?.synthetic === true,
        }),
      [node.startIndex, node.endIndex],
    );
  }

  /**
   * Def/use facts for one statement (or construct-header expression) node.
   * Safe from any walk order — resolution consults the completed scope tree.
   */
  facts(node: SyntaxNode): StatementFacts {
    const acc = this.accumulator(node);
    if (!this.refinementSafe || (!this.hasGuardCandidate && !this.needsValueFacts)) {
      this.walkValue(node, acc);
      return acc.finish();
    }
    const prior = this.activeShapes;
    const priorCapture = this.captureShapes;
    this.activeShapes = undefined;
    this.captureShapes = true;
    try {
      this.walkValue(node, acc);
      const shapes = this.activeShapes;
      let predicate =
        this.hasGuardCandidate && PREDICATE_NODES.has(node.type)
          ? readPredicate(
              node,
              (identifier) => this.resolve(identifier),
              this.refinementContext,
              (call) => shapes?.sites?.get(call.id),
            )
          : undefined;
      if (predicate && ++this.predicateCount > 64) {
        this.refinementSafe = false;
        predicate = undefined;
      }
      if (!predicate && !shapes?.definitions?.length && !shapes?.calls?.length) return acc.finish();
      this.hasRefinementFacts = true;
      const refinement: StatementValueFacts = {
        ...(predicate ? { predicate } : {}),
        ...(shapes?.definitions?.length ? { definitions: shapes.definitions } : {}),
        ...(shapes?.calls?.length ? { calls: shapes.calls } : {}),
      };
      return acc.finish(refinement);
    } finally {
      this.activeShapes = prior;
      this.captureShapes = priorCapture;
    }
  }

  /**
   * Facts for an expression whose WHOLE evaluation is conditional (switch
   * case tests, which only run when earlier cases didn't match) — every def
   * inside becomes a may-def.
   */
  factsConditional(node: SyntaxNode): StatementFacts {
    const acc = this.accumulator(node);
    this.conditional(() => this.walkValue(node, acc));
    return acc.finish();
  }

  /** Facts for a `for (left in/of right)` head: left binds/assigns, right is used. */
  forInHeadFacts(stmt: SyntaxNode): StatementFacts {
    const acc = this.accumulator(stmt);
    const left = stmt.childForFieldName('left');
    const right = stmt.childForFieldName('right');
    if (left) this.walkDefPattern(left, acc);
    if (right) this.walkValue(right, acc);
    return acc.finish();
  }

  /** ENTRY-block facts for the function's parameters (defs + default-value uses). */
  paramFacts(): StatementFacts | undefined {
    const fnNode = this.fnNode;
    const params = fnNode.childForFieldName('parameters') ?? fnNode.childForFieldName('parameter');
    if (!params) return undefined;
    const acc = new FactAccumulator(fnNode.startPosition.row + 1);
    if (params.type === 'identifier') {
      this.def(params, acc);
    } else {
      for (let i = 0, count = params.namedChildCount; i < count; i++) {
        const p = params.namedChild(i);
        if (!p) continue;
        const pattern = p.childForFieldName('pattern') ?? p;
        this.walkDefPattern(pattern, acc);
        const dflt = p.childForFieldName('value');
        if (dflt) this.walkValue(dflt, acc);
      }
    }
    return acc.defCount() || acc.useCount() ? acc.finish() : undefined;
  }

  /** Def fact for a `catch (e)` parameter — prepend to the handler entry block. */
  catchParamFacts(catchClause: SyntaxNode): StatementFacts | undefined {
    const param = catchClause.childForFieldName('parameter');
    if (!param) return undefined;
    const acc = new FactAccumulator(catchClause.startPosition.row + 1);
    this.walkDefPattern(param, acc);
    return acc.defCount() ? acc.finish() : undefined;
  }

  private resolve(nameNode: SyntaxNode): number {
    const nodeId = nameNode.id;
    if (nodeId === this.lastResolvedNodeId) return this.lastResolvedBinding!;
    const name = nameNode.text;
    // Fast path: the prescan cached every visited identifier's innermost scope, so
    // resolution walks the SCOPE chain (shallow), not the AST parent chain
    // (arbitrarily deep in chained expressions). The parent-chain walk remains
    // as fallback for the few nodes the prescan never visits (e.g. a nested
    // function declaration's own name node).
    const cached = this.nearestScopeCache.get(nodeId);
    let startScope: Scope | null = cached ?? null;
    if (!startScope) {
      for (let p: SyntaxNode | null = nameNode; p; p = p.parent) {
        const scope = this.scopeByNode.get(p.id) ?? this.nearestScopeCache.get(p.id);
        if (scope) {
          startScope = scope;
          break;
        }
        if (p.id === this.fnId) {
          startScope = this.root;
          break;
        }
      }
    }
    for (let s: Scope | null = startScope; s; s = s.parent) {
      const idx = s.table.get(name);
      if (idx !== undefined) {
        this.lastResolvedNodeId = nodeId;
        this.lastResolvedBinding = idx;
        return idx;
      }
    }
    // No in-function declaration — synthetic module-level binding, shared by
    // defs and uses so `notDeclared = 1; use(notDeclared)` still forms a fact.
    let idx = this.synthetic.get(name);
    if (idx === undefined) {
      idx = this.bindings.length;
      this.synthetic.set(name, idx);
      this.bindings.push({ name, declLine: 0, declColumn: 0, kind: 'module', synthetic: true });
    }
    this.lastResolvedNodeId = nodeId;
    this.lastResolvedBinding = idx;
    return idx;
  }

  private def(nameNode: SyntaxNode, acc: FactAccumulator): void {
    if (this.conditionalDepth > 0) acc.addMayDef(this.resolve(nameNode));
    else acc.addDef(this.resolve(nameNode));
  }

  /** Run `fn` with defs demoted to may-defs (conditionally-evaluated context). */
  private conditional(fn: () => void): void {
    this.conditionalDepth++;
    try {
      fn();
    } finally {
      this.conditionalDepth--;
    }
  }

  /** Strip wrappers that don't change the lvalue (`(x) += 1`, `x! ++`). */
  private unwrapLvalue(node: SyntaxNode): SyntaxNode {
    let n = node;
    while (n.type === 'parenthesized_expression' || n.type === 'non_null_expression') {
      const inner = n.namedChild(0);
      if (!inner) break;
      n = inner;
    }
    return n;
  }

  private use(nameNode: SyntaxNode, acc: FactAccumulator): void {
    // Bare identifier in value position — mark for barrier property-path (#4399).
    acc.addUse(this.resolve(nameNode), 'argBare');
  }

  /** Value-position walk: collect uses; route def positions to the pattern walk. */
  private walkValue(node: SyntaxNode, acc: FactAccumulator): void {
    const t = node.type;
    if (TYPE_CONTEXT_TYPES.has(t)) return;
    if (NESTED_FUNCTION_TYPES.has(t) && node.id !== this.fnId) {
      // Opaque nested function: its NAME (function declaration) is a def in
      // the enclosing scope; captured reads/writes inside are invisible (KTD4).
      if (FUNCTION_DECL_TYPES.has(t)) {
        const name = node.childForFieldName('name');
        if (name) this.def(name, acc);
      }
      return;
    }

    if ((t === 'string' || t === 'regex') && !node.hasError) return;
    switch (t) {
      case 'identifier':
      case 'shorthand_property_identifier':
        this.use(node, acc);
        return;
      case 'lexical_declaration':
      case 'variable_declaration':
        for (let i = 0, count = node.namedChildCount; i < count; i++) {
          const d = node.namedChild(i);
          if (d?.type !== 'variable_declarator') continue;
          const name = d.childForFieldName('name');
          const value = d.childForFieldName('value');
          let declaredBinding: number | undefined;
          // A bare `var x;` mid-function is hoisted and writes NOTHING at
          // runtime — harvesting it as a def would fabricate a kill of the
          // live def (`x = source(); var x; sink(x)` must keep source→sink;
          // tri-review P2). `let`/`const` declarators genuinely initialize.
          if (name && (value || t === 'lexical_declaration')) {
            const snap = acc.defSnapshot();
            this.walkDefPattern(name, acc);
            if (value) {
              const defs = acc.defsSince(snap);
              this.registerResultDefs(value, defs);
              if (defs.length === 1) declaredBinding = defs[0];
            }
          }
          if (value) this.walkValue(value, acc);
          if (
            this.captureShapes &&
            value &&
            declaredBinding !== undefined &&
            this.bindings[declaredBinding]?.kind === 'const' &&
            name?.type === 'identifier'
          ) {
            const shapes = (this.activeShapes ??= {});
            if (++this.shapeCount > 256) this.refinementSafe = false;
            else
              (shapes.definitions ??= []).push({
                binding: declaredBinding,
                value: readValueExpression(value, (identifier) => this.resolve(identifier)),
              });
            if (
              this.hasGuardCandidate &&
              d.childForFieldName('type')?.text.replace(/\s/g, '') === ':string'
            )
              this.addPrimitiveBinding(declaredBinding);
          }
        }
        return;
      case 'assignment_expression': {
        const left = node.childForFieldName('left');
        const right = node.childForFieldName('right');
        if (left) {
          const snap = acc.defSnapshot();
          this.walkDefPattern(this.unwrapLvalue(left), acc);
          if (right) this.registerResultDefs(right, acc.defsSince(snap));
        }
        if (right) this.walkValue(right, acc);
        return;
      }
      case 'augmented_assignment_expression': {
        // `x += y` both defines and uses x. The logical-assignment operators
        // (`||=`, `&&=`, `??=`) only WRITE conditionally — their def is a
        // may-def (the read always happens).
        const left = node.childForFieldName('left')
          ? this.unwrapLvalue(node.childForFieldName('left') as SyntaxNode)
          : null;
        const right = node.childForFieldName('right');
        const op = node.childForFieldName('operator')?.type ?? '';
        const logical = op === '||=' || op === '&&=' || op === '??=';
        if (left?.type === 'identifier') {
          if (logical) this.conditional(() => this.def(left, acc));
          else this.def(left, acc);
          this.use(left, acc);
        } else if (left) {
          this.walkValue(left, acc); // member/subscript target — uses only
        }
        // The RHS of a logical assignment is itself conditionally evaluated.
        if (right) {
          if (logical) this.conditional(() => this.walkValue(right, acc));
          else this.walkValue(right, acc);
        }
        return;
      }
      case 'update_expression': {
        const rawArg = node.childForFieldName('argument');
        const arg = rawArg ? this.unwrapLvalue(rawArg) : null;
        if (arg?.type === 'identifier') {
          this.def(arg, acc);
          this.use(arg, acc);
        } else if (arg) {
          this.walkValue(arg, acc);
        }
        return;
      }
      case 'binary_expression': {
        // Short-circuit operators evaluate their RIGHT operand conditionally:
        // a def inside it (`a && (x = clean())`, `c ?? (c = load())`) must be
        // a may-def or the not-taken path's prior def is falsely killed
        // (tri-review P1). Other binary operators evaluate both sides.
        const left = node.childForFieldName('left');
        const right = node.childForFieldName('right');
        const op = node.childForFieldName('operator')?.type ?? '';
        if (left) this.walkValue(left, acc);
        if (right) {
          if (op === '&&' || op === '||' || op === '??') {
            this.conditional(() => this.walkValue(right, acc));
          } else {
            this.walkValue(right, acc);
          }
        }
        return;
      }
      case 'ternary_expression': {
        // Each arm is conditionally evaluated — defs inside are may-defs.
        const cond = node.childForFieldName('condition');
        const consequence = node.childForFieldName('consequence');
        const alternative = node.childForFieldName('alternative');
        if (cond) this.walkValue(cond, acc);
        if (consequence) this.conditional(() => this.walkValue(consequence, acc));
        if (alternative) this.conditional(() => this.walkValue(alternative, acc));
        return;
      }
      case 'class_declaration': {
        // The class NAME is a def (prescan declared the binding) — without
        // this case the default walk would record it as a bogus USE in plain
        // JS (the name is an `identifier` there; in TS it's a type_identifier
        // and would be silently skipped, losing the def either way). The body
        // walk picks up field-initializer uses; methods are opaque nested fns.
        const name = node.childForFieldName('name');
        if (name) this.def(name, acc);
        const body = node.childForFieldName('body');
        if (body) this.walkValue(body, acc);
        return;
      }
      case 'class': {
        // Class EXPRESSION: its name (if any) binds only inside the class —
        // not a def in the enclosing function. Walk only the body.
        const body = node.childForFieldName('body');
        if (body) this.walkValue(body, acc);
        return;
      }
      case 'call_expression':
        // #2083 M3 U1: explicit case (previously default-descended) — same
        // uses, plus a taint-site record. MUST keep defs/uses byte-identical.
        this.visitCall(node, acc, 'call');
        return;
      case 'new_expression':
        this.visitCall(node, acc, 'new');
        return;
      case 'member_expression':
      case 'subscript_expression':
        // #2083 M3 U1: value-position member chain — same uses as the old
        // default descent (root identifier + dynamic subscript indices), plus
        // a member-read site for the innermost identifier-rooted access.
        this.walkChain(node, acc, false);
        return;
      case 'sequence_expression': {
        // Comma operator: only the LAST operand's value flows. Earlier operands
        // are evaluated for side effects — record their uses but suppress
        // occurrence fan-out so `exec((log(x), 'safe'))` does not taint exec's
        // arg 0 with `x` (review fix). Defs/uses stay byte-identical to the old
        // default descent; only the sites layer narrows.
        const operands: SyntaxNode[] = [];
        for (let i = 0, count = node.namedChildCount; i < count; i++) {
          const c = node.namedChild(i);
          if (c) operands.push(c);
        }
        const last = operands.length - 1;
        operands.forEach((op, i) => {
          if (i === last) this.walkValue(op, acc);
          else acc.suppressOccurrences(() => this.walkValue(op, acc));
        });
        return;
      }
      default:
        for (let i = 0, count = node.namedChildCount; i < count; i++) {
          const c = node.namedChild(i);
          if (c) this.walkValue(c, acc);
        }
    }
  }

  /** Assignment-target walk: identifiers bind; member/subscript targets are uses. */
  private walkDefPattern(node: SyntaxNode, acc: FactAccumulator): void {
    switch (node.type) {
      case 'identifier':
      case 'shorthand_property_identifier_pattern':
        this.def(node, acc);
        return;
      case 'rest_pattern':
      case 'object_pattern':
      case 'array_pattern':
        for (let i = 0; i < node.namedChildCount; i++) {
          const c = node.namedChild(i);
          if (c) this.walkDefPattern(c, acc);
        }
        return;
      case 'pair_pattern': {
        const key = node.childForFieldName('key');
        const value = node.childForFieldName('value');
        if (key?.type === 'computed_property_name') this.walkValue(key, acc);
        if (value) this.walkDefPattern(value, acc);
        return;
      }
      case 'assignment_pattern':
      case 'object_assignment_pattern': {
        const left = node.childForFieldName('left');
        const right = node.childForFieldName('right');
        if (left) this.walkDefPattern(left, acc);
        if (right) this.walkValue(right, acc);
        return;
      }
      case 'member_expression':
      case 'subscript_expression':
        // Property/element write — NOT a scalar def (KTD4); its identifiers
        // (object, computed key) are uses. WRITE position (#2083 M3 U1): the
        // written access itself is not a value read — no member-read site for
        // it (`obj.p = q` records nothing; `req.body.x = v`'s mid-chain LOAD
        // of `req.body` still does).
        this.walkChain(node, acc, true);
        return;
      default:
        for (let i = 0; i < node.namedChildCount; i++) {
          const c = node.namedChild(i);
          if (c && !TYPE_CONTEXT_TYPES.has(c.type)) this.walkDefPattern(c, acc);
        }
    }
  }

  // ── taint-site harvest (#2083 M3 U1) ────────────────────────────────────

  /** Strip value-transparent wrappers (`(x)`, `x!`, `x as T`, `await x`). */
  private unwrapValueWrappers(node: SyntaxNode): SyntaxNode {
    let n = node;
    while (VALUE_WRAPPER_TYPES.has(n.type)) {
      const inner = n.namedChild(0);
      if (!inner) break;
      n = inner;
    }
    return n;
  }

  /**
   * When `value`'s root (after unwrapping) is a call/new node, remember that
   * its site should carry `resultDefs: defs` — consumed by {@link visitCall}
   * once the value walk reaches the node.
   */
  private registerResultDefs(value: SyntaxNode, defs: readonly number[]): void {
    if (defs.length === 0) return;
    const root = this.unwrapValueWrappers(value);
    if (root.type === 'call_expression' || root.type === 'new_expression') {
      this.resultDefTargets.set(root.id, [...defs]);
    }
  }

  /**
   * Explicit call/new handler: records a call site (callee path, receiver,
   * per-arg occurrence entries, spread/template markers, require literal,
   * result defs) while reproducing EXACTLY the uses the old default descent
   * recorded — callee chain root + dynamic subscript indices + arguments.
   */
  private visitCall(node: SyntaxNode, acc: FactAccumulator, kind: 'call' | 'new'): void {
    const calleeNode = node.childForFieldName(kind === 'new' ? 'constructor' : 'function');
    const argsNode = node.childForFieldName('arguments');
    // `node` IS the call_expression/new_expression — the SAME node the
    // scope-extractor anchors `@reference.call.*` (its `atRange`) on (KTD7).
    const position = node.startPosition;
    const siteIdx = acc.openCallSite(kind, [position.row + 1, position.column], node.endIndex);
    let capturedArgs: SyntaxNode[] | undefined;
    let argumentValues: ValueExpression[] | undefined;
    if (argsNode?.type === 'arguments' && argsNode.namedChildCount > 0 && this.captureShapes) {
      const shapes = (this.activeShapes ??= {});
      if (this.hasGuardCandidate) (shapes.sites ??= new Map()).set(node.id, siteIdx);
      if (++this.shapeCount > 256) this.refinementSafe = false;
      else {
        const args = (capturedArgs = argsNode.namedChildren.filter(
          (argument) => argument.type !== 'comment',
        ));
        if (args.length > 32) this.refinementSafe = false;
        else {
          argumentValues = args.map((argument) =>
            readValueExpression(argument, (identifier) => this.resolve(identifier)),
          );
          (shapes.calls ??= []).push({
            site: siteIdx,
            arguments: argumentValues,
            ...(hasDefaultShellArguments(args) ? { defaultShell: true } : {}),
          });
        }
      }
    }
    acc.pushFrame(siteIdx);
    let calleePath: string | undefined;
    if (calleeNode) {
      const callee = this.unwrapValueWrappers(calleeNode);
      if (callee.type === 'identifier') {
        // The callee NAME is a statement-level use but NOT a value occurrence
        // flowing into any enclosing argument — `exec(escape(x))` must not
        // put the `escape` binding itself into exec's arg 0 (only x, tagged
        // via the escape site). Receiver-chain roots DO fan out (KTD5 TITO).
        acc.addUseWithoutOccurrence(this.resolve(callee));
        calleePath = callee.text;
      } else if (callee.type === 'member_expression' || callee.type === 'subscript_expression') {
        // skipFinalRead: the final access IS the callee, carried by the
        // dotted path — recording it as a member read would double-count.
        // Mid-chain reads (`req.body` inside `req.body.toString()`) ARE
        // recorded (plan KTD2).
        const chain = this.walkChain(callee, acc, true);
        calleePath = chain.path;
        if (chain.rootIdx !== undefined) acc.setSiteReceiver(siteIdx, chain.rootIdx);
      } else {
        // Call-rooted chains, IIFEs, function expressions — no dotted path;
        // the walk still records uses and nested sites.
        this.walkValue(callee, acc);
      }
      if (calleePath !== undefined) acc.setSiteCallee(siteIdx, calleePath);
    }
    const resultDefs = this.resultDefTargets.get(node.id);
    if (resultDefs !== undefined) acc.setSiteResultDefs(siteIdx, resultDefs);
    if (argsNode?.type === 'template_string') {
      // Tagged template (`sql\`…${id}\``): the `arguments` field is a
      // template_string, not an arguments node — substitution occurrences
      // aggregate at position 0 and the site is marked non-positional.
      acc.setSiteTemplate(siteIdx);
      acc.setFrameArg(0);
      this.walkValue(argsNode, acc);
    } else if (argsNode) {
      let pos = 0;
      for (const arg of capturedArgs ?? argsNode.namedChildren) {
        if (arg.type === 'comment') continue;
        acc.setFrameArg(pos);
        if (arg.type === 'spread_element') {
          acc.setSiteSpread(siteIdx, pos);
          const inner = arg.namedChild(0);
          if (inner) this.walkValue(inner, acc);
        } else {
          if (kind === 'call' && pos === 0 && calleePath === 'require' && arg.type === 'string') {
            // CommonJS `require('lit')` — record the literal so the matcher
            // resolves require'd aliases like ESM imports (plan KTD7).
            acc.setSiteRequireArg(siteIdx, stringLiteralText(arg));
          }
          const value = argumentValues?.[pos];
          // Value capture already resolved a bare identifier against the same
          // completed scopes. Still record its use in the active call frame.
          if (arg.type === 'identifier' && value?.kind === 'binding')
            acc.addUse(value.binding, 'argBare');
          else this.walkValue(arg, acc);
        }
        pos++;
      }
    }
    acc.popFrame();
  }

  /**
   * Member/subscript chain walk shared by value position, write position, and
   * callee position. Use-recording is identical to the old default descent
   * (chain-root identifier once, dynamic subscript index expressions, full
   * walk of non-identifier roots) — NO double-recording. Member-read sites:
   * at most ONE per chain — the INNERMOST access — and only when the chain
   * root is an identifier and the access's key is static (`.prop` or a
   * string-literal subscript); `skipFinalRead` suppresses it when that access
   * is the final one (callee / write target). Optional chaining (`?.`) never
   * appears in the output (field-based traversal normalizes it); dynamic
   * computed keys record nothing (documented KTD10 FN).
   */
  private walkChain(
    node: SyntaxNode,
    acc: FactAccumulator,
    skipFinalRead: boolean,
  ): { path?: string; rootIdx?: number } {
    // Collect accesses outer→inner (unshift), then resolve the root.
    const accesses: Array<{ prop?: string; dynamicIndex?: SyntaxNode }> = [];
    let cur: SyntaxNode = this.unwrapValueWrappers(node);
    for (;;) {
      if (cur.type === 'member_expression') {
        const prop = cur.childForFieldName('property');
        accesses.unshift({ prop: prop?.text });
        const obj = cur.childForFieldName('object');
        if (!obj) break;
        cur = this.unwrapValueWrappers(obj);
      } else if (cur.type === 'subscript_expression') {
        const index = cur.childForFieldName('index');
        if (index?.type === 'string') {
          accesses.unshift({ prop: stringLiteralText(index) });
        } else {
          accesses.unshift({ dynamicIndex: index ?? undefined });
        }
        const obj = cur.childForFieldName('object');
        if (!obj) break;
        cur = this.unwrapValueWrappers(obj);
      } else {
        break;
      }
    }
    let rootIdx: number | undefined;
    let rootSegment: string | undefined;
    // Dynamic keys (`data[key]`) are unproven properties — mark the root so
    // barriers on the whole binding or on one property cannot vouch for it (#4424).
    const hasDynamicAccess = accesses.some((a) => a.dynamicIndex !== undefined);
    if (cur.type === 'identifier') {
      rootIdx = this.resolve(cur);
      acc.addUse(rootIdx, hasDynamicAccess ? 'argDynamic' : undefined);
      rootSegment = cur.text;
    } else if (cur.type === 'this' || cur.type === 'super') {
      rootSegment = cur.text; // path segment only — `this`/`super` never bind
    } else {
      this.walkValue(cur, acc); // call-rooted etc. — uses + nested sites
    }
    // Dynamic subscript index expressions are real value reads (old default
    // descent walked them) — inner→outer matches the old recording order.
    for (const a of accesses) {
      if (a.dynamicIndex) this.walkValue(a.dynamicIndex, acc);
    }
    const innermost = accesses[0];
    if (
      rootIdx !== undefined &&
      innermost?.prop !== undefined &&
      !(skipFinalRead && accesses.length === 1)
    ) {
      // The value read goes past `innermost` (`req.body.cmd`) unless the only
      // further access is a callee / write target, which is not read.
      const readDepth = accesses.length - (skipFinalRead ? 1 : 0);
      acc.addMemberRead(rootIdx, innermost.prop, readDepth > 1);
    }
    const path =
      rootSegment !== undefined && accesses.every((a) => a.prop !== undefined)
        ? [rootSegment, ...accesses.map((a) => a.prop as string)].join('.')
        : undefined;
    return { path, rootIdx };
  }
}

/** Mutable build-time view of a {@link SiteRecord}. */
interface MutableSite {
  kind: SiteRecord['kind'];
  parent?: [number, number];
  callee?: string;
  receiver?: number;
  args?: SiteArgOccurrence[][];
  /** See {@link SiteRecord.argBare}. */
  argBare?: number[][];
  /** See {@link SiteRecord.argDynamic}. */
  argDynamic?: number[][];
  resultDefs?: number[];
  spread?: number;
  template?: boolean;
  requireArg?: string;
  object?: number;
  property?: string;
  /** Member read past `property` — see {@link SiteRecord.deeper}. */
  deeper?: true;
  /** Call-site anchor position — see {@link SiteRecord.at}. Call/new only. */
  at?: [number, number];
}

/**
 * One open call/new site during the walk (#2083 M3 U1). `argIdx` is the
 * argument position currently being walked, or -1 while outside any argument
 * (callee walk) — occurrences recorded then do NOT land in this frame's args
 * (they still fan out to enclosing arg-active frames, via-tagged through this
 * frame's site: the receiver of a nested call flows into the outer argument
 * through that call).
 */
interface SiteFrame {
  siteIdx: number;
  argIdx: number;
}

/** Ordered, deduplicating def/use collector for one statement record. */
class FactAccumulator {
  private readonly defs: number[] = [];
  private readonly uses: number[] = [];
  private readonly mayDefs: number[] = [];
  private readonly defSeen = new Set<number>();
  private readonly useSeen = new Set<number>();
  private readonly mayDefSeen = new Set<number>();
  /** Taint sites recorded for this statement (#2083 M3 U1). */
  private readonly sites: MutableSite[] = [];
  /** Composite (object|property|parent) keys of recorded member-read sites, so
   *  dedup is O(1) instead of a rescan of `sites` per read. */
  private readonly memberReadKeys = new Map<string, MutableSite>();
  /** Stack of open call/new sites — the occurrence fan-out targets. */
  private readonly frames: SiteFrame[] = [];

  private barrierCalls?: [number, number][];

  constructor(
    private readonly line: number,
    private readonly readEffects?: () => BarrierEffects | undefined,
    /** Source offsets of the statement; the bound of every barrier offset it records. */
    private readonly span?: readonly [number, number],
  ) {}

  addDef(idx: number): void {
    if (this.defSeen.has(idx)) return;
    this.defSeen.add(idx);
    this.defs.push(idx);
  }

  /** A def that may not execute (conditional context) — gen without kill. */
  addMayDef(idx: number): void {
    if (this.mayDefSeen.has(idx)) return;
    this.mayDefSeen.add(idx);
    this.mayDefs.push(idx);
  }

  /**
   * @param argUse — `'argBare'` when the use is a bare identifier in value
   *   position (`data` in `exec(data)` / `exec(data.host + data)`), `'argDynamic'`
   *   when it is the root of a dynamic subscript (`data[key]`), absent when it is
   *   only the object root of a static member chain (`data` in `exec(data.host)`).
   *   Barrier guards need the distinction (#4399).
   */
  addUse(idx: number, argUse?: 'argBare' | 'argDynamic'): void {
    // Occurrence fan-out happens BEFORE the statement-level dedup: `exec(x, x)`
    // records x at BOTH arg positions even though `uses` lists it once.
    this.recordOccurrence(idx);
    if (argUse) this.recordArgUse(idx, argUse);
    this.addUseWithoutOccurrence(idx);
  }

  /**
   * Statement-level use that is NOT a value occurrence in any open site
   * argument — bare callee names only (#2083 M3 U1, see visitCall).
   */
  addUseWithoutOccurrence(idx: number): void {
    if (this.useSeen.has(idx)) return;
    this.useSeen.add(idx);
    this.uses.push(idx);
  }

  defCount(): number {
    return this.defs.length + this.mayDefs.length;
  }

  useCount(): number {
    return this.uses.length;
  }

  // ── site machinery (#2083 M3 U1) ─────────────────────────────────────────

  /** `[defs.length, mayDefs.length]` marker for {@link defsSince}. */
  defSnapshot(): readonly [number, number] {
    return [this.defs.length, this.mayDefs.length];
  }

  /** Binding indices def'd (must- OR may-) since the snapshot was taken. */
  defsSince(snap: readonly [number, number]): number[] {
    return [...this.defs.slice(snap[0]), ...this.mayDefs.slice(snap[1])];
  }

  /**
   * Open a call/new site; parent = innermost enclosing argument position. `at`
   * is the call/new node's anchor position `[line (1-based), col (0-based)]` —
   * the SAME position the CALLS-edge resolution keys on (KTD7; see
   * {@link SiteRecord.at}).
   */
  openCallSite(kind: 'call' | 'new', at: readonly [number, number], end: number): number {
    // Always allocate argBare so its presence marks a provider that tracks
    // bare-vs-member uses; empty means "no bare identifier in any arg" (#4424).
    const site: MutableSite = { kind, argBare: [] };
    const parent = this.innermostArgPosition();
    if (parent) site.parent = parent;
    site.at = [at[0], at[1]];
    if (this.readEffects) {
      this.barrierCalls ??= [];
      this.barrierCalls.push([this.sites.length, end]);
    }
    this.sites.push(site);
    return this.sites.length - 1;
  }

  pushFrame(siteIdx: number): void {
    this.frames.push({ siteIdx, argIdx: -1 });
  }

  popFrame(): void {
    this.frames.pop();
  }

  /** Set the argument position the top frame is currently walking. */
  setFrameArg(argIdx: number): void {
    const top = this.frames[this.frames.length - 1];
    if (top) top.argIdx = argIdx;
  }

  /**
   * Run `fn` with all open arg frames temporarily detached (argIdx = -1), so
   * identifier reads inside still record USES but do NOT fan occurrences into
   * the enclosing sink-argument position. Used for the non-value operands of a
   * sequence (comma) expression — only the final operand's value flows.
   */
  suppressOccurrences(fn: () => void): void {
    const saved = this.frames.map((f) => f.argIdx);
    for (const f of this.frames) f.argIdx = -1;
    try {
      fn();
    } finally {
      this.frames.forEach((f, i) => {
        f.argIdx = saved[i];
      });
    }
  }

  setSiteCallee(siteIdx: number, callee: string): void {
    this.sites[siteIdx].callee = callee;
  }

  setSiteReceiver(siteIdx: number, receiver: number): void {
    this.sites[siteIdx].receiver = receiver;
  }

  setSiteResultDefs(siteIdx: number, resultDefs: readonly number[]): void {
    this.sites[siteIdx].resultDefs = [...resultDefs];
  }

  setSiteSpread(siteIdx: number, firstSpreadArg: number): void {
    const site = this.sites[siteIdx];
    if (site.spread === undefined) site.spread = firstSpreadArg;
  }

  setSiteTemplate(siteIdx: number): void {
    this.sites[siteIdx].template = true;
  }

  setSiteRequireArg(siteIdx: number, literal: string): void {
    this.sites[siteIdx].requireArg = literal;
  }

  /**
   * Record a value-position member read. Exact duplicates within the
   * statement (same object/property/parent position) dedup; reads at
   * DIFFERENT argument positions stay distinct (`exec(req.body, req.body)`
   * is two occurrences — KTD6 finding identity needs both).
   */
  addMemberRead(object: number, property: string, deeper = false): void {
    const parent = this.innermostArgPosition();
    const dedupKey = `${object}|${property}|${parent ? `${parent[0]}:${parent[1]}` : 'top'}`;
    const seen = this.memberReadKeys.get(dedupKey);
    if (seen) {
      // `req.body + req.body.cmd` share one site: it must stay marked deeper.
      if (deeper) seen.deeper = true;
      return;
    }
    const site: MutableSite = { kind: 'member-read' };
    if (parent) site.parent = parent;
    site.object = object;
    site.property = property;
    if (deeper) site.deeper = true;
    this.memberReadKeys.set(dedupKey, site);
    this.sites.push(site);
  }

  private innermostArgPosition(): [number, number] | undefined {
    for (let i = this.frames.length - 1; i >= 0; i--) {
      const f = this.frames[i];
      if (f.argIdx >= 0) return [f.siteIdx, f.argIdx];
    }
    return undefined;
  }

  /**
   * Fan a binding occurrence out to every arg-active open frame. The entry is
   * via-tagged with the site of the IMMEDIATELY nested frame when one exists:
   * `exec(escape(x))` puts a plain `x` in escape's arg 0 and `[x, escapeIdx]`
   * in exec's arg 0 — the KTD4a interposition substrate.
   */
  private recordOccurrence(idx: number): void {
    for (let i = this.frames.length - 1; i >= 0; i--) {
      const f = this.frames[i];
      if (f.argIdx < 0) continue;
      const via = i + 1 < this.frames.length ? this.frames[i + 1].siteIdx : undefined;
      this.pushArgEntry(f.siteIdx, f.argIdx, idx, via);
    }
  }

  private pushArgEntry(
    siteIdx: number,
    argIdx: number,
    bindingIdx: number,
    via: number | undefined,
  ): void {
    const site = this.sites[siteIdx];
    const args = (site.args ??= []);
    while (args.length <= argIdx) args.push([]);
    const list = args[argIdx];
    // Dedup exact (binding, via) pairs per position — `f(x + x)` is one entry;
    // `f(x + g(x))` keeps the plain AND the via-tagged entry (distinct paths).
    for (const e of list) {
      const match =
        typeof e === 'number'
          ? via === undefined && e === bindingIdx
          : via !== undefined && e[0] === bindingIdx && e[1] === via;
      if (match) return;
    }
    list.push(via === undefined ? bindingIdx : [bindingIdx, via]);
  }

  /** Bare or dynamic-index occurrence in an open argument (#4399 property-path). */
  private recordArgUse(idx: number, field: 'argBare' | 'argDynamic'): void {
    for (let i = this.frames.length - 1; i >= 0; i--) {
      const f = this.frames[i];
      if (f.argIdx < 0) continue;
      const site = this.sites[f.siteIdx];
      const positions = (site[field] ??= []);
      while (positions.length <= f.argIdx) positions.push([]);
      const list = positions[f.argIdx];
      if (!list.includes(idx)) list.push(idx);
      // Only the innermost arg-active frame — same as a direct identifier use.
      return;
    }
  }

  finish(refinement?: StatementValueFacts): StatementFacts {
    const effects = this.readEffects?.();
    if (effects || this.barrierCalls) {
      const barrier = {
        ...effects,
        ...(this.barrierCalls ? { calls: this.barrierCalls } : {}),
        ...(this.span ? { span: this.span } : {}),
      };
      refinement = { ...refinement, barrier };
    }
    return {
      line: this.line,
      defs: this.defs,
      uses: this.uses,
      // Optional field stays absent when empty — keeps the serialized
      // side-channel payload lean (most statements have no may-defs).
      ...(this.mayDefs.length > 0 ? { mayDefs: this.mayDefs } : {}),
      // Sites likewise omit-when-empty (#2083 M3 U1): flag-off runs never
      // harvest, and most fact-bearing statements carry no calls.
      ...(this.sites.length > 0 ? { sites: this.sites.map(finalizeSite) } : {}),
      ...(refinement ? { refinement } : {}),
    };
  }
}

/** Sloppy-mode legacy octal escape digits after `\` (`141` → `a`, `0` → NUL, `400` → space + `0`). */
const LEGACY_OCTAL_ESCAPE = /^(?:[0-3][0-7]{0,2}|[4-7][0-7]?)/;

const SIMPLE_STRING_ESCAPES: Readonly<Record<string, string>> = {
  n: '\n',
  r: '\r',
  t: '\t',
  b: '\b',
  f: '\f',
  v: '\v',
  '\\': '\\',
  "'": "'",
  '"': '"',
};

/** One decoded escape: character(s) plus total source chars consumed including `\`. */
type DecodedEscape = { readonly chars: string; readonly consumed: number };

function decodeUnicodeEscape(raw: string, at: number): DecodedEscape | undefined {
  // `at` points at `\`.
  if (raw[at + 1] !== 'u') return undefined;
  if (raw[at + 2] === '{') {
    const end = raw.indexOf('}', at + 3);
    if (end <= at + 3) return undefined;
    const hex = raw.slice(at + 3, end);
    if (!/^[0-9a-fA-F]{1,6}$/.test(hex)) return undefined;
    const cp = Number.parseInt(hex, 16);
    if (cp > 0x10ffff) return undefined;
    return { chars: String.fromCodePoint(cp), consumed: end - at + 1 };
  }
  const hex4 = raw.slice(at + 2, at + 6);
  if (!/^[0-9a-fA-F]{4}$/.test(hex4)) return undefined;
  return {
    chars: String.fromCodePoint(Number.parseInt(hex4, 16)),
    consumed: 6, // \ u X X X X
  };
}

function decodeHexOrOctalEscape(raw: string, at: number): DecodedEscape | undefined {
  const next = raw[at + 1];
  if (next === 'x') {
    const hex2 = raw.slice(at + 2, at + 4);
    if (!/^[0-9a-fA-F]{2}$/.test(hex2)) return undefined;
    return {
      chars: String.fromCodePoint(Number.parseInt(hex2, 16)),
      consumed: 4, // \ x H H
    };
  }
  const octal = LEGACY_OCTAL_ESCAPE.exec(raw.slice(at + 1, at + 4))?.[0];
  if (!octal) return undefined;
  return {
    chars: String.fromCodePoint(Number.parseInt(octal, 8)),
    consumed: 1 + octal.length,
  };
}

/** Source chars to skip for a line-continuation escape (including `\`). */
function decodeLineContinuation(raw: string, at: number): number | undefined {
  const next = raw[at + 1];
  if (next === '\n' || next === '\u2028' || next === '\u2029') return 2;
  if (next !== '\r') return undefined;
  return raw[at + 2] === '\n' ? 3 : 2;
}

/**
 * Decode a JS/TS string literal's contents (`"isValid\u004bey"` → `isValidKey`).
 * Under-kill: returns undefined when the literal cannot be decoded safely.
 */
/** Decode one `\` escape at `at`; returns undefined when the escape is incomplete. */
function decodeOneEscape(raw: string, at: number): DecodedEscape | undefined {
  if (raw[at + 1] === undefined) return undefined;
  const unicode = decodeUnicodeEscape(raw, at);
  if (unicode) return unicode;
  const hexOct = decodeHexOrOctalEscape(raw, at);
  if (hexOct) return hexOct;
  const next = raw[at + 1]!;
  const simple = SIMPLE_STRING_ESCAPES[next];
  if (simple !== undefined) return { chars: simple, consumed: 2 };
  const lineCont = decodeLineContinuation(raw, at);
  if (lineCont !== undefined) return { chars: '', consumed: lineCont };
  // Unknown escape — keep the escaped char (JS behavior for many).
  return { chars: next, consumed: 2 };
}

function decodeJsStringLiteral(raw: string): string | undefined {
  if (raw.length < 2) return undefined;
  const quote = raw[0];
  if ((quote !== '"' && quote !== "'") || !raw.endsWith(quote)) return undefined;
  let out = '';
  let i = 1;
  const last = raw.length - 1;
  while (i < last) {
    const ch = raw[i];
    if (ch !== '\\') {
      out += ch;
      i += 1;
      continue;
    }
    const decoded = decodeOneEscape(raw, i);
    if (!decoded) return undefined;
    out += decoded.chars;
    i += decoded.consumed;
  }
  return out;
}

/**
 * Static name of a property key or declared name: `isValidKey`,
 * `"isValidKey"`, or a computed string key `['isValidKey']`. Non-literal
 * computed keys (`[k]`) have no static name.
 */
function staticTsKeyName(key: SyntaxNode | null | undefined): string | undefined {
  if (!key) return undefined;
  switch (key.type) {
    case 'identifier':
    case 'property_identifier':
    case 'private_property_identifier':
      return key.text;
    case 'string':
      return decodeJsStringLiteral(key.text);
    case 'computed_property_name': {
      const inner = key.namedChildren;
      return inner.length === 1 && inner[0].type === 'string'
        ? decodeJsStringLiteral(inner[0].text)
        : undefined;
    }
    default:
      return undefined;
  }
}

const VALUE_WRAPPER_PARENT_TYPES = new Set([
  'parenthesized_expression',
  'as_expression',
  'satisfies_expression',
  'non_null_expression',
  'type_assertion',
  'await_expression',
]);

/** Name from an assignment LHS (`id`, `obj.prop`, `obj['prop']`). */
function nameFromAssignmentLeft(left: SyntaxNode | null): string | undefined {
  if (left?.type === 'identifier') return left.text;
  // validators.isValidKey = function helper() { … } → isValidKey (call-site leaf)
  if (left?.type === 'member_expression') {
    return staticTsKeyName(left.childForFieldName('property'));
  }
  // validators['isValidKey'] / validators["isValid\u004bey"] = …
  if (left?.type === 'subscript_expression') {
    const index = left.childForFieldName('index');
    if (index?.type === 'string') return decodeJsStringLiteral(index.text);
  }
  return undefined;
}

/** Parent of a function value, past value wrappers (`(fn)`, `fn as T`, `await fn`…). */
function tsValueParent(fnNode: SyntaxNode): SyntaxNode | null {
  let parent = fnNode.parent;
  // Skip value wrappers (same set as VALUE_WRAPPER_TYPES + type_assertion):
  // const f = (x => …), await (async function…), (fn) as T, fn!, <T>fn
  while (parent && VALUE_WRAPPER_PARENT_TYPES.has(parent.type)) {
    parent = parent.parent;
  }
  return parent;
}

/** A `function name` declaration, or a function value bound by `const/let/var name =`. */
function isTsNameBinding(fnNode: SyntaxNode): boolean {
  return (
    fnNode.type === 'function_declaration' || tsValueParent(fnNode)?.type === 'variable_declarator'
  );
}

/**
 * Enclosing binding name for an expression assigned to a variable/field
 * (`const isValidKey = function helper() {}` → `isValidKey`).
 */
function enclosingTsBindingName(fnNode: SyntaxNode): string | undefined {
  const parent = tsValueParent(fnNode);
  if (!parent) return undefined;

  if (parent.type === 'variable_declarator') {
    const declName = parent.childForFieldName('name');
    return declName?.type === 'identifier' ? declName.text : undefined;
  }

  if (parent.type === 'assignment_expression') {
    return nameFromAssignmentLeft(parent.childForFieldName('left'));
  }

  // public safeKey = (key) => …  /  safeKey: (key) => …  /  "isValidKey": …  /  ['isValidKey']: …
  if (parent.type === 'public_field_definition' || parent.type === 'pair') {
    return staticTsKeyName(
      parent.childForFieldName('name') ??
        parent.childForFieldName('key') ??
        parent.namedChildren[0],
    );
  }

  return undefined;
}

/**
 * First formal parameter name (identifier only — destructured/rest refused).
 * Mirrors {@link TsHarvester.declareParams}: single-param arrows expose the
 * name on the `parameter` field (`key => …`), not `parameters` /
 * `formal_parameters`.
 */
function firstFormalName(fnNode: SyntaxNode): string | undefined {
  const params =
    fnNode.childForFieldName('parameters') ??
    fnNode.childForFieldName('parameter') ??
    fnNode.namedChildren.find((c) => c.type === 'formal_parameters');
  if (!params) return undefined;
  if (params.type === 'identifier') return params.text;
  for (let i = 0; i < params.namedChildCount; i++) {
    const p = params.namedChild(i);
    if (!p) continue;
    if (p.type === 'required_parameter' || p.type === 'optional_parameter') {
      const pattern = p.childForFieldName('pattern') ?? p.namedChildren[0];
      if (pattern?.type === 'identifier') return pattern.text;
      return undefined;
    }
    if (p.type === 'identifier') return p.text;
    return undefined;
  }
  return undefined;
}

/**
 * If `expr` is `regex.test(param)`, return the proven alphabet; else undefined.
 */
function alphabetFromRegexTestCall(expr: SyntaxNode, param: string): string | undefined {
  let node = expr;
  while (
    node.type === 'parenthesized_expression' ||
    node.type === 'as_expression' ||
    node.type === 'non_null_expression'
  ) {
    // Tree-sitter never emits an empty wrapper in practice, but a MISSING/ERROR
    // recovery shape with no named child would make `?? node` spin forever
    // (#4399). Stop instead of under-killing via an infinite loop.
    const inner = node.namedChildren[0];
    if (inner === undefined) return undefined;
    node = inner;
  }
  if (node.type !== 'call_expression') return undefined;
  const fn = node.childForFieldName('function') ?? node.namedChildren[0];
  const args = node.childForFieldName('arguments');
  if (fn?.type !== 'member_expression' || !args) return undefined;
  const prop = fn.childForFieldName('property');
  if (prop?.type !== 'property_identifier' || prop.text !== 'test') return undefined;
  const object = fn.childForFieldName('object');
  if (object?.type !== 'regex') return undefined;
  const pattern = object.childForFieldName('pattern') ?? object.namedChildren[0];
  const flagsNode = object.childForFieldName('flags') ?? object.namedChildren[1];
  const flags = flagsNode?.type === 'regex_flags' ? flagsNode.text : '';
  if (!barrierRegexFlagsOk(flags)) return undefined;
  if (pattern?.type !== 'regex_pattern') return undefined;
  const arg0 = args.namedChildren[0];
  if (arg0?.type !== 'identifier' || arg0.text !== param) return undefined;
  if (args.namedChildCount !== 1) return undefined;
  return alphabetFromAnchoredPattern(pattern.text);
}

/**
 * Harvest `barrierAlphabet` when the body is solely
 * `return /^[class]+(?![\s\S])/i.test(param0)` or an expression-bodied
 * equivalent. Async and generator functions never harvest — their calls are
 * not synchronous boolean validators. Methods, object keys, class fields and
 * member assignments never harvest either: their names are not bindings, so a
 * bare call or import of the same name reaches something else.
 */
export function harvestTsBarrierAlphabet(fnNode: SyntaxNode): string | undefined {
  if (!isTsNameBinding(fnNode)) return undefined;
  if (fnNode.type.includes('generator')) return undefined;
  if (fnNode.children.some((child) => child.type === 'async')) return undefined;
  const param = firstFormalName(fnNode);
  if (!param) return undefined;
  const body = fnNode.childForFieldName('body') ?? fnNode.namedChildren.at(-1);
  if (!body) return undefined;
  if (body.type === 'statement_block') {
    const stmts = body.namedChildren.filter(
      (c) => c.type !== 'comment' && c.type !== 'empty_statement',
    );
    if (stmts.length !== 1 || stmts[0].type !== 'return_statement') return undefined;
    const ret = stmts[0].namedChildren[0];
    if (!ret) return undefined;
    return alphabetFromRegexTestCall(ret, param);
  }
  // Expression-bodied arrow: `param => /^…(?![\s\S])/.test(param)`
  return alphabetFromRegexTestCall(body, param);
}

/**
 * Function name for CFG decoration (#3913 proto-guard discovery).
 * Prefers the enclosing binding for assigned expressions so
 * `const isValidKey = function helper() {}` is discovered/excluded as
 * `isValidKey` (the call-site name), not the inner `helper`.
 * Falls back to the node's own `name` for declarations / methods.
 */
export function resolveTsFunctionName(fnNode: SyntaxNode): string | undefined {
  const fromEnclosing = enclosingTsBindingName(fnNode);
  if (fromEnclosing) return fromEnclosing;
  return staticTsKeyName(fnNode.childForFieldName('name'));
}

/** Trim trailing empty bare-argument positions, keeping `[]` as the "tracked, no bare uses" sentinel (#4424). */
function trimBareArguments(site: MutableSite): void {
  const bare = site.argBare;
  if (bare === undefined) return;
  let end = bare.length;
  while (end > 0 && bare[end - 1].length === 0) end--;
  if (end < bare.length) site.argBare = bare.slice(0, end);
}

/** Trim trailing empty dynamic-argument positions; drop `argDynamic` when all-empty. */
function trimDynamicArguments(site: MutableSite): void {
  const dynamic = site.argDynamic;
  if (dynamic === undefined) return;
  let end = dynamic.length;
  while (end > 0 && dynamic[end - 1].length === 0) end--;
  if (end === 0) delete site.argDynamic;
  else if (end < dynamic.length) site.argDynamic = dynamic.slice(0, end);
}

/**
 * Trim trailing empty arg positions; drop `args` when all-empty.
 * Keep `argBare` even when empty — absence means the provider did not track
 * bare uses (non-TS harvesters); `[]` means tracked with no bare identifiers.
 */
const finalizeSite = (site: MutableSite): SiteRecord => {
  const args = site.args;
  if (args !== undefined) {
    let end = args.length;
    while (end > 0 && args[end - 1].length === 0) end--;
    if (end === 0) delete site.args;
    else if (end < args.length) site.args = args.slice(0, end);
  }
  trimBareArguments(site);
  trimDynamicArguments(site);
  return site as SiteRecord;
};
