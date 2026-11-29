/**
 * #1646 — ES2022 `class_static_block` (`static { ... }`) scope isolation and
 * `this` boundary checks for TypeScript and JavaScript through the real worker
 * ingestion pipeline (`dist/`).
 */
import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runPipelineFromRepo } from '../../src/core/ingestion/pipeline.js';
import { loadParseCache, pruneCache, saveParseCache } from '../../src/storage/parse-cache.js';
import { runtimeParseIdentity } from '../helpers/runtime-parse-identity.js';
import { DIST_WORKER_URL, distWorkerExists } from '../helpers/worker-parse.js';

vi.setConfig({ testTimeout: 90_000 });

const describeIfWorkerBuilt = distWorkerExists() ? describe : describe.skip;

interface AnalyzedEdges {
  calls: string[];
  accesses: string[];
  failures: number;
}

const formatEdges = (result: Awaited<ReturnType<typeof runPipelineFromRepo>>): AnalyzedEdges => {
  const byType = (type: string) =>
    result.graph.relationships
      .filter((rel) => rel.type === type)
      .map((rel) => `${rel.sourceId} -> ${rel.targetId}`)
      .sort();

  return {
    calls: byType('CALLS'),
    accesses: byType('ACCESSES'),
    failures: result.scopeExtractionFailures.length,
  };
};

const analyzeFiles = async (files: Record<string, string>): Promise<AnalyzedEdges> => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-class-static-block-'));
  try {
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, name), content, 'utf-8');
    }
    const result = await runPipelineFromRepo(dir, () => {}, {
      workerPoolSize: 1,
      workerUrlForTest: DIST_WORKER_URL,
      skipGraphPhases: true,
    });
    return formatEdges(result);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

describeIfWorkerBuilt('class_static_block scope isolation (#1646)', () => {
  describe.each(['ts', 'js'] as const)('.%s', (ext) => {
    const file = `mod.${ext}`;

    it('stops `this` from leaking out of Inner static {} to Outer.leak', async () => {
      const res = await analyzeFiles({
        [file]: [
          'export class Outer {',
          '  leak() {}',
          '  run() {',
          '    class Inner {',
          '      static {',
          '        this.leak();',
          '      }',
          '    }',
          '    return Inner;',
          '  }',
          '}',
        ].join('\n'),
      });
      expect(res.failures).toBe(0);
      expect(res.calls).toEqual([]);
    });

    it('isolates `var` across sibling static {} blocks while allowing `var` to escape nested `if` inside the same static {}', async () => {
      const res = await analyzeFiles({
        [file]: [
          'export class SvcA { ping() {} }',
          'export class SvcB { pong() {} }',
          'export class Multi {',
          '  static {',
          '    var leakedSibling = new SvcA();',
          '    if (true) {',
          '      var innerVar = new SvcB();',
          '    }',
          '    innerVar.pong();',
          '  }',
          '  static {',
          '    leakedSibling.ping();',
          '  }',
          '}',
        ].join('\n'),
      });
      expect(res.failures).toBe(0);
      expect(res.calls).toEqual([
        `Class:${file}:Multi -> Class:${file}:SvcA`,
        `Class:${file}:Multi -> Class:${file}:SvcB`,
        `Class:${file}:Multi -> Method:${file}:SvcB.pong#0`,
      ]);
    });

    it('prevents `var` inside static {} from escaping to enclosing functions or module scope', async () => {
      const res = await analyzeFiles({
        [file]: [
          'export class Svc { run() {} }',
          'export function host() {',
          '  class Box {',
          '    static {',
          '      var s = new Svc();',
          '      s.run();',
          '    }',
          '  }',
          '  s.run();',
          '  return Box;',
          '}',
          'export class ModBox {',
          '  static {',
          '    var m = new Svc();',
          '  }',
          '}',
          'm.run();',
        ].join('\n'),
      });
      expect(res.failures).toBe(0);
      expect(res.calls).toEqual([
        `Class:${file}:Box -> Class:${file}:Svc`,
        `Class:${file}:Box -> Method:${file}:Svc.run#0`,
        `Class:${file}:ModBox -> Class:${file}:Svc`,
      ]);
    });

    it('protects instance fields from `this.field = ...` inside static {} while preserving instance accesses', async () => {
      const res = await analyzeFiles({
        [file]: [
          'export class Right { go() {} }',
          'export class Wrong { go() {} }',
          'export class Guard {',
          '  field = new Right();',
          '  static {',
          '    this.field = new Wrong();',
          '  }',
          '  use() {',
          '    this.field.go();',
          '  }',
          '}',
        ].join('\n'),
      });
      expect(res.failures).toBe(0);
      expect(res.calls).toEqual([
        `Class:${file}:Guard -> Class:${file}:Right`,
        `Class:${file}:Guard -> Class:${file}:Wrong`,
        `Method:${file}:Guard.use#0 -> Method:${file}:Right.go#0`,
      ]);
      expect(res.accesses).toEqual([`Method:${file}:Guard.use#0 -> Property:${file}:Guard.field`]);
    });

    it('keeps valid static {} calls, nested arrow `this` blocking, nested functions, and class expressions intact', async () => {
      const res = await analyzeFiles({
        [file]: [
          'export class Helper { work() {} }',
          'export class Outer {',
          '  leak() {}',
          '  run() {',
          '    class Holder {',
          '      static {',
          '        const h = new Helper();',
          '        h.work();',
          '        const arrow = () => { this.leak(); };',
          '        arrow();',
          '        function innerFn() {',
          '          const k = new Helper();',
          '          k.work();',
          '        }',
          '        innerFn();',
          '      }',
          '    }',
          '    const ExprBox = class {',
          '      static {',
          '        const e = new Helper();',
          '        e.work();',
          '        this.leak();',
          '      }',
          '    };',
          '    const NamedExpr = class ExprNamed {',
          '      static {',
          '        const n = new Helper();',
          '        n.work();',
          '        this.leak();',
          '      }',
          '    };',
          '    return [Holder, ExprBox, NamedExpr];',
          '  }',
          '}',
        ].join('\n'),
      });
      expect(res.failures).toBe(0);
      expect(res.calls).toEqual(
        [
          `Class:${file}:Outer.ExprNamed@24:22 -> Class:${file}:Helper`,
          `Class:${file}:Outer.ExprNamed@24:22 -> Method:${file}:Helper.work#0`,
          `Class:${file}:Outer.Holder -> Class:${file}:Helper`,
          `Class:${file}:Outer.Holder -> Function:${file}:Outer.Holder.arrow`,
          `Class:${file}:Outer.Holder -> Function:${file}:Outer.Holder.innerFn#0`,
          `Class:${file}:Outer.Holder -> Method:${file}:Helper.work#0`,
          `Function:${file}:Outer.Holder.innerFn#0 -> Class:${file}:Helper`,
          `Function:${file}:Outer.Holder.innerFn#0 -> Method:${file}:Helper.work#0`,
          `Method:mod.${ext}:Outer.run#0 -> Class:${file}:Helper`,
          `Method:mod.${ext}:Outer.run#0 -> Method:${file}:Helper.work#0`,
        ].sort(),
      );
    });
  });

  it('preserves identical static {} isolation across cold parse and warm parse-cache reuse', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gn-static-block-cache-'));
    const repo = path.join(dir, 'repo');
    const storage = path.join(dir, 'storage');
    try {
      await fsp.mkdir(repo);
      const source = [
        'export class Svc { run() {} }',
        'export class Outer {',
        '  leak() {}',
        '  run() {',
        '    class Inner {',
        '      static {',
        '        var local = new Svc();',
        '        local.run();',
        '        this.leak();',
        '      }',
        '    }',
        '    return Inner;',
        '  }',
        '}',
      ].join('\n');
      await fsp.writeFile(path.join(repo, 'a.ts'), source, 'utf-8');
      await fsp.writeFile(path.join(repo, 'b.js'), source, 'utf-8');

      const identity = await runtimeParseIdentity();
      const coldCache = await loadParseCache(storage, identity, storage);
      const cold = await runPipelineFromRepo(repo, () => {}, {
        workerPoolSize: 1,
        workerUrlForTest: DIST_WORKER_URL,
        parseCache: coldCache,
        skipGraphPhases: true,
      });
      expect(cold.usedWorkerPool).toBe(true);
      expect(cold.reparsedFileCount).toBe(2);
      expect(cold.parseCacheHitFileCount).toBe(0);

      pruneCache(coldCache, coldCache.usedKeys);
      await saveParseCache(storage, coldCache);

      const warmCache = await loadParseCache(storage, identity, storage);
      const warm = await runPipelineFromRepo(repo, () => {}, {
        workerPoolSize: 1,
        workerUrlForTest: DIST_WORKER_URL,
        parseCache: warmCache,
        skipGraphPhases: true,
      });
      expect(warm.usedWorkerPool).toBe(false);
      expect(warm.reparsedFileCount).toBe(0);
      expect(warm.parseCacheHitFileCount).toBe(2);

      const expected = {
        calls: [
          'Class:a.ts:Outer.Inner -> Class:a.ts:Svc',
          'Class:a.ts:Outer.Inner -> Method:a.ts:Svc.run#0',
          'Class:b.js:Outer.Inner -> Class:b.js:Svc',
          'Class:b.js:Outer.Inner -> Method:b.js:Svc.run#0',
        ],
        accesses: [
          'Method:a.ts:Outer.run#0 -> Class:a.ts:Outer.Inner',
          'Method:b.js:Outer.run#0 -> Class:b.js:Outer.Inner',
        ],
        failures: 0,
      };
      expect(formatEdges(cold)).toEqual(expected);
      expect(formatEdges(warm)).toEqual(expected);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});
