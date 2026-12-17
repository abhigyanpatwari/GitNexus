/**
 * PL/SQL subprogram and trigger bodies → the shared serializable CFG.
 *
 * Built from the ANTLR parse tree while facts are extracted, so a `--pdg` run
 * parses each source once. One CFG per definition that has a `BEGIN … END`
 * body; a nested subprogram gets its own CFG and is invisible to its parent
 * (it lives in the declaration section, which is not walked).
 *
 * Edge kinds follow the tree-sitter visitors:
 *  - `IF` / `ELSIF` / searched `CASE` → `cond-true` / `cond-false`
 *  - simple `CASE` → `switch-case` from the selector to every arm
 *  - loops → `cond-true` into a `WHILE`/`FOR` body, `cond-false` out of it;
 *    the `END LOOP` line is a latch block that carries the `loop-back` edge
 *  - `EXIT [WHEN]` → `break`, `CONTINUE [WHEN]` → `continue`, both by label
 *    when one is written; the untaken leg of a `WHEN` is `cond-false`
 *  - `RETURN` → `return` to EXIT
 *  - `GOTO` → `seq` to the label (forward or backward); a label this
 *    subprogram does not declare routes to EXIT
 *  - `RAISE` → `throw` to the enclosing handler section, else to EXIT
 *  - `BEGIN … EXCEPTION … END`: every block of the protected statements has a
 *    `throw` edge to an `EXCEPTION` dispatch block, which reaches each
 *    handler by `switch-case`. Without `WHEN OTHERS` the dispatch block also
 *    throws outwards. Handlers run outside the region they belong to.
 *  - `CASE` without `ELSE` raises CASE_NOT_FOUND: a `throw` edge from the
 *    selector (simple) or from the last `WHEN` (searched).
 *
 * Not modelled: def/use facts and call sites (blocks carry no `statements`),
 * initialisers in declaration sections, exceptions raised implicitly outside
 * a block that has handlers, package initialisation blocks and anonymous
 * blocks (neither has a Function node to own the graph).
 */

import { ParserRuleContext, TerminalNode, type Token } from 'antlr4ng';
import { CfgBuilder } from '../cfg/cfg-builder.js';
import type { CfgEdgeKind, FunctionCfg } from '../cfg/types.js';
import { PlSqlParser as P } from './generated/PlSqlParser.js';
import { normaliseIdentifier } from './names.js';

/** A dangling exit: the edge it becomes once the next block exists. */
interface Pred {
  readonly from: number;
  readonly kind: CfgEdgeKind;
}

interface LoopFrame {
  readonly labels: readonly string[];
  readonly header: number;
  readonly breaks: Pred[];
}

/** Statements guarded by one `EXCEPTION` section. */
interface ProtectedRegion {
  readonly dispatch: number;
  readonly blocks: Set<number>;
}

function childRule(ctx: ParserRuleContext, rule: number): ParserRuleContext | undefined {
  for (const c of ctx.children)
    if (c instanceof ParserRuleContext && c.ruleIndex === rule) return c;
  return undefined;
}

function childRules(ctx: ParserRuleContext, rule: number): ParserRuleContext[] {
  return ctx.children.filter(
    (c): c is ParserRuleContext => c instanceof ParserRuleContext && c.ruleIndex === rule,
  );
}

function firstRuleChild(ctx: ParserRuleContext): ParserRuleContext | undefined {
  for (const c of ctx.children) if (c instanceof ParserRuleContext) return c;
  return undefined;
}

interface Fragment {
  readonly startLine: number;
  readonly endLine: number;
  readonly text: string;
}

/** Source characters `from..to` (inclusive char offsets) of the token's input. */
function fragment(start: Token, from: number, to: number): Fragment {
  const text = (start.inputStream?.getTextFromRange(from, to) ?? '').trimEnd();
  const breaks = text.split('\n').length - 1;
  return { startLine: start.line, endLine: start.line + breaks, text };
}

/** The whole statement. */
function fragmentOf(ctx: ParserRuleContext): Fragment {
  const start = ctx.start!;
  return fragment(start, start.start, (ctx.stop ?? start).stop);
}

/** A compound statement's header: everything before its first nested part. */
function headerOf(ctx: ParserRuleContext, firstPart: ParserRuleContext): Fragment {
  const start = ctx.start!;
  return fragment(start, start.start, firstPart.start!.start - 1);
}

class FlowWalk {
  /** Block that the next straight-line statement may extend. */
  private open: number | undefined;
  private readonly loops: LoopFrame[] = [];
  private readonly regions: ProtectedRegion[] = [];
  private readonly labelBlocks = new Map<string, number>();
  private readonly pendingGotos = new Map<string, number[]>();
  /** Labels written before the statement about to be placed. */
  private pendingLabels: string[] = [];

  constructor(private readonly builder: CfgBuilder) {}

  // ── blocks ──

  private wire(preds: readonly Pred[], to: number): void {
    for (const p of preds) this.builder.edge(p.from, to, p.kind);
  }

  private newBlock(f: Fragment, preds: readonly Pred[]): number {
    const index = this.builder.newBlock(f.startLine, f.endLine, f.text);
    this.regions.at(-1)?.blocks.add(index);
    this.wire(preds, index);
    for (const label of this.pendingLabels) {
      if (!this.labelBlocks.has(label)) this.labelBlocks.set(label, index);
      for (const from of this.pendingGotos.get(label) ?? []) this.builder.edge(from, index, 'seq');
      this.pendingGotos.delete(label);
    }
    this.pendingLabels = [];
    this.open = index;
    return index;
  }

  /** Append to the open block when control falls straight into it, else start one. */
  private place(f: Fragment, preds: readonly Pred[]): number {
    const only = preds.length === 1 ? preds[0]! : undefined;
    if (
      this.pendingLabels.length === 0 &&
      only?.kind === 'seq' &&
      only.from === this.open &&
      this.open !== undefined
    ) {
      this.builder.extendBlock(this.open, f.endLine, f.text);
      return this.open;
    }
    return this.newBlock(f, preds);
  }

  private close(): void {
    this.open = undefined;
  }

  private handlerTarget(): number {
    return this.regions.at(-1)?.dispatch ?? this.builder.exitIndex;
  }

  private takeLabel(ctx: ParserRuleContext): void {
    const declared = childRule(ctx, P.RULE_label_declaration);
    const name = declared && childRule(declared, P.RULE_label_name);
    if (name) this.pendingLabels.push(normaliseIdentifier(name.getText()));
  }

  private frameFor(ctx: ParserRuleContext): LoopFrame | undefined {
    const label = childRule(ctx, P.RULE_label_name);
    if (!label) return this.loops.at(-1);
    const name = normaliseIdentifier(label.getText());
    for (let i = this.loops.length - 1; i >= 0; i--)
      if (this.loops[i]!.labels.includes(name)) return this.loops[i];
    return undefined;
  }

  // ── statements ──

  seq(ctx: ParserRuleContext, preds: readonly Pred[]): Pred[] {
    return this.builder.withNesting(() => {
      let current = [...preds];
      for (const child of ctx.children) {
        if (!(child instanceof ParserRuleContext)) continue;
        if (child.ruleIndex === P.RULE_label_declaration) {
          const name = childRule(child, P.RULE_label_name);
          if (name) this.pendingLabels.push(normaliseIdentifier(name.getText()));
        } else if (child.ruleIndex === P.RULE_statement) {
          current = this.statement(child, current);
        }
      }
      return current;
    });
  }

  private statement(ctx: ParserRuleContext, preds: readonly Pred[]): Pred[] {
    const inner = firstRuleChild(ctx);
    if (!inner) return [...preds];
    switch (inner.ruleIndex) {
      case P.RULE_body:
        return this.body(inner, preds);
      case P.RULE_block: {
        const body = childRule(inner, P.RULE_body);
        return body ? this.body(body, preds) : [...preds];
      }
      case P.RULE_if_statement:
        return this.ifStatement(inner, preds);
      case P.RULE_loop_statement:
        return this.loopStatement(inner, preds);
      case P.RULE_case_statement: {
        const kind = firstRuleChild(inner);
        return kind ? this.caseStatement(kind, preds) : [...preds];
      }
      case P.RULE_exit_statement:
      case P.RULE_continue_statement:
        return this.loopJump(inner, preds);
      case P.RULE_goto_statement:
        return this.gotoStatement(inner, preds);
      case P.RULE_return_statement: {
        const at = this.jump(inner, preds);
        this.builder.edge(at, this.builder.exitIndex, 'return');
        return [];
      }
      case P.RULE_raise_statement: {
        const at = this.jump(inner, preds);
        this.builder.edge(at, this.handlerTarget(), 'throw');
        return [];
      }
      default:
        return [{ from: this.place(fragmentOf(inner), preds), kind: 'seq' }];
    }
  }

  /** Place a statement that ends its block. */
  private jump(ctx: ParserRuleContext, preds: readonly Pred[]): number {
    const at = this.place(fragmentOf(ctx), preds);
    this.close();
    return at;
  }

  private ifStatement(ctx: ParserRuleContext, preds: readonly Pred[]): Pred[] {
    const thenSeq = childRule(ctx, P.RULE_seq_of_statements);
    if (!thenSeq) return [{ from: this.place(fragmentOf(ctx), preds), kind: 'seq' }];
    const test = this.place(headerOf(ctx, thenSeq), preds);
    this.close();
    const exits = this.seq(thenSeq, [{ from: test, kind: 'cond-true' }]);
    this.close();
    let untaken: Pred[] = [{ from: test, kind: 'cond-false' }];
    for (const elsif of childRules(ctx, P.RULE_elsif_part)) {
      const elsifSeq = childRule(elsif, P.RULE_seq_of_statements);
      if (!elsifSeq) continue;
      const elsifTest = this.newBlock(headerOf(elsif, elsifSeq), untaken);
      this.close();
      exits.push(...this.seq(elsifSeq, [{ from: elsifTest, kind: 'cond-true' }]));
      this.close();
      untaken = [{ from: elsifTest, kind: 'cond-false' }];
    }
    const elsePart = childRule(ctx, P.RULE_else_part);
    const elseSeq = elsePart && childRule(elsePart, P.RULE_seq_of_statements);
    if (elseSeq) {
      exits.push(...this.seq(elseSeq, untaken));
      this.close();
    } else exits.push(...untaken);
    return exits;
  }

  private loopStatement(ctx: ParserRuleContext, preds: readonly Pred[]): Pred[] {
    const bodySeq = childRule(ctx, P.RULE_seq_of_statements);
    if (!bodySeq) return [{ from: this.place(fragmentOf(ctx), preds), kind: 'seq' }];
    this.takeLabel(ctx);
    const labels = [...this.pendingLabels];
    const header = this.newBlock(headerOf(ctx, bodySeq), preds);
    this.close();
    const conditional =
      childRule(ctx, P.RULE_condition) !== undefined ||
      childRule(ctx, P.RULE_cursor_loop_param) !== undefined;
    const frame: LoopFrame = { labels, header, breaks: [] };
    this.loops.push(frame);
    const bodyExits = this.seq(bodySeq, [
      { from: header, kind: conditional ? 'cond-true' : 'seq' },
    ]);
    this.loops.pop();
    this.close();
    // `END LOOP [label]`: the latch every completed iteration passes through.
    const bodyStop = bodySeq.stop ?? bodySeq.start!;
    const stop = ctx.stop ?? bodyStop;
    const text = (stop.inputStream?.getTextFromRange(bodyStop.stop + 1, stop.stop) ?? '').trim();
    const latch = this.newBlock({ startLine: stop.line, endLine: stop.line, text }, bodyExits);
    this.builder.edge(latch, header, 'loop-back');
    this.close();
    return [
      ...(conditional ? [{ from: header, kind: 'cond-false' as const }] : []),
      ...frame.breaks,
    ];
  }

  /** `EXIT [label] [WHEN c]` and `CONTINUE [label] [WHEN c]`. */
  private loopJump(ctx: ParserRuleContext, preds: readonly Pred[]): Pred[] {
    const at = this.jump(ctx, preds);
    const frame = this.frameFor(ctx);
    // Outside any loop (or naming an unknown label) the statement is invalid;
    // keep the straight-line flow rather than invent a target.
    if (!frame) return [{ from: at, kind: 'seq' }];
    if (ctx.ruleIndex === P.RULE_exit_statement) frame.breaks.push({ from: at, kind: 'break' });
    else this.builder.edge(at, frame.header, 'continue');
    return childRule(ctx, P.RULE_condition) ? [{ from: at, kind: 'cond-false' }] : [];
  }

  private gotoStatement(ctx: ParserRuleContext, preds: readonly Pred[]): Pred[] {
    const at = this.jump(ctx, preds);
    const label = childRule(ctx, P.RULE_label_name);
    const name = label ? normaliseIdentifier(label.getText()) : undefined;
    const target = name === undefined ? undefined : this.labelBlocks.get(name);
    if (target !== undefined) this.builder.edge(at, target, 'seq');
    else if (name !== undefined) {
      const waiting = this.pendingGotos.get(name);
      if (waiting) waiting.push(at);
      else this.pendingGotos.set(name, [at]);
    } else this.builder.edge(at, this.builder.exitIndex, 'seq');
    return [];
  }

  private caseStatement(ctx: ParserRuleContext, preds: readonly Pred[]): Pred[] {
    const arms = childRules(ctx, P.RULE_case_when_part_statement);
    const firstArm = arms[0];
    if (!firstArm) return [{ from: this.place(fragmentOf(ctx), preds), kind: 'seq' }];
    this.takeLabel(ctx);
    const simple = ctx.ruleIndex === P.RULE_simple_case_statement;
    const selector = this.place(headerOf(ctx, firstArm), preds);
    this.close();
    const exits: Pred[] = [];
    let untaken: Pred[] = [{ from: selector, kind: simple ? 'switch-case' : 'seq' }];
    let lastTest = selector;
    for (const arm of arms) {
      const armSeq = childRule(arm, P.RULE_seq_of_statements);
      if (!armSeq) continue;
      lastTest = this.newBlock(headerOf(arm, armSeq), untaken);
      this.close();
      exits.push(...this.seq(armSeq, [{ from: lastTest, kind: simple ? 'seq' : 'cond-true' }]));
      this.close();
      if (!simple) untaken = [{ from: lastTest, kind: 'cond-false' }];
    }
    const elsePart = childRule(ctx, P.RULE_case_else_part_statement);
    const elseSeq = elsePart && childRule(elsePart, P.RULE_seq_of_statements);
    if (elseSeq) {
      exits.push(...this.seq(elseSeq, untaken));
      this.close();
    } else {
      // No arm matched and no ELSE: CASE_NOT_FOUND.
      this.builder.edge(simple ? selector : lastTest, this.handlerTarget(), 'throw');
    }
    return exits;
  }

  /** `BEGIN statements [EXCEPTION handlers] END`. */
  body(ctx: ParserRuleContext, preds: readonly Pred[]): Pred[] {
    const statements = childRule(ctx, P.RULE_seq_of_statements);
    if (!statements) return [...preds];
    const handlers = childRules(ctx, P.RULE_exception_handler);
    const firstHandler = handlers[0];
    if (!firstHandler) return this.seq(statements, preds);

    // The dispatch block is bookkeeping, not code that can raise: it joins no
    // protected region, and labels written before the block stay with its
    // first statement.
    this.close();
    const keyword = ctx.children.find(
      (c): c is TerminalNode => c instanceof TerminalNode && c.symbol.type === P.EXCEPTION,
    );
    const dispatchLine = keyword?.symbol.line ?? firstHandler.start!.line;
    const dispatch = this.builder.newBlock(dispatchLine, dispatchLine, 'EXCEPTION');

    const region: ProtectedRegion = { dispatch, blocks: new Set() };
    this.regions.push(region);
    const exits = this.seq(statements, preds);
    this.regions.pop();
    this.close();
    for (const block of region.blocks) this.builder.edge(block, dispatch, 'throw');

    let catchesAll = false;
    for (const handler of handlers) {
      const handlerSeq = childRule(handler, P.RULE_seq_of_statements);
      if (!handlerSeq) continue;
      if (
        childRules(handler, P.RULE_exception_name).some(
          (name) => name.getText().toUpperCase() === 'OTHERS',
        )
      )
        catchesAll = true;
      const entry = this.newBlock(headerOf(handler, handlerSeq), [
        { from: dispatch, kind: 'switch-case' },
      ]);
      this.close();
      exits.push(...this.seq(handlerSeq, [{ from: entry, kind: 'seq' }]));
      this.close();
    }
    if (!catchesAll) this.builder.edge(dispatch, this.handlerTarget(), 'throw');
    return exits;
  }

  finish(exits: readonly Pred[]): void {
    this.wire(exits, this.builder.exitIndex);
    for (const sources of this.pendingGotos.values())
      for (const from of sources) this.builder.edge(from, this.builder.exitIndex, 'seq');
    this.pendingGotos.clear();
    this.close();
  }
}

/** `BEGIN … END` bodies of a definition: one, or one per compound-trigger timing point. */
function bodiesOf(ctx: ParserRuleContext): ParserRuleContext[] {
  if (ctx.ruleIndex !== P.RULE_create_trigger) {
    const body = childRule(ctx, P.RULE_body);
    return body ? [body] : [];
  }
  const triggerBody = childRule(ctx, P.RULE_trigger_body);
  if (!triggerBody) return [];
  const simple = childRule(triggerBody, P.RULE_trigger_block);
  if (simple) {
    const body = childRule(simple, P.RULE_body);
    return body ? [body] : [];
  }
  const compound = childRule(triggerBody, P.RULE_compound_trigger_block);
  if (!compound) return [];
  return childRules(compound, P.RULE_timing_point_section).flatMap((section) => {
    const block = childRule(section, P.RULE_tps_block);
    const body = block && childRule(block, P.RULE_body);
    return body ? [body] : [];
  });
}

/**
 * CFG of a subprogram or trigger definition (`filePath` is left empty for the
 * caller to fill). Undefined when the definition has no PL/SQL body: a call
 * specification, `EXTERNAL`, a `CALL` trigger or a `USING` implementation.
 */
export function buildPlSqlSubprogramCfg(ctx: ParserRuleContext): FunctionCfg | undefined {
  const bodies = bodiesOf(ctx);
  if (bodies.length === 0) return undefined;
  const start = ctx.start!;
  const builder = new CfgBuilder('', start.line, (ctx.stop ?? start).line, start.column);
  const walk = new FlowWalk(builder);
  // A compound trigger enters at whichever timing point fires.
  const entryKind: CfgEdgeKind = bodies.length > 1 ? 'switch-case' : 'seq';
  const exits = bodies.flatMap((body) =>
    walk.body(body, [{ from: builder.entryIndex, kind: entryKind }]),
  );
  walk.finish(exits);
  return builder.finish();
}
