/**
 * #3913 review: a validator-shaped NAME must not suppress a finding without a
 * resolved body that proves the value is inert for the sink kind.
 */
import { describe, expect, it } from 'vitest';
import { cfgsOf, importsFor } from '../../helpers/ts-cfg-harness.js';
import { computeReachingDefs } from '../../../src/core/ingestion/cfg/reaching-defs.js';
import type { SourceSinkSanitizerSpec } from '../../../src/core/ingestion/taint/source-sink-config.js';
import {
  buildTaintImportIndex,
  matchFunctionSites,
} from '../../../src/core/ingestion/taint/match.js';
import { computeTaintFlows } from '../../../src/core/ingestion/taint/propagate.js';
import {
  resolveBarrierExclusions,
  resolveVisibleValidators,
} from '../../../src/core/ingestion/taint/barrier-guards.js';

const spec = (kind: 'command-injection' | 'sql-injection' | 'code-injection', name: string) =>
  ({
    sources: [{ kind: 'remote-input', objects: ['req'], properties: ['body'] }],
    sinks: [{ name, kind, args: [0], global: true }],
    sanitizers: [],
  }) as SourceSinkSanitizerSpec;

function run(code: string, s = spec('command-injection', 'exec')) {
  const cfgs = cfgsOf(code);
  const cfg = cfgs.find((c) => c.functionName === 'f') ?? cfgs[0];
  const imports = importsFor(code);
  const validators = resolveVisibleValidators(cfgs, imports);
  const flows = computeTaintFlows(
    cfg,
    computeReachingDefs(cfg),
    matchFunctionSites(cfg, s, buildTaintImportIndex(imports)),
    undefined,
    undefined,
    {
      excludeBarrierCallees: resolveBarrierExclusions(cfgs, imports),
      ...(validators.length > 0 ? { validators } : {}),
    },
  );
  return { findings: flows.findings.length, kills: flows.kills.length };
}

const guarded = (callee = 'isValidHostName', sink = 'exec') =>
  `function f(req: any) { if (!${callee}(req.body)) return; ${sink}(req.body); }`;
const HOST = `function isValidHostName(h: string) { return /^[a-z0-9.-]+(?![\\s\\S])/i.test(h); }`;

describe('barrier guards must not trust a validator name alone (#3913 review)', () => {
  it.each([
    ['an unresolved', guarded()],
    ['an external-package', `import { isValidHostName } from 'validator-lib';\n${guarded()}`],
    ['a no-op', `${guarded()}\nfunction isValidHostName(h: string) {}`],
    ['an always-true', `${guarded()}\nfunction isValidHostName(h: string) { return true; }`],
    [
      'an unrelated-value',
      `${guarded()}\nfunction isValidHostName(h: string) { return /^[a-z]+$/.test(MODE); }`,
    ],
    [
      'a length-only',
      `${guarded()}\nfunction isValidHostName(h: string) { return h.length < 64; }`,
    ],
    [
      'a shell-metacharacter',
      `${guarded()}\nfunction isValidHostName(h: string) { return /^[a-z ;&|]+$/.test(h); }`,
    ],
    [
      'a dollar-anchored',
      `${guarded()}\nfunction isValidHostName(h: string) { return /^[a-z0-9.-]+$/i.test(h); }`,
    ],
    [
      'an async',
      `${guarded()}\nasync function isValidHostName(h: string) { return /^[a-z0-9.-]+(?![\\s\\S])/i.test(h); }`,
    ],
    [
      'a parameter-shadowed',
      `function f(req: any, isValidHostName: any) { if (!isValidHostName(req.body)) return; exec(req.body); }\n${HOST}`,
    ],
    [
      'a nested-function-shadowed',
      `function f(req: any) { function isValidHostName(h: string) { return true; } if (!isValidHostName(req.body)) return; exec(req.body); }\n${HOST}`,
    ],
    [
      'an enclosing-function-shadowed',
      `function outer() { function isValidHostName(h: string) { return true; } ${guarded()} }\n${HOST}`,
    ],
    [
      'an enclosing-parameter-shadowed',
      `function outer(isValidHostName: any) { ${guarded()} }\n${HOST}`,
    ],
    [
      'an enclosing-local-shadowed',
      `function outer(v: any) { const isValidHostName = v; ${guarded()} }\n${HOST}`,
    ],
    ['a sibling-scoped', `function g() { ${HOST} }\n${guarded()}`],
    [
      'a method-named external-package',
      `import { isValidHostName } from 'validator-lib';\n${guarded()}\nclass K { ${HOST.replace('function ', '')} }`,
    ],
  ])('keeps the command-injection finding for %s validator', (_label, code) => {
    expect(run(code)).toEqual({ findings: 1, kills: 0 });
  });

  it.each([
    ['sql-injection', 'query'],
    ['code-injection', 'evaluate'],
  ] as const)('a hostname validator does not barrier a %s sink', (kind, name) => {
    expect(run(`${guarded('isValidHostName', name)}\n${HOST}`, spec(kind, name)).findings).toBe(1);
  });

  it('control: a resolved body that proves a command-safe alphabet keeps its barrier', () => {
    expect(run(`${guarded()}\n${HOST}`)).toEqual({ findings: 0, kills: 1 });
  });
});
