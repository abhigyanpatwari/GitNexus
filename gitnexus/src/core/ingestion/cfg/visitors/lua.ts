/**
 * Lua CfgVisitor — control flow only (no def/use harvest).
 *
 * Walks Lua function nodes and drives the language-agnostic {@link CfgBuilder}.
 * Shapes were checked against the vendored tree-sitter-lua grammar
 * (`vendor/tree-sitter-lua/src/node-types.json`):
 *  - `function_definition_statement`, `local_function_definition_statement`
 *    and anonymous `function_definition` all carry an optional `body` (`block`);
 *    an empty function has no `body` field.
 *  - `if_statement` fields `condition` / `consequence` / repeated `alternative`
 *    (`elseif_clause` with `condition` / `consequence`, then `else_clause` with
 *    `body`).
 *  - `while_statement` fields `condition` / `body`; `repeat_statement` fields
 *    `body` / `condition` (the body runs before the test); `for_numeric_statement`
 *    and `for_generic_statement` field `body`; `do_statement` field `body`.
 *  - `return_statement` and `break_statement` are their own node types.
 *
 * Edge-kind contract (same as the other visitors; CDG consumes it):
 *  - if / elseif / else            -> `cond-true` / `cond-false`
 *  - while / for                   -> `cond-true` / `loop-back` / `cond-false`
 *  - repeat … until cond           -> body, then the `until` test: `loop-back` to
 *                                     the body entry, `cond-true` to the loop exit
 *  - break / return                -> `break` / `return`
 *  - straight-line                 -> `seq`
 *
 * Every loop gets a structural `cond-false` edge to its exit block, so EXIT stays
 * reverse-reachable and the post-dominator / control-dependence pass is never
 * skipped for a function with a non-terminating loop.
 *
 * Lua functions are values, so a nested `function_definition` (assigned,
 * anonymous, or an argument) is opaque in its parent's CFG and gets its own CFG
 * from the pipeline's function collector.
 *
 * Known limitations (coverage gaps, deliberately not guessed at):
 *  - NO def/use harvest and no binding table. `finish()` is called without
 *    bindings, so the reaching-defs solver reports `no-facts` for Lua and emits
 *    no REACHING_DEF edges; taint `sites[]` are likewise absent.
 *  - `goto` / labels are not lowered: a `goto_statement` stays a straight-line
 *    statement and a `label_statement` is not a jump target.
 *  - `error()`, `pcall` / `xpcall`, `os.exit()` and coroutine yields are ordinary
 *    calls: no `throw` edges.
 *  - `and` / `or` short-circuits stay inside a single straight-line block.
 *  - A `break` with no enclosing loop falls back to EXIT.
 *
 * This visitor does not catch internally: the pipeline's `collectFunctionCfgs`
 * isolates each function's build, and letting `CfgNestingDepthError` through
 * keeps it counted as `tooDeeplyNested`.
 */
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { CfgBuilder } from '../cfg-builder.js';
import { ControlFlowContext } from '../control-flow-context.js';
import type { TraversalResult } from '../traversal-result.js';
import type { CfgVisitor, FunctionCfg } from '../types.js';

/** Lua node types that own a CFG-bearing function body. */
const LUA_FUNCTION_TYPES = new Set([
  'function_definition_statement',
  'local_function_definition_statement',
  'function_definition',
]);

/** Statement node types that always break a basic block. */
const CONTROL_FLOW_TYPES = new Set([
  'if_statement',
  'while_statement',
  'repeat_statement',
  'for_numeric_statement',
  'for_generic_statement',
  'do_statement',
  'return_statement',
  'break_statement',
]);

const startLineOf = (n: SyntaxNode): number => n.startPosition.row + 1;
const endLineOf = (n: SyntaxNode): number => n.endPosition.row + 1;

/** A statement sequence that produced no blocks (empty body) is "transparent". */
type SeqResult = TraversalResult | null;

/** Per-function walk state: one instance per function so loop frames never leak. */
class LuaCfgWalk {
  private readonly cfc = new ControlFlowContext();

  constructor(private readonly builder: CfgBuilder) {}

  /** Visit an optional `block`; an absent or empty block is transparent. */
  visitBlock(block: SyntaxNode | null | undefined): SeqResult {
    return this.builder.withNesting(() => {
      if (!block) return null;
      return this.visitSeq(
        block.namedChildren.filter((c) => c.type !== 'comment' && c.type !== 'empty_statement'),
      );
    });
  }

  /** Wire a sequence of statements, coalescing straight-line runs into blocks. */
  private visitSeq(stmts: SyntaxNode[]): SeqResult {
    let entry: number | undefined;
    let dangling: number[] = [];
    let openSimple: number | undefined;

    for (const stmt of stmts) {
      if (CONTROL_FLOW_TYPES.has(stmt.type)) {
        openSimple = undefined; // close any open straight-line block
        const res = this.visitStmt(stmt);
        if (res === null) continue; // transparent (empty `do end`)
        if (entry === undefined) entry = res.entry;
        else this.builder.connect(dangling, res.entry, 'seq');
        dangling = [...res.exits];
      } else if (openSimple === undefined) {
        const idx = this.builder.newBlock(startLineOf(stmt), endLineOf(stmt), stmt.text);
        if (entry === undefined) entry = idx;
        else this.builder.connect(dangling, idx, 'seq');
        openSimple = idx;
        dangling = [idx];
      } else {
        this.builder.extendBlock(openSimple, endLineOf(stmt), stmt.text);
      }
    }

    if (entry === undefined) return null;
    return { entry, exits: dangling };
  }

  /** Dispatch one control statement to its handler. */
  private visitStmt(stmt: SyntaxNode): SeqResult {
    switch (stmt.type) {
      case 'if_statement':
        return this.visitIf(stmt);
      case 'while_statement':
        return this.visitWhile(stmt);
      case 'repeat_statement':
        return this.visitRepeat(stmt);
      case 'for_numeric_statement':
      case 'for_generic_statement':
        return this.visitFor(stmt);
      case 'do_statement':
        return this.visitBlock(stmt.childForFieldName('body'));
      case 'return_statement':
        return this.visitReturn(stmt);
      case 'break_statement':
        return this.visitBreak(stmt);
      default:
        return this.visitSimple(stmt);
    }
  }

  private visitSimple(stmt: SyntaxNode): TraversalResult {
    const idx = this.builder.newBlock(startLineOf(stmt), endLineOf(stmt), stmt.text);
    return { entry: idx, exits: [idx] };
  }

  /** `return [exprs]` -> EXIT. */
  private visitReturn(stmt: SyntaxNode): TraversalResult {
    const idx = this.builder.newBlock(startLineOf(stmt), endLineOf(stmt), stmt.text);
    this.builder.edge(idx, this.builder.exitIndex, 'return');
    return { entry: idx, exits: [] };
  }

  /** `break` -> innermost loop exit; EXIT when no loop encloses it. */
  private visitBreak(stmt: SyntaxNode): TraversalResult {
    const idx = this.builder.newBlock(startLineOf(stmt), endLineOf(stmt), stmt.text);
    this.builder.edge(idx, this.cfc.resolveBreak()?.target ?? this.builder.exitIndex, 'break');
    return { entry: idx, exits: [] };
  }

  /** `if c then … elseif c2 then … else … end`. */
  private visitIf(stmt: SyntaxNode): TraversalResult {
    const alternatives = stmt.childrenForFieldName('alternative');
    return this.visitConditionalChain(
      stmt,
      stmt.childForFieldName('condition'),
      stmt.childForFieldName('consequence'),
      alternatives,
    );
  }

  /**
   * One `if`/`elseif` arm: the header tests `condition`, `cond-true` enters the
   * consequence and `cond-false` continues to the next `elseif` / `else` arm.
   */
  private visitConditionalChain(
    owner: SyntaxNode,
    condition: SyntaxNode | null,
    consequence: SyntaxNode | null,
    rest: readonly SyntaxNode[],
  ): TraversalResult {
    const cond = condition ?? owner;
    const header = this.builder.newBlock(startLineOf(owner), endLineOf(cond), cond.text);

    const exits: number[] = [];
    const thenRes = this.visitBlock(consequence);
    if (thenRes) {
      this.builder.edge(header, thenRes.entry, 'cond-true');
      exits.push(...thenRes.exits);
    } else {
      exits.push(header); // empty then — true path falls through
    }

    const [next, ...remaining] = rest;
    let elseRes: SeqResult = null;
    if (next?.type === 'elseif_clause') {
      elseRes = this.builder.withNesting(() =>
        this.visitConditionalChain(
          next,
          next.childForFieldName('condition'),
          next.childForFieldName('consequence'),
          remaining,
        ),
      );
    } else if (next?.type === 'else_clause') {
      elseRes = this.visitBlock(next.childForFieldName('body'));
    }

    if (elseRes) {
      this.builder.edge(header, elseRes.entry, 'cond-false');
      exits.push(...elseRes.exits);
    } else {
      exits.push(header); // no (or empty) else — false path falls through
    }

    return { entry: header, exits: [...new Set(exits)] };
  }

  /** Shared test-first loop wiring: header tests, body loops back, structural exit edge. */
  private visitTestFirstLoop(
    stmt: SyntaxNode,
    headerText: string,
    headerEndLine: number,
  ): TraversalResult {
    const header = this.builder.newBlock(startLineOf(stmt), headerEndLine, headerText);
    const loopExit = this.builder.newBlock(endLineOf(stmt), endLineOf(stmt), '');

    this.cfc.pushLoop(header, loopExit);
    const body = this.visitBlock(stmt.childForFieldName('body'));
    this.cfc.pop();

    if (body) {
      this.builder.edge(header, body.entry, 'cond-true');
      this.builder.connect(body.exits, header, 'loop-back');
    } else {
      this.builder.edge(header, header, 'loop-back'); // empty body re-tests
    }
    this.builder.edge(header, loopExit, 'cond-false');
    return { entry: header, exits: [loopExit] };
  }

  private visitWhile(stmt: SyntaxNode): TraversalResult {
    const cond = stmt.childForFieldName('condition') ?? stmt;
    return this.visitTestFirstLoop(stmt, cond.text, endLineOf(cond));
  }

  private visitFor(stmt: SyntaxNode): TraversalResult {
    const body = stmt.childForFieldName('body');
    const headerEnd = body ? Math.max(startLineOf(stmt), startLineOf(body) - 1) : endLineOf(stmt);
    let headerText: string;
    if (stmt.type === 'for_numeric_statement') {
      const name = stmt.childForFieldName('name')?.text ?? '';
      const start = stmt.childForFieldName('start')?.text ?? '';
      const end = stmt.childForFieldName('end')?.text ?? '';
      const step = stmt.childForFieldName('step')?.text;
      headerText = `for ${name} = ${start}, ${end}${step ? `, ${step}` : ''}`;
    } else {
      const left = stmt.childForFieldName('left')?.text ?? '';
      const right = stmt.childForFieldName('right')?.text ?? '';
      headerText = `for ${left} in ${right}`;
    }
    return this.visitTestFirstLoop(stmt, headerText, headerEnd);
  }

  /** `repeat body until cond`: the body runs first, then the `until` test. */
  private visitRepeat(stmt: SyntaxNode): TraversalResult {
    const cond = stmt.childForFieldName('condition') ?? stmt;
    const test = this.builder.newBlock(startLineOf(cond), endLineOf(cond), cond.text);
    const loopExit = this.builder.newBlock(endLineOf(stmt), endLineOf(stmt), '');

    this.cfc.pushLoop(test, loopExit);
    const body = this.visitBlock(stmt.childForFieldName('body'));
    this.cfc.pop();

    const entry = body ? body.entry : test;
    if (body) this.builder.connect(body.exits, test, 'seq');
    this.builder.edge(test, entry, 'loop-back'); // `until` false: run the body again
    this.builder.edge(test, loopExit, 'cond-true'); // `until` true: leave the loop
    return { entry, exits: [loopExit] };
  }
}

/**
 * Build the CFG for one Lua function node, or `undefined` if not modelable.
 *
 * Join key: `functionStartLine` / `functionStartColumn` are those of the function
 * node itself (`function` / `local function` statement, or the anonymous
 * `function` keyword), matching the scope extractor's function scope anchor.
 */
function buildFunctionCfg(fnNode: SyntaxNode, filePath: string): FunctionCfg | undefined {
  if (!LUA_FUNCTION_TYPES.has(fnNode.type)) return undefined;

  const builder = new CfgBuilder(
    filePath,
    startLineOf(fnNode),
    endLineOf(fnNode),
    fnNode.startPosition.column,
  );
  const walk = new LuaCfgWalk(builder);
  const res = walk.visitBlock(fnNode.childForFieldName('body'));
  if (!res) {
    builder.edge(builder.entryIndex, builder.exitIndex, 'seq'); // empty body
    return builder.finish();
  }
  builder.edge(builder.entryIndex, res.entry, 'seq');
  builder.connect(res.exits, builder.exitIndex, 'seq'); // normal fall-off -> EXIT
  return builder.finish();
}

/** Whether a node is a Lua function this visitor builds a CFG for. */
function isFunction(node: SyntaxNode): boolean {
  return LUA_FUNCTION_TYPES.has(node.type);
}

/** The Lua CFG visitor. */
export function createLuaCfgVisitor(): CfgVisitor<SyntaxNode> {
  return { buildFunctionCfg, isFunction };
}

export { LUA_FUNCTION_TYPES };
