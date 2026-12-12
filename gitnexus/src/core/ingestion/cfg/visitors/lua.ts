/**
 * Lua CFG visitor (`createLuaCfgVisitor`).
 *
 * Lowers Lua `function_declaration` and `function_definition` bodies into
 * JSON-plain `FunctionCfg`s via `CfgBuilder` + `LuaHarvester`:
 *  - `if` / `elseif` / `else` -> `cond-true` / `cond-false`
 *  - `while` -> header (`cond-true` body, `cond-false` exit), body (`loop-back` header)
 *  - `repeat ... until` -> body -> condBlock (`cond-true` [CDG T] exit, `loop-back` [CDG F] body)
 *  - `for` numeric & generic -> init -> header (`cond-true` binders+body, `cond-false` exit)
 *  - `do ... end` -> scoped sequence
 *  - `break` / `return` / unshadowed `error()` (`throw` -> EXIT)
 *  - `goto L` / `::L::` -> wired via `labelBlocks` + `pendingGotos`; unresolved label throws `UnsupportedLuaCfg`
 */

import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { CfgBuilder } from '../cfg-builder.js';
import { ControlFlowContext } from '../control-flow-context.js';
import type { TraversalResult } from '../traversal-result.js';
import type { CfgVisitor, FunctionCfg } from '../types.js';
import { LuaHarvester } from './lua-harvest.js';

export class UnsupportedLuaCfg extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedLuaCfg';
  }
}

type SeqResult = TraversalResult | null;

const CONTROL_STMT_TYPES = new Set([
  'if_statement',
  'while_statement',
  'repeat_statement',
  'for_statement',
  'do_statement',
  'break_statement',
  'return_statement',
  'goto_statement',
  'label_statement',
]);

interface LabelScope {
  readonly parent: LabelScope | null;
  readonly labels: Map<string, number>;
}

class LuaCfgWalk {
  private currentLabelScope: LabelScope | null = null;
  private readonly pendingGotos: {
    readonly from: number;
    readonly label: string;
    readonly scope: LabelScope;
  }[] = [];

  constructor(
    private readonly builder: CfgBuilder,
    private readonly harvest: LuaHarvester,
    private readonly ctx: ControlFlowContext,
  ) {}

  private isUnshadowedErrorCall(stmt: SyntaxNode): boolean {
    if (stmt.type !== 'function_call') return false;
    const callee = stmt.childForFieldName('name');
    if (callee?.type !== 'identifier' || callee.text !== 'error') return false;
    return !this.harvest.isLexicallyShadowed(callee, 'error');
  }

  private statementsOf(block: SyntaxNode): SyntaxNode[] {
    return block.namedChildren.filter((c) => c.type !== 'comment');
  }

  private append(first: SeqResult, next: SeqResult): SeqResult {
    if (!first) return next;
    if (!next) return first;
    this.builder.connect(first.exits, next.entry, 'seq');
    return { entry: first.entry, exits: next.exits };
  }

  visitBlock(block: SyntaxNode | null | undefined): SeqResult {
    if (!block) return null;
    return this.builder.withNesting(() => {
      const prevLabelScope = this.currentLabelScope;
      const blockLabelScope: LabelScope = { parent: prevLabelScope, labels: new Map() };
      this.currentLabelScope = blockLabelScope;
      try {
        const stmts = this.statementsOf(block);
        let seq: SeqResult = null;
        let currentBlockIdx: number | null = null;

        const flushOpenBlock = (): void => {
          if (currentBlockIdx !== null) {
            seq = this.append(seq, { entry: currentBlockIdx, exits: [currentBlockIdx] });
            currentBlockIdx = null;
          }
        };

        for (const stmt of stmts) {
          if (CONTROL_STMT_TYPES.has(stmt.type) || this.isUnshadowedErrorCall(stmt)) {
            flushOpenBlock();
            const lowered = this.visitControlStatement(stmt);
            seq = this.append(seq, lowered);
            continue;
          }

          const facts = this.harvest.harvestStatement(stmt);
          const startLine = stmt.startPosition.row + 1;
          const endLine = stmt.endPosition.row + 1;
          if (currentBlockIdx === null) {
            currentBlockIdx = this.builder.newBlock(startLine, endLine, stmt.text, 'normal', facts);
          } else {
            this.builder.extendBlock(currentBlockIdx, endLine, stmt.text, facts);
          }
        }

        flushOpenBlock();
        return seq;
      } finally {
        this.currentLabelScope = prevLabelScope;
      }
    });
  }

  private visitControlStatement(stmt: SyntaxNode): SeqResult {
    switch (stmt.type) {
      case 'if_statement':
        return this.visitIf(stmt);
      case 'while_statement':
        return this.visitWhile(stmt);
      case 'repeat_statement':
        return this.visitRepeat(stmt);
      case 'for_statement':
        return this.visitFor(stmt);
      case 'do_statement':
        return this.visitBlock(stmt.childForFieldName('body'));
      case 'break_statement': {
        const blk = this.builder.newBlock(
          stmt.startPosition.row + 1,
          stmt.endPosition.row + 1,
          stmt.text,
        );
        const res = this.ctx.resolveBreak();
        if (res !== undefined) {
          this.builder.edge(blk, res.target, 'break');
        }
        return { entry: blk, exits: [] };
      }
      case 'return_statement': {
        const facts = this.harvest.harvestStatement(stmt);
        const blk = this.builder.newBlock(
          stmt.startPosition.row + 1,
          stmt.endPosition.row + 1,
          stmt.text,
          'normal',
          facts,
        );
        this.builder.edge(blk, this.builder.exitIndex, 'return');
        return { entry: blk, exits: [] };
      }
      case 'function_call': {
        // Unshadowed `error(...)` -> `throw` edge to EXIT.
        const facts = this.harvest.harvestStatement(stmt);
        const blk = this.builder.newBlock(
          stmt.startPosition.row + 1,
          stmt.endPosition.row + 1,
          stmt.text,
          'normal',
          facts,
        );
        this.builder.edge(blk, this.builder.exitIndex, 'throw');
        return { entry: blk, exits: [] };
      }
      case 'label_statement': {
        const labelId = stmt.namedChildren.find((c) => c.type === 'identifier')?.text;
        const blk = this.builder.newBlock(
          stmt.startPosition.row + 1,
          stmt.endPosition.row + 1,
          stmt.text,
        );
        if (labelId && this.currentLabelScope) {
          this.currentLabelScope.labels.set(labelId, blk);
        }
        return { entry: blk, exits: [blk] };
      }
      case 'goto_statement': {
        const labelId = stmt.namedChildren.find((c) => c.type === 'identifier')?.text;
        const blk = this.builder.newBlock(
          stmt.startPosition.row + 1,
          stmt.endPosition.row + 1,
          stmt.text,
        );
        if (!labelId || !this.currentLabelScope) {
          throw new UnsupportedLuaCfg('goto statement missing label identifier');
        }
        this.pendingGotos.push({ from: blk, label: labelId, scope: this.currentLabelScope });
        return { entry: blk, exits: [] };
      }
      default:
        return null;
    }
  }

  private visitIf(stmt: SyntaxNode): SeqResult {
    const branches: { readonly cond: SyntaxNode; readonly body: SyntaxNode | null }[] = [];
    const mainCond = stmt.childForFieldName('condition');
    if (mainCond) {
      branches.push({ cond: mainCond, body: stmt.childForFieldName('consequence') });
    }
    let elseBody: SyntaxNode | null = null;
    for (const child of stmt.namedChildren) {
      if (child.type === 'elseif_statement') {
        const c = child.childForFieldName('condition');
        if (c) branches.push({ cond: c, body: child.childForFieldName('consequence') });
      } else if (child.type === 'else_statement') {
        elseBody = child.childForFieldName('body');
      }
    }

    if (branches.length === 0) return null;

    const mergeIdx = this.builder.newBlock(stmt.endPosition.row + 1, stmt.endPosition.row + 1, '');
    let firstEntry = -1;
    let prevFalseFrom: number | null = null;

    for (const br of branches) {
      const condFacts = this.harvest.harvestExpr(br.cond);
      const condIdx = this.builder.newBlock(
        br.cond.startPosition.row + 1,
        br.cond.endPosition.row + 1,
        br.cond.text,
        'normal',
        condFacts,
      );
      if (firstEntry < 0) firstEntry = condIdx;
      if (prevFalseFrom !== null) {
        this.builder.edge(prevFalseFrom, condIdx, 'cond-false');
      }

      const consRes = this.visitBlock(br.body);
      if (consRes) {
        this.builder.edge(condIdx, consRes.entry, 'cond-true');
        this.builder.connect(consRes.exits, mergeIdx, 'seq');
      } else {
        this.builder.edge(condIdx, mergeIdx, 'cond-true');
      }

      prevFalseFrom = condIdx;
    }

    if (prevFalseFrom !== null) {
      const elseRes = elseBody ? this.visitBlock(elseBody) : null;
      if (elseRes) {
        this.builder.edge(prevFalseFrom, elseRes.entry, 'cond-false');
        this.builder.connect(elseRes.exits, mergeIdx, 'seq');
      } else {
        this.builder.edge(prevFalseFrom, mergeIdx, 'cond-false');
      }
    }

    return { entry: firstEntry, exits: [mergeIdx] };
  }

  private visitWhile(stmt: SyntaxNode): SeqResult {
    const cond = stmt.childForFieldName('condition');
    const body = stmt.childForFieldName('body');
    const condFacts = cond ? this.harvest.harvestExpr(cond) : undefined;
    const hdrIdx = this.builder.newBlock(
      (cond ?? stmt).startPosition.row + 1,
      (cond ?? stmt).endPosition.row + 1,
      cond?.text ?? 'while',
      'normal',
      condFacts,
    );
    const exitIdx = this.builder.newBlock(stmt.endPosition.row + 1, stmt.endPosition.row + 1, '');

    // Structural false escape guarantees EXIT stays reverse-reachable (even for `while true do`).
    this.builder.edge(hdrIdx, exitIdx, 'cond-false');

    this.ctx.pushLoop(hdrIdx, exitIdx);
    const bodyRes = this.visitBlock(body);
    this.ctx.pop();

    if (bodyRes) {
      this.builder.edge(hdrIdx, bodyRes.entry, 'cond-true');
      this.builder.connect(bodyRes.exits, hdrIdx, 'loop-back');
    } else {
      this.builder.edge(hdrIdx, hdrIdx, 'loop-back');
    }

    return { entry: hdrIdx, exits: [exitIdx] };
  }

  private visitRepeat(stmt: SyntaxNode): SeqResult {
    const body = stmt.childForFieldName('body');
    const cond = stmt.childForFieldName('condition');
    const exitIdx = this.builder.newBlock(stmt.endPosition.row + 1, stmt.endPosition.row + 1, '');
    const condFacts = cond ? this.harvest.harvestExpr(cond) : undefined;
    const condIdx = this.builder.newBlock(
      (cond ?? stmt).startPosition.row + 1,
      (cond ?? stmt).endPosition.row + 1,
      cond?.text ?? 'until',
      'normal',
      condFacts,
    );

    this.ctx.pushLoop(condIdx, exitIdx);
    const bodyRes = this.visitBlock(body);
    this.ctx.pop();

    const bodyEntry = bodyRes ? bodyRes.entry : condIdx;
    if (bodyRes) {
      this.builder.connect(bodyRes.exits, condIdx, 'seq');
    }

    // Lua `repeat body until cond`: cond-true EXITS (CDG T), cond-false LOOPS BACK (CDG F).
    this.builder.edge(condIdx, exitIdx, 'cond-true');
    this.builder.edge(condIdx, bodyEntry, 'loop-back');

    return { entry: bodyEntry, exits: [exitIdx] };
  }

  private visitFor(stmt: SyntaxNode): SeqResult {
    const clause = stmt.childForFieldName('clause');
    const body = stmt.childForFieldName('body');

    const initFacts = this.harvest.harvestForInit(stmt);
    const initIdx = this.builder.newBlock(
      (clause ?? stmt).startPosition.row + 1,
      (clause ?? stmt).endPosition.row + 1,
      clause?.text ?? 'for',
      'normal',
      initFacts,
    );

    const hdrIdx = this.builder.newBlock(
      (clause ?? stmt).startPosition.row + 1,
      (clause ?? stmt).endPosition.row + 1,
      '',
    );
    const exitIdx = this.builder.newBlock(stmt.endPosition.row + 1, stmt.endPosition.row + 1, '');

    this.builder.edge(initIdx, hdrIdx, 'seq');
    this.builder.edge(hdrIdx, exitIdx, 'cond-false');

    const binderFacts = this.harvest.harvestForBinders(stmt);
    const binderIdx = this.builder.newBlock(
      (clause ?? stmt).startPosition.row + 1,
      (clause ?? stmt).endPosition.row + 1,
      '',
      'normal',
      binderFacts,
    );

    this.ctx.pushLoop(hdrIdx, exitIdx);
    const bodyRes = this.visitBlock(body);
    this.ctx.pop();

    this.builder.edge(hdrIdx, binderIdx, 'cond-true');
    if (bodyRes) {
      this.builder.edge(binderIdx, bodyRes.entry, 'seq');
      this.builder.connect(bodyRes.exits, hdrIdx, 'loop-back');
    } else {
      this.builder.edge(binderIdx, hdrIdx, 'loop-back');
    }

    return { entry: initIdx, exits: [exitIdx] };
  }

  resolvePendingGotos(): void {
    for (const g of this.pendingGotos) {
      let target: number | undefined;
      let scope: LabelScope | null = g.scope;
      while (scope !== null) {
        const hit = scope.labels.get(g.label);
        if (hit !== undefined) {
          target = hit;
          break;
        }
        scope = scope.parent;
      }
      if (target === undefined) {
        throw new UnsupportedLuaCfg(`Unresolved Lua goto label '${g.label}'`);
      }
      this.builder.edge(g.from, target, 'seq');
    }
  }
}

function lowerLuaFunctionBody(
  fnNode: SyntaxNode,
  harvester: LuaHarvester,
  builder: CfgBuilder,
  ctx: ControlFlowContext,
): void {
  const paramsFacts = harvester.paramsFacts();
  if (paramsFacts) {
    builder.attachFacts(builder.entryIndex, paramsFacts);
  }
  const walker = new LuaCfgWalk(builder, harvester, ctx);
  const body = fnNode.childForFieldName('body');
  const bodyRes = walker.visitBlock(body);
  walker.resolvePendingGotos();

  if (bodyRes) {
    builder.edge(builder.entryIndex, bodyRes.entry, 'seq');
    builder.connect(bodyRes.exits, builder.exitIndex, 'seq');
  } else {
    builder.edge(builder.entryIndex, builder.exitIndex, 'seq');
  }
}

export function createLuaCfgVisitor(): CfgVisitor<SyntaxNode> {
  return {
    isFunction: (node) =>
      node.type === 'function_declaration' || node.type === 'function_definition',
    buildFunctionCfg(fnNode, filePath): FunctionCfg | undefined {
      if (fnNode.hasError) return undefined;
      const harvester = new LuaHarvester(fnNode);
      const builder = new CfgBuilder(
        filePath,
        fnNode.startPosition.row + 1,
        fnNode.endPosition.row + 1,
        fnNode.startPosition.column,
      );
      const ctx = new ControlFlowContext();
      lowerLuaFunctionBody(fnNode, harvester, builder, ctx);
      return builder.finish(harvester.bindingTable());
    },
  };
}
