/**
 * Lua lexical def/use and call-site harvester (`LuaHarvester extends ScopeTreeHarvester`).
 *
 * Implements Lua's exact sequential block scoping (`local x = x` reads outer `x`
 * before introducing the new local), colon-method implicit `self` (`kind: 'let'`
 * so explicit parameters stay aligned at `formalIndex: 0..n-1`), `for` header
 * outer-scope evaluation, `repeat ... until` body-visible condition scoping,
 * `and`/`or` conditional may-defs, and taint `SiteRecord` harvesting.
 */

import type { SyntaxNode } from '../../utils/ast-helpers.js';
import type { StatementFacts } from '../types.js';
import { CallSiteFactAccumulator, finalizeChain } from './call-site-harvest.js';
import { ScopeTreeHarvester, type FactAccumulator, type Scope } from './scope-tree-harvest.js';
import {
  assignmentLists,
  decodeLuaStringLiteral,
  expressionListValues,
  getLuaCallArguments,
  getLuaLocalAttribute,
  isLuaStaticImportCall,
  variableListNames,
} from '../../languages/lua/ast-utils.js';

const LUA_OPAQUE_FUNCTIONS = new Set(['function_declaration', 'function_definition']);

export class LuaHarvester extends ScopeTreeHarvester {
  constructor(fnNode: SyntaxNode) {
    super(fnNode);
    this.declareFormals(fnNode);
    const body = fnNode.childForFieldName('body');
    if (body) {
      this.prescanBlock(body, this.root);
    }
  }

  private declareFormals(fnNode: SyntaxNode): void {
    // Explicit parameters get formalIndex 0..n-1.
    const params = fnNode.childForFieldName('parameters');
    let formalIndex = 0;
    if (params) {
      for (const child of params.namedChildren) {
        if (child.type !== 'identifier') continue;
        this.declare(child, 'param', this.root);
        const idx = this.root.table.get(child.text);
        if (idx !== undefined) {
          this.bindings[idx] = { ...this.bindings[idx], formalIndex };
        }
        formalIndex++;
      }
    }

    // Colon method implicit `self`: write directly to `this.root.table` + `this.bindings`
    // as `kind: 'let'` (never `param`, keeping explicit args[0] aligned with formalIndex: 0).
    if (
      fnNode.type === 'function_declaration' &&
      fnNode.childForFieldName('name')?.type === 'method_index_expression'
    ) {
      this.declareImplicitSelf(fnNode);
    }
  }

  private declareImplicitSelf(fnNode: SyntaxNode): void {
    if (!this.root.table.has('self')) {
      this.root.table.set('self', this.bindings.length);
      this.bindings.push({
        name: 'self',
        declLine: fnNode.startPosition.row + 1,
        declColumn: fnNode.startPosition.column,
        kind: 'let',
      });
    }
  }

  /**
   * Sequential scope-splitting over a Lua `block`: returns the final running
   * scope (needed by `repeat body until cond` where body locals remain visible in `cond`).
   */
  private prescanBlock(block: SyntaxNode, outerScope: Scope): Scope {
    let curScope: Scope = { parent: outerScope, table: new Map() };
    this.scopeByNode.set(block.id, curScope);
    this.nearestScopeCache.set(block.id, curScope);

    for (const stmt of block.namedChildren) {
      if (stmt.type === 'comment') continue;
      curScope = this.prescanStatement(stmt, curScope);
    }
    return curScope;
  }

  private prescanStatement(stmt: SyntaxNode, curScope: Scope): Scope {
    this.nearestScopeCache.set(stmt.id, curScope);

    if (stmt.type === 'variable_declaration') {
      const assign = stmt.namedChildren.find((c) => c.type === 'assignment_statement');
      const varList = assign
        ? assignmentLists(assign).varList
        : (stmt.namedChildren.find((c) => c.type === 'variable_list') ?? null);
      const exprList = assign ? assignmentLists(assign).exprList : null;

      // 1. Prescan RHS under PRE-DECLARATION `curScope` (`local x = x` reads outer `x`).
      if (exprList) {
        this.prescan(exprList, curScope);
      }

      // 2. Allocate child scope and declare LHS locals into it.
      const nextScope: Scope = { parent: curScope, table: new Map() };
      for (const lhs of variableListNames(varList)) {
        if (lhs.type !== 'identifier') continue;
        const kind = getLuaLocalAttribute(lhs) === 'const' ? 'const' : 'let';
        this.declare(lhs, kind, nextScope);
        this.nearestScopeCache.set(lhs.id, nextScope);
      }
      return nextScope;
    }

    if (stmt.type === 'function_declaration') {
      const nameNode = stmt.childForFieldName('name');
      if (stmt.firstChild?.type === 'local' && nameNode?.type === 'identifier') {
        const nextScope: Scope = { parent: curScope, table: new Map() };
        this.declare(nameNode, 'let', nextScope);
        this.nearestScopeCache.set(nameNode.id, nextScope);
        return nextScope;
      }
      // Non-local function declarations are opaque for body harvesting; prescan name receiver only.
      if (nameNode) this.prescan(nameNode, curScope);
      return curScope;
    }

    if (stmt.type === 'for_statement') {
      const clause = stmt.childForFieldName('clause');
      const body = stmt.childForFieldName('body');
      const binders: SyntaxNode[] = [];
      if (clause?.type === 'for_numeric_clause') {
        const startExpr = clause.childForFieldName('start');
        const endExpr = clause.childForFieldName('end');
        const stepExpr = clause.childForFieldName('step');
        if (startExpr) this.prescan(startExpr, curScope);
        if (endExpr) this.prescan(endExpr, curScope);
        if (stepExpr) this.prescan(stepExpr, curScope);
        const binder = clause.childForFieldName('name');
        if (binder?.type === 'identifier') binders.push(binder);
      } else if (clause?.type === 'for_generic_clause') {
        const exprList = clause.namedChildren.find((c) => c.type === 'expression_list');
        if (exprList) this.prescan(exprList, curScope);
        const varList = clause.namedChildren.find((c) => c.type === 'variable_list');
        for (const n of variableListNames(varList)) {
          if (n.type === 'identifier') binders.push(n);
        }
      }
      const loopScope: Scope = { parent: curScope, table: new Map() };
      this.scopeByNode.set(stmt.id, loopScope);
      for (const binder of binders) {
        this.declare(binder, 'let', loopScope);
        this.nearestScopeCache.set(binder.id, loopScope);
      }
      if (body) this.prescanBlock(body, loopScope);
      return curScope;
    }

    if (stmt.type === 'repeat_statement') {
      const body = stmt.childForFieldName('body');
      const cond = stmt.childForFieldName('condition');
      const endScope = body ? this.prescanBlock(body, curScope) : curScope;
      if (cond) this.prescan(cond, endScope);
      return curScope;
    }

    if (stmt.type === 'while_statement') {
      const cond = stmt.childForFieldName('condition');
      const body = stmt.childForFieldName('body');
      if (cond) this.prescan(cond, curScope);
      if (body) this.prescanBlock(body, curScope);
      return curScope;
    }

    if (stmt.type === 'do_statement') {
      const body = stmt.childForFieldName('body');
      if (body) this.prescanBlock(body, curScope);
      return curScope;
    }

    if (stmt.type === 'if_statement') {
      const cond = stmt.childForFieldName('condition');
      const cons = stmt.childForFieldName('consequence');
      if (cond) this.prescan(cond, curScope);
      if (cons) this.prescanBlock(cons, curScope);
      for (const child of stmt.namedChildren) {
        if (child.type === 'elseif_statement') {
          const eCond = child.childForFieldName('condition');
          const eCons = child.childForFieldName('consequence');
          if (eCond) this.prescan(eCond, curScope);
          if (eCons) this.prescanBlock(eCons, curScope);
        } else if (child.type === 'else_statement') {
          const eBody = child.childForFieldName('body');
          if (eBody) this.prescanBlock(eBody, curScope);
        }
      }
      return curScope;
    }

    this.prescan(stmt, curScope);
    return curScope;
  }

  protected prescan(node: SyntaxNode, scope: Scope): void {
    if (LUA_OPAQUE_FUNCTIONS.has(node.type)) return;
    this.nearestScopeCache.set(node.id, scope);
    for (const child of node.namedChildren) {
      if (child.type === 'comment') continue;
      this.prescan(child, scope);
    }
  }

  /** True when `name` is shadowed by a local/param binding visible at `node`. */
  isLexicallyShadowed(node: SyntaxNode, name: string): boolean {
    let scope: Scope | null = this.nearestScopeCache.get(node.id) ?? null;
    if (!scope) {
      for (let p: SyntaxNode | null = node; p; p = p.parent) {
        scope = this.scopeByNode.get(p.id) ?? this.nearestScopeCache.get(p.id) ?? null;
        if (scope) break;
        if (p.id === this.fnId) {
          scope = this.root;
          break;
        }
      }
    }
    for (let s: Scope | null = scope; s; s = s.parent) {
      if (s.table.has(name)) return true;
    }
    return false;
  }

  /** ENTRY-block facts for explicit parameters (and implicit colon `self`). */
  paramsFacts(): StatementFacts | undefined {
    const defs: number[] = [];
    for (let i = 0; i < this.bindings.length; i++) {
      const b = this.bindings[i];
      if (
        b.kind === 'param' ||
        (b.name === 'self' &&
          b.declLine === this.fnNode.startPosition.row + 1 &&
          b.declColumn === this.fnNode.startPosition.column)
      ) {
        defs.push(i);
      }
    }
    if (defs.length === 0) return undefined;
    return {
      line: this.fnNode.startPosition.row + 1,
      defs,
      uses: [],
    };
  }

  /** Harvest def/use + call-site facts for a non-control statement. */
  harvestStatement(stmt: SyntaxNode): StatementFacts {
    const acc = new CallSiteFactAccumulator(stmt.startPosition.row + 1);
    this.walkStatement(stmt, acc);
    return acc.finish();
  }

  /** Harvest def/use + call-site facts for an expression (conditions, return values, for bounds/iters). */
  harvestExpr(expr: SyntaxNode): StatementFacts {
    const acc = new CallSiteFactAccumulator(expr.startPosition.row + 1);
    this.walkExpr(expr, acc);
    return acc.finish();
  }

  /** Harvest facts for `for` loop binder declarations (`i` or `k, v`). */
  harvestForBinders(forNode: SyntaxNode): StatementFacts {
    const acc = new CallSiteFactAccumulator(forNode.startPosition.row + 1);
    const clause = forNode.childForFieldName('clause');
    if (clause?.type === 'for_numeric_clause') {
      const name = clause.childForFieldName('name');
      if (name?.type === 'identifier') this.def(name, acc);
    } else if (clause?.type === 'for_generic_clause') {
      const varList = clause.namedChildren.find((c) => c.type === 'variable_list');
      for (const n of variableListNames(varList)) {
        if (n.type === 'identifier') this.def(n, acc);
      }
    }
    return acc.finish();
  }

  /** Harvest facts for `for` loop init/iterator expressions (evaluated in outer scope before loop entry). */
  harvestForInit(forNode: SyntaxNode): StatementFacts {
    const acc = new CallSiteFactAccumulator(forNode.startPosition.row + 1);
    const clause = forNode.childForFieldName('clause');
    if (clause?.type === 'for_numeric_clause') {
      const startExpr = clause.childForFieldName('start');
      const endExpr = clause.childForFieldName('end');
      const stepExpr = clause.childForFieldName('step');
      if (startExpr) this.walkExpr(startExpr, acc);
      if (endExpr) this.walkExpr(endExpr, acc);
      if (stepExpr) this.walkExpr(stepExpr, acc);
    } else if (clause?.type === 'for_generic_clause') {
      const exprList = clause.namedChildren.find((c) => c.type === 'expression_list');
      for (const val of expressionListValues(exprList)) {
        this.walkExpr(val, acc);
      }
    }
    return acc.finish();
  }

  private walkStatement(stmt: SyntaxNode, acc: FactAccumulator): void {
    switch (stmt.type) {
      case 'variable_declaration': {
        const assign = stmt.namedChildren.find((c) => c.type === 'assignment_statement');
        if (assign) {
          this.walkAssignment(assign, acc);
        } else {
          const varList = stmt.namedChildren.find((c) => c.type === 'variable_list');
          for (const lhs of variableListNames(varList)) {
            if (lhs.type === 'identifier') this.def(lhs, acc);
          }
        }
        return;
      }
      case 'assignment_statement': {
        this.walkAssignment(stmt, acc);
        return;
      }
      case 'function_declaration': {
        const nameNode = stmt.childForFieldName('name');
        if (nameNode?.type === 'identifier') {
          this.def(nameNode, acc);
        } else if (
          nameNode?.type === 'dot_index_expression' ||
          nameNode?.type === 'method_index_expression'
        ) {
          const tbl = nameNode.childForFieldName('table');
          if (tbl) this.walkExpr(tbl, acc);
        }
        return;
      }
      case 'return_statement': {
        const exprList = stmt.namedChildren.find((c) => c.type === 'expression_list');
        for (const val of expressionListValues(exprList)) {
          this.walkExpr(val, acc);
        }
        return;
      }
      case 'function_call': {
        this.walkCall(stmt, acc);
        return;
      }
      case 'empty_statement':
      case 'break_statement':
      case 'goto_statement':
      case 'label_statement':
        return;
      default:
        this.walkExpr(stmt, acc);
    }
  }

  private walkAssignment(assign: SyntaxNode, acc: FactAccumulator): void {
    const { varList, exprList } = assignmentLists(assign);
    const lhsList = variableListNames(varList);
    const rhsList = expressionListValues(exprList);

    // Pre-register `resultDefTargets` for call expressions assigned to bare identifier LHS targets.
    if (rhsList.length === 1 && rhsList[0].type === 'function_call') {
      const targets: number[] = [];
      for (const lhs of lhsList) {
        if (lhs.type === 'identifier') targets.push(this.resolve(lhs));
      }
      if (targets.length > 0) this.resultDefTargets.set(rhsList[0].id, targets);
    } else {
      const count = Math.min(lhsList.length, rhsList.length);
      for (let i = 0; i < count; i++) {
        const lhs = lhsList[i];
        const rhs = rhsList[i];
        if (lhs.type === 'identifier' && rhs.type === 'function_call') {
          this.resultDefTargets.set(rhs.id, [this.resolve(lhs)]);
        }
      }
    }

    // 1. Walk RHS values first.
    for (const rhs of rhsList) {
      this.walkExpr(rhs, acc);
    }

    // 2. Walk LHS targets: scalar defs for bare identifiers; receiver/index uses ONLY for member/bracket stores.
    for (const lhs of lhsList) {
      if (lhs.type === 'identifier') {
        this.def(lhs, acc);
      } else if (lhs.type === 'dot_index_expression') {
        const tbl = lhs.childForFieldName('table');
        if (tbl) this.walkExpr(tbl, acc);
      } else if (lhs.type === 'bracket_index_expression') {
        const tbl = lhs.childForFieldName('table');
        const idx = lhs.childForFieldName('field');
        if (tbl) this.walkExpr(tbl, acc);
        if (idx) this.walkExpr(idx, acc);
      }
    }
  }

  private walkExpr(node: SyntaxNode, acc: FactAccumulator): void {
    if (LUA_OPAQUE_FUNCTIONS.has(node.type)) return;
    switch (node.type) {
      case 'identifier':
        this.use(node, acc);
        return;
      case 'nil':
      case 'false':
      case 'true':
      case 'number':
      case 'string':
      case 'vararg_expression':
      case 'comment':
        return;
      case 'parenthesized_expression': {
        const inner = node.namedChildren[0];
        if (inner) this.walkExpr(inner, acc);
        return;
      }
      case 'unary_expression': {
        const operand = node.childForFieldName('operand');
        if (operand) this.walkExpr(operand, acc);
        return;
      }
      case 'binary_expression': {
        const op = node.childForFieldName('operator')?.text;
        const left = node.childForFieldName('left');
        const right = node.childForFieldName('right');
        if (left) this.walkExpr(left, acc);
        if (right) {
          if (op === 'and' || op === 'or') {
            this.conditional(() => this.walkExpr(right, acc));
          } else {
            this.walkExpr(right, acc);
          }
        }
        return;
      }
      case 'dot_index_expression':
      case 'bracket_index_expression': {
        this.walkMemberChain(node, acc, false);
        return;
      }
      case 'function_call': {
        this.walkCall(node, acc);
        return;
      }
      case 'table_constructor': {
        for (const field of node.namedChildren) {
          if (field.type !== 'field') continue;
          const fname = field.childForFieldName('name');
          const fval = field.childForFieldName('value');
          // Bracketed dynamic key `[expr] = val` evaluates `expr` (including `[ident]`);
          // bare identifier key `k = val` is a literal label.
          if (fname) {
            let isBracketed = false;
            for (let i = 0; i < field.childCount; i++) {
              const c = field.child(i);
              if (!c || c.id === fname.id) break;
              if (c.type === '[') {
                isBracketed = true;
                break;
              }
            }
            if (isBracketed || fname.type !== 'identifier') {
              this.walkExpr(fname, acc);
            }
          }
          if (fval) this.walkExpr(fval, acc);
        }
        return;
      }
      default: {
        for (const child of node.namedChildren) {
          if (child.type !== 'comment') this.walkExpr(child, acc);
        }
      }
    }
  }

  /**
   * Unwind a Lua member/index chain (`ngx.var.http_user_agent`, `a["c"]`, `os.execute`)
   * and lower through shared `finalizeChain`.
   */
  private walkMemberChain(
    node: SyntaxNode,
    acc: FactAccumulator,
    skipFinalRead: boolean,
  ): { path?: string; rootIdx?: number } {
    const accesses: string[] = [];
    let cur: SyntaxNode = node;
    const dynamicIndexExprs: SyntaxNode[] = [];

    while (
      cur.type === 'dot_index_expression' ||
      cur.type === 'method_index_expression' ||
      cur.type === 'bracket_index_expression'
    ) {
      const table = cur.childForFieldName('table');
      if (!table) break;
      if (cur.type === 'dot_index_expression') {
        const fld = cur.childForFieldName('field')?.text ?? '';
        accesses.unshift(fld);
      } else if (cur.type === 'method_index_expression') {
        const meth = cur.childForFieldName('method')?.text ?? '';
        accesses.unshift(meth);
      } else {
        const idxExpr = cur.childForFieldName('field');
        const lit = idxExpr?.type === 'string' ? decodeLuaStringLiteral(idxExpr) : null;
        if (lit !== null) {
          accesses.unshift(lit);
        } else {
          accesses.unshift('');
          if (idxExpr) dynamicIndexExprs.push(idxExpr);
        }
      }
      cur = table;
    }

    const res = finalizeChain(acc, cur, accesses, skipFinalRead, (t) => t === 'identifier', {
      resolve: (n) => this.resolve(n),
      walkRoot: (n) => this.walkExpr(n, acc),
    });

    for (const idxExpr of dynamicIndexExprs) {
      this.walkExpr(idxExpr, acc);
    }

    return res;
  }

  private walkCall(call: SyntaxNode, acc: FactAccumulator): void {
    const at: readonly [number, number] | undefined = isLuaStaticImportCall(call)
      ? undefined
      : [call.startPosition.row + 1, call.startPosition.column];
    const siteIdx = acc.openCallSite('call', at);
    acc.pushFrame(siteIdx);
    try {
      const callee = call.childForFieldName('name');
      if (callee) {
        if (callee.type === 'identifier') {
          acc.setSiteCallee(siteIdx, callee.text);
          acc.addUseWithoutOccurrence(this.resolve(callee));
        } else if (
          callee.type === 'dot_index_expression' ||
          callee.type === 'method_index_expression' ||
          callee.type === 'bracket_index_expression'
        ) {
          const chain = this.walkMemberChain(callee, acc, true);
          if (chain.path) acc.setSiteCallee(siteIdx, chain.path);
          if (chain.rootIdx !== undefined) acc.setSiteReceiver(siteIdx, chain.rootIdx);
        } else {
          this.walkExpr(callee, acc);
        }
      }

      const args = getLuaCallArguments(call);
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg.type === 'vararg_expression') {
          acc.setSiteSpread(siteIdx, i);
        } else {
          acc.setFrameArg(i);
          this.walkExpr(arg, acc);
        }
      }

      const resultDefs = this.resultDefTargets.get(call.id);
      if (resultDefs && resultDefs.length > 0) {
        acc.setSiteResultDefs(siteIdx, resultDefs);
      }
    } finally {
      acc.popFrame();
    }
  }
}
