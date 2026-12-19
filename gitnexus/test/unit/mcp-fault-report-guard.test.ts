/**
 * Guard for the fault class of MCP tool errors returned as results.
 *
 * A tool that catches an exception and returns `{ error }` hides the
 * exception from the `tools/call` handler, so the handler cannot read the
 * error's fault mark. Each such handler must state the class itself with
 * `reportCaughtFault(...)` or `reportFault(...)`; otherwise an engine or
 * storage failure would surface as a client fault. A server report also keys
 * the call's result as `server` when that result has no `error` (part of the
 * work failed), so a handler that recovers fully, as a fallback does, must not
 * report.
 *
 * The scan parses each file with tree-sitter. A handler is the body of a
 * `catch` clause, or of the callback of `.catch(cb)` or the rejection callback
 * of `.then(ok, cb)` when that callback is an arrow or function expression
 * (its own body, not a function in its parameters). A handler needs a report
 * when it builds, anywhere in its body, an object literal with an `error` key,
 * plain or quoted, or a blocked rename result (`blocked(…)`). The literal counts when
 * its value is returned, yielded, assigned or declared (an assigned one counts
 * even if it is never returned), is an arrow's expression body, or is passed
 * to `resolve(…)` or `Promise.resolve(…)` that is itself one of those or a
 * `resolve(…)` statement. Parentheses, type assertions, `await`, `||`/`&&`/`??`
 * operands, `?:` branches, array elements, spreads and enclosing object
 * literals pass that test through to the outer expression. Any other call
 * argument is not a result, nested or not: log records and HTTP error bodies
 * are not counted.
 *
 * The report must be a `reportCaughtFault(…)` or `reportFault(…)` expression
 * statement in a statement list (a block or one `case` of a `switch`) that
 * encloses the result, before it. A report in another branch or another
 * `case`, behind a braceless `if`, after the result, or in a nested function
 * the result is not in does not count.
 *
 * What a syntactic check cannot see, by construction:
 * - `{ error }` results built outside a handler (a validation branch, a
 *   `null` turned into an error later); those sites report explicitly and
 *   have their own tests;
 * - an error object built by a helper called from the handler (other than
 *   the rename result builder), passed through any call other than
 *   `resolve`, or keyed by a computed key (`{ [key]: … }`);
 * - a named callback (`p.catch(toError)`): its body is elsewhere;
 * - run-time paths: a report in every branch of an `if`, or in a `case` that
 *   falls through into the result's `case`, is rejected although it always
 *   runs; a result in dead code still needs a report; and whether the class a
 *   report states is the right one is for the handler's own tests.
 * The per-file site counts below are pinned, but they count only the sites
 * this scan recognises: they notice a recognised handler added or removed,
 * not a handler written in one of the forms above.
 *
 * Structural (source-scanned) rather than behavioural: the sites are spread
 * over dozens of private methods, most only reachable with a failing engine.
 */
import { readFileSync, readdirSync, statSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import Parser from 'tree-sitter';
import TypeScript from 'tree-sitter-typescript';
import { describe, expect, it } from 'vitest';
import { getTreeSitterBufferSize } from '../../src/core/ingestion/constants.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(__dirname, '../../src');
// Group mode (`repo: "@group"`, group_* tools) is on the tools/call path too.
const SCANNED_ROOTS = ['mcp', path.join('core', 'group')];

type Node = Parser.SyntaxNode;

const CALLBACK_TYPES = new Set(['arrow_function', 'function_expression']);
/** Position of the rejection callback: `.catch(cb)`, `.then(ok, cb)`. */
const REJECTION_ARGUMENT = new Map([
  ['catch', 0],
  ['then', 1],
]);
const STATEMENT_LISTS = new Set(['statement_block', 'switch_case', 'switch_default']);
const REPORTS = new Set(['reportCaughtFault', 'reportFault']);
/** Expressions whose value is the value of each child: the literal's fate is the parent's. */
const TRANSPARENT = new Set([
  'parenthesized_expression',
  'as_expression',
  'satisfies_expression',
  'non_null_expression',
  'type_assertion',
  'await_expression',
  'array',
  'spread_element',
  'object',
]);
const LOGICAL_OPERATORS = new Set(['||', '&&', '??']);

const parser = new Parser();
parser.setLanguage(TypeScript.typescript);

const isNode = (a: Node | null | undefined, b: Node): boolean =>
  a !== null && a !== undefined && a.startIndex === b.startIndex && a.endIndex === b.endIndex;

/** The handler body of a `.catch(cb)` / `.then(ok, cb)` call, if `cb` is written inline. */
function promiseCallbackBody(call: Node): Node | undefined {
  const callee = call.childForFieldName('function');
  if (callee?.type !== 'member_expression') return undefined;
  const position = REJECTION_ARGUMENT.get(callee.childForFieldName('property')?.text ?? '');
  if (position === undefined) return undefined;
  const args = call.childForFieldName('arguments')?.namedChildren ?? [];
  const callback = args.filter((arg) => arg.type !== 'comment')[position];
  if (!callback || !CALLBACK_TYPES.has(callback.type)) return undefined;
  return callback.childForFieldName('body') ?? undefined;
}

/** Calls whose argument is the value they produce: `resolve(…)`, `Promise.resolve(…)`. */
function isResolveCall(call: Node): boolean {
  const callee = call.childForFieldName('function');
  if (callee?.type === 'identifier') return callee.text === 'resolve';
  return callee?.type === 'member_expression' && callee.text === 'Promise.resolve';
}

/**
 * One step out from `cur`: the enclosing node whose value `cur`'s value becomes,
 * or the verdict on whether it leaves the handler as a result (see the header).
 */
function outward(cur: Node): Node | boolean {
  const parent = cur.parent;
  if (!parent) return false;
  if (TRANSPARENT.has(parent.type)) return parent;
  const isField = (field: string) => isNode(parent.childForFieldName(field), cur);
  switch (parent.type) {
    case 'pair':
      return isField('value') && parent;
    case 'ternary_expression':
      return !isField('condition') && parent;
    case 'binary_expression':
      return LOGICAL_OPERATORS.has(parent.childForFieldName('operator')?.text ?? '') && parent;
    case 'arguments':
      return parent.parent !== null && isResolveCall(parent.parent) && parent.parent;
    case 'return_statement':
    case 'yield_expression':
      return true;
    case 'arrow_function':
      return isField('body');
    case 'variable_declarator':
      return isField('value');
    case 'assignment_expression':
    case 'augmented_assignment_expression':
      return isField('right');
    case 'expression_statement':
      return (
        cur.type === 'call_expression' && cur.childForFieldName('function')?.text === 'resolve'
      );
    default:
      return false;
  }
}

function isResult(node: Node): boolean {
  let step: Node | boolean = node;
  while (typeof step !== 'boolean') step = outward(step);
  return step;
}

function hasErrorKey(object: Node): boolean {
  return object.namedChildren.some((member) => {
    if (member.type === 'shorthand_property_identifier') return member.text === 'error';
    if (member.type !== 'pair') return false;
    const key = member.childForFieldName('key');
    if (key?.type === 'property_identifier') return key.text === 'error';
    return key?.type === 'string' && stringValue(key) === 'error';
  });
}

const SIMPLE_ESCAPES: Record<string, string> = {
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
  '0': '\0',
};

/** The value of a string literal node, its escape sequences decoded. */
function stringValue(literal: Node): string {
  return literal.namedChildren
    .map((part) => {
      if (part.type !== 'escape_sequence') return part.text;
      const hex = /^\\(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2}))$/.exec(part.text);
      if (hex) return String.fromCodePoint(Number.parseInt(hex[1] ?? hex[2] ?? hex[3], 16));
      const escaped = part.text.slice(1);
      if (/^(?:\r?\n|\r|\u2028|\u2029)$/.test(escaped)) return '';
      return SIMPLE_ESCAPES[escaped] ?? escaped;
    })
    .join('');
}

function isReport(node: Node): boolean {
  const call = node.type === 'expression_statement' ? node.namedChildren[0] : undefined;
  return (
    call?.type === 'call_expression' &&
    REPORTS.has(call.childForFieldName('function')?.text ?? '') &&
    STATEMENT_LISTS.has(node.parent?.type ?? '')
  );
}

/** Results and reports in a handler body. */
function scanHandler(body: Node): { results: Node[]; reports: Node[] } {
  const results: Node[] = [];
  const reports: Node[] = [];
  const visit = (node: Node) => {
    if (node.type === 'object' && hasErrorKey(node) && isResult(node)) results.push(node);
    else if (
      node.type === 'call_expression' &&
      node.childForFieldName('function')?.text === 'blocked'
    ) {
      results.push(node);
    } else if (isReport(node)) reports.push(node);
    for (const child of node.namedChildren) visit(child);
  };
  visit(body);
  return { results, reports };
}

/** A report dominates a result when its statement list encloses the result and it comes first. */
const dominates = (report: Node, result: Node): boolean => {
  const list = report.parent;
  return (
    list !== null &&
    report.endIndex <= result.startIndex &&
    list.startIndex <= result.startIndex &&
    result.endIndex <= list.endIndex
  );
};

interface CatchSite {
  location: string;
  reports: boolean;
}

/** Handlers that build an `{ error }` result, and whether every such result is reported first. */
function catchToResultSites(file: string, src: string): CatchSite[] {
  const tree = parser.parse(src, undefined, { bufferSize: getTreeSitterBufferSize(src) });
  const handlers: Array<{ anchor: Node; body: Node }> = [];
  for (const node of tree.rootNode.descendantsOfType(['catch_clause', 'call_expression'])) {
    if (node.type === 'catch_clause') {
      const block = node.childForFieldName('body');
      if (block) handlers.push({ anchor: node, body: block });
      continue;
    }
    const body = promiseCallbackBody(node);
    const anchor = node.childForFieldName('function')?.childForFieldName('property');
    if (body && anchor) handlers.push({ anchor, body });
  }
  handlers.sort((a, b) => a.anchor.startIndex - b.anchor.startIndex);
  const sites: CatchSite[] = [];
  for (const { anchor, body } of handlers) {
    const { results, reports } = scanHandler(body);
    if (results.length === 0) continue;
    const covered = results.every((result) => reports.some((report) => dominates(report, result)));
    sites.push({ location: `${file}:${anchor.startPosition.row + 1}`, reports: covered });
  }
  return sites;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return name.endsWith('.ts') && !name.endsWith('.d.ts') ? [full] : [];
  });
}

const scannedSites = (): CatchSite[] =>
  SCANNED_ROOTS.flatMap((root) => sourceFiles(path.join(SRC, root))).flatMap((file) =>
    catchToResultSites(path.relative(SRC, file), readFileSync(file, 'utf8')),
  );

describe('MCP fault report guard', () => {
  it('recognises each handler form and requires a dominating report', () => {
    const src = [
      'async function a() { try { await x(); } catch (err) { return { error: "a" }; } }',
      "async function b() { try { await x(); } catch (err) { reportCaughtFault(err); return { status: 'error', error: msg }; } }",
      'async function c() { try { await x(); } catch { return null; } }',
      'async function d() { try { await x(); } catch (e) { const r = /[/]{/; return { ...blocked(s, n, e) }; } }',
      'async function e() { try { await x(); } catch (e) { return `error: ${e}`; } }',
      'const f = p.catch((e) => ({ error: e.message }));',
      "const g = p.catch((e) => { reportCaughtFault(e); return { error: 'x' }; });",
      'const h = p.then((v) => v, (e) => ({ error: 1 }));',
      "async function i() { let r; try { await x(); } catch (e) { r = { error: 'x' }; } return r; }",
      "async function j() { try { await x(); } catch (e) { if (a) { reportFault('server'); return { error: 1 }; } return { error: 2 }; } }",
      "async function k() { try { await x(); } catch (e) { if (a) reportFault('server'); return { error: 1 }; } }",
      "async function l() { try { await x(); } catch (e) { if (a) { return { error: 1 }; } reportFault('server'); } }",
      'async function m() { try { await x(); } catch (e) { logger.warn({ error: e }); return null; } }',
      "async function n() { try { await x(); } catch (e) { reportCaughtFault(e); return { repo, result: { error: 'x' } }; } }",
      "async function o() { try { await x(); } catch (e) { log('x; reportFault(1)'); return { error: 1 }; } }",
      "async function q() { try { await x(); } catch (e) {\n // done; reportFault('server');\n return { error: 1 }; } }",
      'async function r() { try { await x(); } catch (e) { return ({ error: 1 }); } }',
      "async function s() { try { await x(); } catch (e) { reportFault('server'); return ({ error: 1 }); } }",
      'async function t() { try { await x(); } catch (e) { return Promise.resolve({ error: 1 }); } }',
      'async function u() { try { await x(); } catch (e) { reportCaughtFault(e); return Promise.resolve({ error: 1 }); } }',
      'const v = new Promise((resolve) => { try { x(); } catch (e) { return resolve({ error: 1 }); } });',
      'const w = `${invoke({ x: 1 }, () => { try { f(); } catch (e) { return { error: e }; } })}`;',
      "const y = `${g('}') + p.catch((e) => ({ error: e }))}`;",
      // A report spelled inside a regex is not a report.
      'async function z() { try { await x(); } catch (e) { await /;reportFault(.*)/.test(s); return { error: e }; } }',
      // The callback's own body: a result or a report in a nested function is not the handler's.
      'const aa = p.catch((e = (() => {})) => { return { error: e }; });',
      "const ab = p.then((v) => v, function (e) { const h = () => { reportFault('server'); return { error: e }; }; return { error: e }; });",
      'async function ac() { try { await x(); } catch (e) { if (a) /}reportFault(1)/.test(s); return { error: e }; } }',
      'async function ad() { try { await x(); } catch (e) { const h = (a) / 2 / b; return { error: e }; } }',
      "async function ae() { try { await x(); } catch (e) { if                    (a) /;reportFault('server');/.test(s); return { error: e }; } }",
      "async function af() { try { await x(); } catch (e) { const h = list.with(0, v) / 2; reportFault('server'); return { error: e }; } }",
      "async function ag() { try { await x(); } catch (e) { const h = a?. for(x) / 2; reportFault('server'); return { error: e }; } }",
      // Parameters are not the body: a default value is not a result.
      'const ah = p.then((v) => v, function (e = f(), r = { error: e }) { return null; });',
      'const ai = p.then((v) => v, function (e = f()) { return { error: e }; });',
      "async function aj() { try { await x(); } catch (e) { const h = row.of / 2; reportFault('server'); return { error: e }; } }",
      // Each `case` is its own statement list: a report in another case does not cover the result.
      "async function ak() { try { await x(); } catch (e) { switch (k) { case 1: log(e); reportFault('server'); break; case 2: return { error: e }; } } }",
      "async function al() { try { await x(); } catch (e) { switch (k) { case 1: reportFault('server'); return { error: e }; default: reportCaughtFault(e); return { error: 1 }; } } }",
      // A call argument is not a result, however deeply the `error` key is nested in it.
      'async function am() { try { await x(); } catch (e) { logger.warn({ details: { error: e } }); return null; } }',
      "async function an() { try { await x(); } catch (e) { res.status(500).json({ body: [{ error: 'x' }] }); return; } }",
      // Forms a lexical scan could not read: quoted keys, operands, spreads, type arguments, `await`.
      "async function ao() { try { await x(); } catch (e) { return { 'error': e }; } }",
      'async function ap() { try { await x(); } catch (e) { return cached ?? { error: e }; } }',
      'async function aq() { try { await x(); } catch (e) { let r; r = ({ error: e }); return r; } }',
      'async function ar() { try { await x(); } catch (e) { return { ...{ error: e } }; } }',
      'const as2 = p.then<A, B>((v) => v, (e) => ({ error: e }));',
      'async function at() { try { await x(); } catch (e) { return await Promise.resolve({ error: e }); } }',
      "async function au() { try { await x(); } catch (e) { const h = i++ / 2; reportFault('server'); return { error: e }; } }",
      'const av = new Promise((resolve) => { try { x(); } catch (e) { resolve({ error: e }); } });',
      // A result built in a nested function is the handler's too; a report covers it from an enclosing list.
      'async function aw() { try { await x(); } catch (e) { return xs.map((v) => ({ error: v })); } }',
      "async function ax() { try { await x(); } catch (e) { reportFault('server'); return xs.map((v) => ({ error: v })); } }",
      "async function ay() { try { await x(); } catch (e) { return xs.map((v) => { reportFault('server'); return { error: v }; }); } }",
      // A comment is not an argument: the callback after it is still the handler.
      'const az = p.then((v) => v, /* rejected */ (e) => ({ error: e }));',
      // A quoted key counts by its value, escape sequences decoded.
      "async function ba() { try { await x(); } catch (e) { return { '\\u0065rror': e }; } }",
      'async function bb() { try { await x(); } catch (e) { return { "\\x65rror": e }; } }',
      "async function bc() { try { await x(); } catch (e) { return { '\\u{65}rror': e }; } }",
      "async function bd() { try { await x(); } catch (e) { return { 'e\\rror': e }; } }",
    ].join('\n');
    expect(catchToResultSites('fixture.ts', src)).toEqual([
      { location: 'fixture.ts:1', reports: false },
      { location: 'fixture.ts:2', reports: true },
      { location: 'fixture.ts:4', reports: false },
      { location: 'fixture.ts:6', reports: false },
      { location: 'fixture.ts:7', reports: true },
      { location: 'fixture.ts:8', reports: false },
      { location: 'fixture.ts:9', reports: false },
      { location: 'fixture.ts:10', reports: false },
      { location: 'fixture.ts:11', reports: false },
      { location: 'fixture.ts:12', reports: false },
      { location: 'fixture.ts:14', reports: true },
      // A report inside a string or a comment is not a report.
      { location: 'fixture.ts:15', reports: false },
      { location: 'fixture.ts:16', reports: false },
      { location: 'fixture.ts:19', reports: false },
      { location: 'fixture.ts:20', reports: true },
      { location: 'fixture.ts:21', reports: false },
      { location: 'fixture.ts:22', reports: true },
      { location: 'fixture.ts:23', reports: false },
      { location: 'fixture.ts:24', reports: false },
      { location: 'fixture.ts:25', reports: false },
      { location: 'fixture.ts:26', reports: false },
      { location: 'fixture.ts:27', reports: false },
      { location: 'fixture.ts:28', reports: false },
      { location: 'fixture.ts:29', reports: false },
      { location: 'fixture.ts:30', reports: false },
      { location: 'fixture.ts:31', reports: false },
      { location: 'fixture.ts:32', reports: true },
      { location: 'fixture.ts:33', reports: true },
      { location: 'fixture.ts:35', reports: false },
      { location: 'fixture.ts:36', reports: true },
      { location: 'fixture.ts:37', reports: false },
      { location: 'fixture.ts:38', reports: true },
      { location: 'fixture.ts:41', reports: false },
      { location: 'fixture.ts:42', reports: false },
      { location: 'fixture.ts:43', reports: false },
      { location: 'fixture.ts:44', reports: false },
      { location: 'fixture.ts:45', reports: false },
      { location: 'fixture.ts:46', reports: false },
      { location: 'fixture.ts:47', reports: true },
      { location: 'fixture.ts:48', reports: false },
      { location: 'fixture.ts:49', reports: false },
      { location: 'fixture.ts:50', reports: true },
      { location: 'fixture.ts:51', reports: true },
      { location: 'fixture.ts:52', reports: false },
      { location: 'fixture.ts:53', reports: false },
      { location: 'fixture.ts:54', reports: false },
      { location: 'fixture.ts:55', reports: false },
    ]);
  });

  it('finds the known catch-to-result sites in every scanned file', () => {
    const counts: Record<string, number> = {};
    for (const site of scannedSites()) {
      const file = site.location.split(':')[0].split(path.sep).join('/');
      counts[file] = (counts[file] ?? 0) + 1;
    }
    expect(counts, 'A handler was added or removed: review it, then update these counts').toEqual({
      'core/group/cross-impact.ts': 3,
      'core/group/cross-trace.ts': 1,
      'core/group/resolve-at-member.ts': 1,
      'core/group/service.ts': 9,
      'mcp/local/local-backend.ts': 14,
      'mcp/local/pdg-impact.ts': 1,
      'mcp/local/rename/rename-plan.ts': 3,
    });
  });

  it('every catch that returns an error result reports its fault class', () => {
    const missing = scannedSites()
      .filter((site) => !site.reports)
      .map((site) => site.location);
    expect(
      missing,
      'Add reportCaughtFault(err) (or reportFault(...)) to these catch blocks',
    ).toEqual([]);
  });
});
