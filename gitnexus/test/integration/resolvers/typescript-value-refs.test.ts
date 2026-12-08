/**
 * TypeScript/JavaScript: value-position function references (#2437).
 *
 * Registration (`{ emitScopeCaptures: emitHook }`, shorthand `{ emitHook }`)
 * emits a reference-class USES edge — a registration is not an invocation.
 * Invocation is recovered by the field-based property-dispatch pass:
 * member-call sites `x.emitScopeCaptures()` gain synthesized CALLS edges
 * (reason `property-dispatch`, discounted confidence) to every function
 * registered under that property name. Non-callable values emit nothing
 * (resolution is MethodRegistry-gated), and promiscuous keys past the
 * fan-out cap are dropped entirely.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import path from 'path';
import fs from 'node:fs';
import os from 'node:os';
import {
  getRelationships,
  runPipelineFromRepo,
  writeFixtureRepo,
  type PipelineResult,
  type RelEdge,
} from './helpers.js';
import {
  MAX_PROPERTY_DISPATCH_FANOUT,
  PROPERTY_DISPATCH_CONFIDENCE,
} from '../../../src/core/ingestion/scope-resolution/passes/property-dispatch.js';
import { _captureLogger, type PinoLogRecord } from '../../../src/core/logger.js';
import { compareCodeUnits } from '../../../src/lib/utils.js';
import { TransitionalScopeTree } from '../../../src/storage/scope-index-store.js';

function edgesFrom(edges: RelEdge[], sourceFile: string): RelEdge[] {
  return edges.filter((c) => c.sourceFilePath === sourceFile);
}

const VALUE_REF_REASON = 'scope-resolution: value-ref';
const DISPATCH_REASON = 'property-dispatch';
const HALF_CAP_PLUS_ONE = Math.floor(MAX_PROPERTY_DISPATCH_FANOUT / 2) + 1;

describe('value-position function references (#2437)', () => {
  let repoDir: string;
  let result: PipelineResult;
  let calls: RelEdge[];
  let uses: RelEdge[];
  let logRecords: PinoLogRecord[];

  beforeAll(async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-ts-value-refs-'));
    const cappedFunctions = Array.from(
      { length: MAX_PROPERTY_DISPATCH_FANOUT + 1 },
      (_, i) =>
        `export function capped${i}(): void {}\nexport const holder${i} = { common: capped${i} };`,
    ).join('\n');
    writeFixtureRepo(repoDir, {
      // Same-file provider object: hook value, plain value, factory call.
      'src/provider.ts': `
export function emitHook(): void {}
export const DEFAULT_PORT = 8080;
export function createVisitor(): () => void {
  return () => {};
}
export function targetCallback(): void {}
export function invokeCallback(callback: () => void): void { callback(); }
export const provider = {
  emitScopeCaptures: emitHook,
  runWithCallback: invokeCallback,
  port: DEFAULT_PORT,
  cfgVisitor: createVisitor(),
};
`,
      // Dispatch through the property — the scope-extractor-bridge shape.
      'src/bridge.ts': `
import { provider, targetCallback } from './provider';
export function runBridge(): void {
  provider.emitScopeCaptures();
  provider.runWithCallback(targetCallback);
  provider.toString();
}
`,
      // Cross-file registration: the c-cpp.ts shape.
      'src/impl.ts': `
export function emitCrossHook(): void {}
`,
      'src/registry.ts': `
import { emitCrossHook } from './impl';
export const registry = { emitScopeCaptures: emitCrossHook };
`,
      // Aliased import as pair value.
      'src/alias-registry.ts': `
import { emitCrossHook as hookImpl } from './impl';
export const aliasRegistry = { emitScopeCaptures: hookImpl };
`,
      // Shorthand registration + dispatch through it.
      'src/shorthand.ts': `
import { emitCrossHook } from './impl';
export const shorthandRegistry = { emitCrossHook };
`,
      'src/dispatch-shorthand.ts': `
import { shorthandRegistry } from './shorthand';
export function runShorthand(): void {
  shorthandRegistry.emitCrossHook();
}
`,
      // Destructuring shorthand must NOT produce a value-ref.
      'src/destructure.ts': `
export function pickHook(): void {}
const holder = { pickHook };
const { pickHook: picked } = holder;
export const keep = picked;
`,
      // Fan-out cap: one key registered by MAX+1 distinct functions.
      'src/capped.ts': `
${cappedFunctions}
`,
      'src/dispatch-capped.ts': `
import { holder0 } from './capped';
export function runCap(): void {
  holder0.common();
}
`,
      // JavaScript twins (separate query file, same patterns).
      'src/js/provider.js': `
export function emitJsHook() {}
export const DEFAULT_LIMIT = 5;
export const jsProvider = { emitScopeCaptures: emitJsHook, limit: DEFAULT_LIMIT };
`,
      'src/js/shorthand.js': `
import { emitJsHook } from './provider';
export const jsShorthand = { emitJsHook };
`,
      'src/js/bridge.js': `
import { jsProvider } from './provider';
export function runJsBridge() {
  jsProvider.emitScopeCaptures();
}
`,
    });
    const loggerCapture = _captureLogger();
    try {
      result = await runPipelineFromRepo(repoDir, () => {}, {});
      logRecords = loggerCapture.records();
    } finally {
      loggerCapture.restore();
    }
    calls = getRelationships(result, 'CALLS');
    uses = getRelationships(result, 'USES');
  }, 120000);

  afterAll(() => {
    if (repoDir !== undefined) fs.rmSync(repoDir, { recursive: true, force: true });
  });

  // ── Registration → USES ──────────────────────────────────────────────────

  it('emits USES from the provider file to a same-file longhand hook value', () => {
    const edge = edgesFrom(uses, 'src/provider.ts').find((c) => c.target === 'emitHook');
    expect(edge).toBeDefined();
    expect(edge!.sourceLabel).toBe('File');
    expect(edge!.rel.reason).toBe(VALUE_REF_REASON);
  });

  it('does not emit CALLS at the registration site', () => {
    expect(
      edgesFrom(calls, 'src/provider.ts').find(
        (c) => c.target === 'emitHook' && c.rel.reason === VALUE_REF_REASON,
      ),
    ).toBe(undefined);
  });

  it('emits nothing for a non-callable pair value', () => {
    expect(edgesFrom(calls, 'src/provider.ts').find((c) => c.target === 'DEFAULT_PORT')).toBe(
      undefined,
    );
    expect(
      edgesFrom(uses, 'src/provider.ts').find(
        (c) => c.target === 'DEFAULT_PORT' && c.rel.reason === VALUE_REF_REASON,
      ),
    ).toBe(undefined);
  });

  it('keeps a factory-call pair value as a single call-site CALLS edge', () => {
    const factory = edgesFrom(calls, 'src/provider.ts').filter((c) => c.target === 'createVisitor');
    expect(factory).toHaveLength(1);
    expect(factory[0]!.rel.reason).not.toBe(DISPATCH_REASON);
  });

  it('emits USES across files for an imported hook (the c-cpp.ts shape)', () => {
    const edge = edgesFrom(uses, 'src/registry.ts').find((c) => c.target === 'emitCrossHook');
    expect(edge).toBeDefined();
    expect(edge!.targetFilePath).toBe('src/impl.ts');
    expect(edge!.rel.reason).toBe(VALUE_REF_REASON);
  });

  it('resolves an aliased import pair value to the original definition', () => {
    const edge = edgesFrom(uses, 'src/alias-registry.ts').find((c) => c.target === 'emitCrossHook');
    expect(edge).toBeDefined();
    expect(edge!.targetFilePath).toBe('src/impl.ts');
  });

  it('emits USES for a shorthand property referencing an imported hook', () => {
    const edge = edgesFrom(uses, 'src/shorthand.ts').find((c) => c.target === 'emitCrossHook');
    expect(edge).toBeDefined();
    expect(edge!.targetFilePath).toBe('src/impl.ts');
  });

  it('emits exactly one value-ref USES per site (object shorthand), none for destructuring', () => {
    const destructure = edgesFrom(uses, 'src/destructure.ts').filter(
      (c) => c.target === 'pickHook' && c.rel.reason === VALUE_REF_REASON,
    );
    expect(destructure).toHaveLength(1);
  });

  // ── Dispatch → synthesized CALLS ─────────────────────────────────────────

  it('synthesizes CALLS from the dispatch site to the registered hook', () => {
    const edge = calls.find(
      (c) =>
        c.source === 'runBridge' && c.target === 'emitHook' && c.rel.reason === DISPATCH_REASON,
    );
    expect(edge).toBeDefined();
    expect(edge!.targetFilePath).toBe('src/provider.ts');
    expect(edge!.rel.confidence).toBe(PROPERTY_DISPATCH_CONFIDENCE);
  });

  it('propagates a callback through a property-dispatched wrapper before indirect resolution', () => {
    const edge = calls.find(
      (candidate) =>
        candidate.source === 'invokeCallback' &&
        candidate.target === 'targetCallback' &&
        candidate.rel.reason === 'callable-value-flow',
    );
    expect(edge).toBeDefined();
    expect(edge!.sourceFilePath).toBe('src/provider.ts');
    expect(edge!.targetFilePath).toBe('src/provider.ts');
  });

  it('dispatch fans out to every same-language registration of the property name', () => {
    // `emitScopeCaptures` is registered in TypeScript by emitHook
    // (provider.ts) and emitCrossHook (registry.ts + alias-registry.ts,
    // deduped by def) — a TS call through the key reaches both. emitJsHook
    // is NOT reached: scope resolution runs per language provider, so JS
    // registrations are visible only to JS dispatch sites (see runJsBridge).
    const targets = calls
      .filter((c) => c.source === 'runBridge' && c.rel.reason === DISPATCH_REASON)
      .map((c) => c.target)
      .sort();
    expect(targets).toEqual(['emitCrossHook', 'emitHook', 'invokeCallback']);
  });

  it('dispatches through a shorthand-registered key', () => {
    const edge = calls.find(
      (c) =>
        c.source === 'runShorthand' &&
        c.target === 'emitCrossHook' &&
        c.rel.reason === DISPATCH_REASON,
    );
    expect(edge).toBeDefined();
  });

  it('does not synthesize CALLS for unregistered member calls', () => {
    expect(calls.find((c) => c.target === 'toString' && c.rel.reason === DISPATCH_REASON)).toBe(
      undefined,
    );
  });

  it('drops keys past the fan-out cap entirely', () => {
    const cappedDispatch = calls.filter(
      (c) => c.rel.reason === DISPATCH_REASON && c.target.startsWith('capped'),
    );
    expect(cappedDispatch).toEqual([]);

    const capWarnings = logRecords.filter(
      (record) =>
        record.msg ===
        'property-dispatch: keys over the fan-out cap were dropped (no CALLS synthesized for them)',
    );
    expect(capWarnings).toHaveLength(1);
    expect(capWarnings[0]).toMatchObject({
      level: 40,
      lang: 'typescript',
      skippedKeys: 1,
      fanoutCap: MAX_PROPERTY_DISPATCH_FANOUT,
    });
  });

  it('every property-dispatch edge targets a registered hook', () => {
    const dispatchTargets = new Set(
      calls.filter((c) => c.rel.reason === DISPATCH_REASON).map((c) => c.target),
    );
    expect([...dispatchTargets].sort()).toEqual([
      'emitCrossHook',
      'emitHook',
      'emitJsHook',
      'invokeCallback',
    ]);
  });

  // ── JavaScript twins ─────────────────────────────────────────────────────

  it('emits USES for JavaScript longhand and shorthand hook values', () => {
    const longhand = edgesFrom(uses, 'src/js/provider.js').find((c) => c.target === 'emitJsHook');
    expect(longhand).toBeDefined();
    expect(longhand!.rel.reason).toBe(VALUE_REF_REASON);
    const shorthand = edgesFrom(uses, 'src/js/shorthand.js').find((c) => c.target === 'emitJsHook');
    expect(shorthand).toBeDefined();
  });

  it('synthesizes CALLS from a JavaScript dispatch site', () => {
    const edge = calls.find(
      (c) =>
        c.source === 'runJsBridge' && c.target === 'emitJsHook' && c.rel.reason === DISPATCH_REASON,
    );
    expect(edge).toBeDefined();
  });

  it('emits nothing for a non-callable JavaScript pair value', () => {
    expect(edgesFrom(calls, 'src/js/provider.js').find((c) => c.target === 'DEFAULT_LIMIT')).toBe(
      undefined,
    );
  });
});

// ---------------------------------------------------------------------------
// Declarator-named arrows: `const handler = () => {}` referenced as a pair
// value. Pins whether the arrow def is callable-labeled (USES emitted) —
// kept as its own suite so the pinned behavior is visible in isolation.
// ---------------------------------------------------------------------------

describe('value-position reference to a const-arrow handler (#2437)', () => {
  let repoDir: string;
  let result: PipelineResult;

  beforeAll(async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-ts-value-refs-arrow-'));
    writeFixtureRepo(repoDir, {
      'src/arrow.ts': `
const handler = (): void => {};
export const arrowRegistry = { onEvent: handler };
`,
    });
    result = await runPipelineFromRepo(repoDir, () => {}, {});
  }, 120000);

  afterAll(() => {
    if (repoDir !== undefined) fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('emits USES to the arrow function definition', () => {
    const edge = getRelationships(result, 'USES').find(
      (c) => c.sourceFilePath === 'src/arrow.ts' && c.target === 'handler',
    );
    expect(edge).toBeDefined();
    expect(edge!.rel.reason).toBe(VALUE_REF_REASON);
  });
});

// ---------------------------------------------------------------------------
// Registration through property assignment (#70): `api.getUser = getUser`
// registers the key the same way `{ getUser }` does, so `api.getUser()` in
// another file dispatches to it.
// ---------------------------------------------------------------------------

describe('value-position reference through property assignment (#70)', () => {
  let repoDir: string;
  let calls: RelEdge[];
  let uses: RelEdge[];

  beforeAll(async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-ts-value-refs-assign-'));
    writeFixtureRepo(repoDir, {
      'src/impl.ts': `
export function getImported(id: number): number { return id; }
`,
      'src/api.ts': `
import { getImported } from './impl';
function getLocal(id: number): number { return id; }
export const DEFAULT_ID = 1;
export const api: any = {};
api.getLocal = getLocal;
api.getImported = getImported;
api.defaultId = DEFAULT_ID;
`,
      'src/use.ts': `
import { api } from './api';
export function useLocal() { return api.getLocal(1); }
export function useImported() { return api.getImported(1); }
`,
      // Same key on two objects: each call reaches only its own object's
      // function, and a receiver that is neither object reaches neither.
      'src/collide/first.ts': `
function first(): void {}
export const a: any = {};
a.execute = first;
`,
      'src/collide/second.ts': `
function second(): void {}
export const b: any = {};
b.execute = second;
`,
      'src/collide/use.ts': `
import { a } from './first';
import { b } from './second';
export function callA() { a.execute(); }
export function callB() { b.execute(); }
export function callOther(x: any) { x.execute(); }
`,
      'src/collide-js/first.js': `
function jsFirst() {}
export const ja = {};
ja.run = jsFirst;
`,
      'src/collide-js/second.js': `
function jsSecond() {}
export const jb = {};
jb.run = jsSecond;
`,
      'src/collide-js/use.js': `
import { ja } from './first';
import { jb } from './second';
export function callJa() { ja.run(); }
export function callJb() { jb.run(); }
`,
      'src/js/api.js': `
function getJsLocal(id) { return id; }
export const jsApi = {};
jsApi.getJsLocal = getJsLocal;
`,
      'src/js/use.js': `
import { jsApi } from './api';
export function useJsLocal() { return jsApi.getJsLocal(1); }
`,
      // One object with more functions under one key than the fan-out cap.
      'src/bulk.ts': [
        ...Array.from(
          { length: MAX_PROPERTY_DISPATCH_FANOUT + 1 },
          (_, i) => `function bulk${i}(): void {}`,
        ),
        'export const bulk: any = {};',
        ...Array.from(
          { length: MAX_PROPERTY_DISPATCH_FANOUT + 1 },
          (_, i) => `bulk.common = bulk${i};`,
        ),
      ].join('\n'),
      'src/bulk-use.ts': `
import { bulk } from './bulk';
export function callBulk() { bulk.common(); }
`,
      // Object-literal and owner registrations under one key, each under the
      // cap but over it together at the call.
      'src/mixed.ts': [
        ...Array.from(
          { length: HALF_CAP_PLUS_ONE },
          (_, i) => `function lit${i}(): void {}\nexport const lit${i}Holder = { mixed: lit${i} };`,
        ),
        ...Array.from({ length: HALF_CAP_PLUS_ONE }, (_, i) => `function own${i}(): void {}`),
        'export const combo: any = {};',
        ...Array.from({ length: HALF_CAP_PLUS_ONE }, (_, i) => `combo.mixed = own${i};`),
      ].join('\n'),
      'src/mixed-use.ts': `
import { combo } from './mixed';
export function callMixed() { combo.mixed(); }
`,
      // Assignment order. A later assignment reaches an earlier call only
      // through a loop, or through another run of a function writing an
      // object it does not declare.
      'src/order.ts': `
function orderFirst(): void {}
function orderSecond(): void {}
export function runOrdered() {
  const steps: any = {};
  steps.run = orderFirst;
  steps.run();
  steps.run = orderSecond;
}
function loopFirst(): void {}
function loopSecond(): void {}
export function runLooped(n: number) {
  const steps: any = {};
  steps.go = loopFirst;
  for (let i = 0; i < n; i++) {
    steps.go();
    steps.go = loopSecond;
  }
}
function sharedFirst(): void {}
function sharedSecond(): void {}
const shared: any = {};
export function runShared() {
  shared.exec = sharedFirst;
  shared.exec();
  shared.exec = sharedSecond;
}
function aliasFirst(): void {}
function aliasSecond(): void {}
const outer: any = {};
export function runAliased() {
  const steps = outer;
  steps.hop = aliasFirst;
  steps.hop();
  steps.hop = aliasSecond;
}
function letFirst(): void {}
function letSecond(): void {}
export function runLet() {
  let steps: any = {};
  steps.jump = letFirst;
  steps.jump();
  steps.jump = letSecond;
}
function constructorTarget(): void {}
const previouslyReturned: any = {};
class CachedReceiver { constructor() { return previouslyReturned; } }
export function runReturnedObject(ready: boolean) {
  const receiver = new CachedReceiver();
  if (ready) receiver.hop();
  receiver.hop = constructorTarget;
}
function castFirst(): void {}
function castSecond(): void {}
export function runCast() {
  const steps = {} as any;
  steps.cast = castFirst;
  steps.cast();
  steps.cast = castSecond;
}
`,
      'src/order-top.ts': `
function topFirst(): void {}
function topSecond(): void {}
export const top: any = {};
top.start = topFirst;
top.start();
top.start = topSecond;
export function callTopLater() { top.start(); }
`,
      'src/collide-js/order.js': `
function jsOrderFirst() {}
function jsOrderSecond() {}
export function runJsOrdered() {
  const steps = {};
  steps.run = jsOrderFirst;
  steps.run();
  steps.run = jsOrderSecond;
}
`,
    });
    const result = await runPipelineFromRepo(repoDir, () => {}, {});
    calls = getRelationships(result, 'CALLS');
    uses = getRelationships(result, 'USES');
  }, 120000);

  afterAll(() => {
    if (repoDir !== undefined) fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('emits USES at the assignment for local and imported functions', () => {
    for (const target of ['getLocal', 'getImported']) {
      const edge = edgesFrom(uses, 'src/api.ts').find((c) => c.target === target);
      expect(edge, target).toBeDefined();
      expect(edge!.rel.reason).toBe(VALUE_REF_REASON);
    }
  });

  it('dispatches each call only to the function assigned on its receiver', () => {
    const pairs = calls
      .filter((c) => c.rel.reason === DISPATCH_REASON)
      .map((c) => `${c.source}->${c.target}`)
      .sort();
    expect(pairs).toEqual([
      'callA->first',
      'callB->second',
      'callJa->jsFirst',
      'callJb->jsSecond',
      'callTopLater->topFirst',
      'callTopLater->topSecond',
      'order-top.ts->topFirst',
      'runAliased->aliasFirst',
      'runCast->castFirst',
      'runJsOrdered->jsOrderFirst',
      'runLet->letFirst',
      'runLooped->loopFirst',
      'runLooped->loopSecond',
      'runOrdered->orderFirst',
      'runReturnedObject->constructorTarget',
      'runShared->sharedFirst',
      'useImported->getImported',
      'useJsLocal->getJsLocal',
      'useLocal->getLocal',
    ]);
  });

  it('dispatches no call to a function assigned after it in the same run', () => {
    const later = new Set([
      'runShared->sharedSecond',
      'runAliased->aliasSecond',
      'runOrdered->orderSecond',
      'runLet->letSecond',
      'runCast->castSecond',
      'order-top.ts->topSecond',
      'runJsOrdered->jsOrderSecond',
    ]);
    const dispatched = calls.filter((c) => later.has(`${c.source}->${c.target}`));
    expect(dispatched).toEqual([]);
  });

  it('applies the fan-out cap to one owner with too many functions under a key', () => {
    expect(calls.filter((c) => c.source === 'callBulk')).toEqual([]);
  });

  it('applies the fan-out cap to object-literal and owner registrations combined', () => {
    expect(calls.filter((c) => c.source === 'callMixed')).toEqual([]);
  });

  it('emits nothing for a non-callable assigned value', () => {
    expect(uses.find((c) => c.target === 'DEFAULT_ID')).toBeUndefined();
  });
});

describe('ordered and bounded assignment dispatch', () => {
  let repoDir: string;
  let calls: RelEdge[];
  let uses: RelEdge[];

  beforeAll(async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-ordered-value-refs-'));
    const half = Math.floor(MAX_PROPERTY_DISPATCH_FANOUT / 2) + 1;
    writeFixtureRepo(repoDir, {
      'src/ordered.ts': `
function first() {}
function second() {}
export const api: any = {};
api.action = first; api.action = second;
export function nested() { api.action(); }
const variable: any = {};
variable.item = first;
export function earlier() { variable.item(); }
earlier();
variable.item = second;
export function ordered() {
  const local: any = {};
  local.run = first; local.run = second; local.run();
}
export function beforeWrite() {
  const owner: any = {}; owner.work(); owner.work = first;
}
export function conditional(flag: boolean) {
  const owner: any = {}; owner.maybe = first; if (flag) owner.maybe = second; owner.maybe();
}
export function beforeConditional(flag: boolean) {
  const owner: any = {}; owner.maybe = first; const value = owner.maybe();
  if (flag) owner.maybe = second; return value;
}
export function finalUnconditional(flag: boolean) {
  const owner: any = {}; if (flag) owner.maybe = first;
  owner.maybe = second; return owner.maybe();
}
export function obsoleteBeforeConditional(flag: boolean) {
  const owner: any = {}; owner.maybe = first; owner.maybe = second;
  if (flag) owner.maybe = third; return owner.maybe();
}
function third() {}
export function freeBlock() {
  const owner: any = {}; owner.block = first; { { owner.block = second; } } return owner.block();
}
export function lexicalBlock() {
  const owner: any = {}; owner.block = first; { const inner = 1; owner.block = second; } return owner.block();
}
export function guardedBlock(flag: boolean) {
  const owner: any = {}; owner.block = first; if (flag) { const inner = 1; { owner.block = second; } } return owner.block();
}
export function wrappedValue() { const owner: any = {}; owner.wrap = ((second as any)); return owner.wrap(); }
const singleton: any = {};
export function overwriteShared() { singleton.last = first; singleton.last = second; singleton.last(); }
export function forInitializer(n:number) { for(const target:any={};n-->0;) { if(target.fromInit) target.fromInit(); target.fromInit=first; } }
export function sharedAlias(flag:boolean) { const target = singleton; if (flag) target.once(); target.once = first; }
export function sharedParameter(target:any, flag:boolean) { if(flag) target.using(); target.using = second; }
export function otherParameter(target:any) { target.using(); }
export function freshEachLoop(n:number) { for(let i=0;i<n;i++) {const target:any={}; if(target.once) target.once(); target.once=first;} }
export function nestedFresh(n:number) { for(let i=0;i<n;i++) {const target:any={}; for(let j=0;j<n;j++){if(target.once) target.once(); target.once=first;} } }
export function duringRightHandSide() { const owner: any = {}; owner.update = first; owner.update = owner.update(); }
export function repeated(flag: boolean) {
  const owner: any = {}; owner.repeat = first; while(flag) { owner.repeat(); owner.repeat = second; }
}
export function afterLoop(flag: boolean) {
  const owner: any = {}; while(flag) { owner.repeat = first; } owner.repeat = second; return owner.repeat();
}
export function clear() {
  const owner: any = {}; const disabled = false;
  owner.optional = first; owner.optional = disabled; owner.optional();
}
export function clearLiteral() { const owner: any = {}; owner.literal = first; owner.literal = null; owner.literal(); }
export function clearExpression(x: any) { const owner: any = {}; owner.expr = first; owner.expr = x.lookup(); owner.expr(); }
export function wrapped() { const owner: any = {}; (owner as any).wrapped = second; (owner as any).wrapped(); }
export function dynamic(source: () => any) { source().loose = first; }
export function unrelated(owner: any) { owner.loose(); }
`,
      'src/consumer.ts': `import { api as named } from './ordered'; export function consumer() { named.action(); }`,
      'src/start.ts': `import { duringBoot } from './reader';
export function booting() {} export function ready() {}
export const service: any = {}; service.boot = booting; duringBoot(); service.boot = ready;`,
      'src/reader.ts': `import { service } from './start'; export function duringBoot() { service.boot(); }`,
      'src/ordered.js': `
function jsOne() {} function jsTwo() {}
export function insideJs() { const box = {}; (box).runJs = jsOne; box.runJs = jsTwo; (box).runJs(); }
`,
      'src/mixed.ts': [
        ...Array.from(
          { length: half },
          (_, i) =>
            `export function plain${i}() {} export const holder${i} = { mixed: plain${i} };`,
        ),
        'export const mixedOwner: any = {};',
        ...Array.from(
          { length: half },
          (_, i) =>
            `export function assigned${i}() {} export function install${i}() { mixedOwner.mixed = assigned${i}; }`,
        ),
        'export function combined() { mixedOwner.mixed(); }',
        ...Array.from(
          { length: MAX_PROPERTY_DISPATCH_FANOUT + 1 },
          (_, i) =>
            `export function many${i}() {} export const table${i} = { genericFull: many${i} }; mixedOwner.ownerFull = many${i};`,
        ),
        'export function lone() {} export const singleton = { ownerFull: lone }; mixedOwner.genericFull = lone;',
        'export function genericOver() { mixedOwner.genericFull(); } export function ownedOver() { mixedOwner.ownerFull(); }',
      ].join('\n'),
    });
    const result = await runPipelineFromRepo(repoDir, () => {}, {});
    calls = getRelationships(result, 'CALLS').filter((edge) => edge.rel.reason === DISPATCH_REASON);
    uses = getRelationships(result, 'USES').filter((edge) => edge.rel.reason === VALUE_REF_REASON);
  }, 120000);

  afterAll(() => {
    if (repoDir !== undefined) fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it.each([
    ['ordered', ['second']],
    ['beforeWrite', []],
    ['conditional', ['first', 'second']],
    ['beforeConditional', ['first']],
    ['finalUnconditional', ['second']],
    ['obsoleteBeforeConditional', ['second', 'third']],
    ['wrappedValue', ['second']],
    ['freeBlock', ['second']],
    ['lexicalBlock', ['second']],
    ['guardedBlock', ['first', 'second']],
    ['sharedAlias', ['first']],
    ['overwriteShared', ['second']],
    ['forInitializer', ['first']],
    ['sharedParameter', ['second']],
    ['otherParameter', []],
    ['freshEachLoop', []],
    ['nestedFresh', ['first']],
    ['duringRightHandSide', ['first']],
    ['repeated', ['first', 'second']],
    ['afterLoop', ['second']],
    ['duringBoot', ['booting', 'ready']],
    ['clear', []],
    ['clearLiteral', []],
    ['clearExpression', []],
    ['nested', ['second']],
    ['earlier', ['first', 'second']],
    ['consumer', ['second']],
    ['wrapped', ['second']],
    ['insideJs', ['jsTwo']],
    ['unrelated', []],
    ['combined', []],
    ['genericOver', []],
    ['ownedOver', []],
  ] as const)('selects reaching assignments for %s', (caller, expected) => {
    expect(
      calls
        .filter((edge) => edge.source === caller)
        .map((edge) => edge.target)
        .sort(),
    ).toEqual(expected);
  });

  it('retains the registration reference for a dynamic owner', () => {
    expect(uses.some((edge) => edge.source === 'dynamic' && edge.target === 'first')).toBe(true);
  });
});

// Assert every CALLS producer. A lexical member-cell fallback must not add back
// the overwritten target after ordered property dispatch has resolved the site.
describe.each(['js', 'ts'])('receiver allocations in .%s', (extension) => {
  let repoDir: string;
  let calls: RelEdge[];
  const cases = [
    ['before', 'box.run = first; box.run(); box = {}; box.run = last;', ['first']],
    ['after', 'box.run = first; box = {}; box.run();', []],
    ['afterArray', 'box.run = first; box = []; box.run();', []],
    ['reinstall', 'box.run = first; box = {}; box.run = last; box.run();', ['last']],
    ['later', 'box.run = first; box = {}; box.run(); box.run = last;', []],
    ['optional', 'box.run = first; if (flag) box = {}; box.run();', ['first']],
    ['loop', 'box.run = first; while (flag) { box = {}; flag = false; } box.run();', ['first']],
    ['shadow', 'box.run = first; { let box = {}; box = {}; } box.run();', ['first']],
    [
      'conditionalClass',
      'box.run = first; if (flag) {class C {static {box = {};}}} box.run();',
      ['first'],
    ],
    ['opaque', 'box.run = first; box.run = flag.lookup(); box.run();', []],
    ['twoOwners', 'const other = {}; box.run = first; other.run = last; box.run();', ['first']],
    ['staticWrites', 'class C {static {box.run = first; box.run = last; box.run();}}', ['last']],
    ['staticClear', 'class C {static {box.run = first; box.run = 3; box.run();}}', []],
    ['sharedAlias', 'box = flag; if(flag) box.run(); box.run = first;', ['first']],
    ['unassignedOwner', 'const other = {}; box.run = first; other.run();', []],
    ['logical', 'box.run = first; if (flag) box.run &&= last; box.run();', ['first', 'last']],
    ['indirect', 'box.run = first; box.run = flag ? last : first; box.run();', ['first', 'last']],
    [
      'interveningCall',
      'box = flag; box.run = first; flag.interleave(); box.run(); box.run = last;',
      ['first', 'last'],
    ],
    ['sharedClear', 'box = flag; box.run = first; box.run = 0; box.run();', []],
    ['priorInvocation', 'box = flag; box.run(); box.run = first; box.run = 3;', []],
    ['compound', 'box.run += first; box.run();', []],
  ] as const;

  const varCases = [
    ['varLocal', 'var box={}; box.run=first; box.run(); box.run=last;', ['first']],
    ['varBeforeInit', 'box?.run(); var box={}; box.run=last;', []],
    ['varHoisted', 'var box; box={}; box.run=first; box.run(); box.run=last;', ['first']],
    ['varBareRedeclare', 'var box={}; box.run=first; {var box;} box.run();', ['first']],
    ['varNested', '{ let marker; var box={}; box.run=first; } box.run();', ['first']],
    ['varReplaced', 'var box={}; box.run=first; box={}; box.run();', []],
    ['varInterleaved', 'var box={}; box={}; box.run=first; { let x; var box={}; } box.run();', []],
    ['varConditional', 'var box={}; box.run=first; if(flag){var box={};} box.run();', ['first']],
    ['varLoopInit', 'for(var box={};flag;) {box.run(); box.run=first;}', ['first']],
    ['varEachLoop', 'while(flag){var box={};box.run();box.run=first;}', []],
    ['varBeforeLoopInit', 'while(flag){box?.run();var box={};box.run=first;}', ['first']],
    [
      'varSkippedLoopInit',
      'while(flag){if(flag.use){var box={};}box?.run();box.run=first;}',
      ['first'],
    ],
    ['varLoopHeader', 'while(box?.run()) {var box={}; box.run=first;}', []],
    [
      'varReachableHeader',
      'while(flag || box?.run()){flag=false;var box={};box.run=first;}',
      ['first'],
    ],
    [
      'varSeededHeader',
      'box={};box.run=last;while(box?.run()){var box={};box.run=first;}',
      ['first', 'last'],
    ],
    ['varLoopObject', 'while(flag){var box={marker:1};box.run?.();box.run=first;}', []],
    ['varLoopArray', 'while(flag){var box=[1];box.run?.();box.run=first;}', []],
    ['varInitializerCall', 'while(flag){var box={marker:box?.run()};box.run=first;}', ['first']],
    [
      'varStaticScopes',
      'class A {static {var box={}; box.run=first;}} class B {static {var box={}; box.run=last; box.run();}}',
      ['last'],
    ],
    ['varAfterLoop', 'while(flag){var box={};box.run=first;} box.run();', ['first']],
    ['varAliased', 'var box={}; { var box=flag; } if(flag)box.run();box.run=last;', ['last']],
    ['varShadow', 'var box={};box.run=first;{let box={};box.run=last;}box.run();', ['first']],
  ] as const;

  beforeAll(async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-receiver-lifetime-'));
    const files: Record<string, string> = {
      ['handlers.' + extension]: 'export function first() {} export function last() {}',
    };
    for (const [name, body] of cases) {
      files[name + '.' + extension] =
        `import { first, last } from './handlers'; export function ${name}(flag) { let box = {}; ${body} }`;
    }
    for (const [name, body] of varCases) {
      files[name + '.' + extension] =
        `import { first, last } from './handlers'; export function ${name}(flag) { ${body} }`;
    }
    files['same-file.' + extension] =
      `function localHandler(){} export function cleared() { let box={}; box.run=localHandler; box={}; box.run(); }`;
    writeFixtureRepo(repoDir, files);
    const result = await runPipelineFromRepo(repoDir, () => {}, {});
    calls = getRelationships(result, 'CALLS');
  }, 120000);
  afterAll(() => {
    if (repoDir) fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('clears a same-file callable seed when the receiver changes', () => {
    expect(
      calls.filter((edge) => edge.source === 'cleared' && edge.target === 'localHandler'),
    ).toEqual([]);
  });

  it.each([...cases, ...varCases])(
    '%s calls only the reaching handlers',
    (name, _body, expected) => {
      const handlers = calls.filter(
        (edge) =>
          edge.sourceFilePath === name + '.' + extension &&
          edge.targetFilePath === 'handlers.' + extension,
      );
      expect(handlers.map((edge) => edge.target).sort()).toEqual(expected);
    },
  );
});

describe('unshadowed built-in/global receivers skip property-dispatch', () => {
  let repoDir: string;
  let result: PipelineResult;

  beforeAll(async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-ts-global-dispatch-'));
    writeFixtureRepo(repoDir, {
      'src/site.ts': `
export function allUsers(): void {}
export function keysHelper(): void {}
export function reflectHelper(): void {}
export const siteRegistry = {
  all: allUsers,
  keys: keysHelper,
  get: reflectHelper,
};
`,
      'src/worker.ts': `
export async function runWorker(): Promise<void> {
  await Promise.all([]);
  Object.keys({});
  Reflect.get({}, 'x');
}
export function runShadowed(): void {
  const Promise = { all: () => {} };
  Promise.all([]);
}
`,
    });
    result = await runPipelineFromRepo(repoDir, () => {}, {});
  }, 120000);

  afterAll(() => {
    if (repoDir !== undefined) fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('does not synthesize property-dispatch CALLS on unshadowed Promise, Object, or Reflect', () => {
    const workerCalls = edgesFrom(getRelationships(result, 'CALLS'), 'src/worker.ts').filter(
      (c) => c.source === 'runWorker' && c.rel.reason === DISPATCH_REASON,
    );
    expect(workerCalls).toEqual([]);
  });

  it('keeps shadowed local receivers eligible for property-dispatch', () => {
    const shadowedCalls = edgesFrom(getRelationships(result, 'CALLS'), 'src/worker.ts').filter(
      (c) => c.source === 'runShadowed' && c.rel.reason === DISPATCH_REASON,
    );
    expect(shadowedCalls.map((c) => c.target)).toEqual(['allUsers']);
  });
});

describe('classic scripts that redefine a built-in global keep property-dispatch', () => {
  let repoDir: string;
  let result: PipelineResult;

  beforeAll(async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-js-script-global-dispatch-'));
    writeFixtureRepo(repoDir, {
      'script-a.js': `
function userGet() {}
function userAll() {}
var Reflect = { get: userGet };
var Promise = { all: userAll };
`,
      'script-b.js': `
function useAll() { return Promise.all([]); }
function useKeys() { return Reflect.get({}, 'x'); }
`,
    });
    result = await runPipelineFromRepo(repoDir, () => {}, {});
  }, 120000);

  afterAll(() => {
    if (repoDir !== undefined) fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('links Promise.all and Reflect.get to the functions the script registered', () => {
    const calls = edgesFrom(getRelationships(result, 'CALLS'), 'script-b.js').filter(
      (c) => c.rel.reason === DISPATCH_REASON,
    );
    expect(calls.map((c) => `${c.source}->${c.target}`).sort(compareCodeUnits)).toEqual([
      'useAll->userAll',
      'useKeys->userGet',
    ]);
  });
});

// A top-level declaration is global only in a classic script. In an ES module or
// a CommonJS module it is local to that file, so it cannot turn another file's
// `Promise.all(...)` into a call of a registered `all` function.
const REGISTRY_BODY = `
function userAll() { console.log('userAll ran'); }
function userKeys() { console.log('userKeys ran'); }
function userGet() { console.log('userGet ran'); }
const registry = { all: userAll, keys: userKeys, get: userGet };
`;
const CALLER_BODY = `
  Promise.all([]);
  Object.keys({});
  Reflect.get({}, 'k');
`;
const LOCAL_DECLARATIONS = `
const Promise = class {};
const Object = class {};
const Reflect = class {};
`;
const moduleLocalFixtures = {
  'ES module (.js)': {
    'local.js': `${LOCAL_DECLARATIONS}\nexport const useLocal = () => [Promise, Object, Reflect];\n`,
    'registry.js': `${REGISTRY_BODY}\nexport { registry };\n`,
    'caller.js': `export function run() {${CALLER_BODY}}\n`,
  },
  'CommonJS (.js)': {
    'local.js': `${LOCAL_DECLARATIONS}\nmodule.exports = { useLocal: () => [Promise, Object, Reflect] };\n`,
    'registry.js': `${REGISTRY_BODY}\nmodule.exports = { registry };\n`,
    'caller.js': `function run() {${CALLER_BODY}}\nmodule.exports = { run };\n`,
  },
  // Node reads every `.js` file of a `"type": "module"` package as an ES module,
  // even one with no import or export statement.
  'ES module package (.js without import or export)': {
    'package.json': '{ "name": "esm-pkg", "type": "module" }\n',
    'local.js': `${LOCAL_DECLARATIONS}\nfunction useLocal() { return [Promise, Object, Reflect]; }\n`,
    'registry.js': `${REGISTRY_BODY}\nexport { registry };\n`,
    'caller.js': `export function run() {${CALLER_BODY}}\n`,
  },
  'ES module (.ts)': {
    'local.ts': `${LOCAL_DECLARATIONS}\nexport const useLocal = () => [Promise, Object, Reflect];\n`,
    'registry.ts': `${REGISTRY_BODY}\nexport { registry };\n`,
    'caller.ts': `export function run(): void {${CALLER_BODY}}\n`,
  },
  // tsc 7.0.2: `moduleDetection: force` makes every non-declaration file a
  // module, so a `const Promise` in a `.ts` or `.js` file with no import or
  // export is not a redeclaration of the library's `Promise` (no TS2451).
  'moduleDetection force (.ts without import or export)': {
    'tsconfig.json': '{ "compilerOptions": { "moduleDetection": "force" } }\n',
    'local.ts': `${LOCAL_DECLARATIONS}\nfunction useLocal() { return [Promise, Object, Reflect]; }\n`,
    'registry.ts': `${REGISTRY_BODY}\nexport { registry };\n`,
    'caller.ts': `export function run(): void {${CALLER_BODY}}\n`,
  },
  'moduleDetection force (.js without import or export)': {
    'tsconfig.json': '{ "compilerOptions": { "allowJs": true, "moduleDetection": "force" } }\n',
    'local.js': `${LOCAL_DECLARATIONS}\nfunction useLocal() { return [Promise, Object, Reflect]; }\n`,
    'registry.js': `${REGISTRY_BODY}\nexport { registry };\n`,
    'caller.js': `export function run() {${CALLER_BODY}}\n`,
  },
  // tsc 7.0.2: under `module: nodenext` a `.ts` file of a `"type": "module"`
  // package is a module.
  'nodenext package of type module (.ts without import or export)': {
    'package.json': '{ "name": "esm-pkg", "type": "module" }\n',
    'tsconfig.json': '{ "compilerOptions": { "module": "nodenext", "moduleDetection": "auto" } }\n',
    'local.ts': `${LOCAL_DECLARATIONS}\nfunction useLocal() { return [Promise, Object, Reflect]; }\n`,
    'registry.ts': `${REGISTRY_BODY}\nexport { registry };\n`,
    'caller.ts': `export function run(): void {${CALLER_BODY}}\n`,
  },
  // tsc 7.0.2: under `moduleDetection: auto` a `.mjs` file is a module.
  'ES module (.mjs without import or export)': {
    'local.mjs': `${LOCAL_DECLARATIONS}\nfunction useLocal() { return [Promise, Object, Reflect]; }\n`,
    'registry.mjs': `${REGISTRY_BODY}\nexport { registry };\n`,
    'caller.mjs': `export function run() {${CALLER_BODY}}\n`,
  },
} as const;

describe.each(Object.entries(moduleLocalFixtures))(
  'a module-local Promise/Object/Reflect declaration does not switch the filter off: %s',
  (_kind, files) => {
    let repoDir: string;
    let result: PipelineResult;

    beforeAll(async () => {
      repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-module-local-global-dispatch-'));
      writeFixtureRepo(repoDir, files);
      result = await runPipelineFromRepo(repoDir, () => {}, {});
    }, 120000);

    afterAll(() => {
      if (repoDir !== undefined) fs.rmSync(repoDir, { recursive: true, force: true });
    });

    it('gives the built-in receivers in another file no property-dispatch CALLS', () => {
      const caller = Object.keys(files).find((file) => file.startsWith('caller.'));
      const dispatch = edgesFrom(getRelationships(result, 'CALLS'), caller ?? '').filter(
        (c) => c.rel.reason === DISPATCH_REASON,
      );
      expect(dispatch.map((c) => `${c.source}->${c.target}`)).toEqual([]);
    });
  },
);

// A file with no module syntax is a global script unless the compiler or Node
// says otherwise, so these keep the dispatch to the function the script registered.
const SCRIPT_REGISTRY = `
function userAll() {}
var Promise = { all: userAll };
`;
const SCRIPT_CALLER = 'function useAll() { return Promise.all([]); }\n';
const globalScriptFixtures = {
  // tsc 7.0.2 reports TS2451 for a top-level `const Promise` in a syntaxless
  // `.js` file of a `"type": "commonjs"` package, as it does without a
  // package.json; Node loads both as CommonJS, so the two cannot differ.
  'syntaxless .js in a "type": "commonjs" package': {
    'package.json': '{ "name": "cjs-pkg", "type": "commonjs" }\n',
    'script-a.js': SCRIPT_REGISTRY,
    'script-b.js': SCRIPT_CALLER,
  },
  // Same under `module: nodenext` with `moduleDetection: auto` (TS2451).
  'syntaxless .js in a "type": "commonjs" package under nodenext': {
    'package.json': '{ "name": "cjs-pkg", "type": "commonjs" }\n',
    'tsconfig.json': '{ "compilerOptions": { "module": "nodenext", "moduleDetection": "auto" } }\n',
    'script-a.js': SCRIPT_REGISTRY,
    'script-b.js': SCRIPT_CALLER,
  },
  // tsc 7.0.2: TS2451 under `moduleDetection: legacy`, whatever the extension.
  'syntaxless .ts under moduleDetection legacy': {
    'tsconfig.json':
      '{ "compilerOptions": { "module": "nodenext", "moduleDetection": "legacy" } }\n',
    'script-a.ts': SCRIPT_REGISTRY,
    'script-b.ts': SCRIPT_CALLER,
  },
} as const;

describe.each(Object.entries(globalScriptFixtures))(
  'a global script keeps property-dispatch on a redefined Promise: %s',
  (_kind, files) => {
    let repoDir: string;
    let result: PipelineResult;

    beforeAll(async () => {
      repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-global-script-dispatch-'));
      writeFixtureRepo(repoDir, files);
      result = await runPipelineFromRepo(repoDir, () => {}, {});
    }, 120000);

    afterAll(() => {
      if (repoDir !== undefined) fs.rmSync(repoDir, { recursive: true, force: true });
    });

    it('links Promise.all to the function the script registered', () => {
      const caller = Object.keys(files).find((file) => file.startsWith('script-b.'));
      const dispatch = edgesFrom(getRelationships(result, 'CALLS'), caller ?? '').filter(
        (c) => c.rel.reason === DISPATCH_REASON,
      );
      expect(dispatch.map((c) => `${c.source}->${c.target}`)).toEqual(['useAll->userAll']);
    });
  },
);

// The pipeline replaces the parsed files by disk-backed copies once the scope
// tree is sealed (`GITNEXUS_DISK_SCOPE_INDEX`). The classification must give
// the same answer for the copy.
type SealedRun = { result: PipelineResult; sealCalls: number; cleanup: () => void };

async function runUnderScopeSeal(files: Record<string, string>): Promise<SealedRun> {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-sealed-global-dispatch-'));
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-sealed-global-store-'));
  const cleanup = () => {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(storeDir, { recursive: true, force: true });
  };
  writeFixtureRepo(repoDir, files);
  const previous = process.env.GITNEXUS_DISK_SCOPE_INDEX;
  const seal = vi.spyOn(TransitionalScopeTree.prototype, 'seal');
  process.env.GITNEXUS_DISK_SCOPE_INDEX = '1';
  try {
    const result = await runPipelineFromRepo(repoDir, () => {}, { parsedFileStorePath: storeDir });
    return { result, sealCalls: seal.mock.calls.length, cleanup };
  } finally {
    seal.mockRestore();
    if (previous === undefined) delete process.env.GITNEXUS_DISK_SCOPE_INDEX;
    else process.env.GITNEXUS_DISK_SCOPE_INDEX = previous;
  }
}

describe.each([
  'ES module package (.js without import or export)',
  'moduleDetection force (.ts without import or export)',
  'moduleDetection force (.js without import or export)',
] as const)('under the disk-backed scope seal, %s keeps the filter on', (kind) => {
  const files = moduleLocalFixtures[kind];
  let sealed: SealedRun | undefined;
  const sealedResult = (): PipelineResult => {
    if (sealed === undefined) throw new Error('pipeline did not run');
    return sealed.result;
  };

  beforeAll(async () => {
    sealed = await runUnderScopeSeal(files);
  }, 120000);

  afterAll(() => {
    sealed?.cleanup();
  });

  it('goes through the sealed scope tree', () => {
    expect(sealed?.sealCalls).toBeGreaterThan(0);
  });

  it('gives the built-in receivers in another file no property-dispatch CALLS', () => {
    const caller = Object.keys(files).find((file) => file.startsWith('caller.'));
    const dispatch = edgesFrom(getRelationships(sealedResult(), 'CALLS'), caller ?? '').filter(
      (c) => c.rel.reason === DISPATCH_REASON,
    );
    expect(dispatch.map((c) => `${c.source}->${c.target}`)).toEqual([]);
  });
});

describe('under the disk-backed scope seal, a global script keeps property-dispatch', () => {
  let sealed: SealedRun | undefined;
  const sealedResult = (): PipelineResult => {
    if (sealed === undefined) throw new Error('pipeline did not run');
    return sealed.result;
  };

  beforeAll(async () => {
    sealed = await runUnderScopeSeal({
      'script-a.js': SCRIPT_REGISTRY,
      'script-b.js': SCRIPT_CALLER,
    });
  }, 120000);

  afterAll(() => {
    sealed?.cleanup();
  });

  it('goes through the sealed scope tree', () => {
    expect(sealed?.sealCalls).toBeGreaterThan(0);
  });

  it('links Promise.all to the function the script registered', () => {
    const dispatch = edgesFrom(getRelationships(sealedResult(), 'CALLS'), 'script-b.js').filter(
      (c) => c.rel.reason === DISPATCH_REASON,
    );
    expect(dispatch.map((c) => `${c.source}->${c.target}`)).toEqual(['useAll->userAll']);
  });
});

// `isBuiltInName` also lists call-graph noise (`useState`, `memo`, `forEach`):
// callee names, not global objects. Only a global object is skipped; a member
// call on any other undeclared name keeps the property-dispatch edge it had.
describe('a name that is not a global object keeps property-dispatch', () => {
  let repoDir: string;
  let result: PipelineResult;

  beforeAll(async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-noise-name-dispatch-'));
    writeFixtureRepo(repoDir, {
      'src/hooks.ts': `
export function foo(): void {}
export function keysHelper(): void {}
export const registry = { foo, keys: keysHelper };
`,
      'src/use.ts': `
export function viaUseState(): void { useState.foo(); }
export function viaMemo(): void { memo.foo(); }
export function viaForEach(): void { forEach.foo(); }
export function viaObject(): void { Object.keys({}); }
`,
    });
    result = await runPipelineFromRepo(repoDir, () => {}, {});
  }, 120000);

  afterAll(() => {
    if (repoDir !== undefined) fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('links useState.foo, memo.foo and forEach.foo, and skips Object.keys', () => {
    const dispatch = edgesFrom(getRelationships(result, 'CALLS'), 'src/use.ts').filter(
      (c) => c.rel.reason === DISPATCH_REASON,
    );
    expect(dispatch.map((c) => `${c.source}->${c.target}`).sort(compareCodeUnits)).toEqual([
      'viaForEach->foo',
      'viaMemo->foo',
      'viaUseState->foo',
    ]);
  });
});
