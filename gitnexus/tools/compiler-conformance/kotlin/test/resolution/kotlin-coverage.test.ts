/**
 * Regression tests for Kotlin parsing-layer coverage gaps (issue #1919).
 *
 * Mirrors dart-coverage.test.ts / python-parsing-coverage.test.ts: the scope-layer
 * assertions exercise emitKotlinScopeCaptures directly; F49 also exercises the
 * legacy KOTLIN_QUERIES structure-query bank (the live spurious-edge source).
 *
 * F47 — callable references (`::method`, `Type::new`, `obj::method`) were never
 * captured: KOTLIN_SCOPE_QUERY had no callable_reference rule, so they never
 * participated in call-graph resolution.
 *
 * F49 — the legacy KOTLIN_QUERIES infix rule captured ALL three simple_identifier
 * children of an infix_expression (`a to b` → `a`, `to`, `b`) as @call.name,
 * emitting spurious call references for the operands. The fix anchors the
 * capture to the operator (the middle child) only.
 */
import {
  describe,
  it,
  expect,
  beforeAll,
  FIXTURES,
  getRelationships,
  useFixture,
  runPipelineFromRepo,
  type PipelineResult,
} from '../../../support/fixtures.js';
import path from 'path';
import Parser from 'tree-sitter';
import { requireVendoredGrammar } from '../../../../../dist/core/tree-sitter/vendored-grammars.js';
import { emitKotlinScopeCaptures } from '../../../../../dist/core/ingestion/languages/kotlin/captures.js';
import { kotlinExtensionIdSuffix } from '../../../../../dist/core/ingestion/languages/kotlin/arity-metadata.js';
import { extensionReceiverNode } from '../../../../../dist/core/ingestion/languages/kotlin/receiver-binding.js';

// Vendored grammar — loaded from vendor/ by absolute path, never node_modules (#2111).
const Kotlin = requireVendoredGrammar('tree-sitter-kotlin');
import { KOTLIN_QUERIES } from '../../../../../dist/core/ingestion/tree-sitter-queries.js';
import type { CaptureMatch } from 'gitnexus-shared';

describe('Kotlin extension identities', () => {
  it('preserves receiver nullability through nested parentheses', () => {
    const parser = new Parser();
    parser.setLanguage(Kotlin as Parameters<Parser['setLanguage']>[0]);
    const tree = parser.parse(`fun ((Item?)).label() = 1
fun (Item).label() = 2
fun (Item)?.label() = 3
fun ((Item))?.label() = 4
fun Item?.label() = 5
fun ((Item) -> String)?.label() = 6`);
    expect(tree.rootNode.hasError).toBe(false);
    expect(tree.rootNode.namedChildren.map((node) => kotlinExtensionIdSuffix(node, 0))).toEqual([
      '#0~receiver:Item?',
      '#0~receiver:Item',
      '#0~receiver:Item?',
      '#0~receiver:Item?',
      '#0~receiver:Item?',
      '#0~receiver:((Item) -> String)?',
    ]);
  });

  it('preserves bare legacy receiver types and ignores ordinary return types', () => {
    const parser = new Parser();
    parser.setLanguage(Kotlin as Parameters<Parser['setLanguage']>[0]);
    const tree = parser.parse(`fun Item.label(x: Int) = x
fun Item?.label(x: Int) = x
fun label(x: Int): Item = Item()`);
    const expected = ['#1~Int~receiver:Item', '#1~Int~receiver:Item?', undefined];
    const declarations = tree.rootNode.namedChildren;
    expect(declarations.map((node) => extensionReceiverNode(node)?.type)).toEqual([
      'user_type',
      'nullable_type',
      undefined,
    ]);
    expect(declarations.map((node) => kotlinExtensionIdSuffix(node, 1))).toEqual(expected);
    const suffixes = declarations.map((node) => {
      // Present the same parsed types as children of the declaration, as
      // older grammars did before adding the receiver field and wrapper.
      const children = node.namedChildren.map((child) =>
        child.type === 'receiver_type' ? child.namedChild(0) : child,
      );
      Object.defineProperties(node, {
        childForFieldName: { value: () => null },
        namedChild: { value: (index: number) => children[index] ?? null },
      });
      return kotlinExtensionIdSuffix(node, 1);
    });
    expect(suffixes).toEqual(expected);
  });
});

// ---------------------------------------------------------------------------
// F47 — callable references (scope layer)
// ---------------------------------------------------------------------------

const CALLABLE_REFS = `fun useCallableRefs() {
    val a = ::topLevelFn
    val b = String::length
    val c = obj::method
    val d = Type::new
}`;

/** All call references emitted for the source, as { name, receiver, form }. */
function callReferences(
  src: string,
): Array<{ name: string; receiver?: string; form: 'free' | 'member' }> {
  const matches = emitKotlinScopeCaptures(src, 'test.kt') as CaptureMatch[];
  const out: Array<{ name: string; receiver?: string; form: 'free' | 'member' }> = [];
  for (const m of matches) {
    if (m['@reference.call.free'] !== undefined && m['@reference.name'] !== undefined) {
      out.push({ name: m['@reference.name'].text, form: 'free' });
    } else if (m['@reference.call.member'] !== undefined && m['@reference.name'] !== undefined) {
      out.push({
        name: m['@reference.name'].text,
        receiver: m['@reference.receiver']?.text,
        form: 'member',
      });
    }
  }
  return out;
}

describe('F47 — Kotlin callable references (scope layer)', () => {
  it('captures a bare `::topLevelFn` reference as a free call', () => {
    const refs = callReferences(CALLABLE_REFS);
    const free = refs.find((r) => r.name === 'topLevelFn');
    expect(free).toBeDefined();
    expect(free!.form).toBe('free');
  });

  it('captures `String::length` as a member call with receiver String', () => {
    const refs = callReferences(CALLABLE_REFS);
    const ref = refs.find((r) => r.name === 'length');
    expect(ref).toBeDefined();
    expect(ref!.form).toBe('member');
    expect(ref!.receiver).toBe('String');
  });

  it('captures `obj::method` as a member call with receiver obj', () => {
    const refs = callReferences(CALLABLE_REFS);
    const ref = refs.find((r) => r.name === 'method');
    expect(ref).toBeDefined();
    expect(ref!.form).toBe('member');
    expect(ref!.receiver).toBe('obj');
  });

  it('captures `Type::new` (constructor reference) as a member call with receiver Type', () => {
    const refs = callReferences(CALLABLE_REFS);
    const ref = refs.find((r) => r.name === 'new');
    expect(ref).toBeDefined();
    expect(ref!.form).toBe('member');
    expect(ref!.receiver).toBe('Type');
  });

  it('emits exactly one call reference per callable_reference (no double-match)', () => {
    const refs = callReferences(CALLABLE_REFS).filter((r) =>
      ['topLevelFn', 'length', 'method', 'new'].includes(r.name),
    );
    expect(refs.map((r) => r.name).sort()).toEqual(['length', 'method', 'new', 'topLevelFn']);
  });

  it('does not capture the receiver type as its own free call', () => {
    const refs = callReferences(CALLABLE_REFS);
    // String / Type / obj are receivers, never standalone call targets.
    expect(refs.some((r) => r.form === 'free' && r.name === 'String')).toBe(false);
    expect(refs.some((r) => r.form === 'free' && r.name === 'Type')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// F47 — callable references resolve to CALLS edges end-to-end (worker path)
// ---------------------------------------------------------------------------

describe('F47 — Kotlin callable references (end-to-end)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'kotlin-coverage'), () => {});
  }, 60000);

  it('resolves a bare `::topLevelFn` reference to a CALLS edge on the local function', () => {
    const calls = getRelationships(result, 'CALLS');
    const ref = calls.find((c) => c.source === 'useCallableRefs' && c.target === 'topLevelFn');
    expect(ref).toBeDefined();
  });

  it('resolves an `obj::method` member reference to a CALLS edge on Obj.method', () => {
    const calls = getRelationships(result, 'CALLS');
    const ref = calls.find((c) => c.source === 'useCallableRefs' && c.target === 'method');
    expect(ref).toBeDefined();
  });

  it('runs through the worker pool (parity: capture edits survive the worker boundary)', () => {
    expect(result.usedWorkerPool).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// F49 — infix-call query captures only the operator (legacy structure bank)
// ---------------------------------------------------------------------------
//
// Characterized end-to-end (issue #1919): the live spurious @call.name edges
// for `a to b` originate from the legacy KOTLIN_QUERIES bank (still wired as
// provider.treeSitterQueries / used by the worker structure phase). The
// registry KOTLIN_SCOPE_QUERY has no infix rule, so the fix is in
// tree-sitter-queries.ts only. These tests compile that live query and assert
// the call captures directly.

/** @call.name capture texts produced by the live KOTLIN_QUERIES structure bank. */
function structureCallNames(src: string): string[] {
  const parser = new Parser();
  parser.setLanguage(Kotlin as Parameters<Parser['setLanguage']>[0]);
  const query = new Parser.Query(Kotlin as Parameters<Parser['setLanguage']>[0], KOTLIN_QUERIES);
  const tree = parser.parse(src);
  const names: string[] = [];
  for (const match of query.matches(tree.rootNode)) {
    for (const c of match.captures) {
      if (c.name === 'call.name') names.push(c.node.text);
    }
  }
  return names;
}

describe('F49 — Kotlin infix call captures only the operator', () => {
  it('`val p = a to b` captures exactly one call (`to`), zero for the operands', () => {
    const names = structureCallNames(`fun f() {\n    val p = a to b\n}`);
    expect(names).toEqual(['to']);
  });

  it('`a to b to c` captures only the `to` operators, never the operands', () => {
    const names = structureCallNames(`fun f() {\n    val q = a to b to c\n}`);
    expect(names.sort()).toEqual(['to', 'to']);
    expect(names.includes('a')).toBe(false);
    expect(names.includes('b')).toBe(false);
    expect(names.includes('c')).toBe(false);
  });

  it('a normal call `foo(a, b)` still produces exactly one call to `foo`', () => {
    const names = structureCallNames(`fun f() {\n    foo(a, b)\n}`);
    expect(names).toEqual(['foo']);
  });
});

describe('Kotlin free-call applicability across lexical scopes', () => {
  const fixture = useFixture('kotlin-free-call-applicability', {
    'p/Calls.kt': `package p
fun fixedNumber(required: Int, optional: Int = 0) = required + optional
fun fixedCallback(required: Int, done: () -> Int) = required + done()
fun invalidScalar() = fixedNumber(1) { 2 }
fun validScalar() = fixedNumber(1, 2)
fun validLambda() = fixedCallback(1) { 2 }
fun outerAvailable(): Int {
    fun selectLocal(x: Int) = x
    return selectLocal(y = 3)
}
fun innerApplicable(): Int {
    fun selectLocal(x: Int) = x
    return selectLocal(x = 3)
}
fun unrelatedScope(): Int {
    fun selectLocal(wrong: Int) = wrong
    return 0
}
fun noMatch(): Int {
    fun selectLocal(x: Int) = x
    return selectLocal(wrong = 3)
}`,
    'p/Outer.kt': `package p
fun selectLocal(y: Int) = y`,
  });

  it('checks a same-file outside lambda against the fixed final parameter', () => {
    const calls = getRelationships(fixture(), 'CALLS')
      .filter(({ target }) => target === 'fixedNumber' || target === 'fixedCallback')
      .map(({ source, target }) => [source, target]);
    expect(calls).toHaveLength(2);
    expect(calls).toEqual(
      expect.arrayContaining([
        ['validScalar', 'fixedNumber'],
        ['validLambda', 'fixedCallback'],
      ]),
    );
  });

  it('uses the nearest applicable local or enclosing function and refuses incompatible calls', () => {
    const calls = getRelationships(fixture(), 'CALLS')
      .filter(({ target }) => target === 'selectLocal')
      .map(({ source, rel }) => [source, rel.targetId]);
    expect(calls).toHaveLength(2);
    expect(calls).toEqual(
      expect.arrayContaining([
        ['innerApplicable', 'Function:p/Calls.kt:innerApplicable.selectLocal@11:4#1~Int'],
        ['outerAvailable', 'Function:p/Outer.kt:selectLocal#1~Int'],
      ]),
    );
  });
});
