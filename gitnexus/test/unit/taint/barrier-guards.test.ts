/**
 * #3913 — validating-predicate barrier guards (CDG, `__proto__` callees, filter).
 */
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import { describe, it, expect, vi } from 'vitest';
import { cfgOf, cfgsOf, importsFor } from '../../helpers/ts-cfg-harness.js';
import { computeReachingDefs } from '../../../src/core/ingestion/cfg/reaching-defs.js';
import { hasTaintSafeSites } from '../../../src/core/ingestion/taint/site-safety.js';
import type { SourceSinkSanitizerSpec } from '../../../src/core/ingestion/taint/source-sink-config.js';
import {
  buildTaintImportIndex,
  matchFunctionSites,
} from '../../../src/core/ingestion/taint/match.js';
import { computeTaintFlows } from '../../../src/core/ingestion/taint/propagate.js';
import { expandCharClassBody } from '../../../src/core/ingestion/taint/barrier-alphabet.js';
import {
  buildBarrierGuardIndex,
  compactConditionText,
  discoverBarrierValidators,
  discoverProtoGuardCallees,
  discoverProtoGuardRefs,
  functionContainsProtoGuard,
  isBarrierCalleeName,
  isBarrierGuarded,
  resolveBarrierExclusions,
  resolveVisibleValidators,
  sinkBarrierArgMatch,
  type BarrierValidator,
  type ProtoGuardRef,
  validatedLabelForCondition,
} from '../../../src/core/ingestion/taint/barrier-guards.js';
import type { FunctionCfg, SiteRecord } from '../../../src/core/ingestion/cfg/types.js';
import { isEmitSafeCfg } from '../../../src/core/ingestion/cfg/emit.js';
import { resolveTsTarget } from '../../../src/core/ingestion/languages/typescript/import-target.js';
import type { ParsedImport } from 'gitnexus-shared';

/** Resolved hostname alphabet — mechanics tests must not rely on name alone. */
const HOST_VALIDATOR = `function isValidHostName(h: string) { return /^[a-z0-9.-]+(?![\\s\\S])/i.test(h); }`;

/** Production wiring: the TS provider resolves `fromFile`'s imports over the fixture files. */
function exclusionsFor(
  cfgs: readonly FunctionCfg[],
  imports: readonly ParsedImport[],
  repo: readonly ProtoGuardRef[] | undefined,
  fromFile: string,
  extraFilePaths: readonly string[] = [],
): ReadonlySet<string> {
  const allFilePaths = new Set([
    fromFile,
    ...(repo ?? []).map((r) => r.filePath),
    ...extraFilePaths,
  ]);
  return resolveBarrierExclusions(cfgs, imports, repo, (imp) =>
    resolveTsTarget(imp.targetRaw ?? '', { fromFile, allFilePaths }),
  );
}

function validatorsFor(
  cfgs: readonly FunctionCfg[],
  imports: readonly ParsedImport[],
  repo: readonly BarrierValidator[] | undefined,
  fromFile: string,
  extraFilePaths: readonly string[] = [],
): readonly BarrierValidator[] {
  const allFilePaths = new Set([
    fromFile,
    ...(repo ?? []).map((r) => r.filePath),
    ...extraFilePaths,
  ]);
  return resolveVisibleValidators(cfgs, imports, repo, (imp) =>
    resolveTsTarget(imp.targetRaw ?? '', { fromFile, allFilePaths }),
  );
}

/** Retarget CFG filePath for cross-module exclusion tests. */
function withFilePath(cfgs: readonly FunctionCfg[], filePath: string): FunctionCfg[] {
  return cfgs.map((c) => ({ ...c, filePath }));
}

const MECH: SourceSinkSanitizerSpec = {
  sources: [
    {
      kind: 'remote-input',
      objects: ['req', '$req'],
      properties: ['body', 'query', 'params', 'headers'],
    },
  ],
  sinks: [{ name: 'exec', kind: 'command-injection', args: [0], global: true }],
  sanitizers: [],
};

function withoutBarrierEffects(cfg: FunctionCfg, onlyEscapedKeys: boolean): FunctionCfg {
  return {
    ...cfg,
    blocks: cfg.blocks.map((block) => ({
      ...block,
      statements: block.statements?.map((statement) =>
        statement.refinement && (!onlyEscapedKeys || statement.refinement.barrier?.keys)
          ? { ...statement, refinement: { ...statement.refinement, barrier: undefined } }
          : statement,
      ),
    })),
  };
}

/** The facts as a damaged or forged store would hold them: every escaped key claims to name `name`. */
function withEscapedKeysNamed(cfg: FunctionCfg, name: string): FunctionCfg {
  return {
    ...cfg,
    blocks: cfg.blocks.map((block) => ({
      ...block,
      statements: block.statements?.map((statement) => {
        const refinement = statement.refinement;
        const barrier = refinement?.barrier;
        if (!refinement || !barrier?.keys) return statement;
        const keys = barrier.keys.map(([literal]): [string, string] => [literal, name]);
        return { ...statement, refinement: { ...refinement, barrier: { ...barrier, keys } } };
      }),
    })),
  };
}

function analyze(
  code: string,
  fnIndex = 0,
  opts?: {
    excludeBarrierCallees?: ReadonlySet<string>;
    extraCfgs?: readonly FunctionCfg[];
    repoProtoGuards?: readonly ProtoGuardRef[];
    repoValidators?: readonly BarrierValidator[];
    /** Override the default command-injection mech (sanitizer refusal tests). */
    mech?: SourceSinkSanitizerSpec;
    /** Skip auto-appending a resolved isValidHostName body. */
    omitHostValidator?: boolean;
    /** Drop the provider's operand facts: from every statement, or only where an escaped key was read. */
    omitBarrierEffects?: 'all' | 'escaped-keys';
    /** Replace the name recorded for every escaped key (a stored fact that does not match its literal). */
    escapedKeysNamed?: string;
  },
) {
  // Mechanics tests that call isValidHostName need a proven alphabet body so
  // write/rebinding cases cannot pass from a name-only false negative.
  const source =
    opts?.omitHostValidator ||
    !/\bisValidHostName\b/.test(code) ||
    /function\s+isValidHostName\b/.test(code) ||
    /(?:const|let|var)\s+isValidHostName\b/.test(code)
      ? code
      : `${code}\n${HOST_VALIDATOR}`;
  const cfgs = cfgsOf(source);
  const evaluated = cfgs[fnIndex] ?? cfgOf(source, fnIndex);
  const kept = opts?.omitBarrierEffects
    ? withoutBarrierEffects(evaluated, opts.omitBarrierEffects === 'escaped-keys')
    : evaluated;
  const cfg =
    opts?.escapedKeysNamed === undefined ? kept : withEscapedKeysNamed(kept, opts.escapedKeysNamed);
  expect(hasTaintSafeSites(cfg)).toBe(true);
  const defUse = computeReachingDefs(cfg);
  const imports = importsFor(source);
  const mech = opts?.mech ?? MECH;
  const matches = matchFunctionSites(cfg, mech, buildTaintImportIndex(imports));
  const repoProto =
    opts?.repoProtoGuards ?? (opts?.extraCfgs ? discoverProtoGuardRefs(opts.extraCfgs) : undefined);
  const repoValidators =
    opts?.repoValidators ??
    (opts?.extraCfgs ? discoverBarrierValidators(opts.extraCfgs) : undefined);
  const extraPaths = [
    ...(opts?.extraCfgs ?? []).map((c) => c.filePath),
    ...(opts?.repoValidators ?? []).map((v) => v.filePath),
    ...(opts?.repoProtoGuards ?? []).map((r) => r.filePath),
  ];
  const excludeBarrierCallees =
    opts?.excludeBarrierCallees ??
    exclusionsFor(cfgs, imports, repoProto, cfg.filePath, extraPaths);
  const validators = validatorsFor(cfgs, imports, repoValidators, cfg.filePath, extraPaths);
  const barrierOptions =
    excludeBarrierCallees.size > 0 || validators.length > 0
      ? {
          ...(excludeBarrierCallees.size > 0 ? { excludeBarrierCallees } : {}),
          ...(validators.length > 0 ? { validators } : {}),
        }
      : undefined;
  return {
    cfg,
    flows: computeTaintFlows(cfg, defUse, matches, undefined, undefined, barrierOptions),
  };
}

describe('barrier-guards name + polarity helpers', () => {
  it.each([
    ['isValidHostName', true],
    ['isValidKey', true],
    ['validateInput', true],
    ['validHost', true],
    ['isSafeHost', false], // bare isX — not a value voucher
    ['checkToken', false], // bare checkX — must not kill command-injection
    ['isInvalid', false], // contains "valid" but means the opposite
    ['isInvalidHost', false],
    ['safeKey', false],
    ['validator.isEmail', false], // leaf isEmail — no isValid*/validate*
    ['isNaN', false],
    ['isArray', false],
    ['hasOwnProperty', false],
    ['maybeOk', false],
  ])('%s → %s', (name, expected) => {
    expect(isBarrierCalleeName(name)).toBe(expected);
  });

  it('maps leading ! polarity to the validated CDG label', () => {
    expect(validatedLabelForCondition('(!isValidHostName(hostname))', 'isValidHostName')).toBe('F');
    expect(validatedLabelForCondition('(isValidHostName(hostname))', 'isValidHostName')).toBe('T');
  });

  it('keeps bang polarity across qualified callees', () => {
    expect(
      validatedLabelForCondition(
        '(!validators.isValidHostName(hostname))',
        'validators.isValidHostName',
      ),
    ).toBe('F');
    expect(
      validatedLabelForCondition('(validators.isValidHostName(hostname))', 'isValidHostName'),
    ).toBe('T');
  });

  it('refuses compound conditions (|| / &&)', () => {
    expect(
      validatedLabelForCondition('(isValidHostName(hostname) || debugMode)', 'isValidHostName'),
    ).toBeUndefined();
    expect(
      validatedLabelForCondition('(isValidHostName(hostname) && ready)', 'isValidHostName'),
    ).toBeUndefined();
  });
});

// node: each pair below means something else (or is a different token) once the space
// between its characters is dropped, e.g. `x + +a` is 3 and `x++a` a SyntaxError, `a / /2/.source.length`
// divides and `a //2/...` starts a comment. `! !a` is the exception: `!!a` is the same two tokens.
describe('barrier-guards condition compaction', () => {
  it.each([
    ['x + +a', 'x+ +a'],
    ['x - -a', 'x- -a'],
    ['a / /2/.source.length', 'a/ /2/.source.length'],
    ['a / * 2', 'a/ *2'],
    ['a < < 1', 'a< <1'],
    ['a > > 1', 'a> >1'],
    ['a & & b', 'a& &b'],
    ['a | | b', 'a| |b'],
    ['a ? ? b', 'a? ?b'],
    ['a * * b', 'a* *b'],
    ['a = = b', 'a= =b'],
    ['a ! = b', 'a! =b'],
    ['a < = b', 'a< =b'],
    ['a = > b', 'a= >b'],
    ['a + = b', 'a+ =b'],
    ['a ? . b', 'a? .b'],
    ['f(. . .a)', 'f(. . .a)'],
    ['1 .toString()', '1 .toString()'],
  ])('keeps only the space between the two characters of %s', (text, expected) => {
    expect(compactConditionText(text)).toBe(expected);
  });

  it.each([
    ['! !isValidText(x)', '!!isValidText(x)'],
    ['!  !\n isValidText ( x )', '!!isValidText(x)'],
    ['(! ! isValidText(x))', '!!isValidText(x)'],
    ['validators . isValidText( req . body )', 'validators.isValidText(req.body)'],
    ['typeof x', 'typeof x'],
    ['a  in  b', 'a in b'],
    ['!isValidText( x )', '!isValidText(x)'],
  ])('still drops the space in %s', (text, expected) => {
    expect(compactConditionText(text)).toBe(expected);
  });

  it.each([
    ['! !isValidText(x)', 'T'],
    ['! ! ! isValidText(x)', 'F'],
    ['!  isValidText(x)', 'F'],
    ['+ +isValidText(x)', undefined],
    ['- -isValidText(x)', undefined],
    ['! + +isValidText(x)', undefined],
    ['isValidText(a + +b)', undefined],
    ['isValidText(a - -b)', undefined],
    ['isValidText(x) / /y/.source.length', undefined],
  ])('reads the condition %s as %s', (text, label) => {
    expect(validatedLabelForCondition(text, 'isValidText')).toBe(label);
  });
});

describe('barrier-guards CDG index', () => {
  it('guards the fall-through after if (!isValid(x)) return', () => {
    const code = `
      function f(req: any) {
        const hostname = req.body;
        if (!isValidHostName(hostname)) return;
        exec(hostname);
      }
      ${HOST_VALIDATOR}
    `;
    const cfgs = cfgsOf(code);
    const cfg = cfgs[0];
    const index = buildBarrierGuardIndex(cfg, {
      validators: resolveVisibleValidators(cfgs, importsFor(code)),
    });
    const hostname = (cfg.bindings ?? []).findIndex((b) => b.name === 'hostname');
    const sinkBlock = cfg.blocks.find((b) => b.text.includes('exec(hostname)'));
    expect(sinkBlock).toBeDefined();
    if (!sinkBlock) throw new Error('missing sink block');
    expect(isBarrierGuarded(index, hostname, sinkBlock.index)?.callee).toBe('isValidHostName');
  });
});

describe('barrier values observed by the recorder (#4424)', () => {
  const validator = String.raw`function isValidText(h) { return /^[a-z0-9.-]+(?![\s\S])/i.test(h); }`;
  const recorder = { ...MECH, sinks: [{ ...MECH.sinks[0], name: 'record' }] };
  const changed = 'changed value';

  function check(
    body: string,
    request: () => object,
    expected: { checked: string; recorded: string[]; finding: boolean },
    { flag = false, mech = recorder } = {},
  ) {
    const source = `function f(req, flag) { ${body} }\n${validator}`;
    const checked: string[] = [];
    const recorded: string[] = [];
    const executable = transformSync(source, { loader: 'ts' }).code;
    runInNewContext(
      `${executable}\nconst validate = isValidText; isValidText = h => { checked.push(String(h)); return validate(h); }; f(req, flag);`,
      {
        req: request(),
        flag,
        checked,
        record: (v: unknown) => recorded.push(String(v)),
        // The callee may replace what a later read observes of any object it is handed.
        observe: (value: unknown) => {
          if (typeof value === 'object' && value !== null)
            Object.assign(value, { toString: () => changed });
        },
        writeValue: (obj: Record<string, unknown>, v: unknown) => {
          obj.body = v;
        },
        // The callee may change a value inside any object it is handed, one level down or more.
        touch: function touch(value: unknown, depth = 0): void {
          if (typeof value !== 'object' || value === null || depth > 3) return;
          if (depth > 0) Object.assign(value, { host: changed });
          for (const inner of Object.values(value)) touch(inner, depth + 1);
        },
      },
    );
    expect(checked).toEqual([expected.checked]);
    expect(recorded).toEqual(expected.recorded);
    const { flows } = analyze(source, 0, { mech });
    expect(flows.findings.length > 0).toBe(expected.finding);
    expect(flows.kills.length > 0).toBe(!expected.finding);
  }

  const scalar = () => ({ body: 'good', query: changed, other: {} });
  const property = () => ({ body: { host: 'good' }, query: changed });
  function getter(frozen: boolean) {
    let reads = 0;
    const body = {
      get host() {
        return reads++ === 0 ? 'good' : changed;
      },
    };
    return { body: frozen ? Object.freeze(body) : body, query: changed };
  }
  const guard = 'if (!isValidText(req.body)) return;';
  const sink = 'record(req.body);';
  const warning = { checked: 'good', recorded: [changed], finding: true };
  const safe = { checked: 'good', recorded: ['good'], finding: false };
  // The member is a string here, so nothing a callee does to a copy changes it. The
  // analysis cannot know that: an object member is changed (see the rows with an
  // object member), so it reports the call and the finding is lost precision.
  const overReported = { checked: 'good', recorded: ['good'], finding: true };

  it.each([false, true])('keeps the warning for a second accessor read (frozen %s)', (frozen) => {
    check(
      'const data = req.body; if (!isValidText(data.host)) return; record(data.host);',
      () => getter(frozen),
      warning,
    );
  });

  it('can validate and record a single captured getter result', () => {
    check(
      'const data = req.body; const host = data.host; if (!isValidText(host)) return; record(host);',
      () => getter(true),
      safe,
    );
  });

  // The body passes the whole-value check through its string form; its `host` slot
  // is a different value that nothing validated.
  const slotted = () => ({
    body: {
      host: changed,
      toString() {
        return 'good';
      },
    },
    query: changed,
  });

  it.each([
    ['a dynamic index', 'record(data[key]);', warning],
    ['a static member', 'record(data.host);', warning],
    ['a dynamic index beside the whole value', 'record(data + data[key]);', null],
    ['the whole value', 'record(data);', safe],
  ])('treats a whole-value check as covering %s only when it reads the value', (_, read, want) => {
    const expected = want ?? { checked: 'good', recorded: [`good${changed}`], finding: true };
    check(
      `const data = req.body; const key = 'host'; if (!isValidText(data)) return; ${read}`,
      slotted,
      expected,
    );
  });

  const memberAliases = [
    ['const {body: a} = req;', 'a.host = req.query;'],
    ['const outer = {...req};', 'outer.body.host = req.query;'],
  ] as const;

  it.each([['const a = data;', 'a.host = req.query;'], ...memberAliases])(
    'keeps a local-property warning through %s',
    (before, write) => {
      check(
        `const data = req.body; ${before} if (!isValidText(data.host)) return; ${write} record(data.host);`,
        property,
        warning,
      );
    },
  );

  it.each(memberAliases)('observes changes inside the checked body through %s', (alias, write) => {
    check(
      `${alias} ${guard} ${write} ${sink}`,
      () => ({
        body: {
          host: 'good',
          toString() {
            return this.host;
          },
        },
        query: changed,
      }),
      warning,
    );
  });

  it.each([
    ['const {body: a} = req;', 'a.host = req.query;', warning],
    ['const {other: a} = req;', 'a.host = req.query;', safe],
    ['const outer = {...req};', 'outer.body.host = req.query;', warning],
    ['const outer = {...req};', 'outer.body = {host: req.query};', safe],
    ['const outer = {...req, body: {host: "own"}};', 'outer.body.host = req.query;', safe],
    ['const outer = {...req, body: req.body};', 'outer.body.host = req.query;', warning],
    ['const outer = Object.assign({}, req);', 'outer.body.host = req.query;', warning],
    [
      'const outer = Object.assign({}, req, {body: {host: "own"}});',
      'outer.body.host = req.query;',
      safe,
    ],
    [
      'const outer = Object.assign({body: {host: "own"}}, req);',
      'outer.body.host = req.query;',
      warning,
    ],
    ['const {other, ...rest} = req;', 'rest.body.host = req.query;', warning],
    ['const {...copy} = req;', 'copy.body.host = req.query;', warning],
    ['const {body: {...inner}} = req;', 'inner.host = req.query;', safe],
    ['const {body, ...rest} = req;', 'rest.other.host = req.query;', safe],
    ['const {other, ...rest} = req;', 'rest.body = {host: req.query};', safe],
    [
      'const key = "other"; const {[key]: dynamic, ...rest} = req;',
      'rest.body.host = req.query;',
      warning,
    ],
  ] as const)(
    'checks writes through %s %s when data.host is the source',
    (alias, write, result) => {
      const mech = {
        ...recorder,
        sources: [{ ...MECH.sources[0], objects: ['data'], properties: ['host'] }],
      };
      check(
        `const data = req.body; ${alias} if (!isValidText(data.host)) return; ${write} record(data.host);`,
        () => ({ ...property(), other: { host: 'other' } }),
        result,
        { mech },
      );
    },
  );

  it.each([
    ['a pair value', 'touch({ body: data });', warning],
    ['a shorthand member', 'touch({ data });', warning],
    ['a nested member', 'touch({ wrap: { body: req.body } });', warning],
    ['an array element', 'touch([req.body]);', warning],
    ['a conditional value', 'touch({ body: flag ? req.body : req.other });', warning],
    ['another member', 'touch({ other: req.other });', safe],
    ['a literal value', 'touch({ body: 1, name: "x" });', safe],
    ['a copy of the value', 'touch({ body: { ...data } });', overReported],
  ] as const)(
    'checks a validated object handed to a call as %s of a fresh literal (#4424)',
    (_label, call, result) => {
      const mech = {
        ...recorder,
        sources: [{ ...MECH.sources[0], objects: ['data'], properties: ['host'] }],
      };
      check(
        `const data = req.body; if (!isValidText(data.host)) return; ${call} record(data.host);`,
        () => ({ ...property(), other: { host: 'other' } }),
        result,
        { mech, flag: true },
      );
    },
  );

  // The callee may change the validated member itself: `req.body` is the object
  // the shallow copy holds in its `body` slot.
  it.each([
    ['a spread of the container', 'touch({ ...req });', warning],
    ['a spread inside a nested literal', 'touch({ wrap: { ...req } });', warning],
    ['a spread inside an array', 'touch([{ ...req }]);', warning],
    ['a spread of an array holding the container', 'touch([...[req]]);', warning],
    ['a copy made before the check', 'touch(copy);', warning, 'const copy = { ...req };'],
    ['a copy of a copy', 'touch({ ...copy });', warning, 'const copy = { ...req };'],
    [
      'a spread one level down',
      'touch({ ...outer.inner });',
      warning,
      'const outer = { inner: req };',
    ],
    [
      'a spread at the outer level',
      'touch({ ...outer });',
      warning,
      'const outer = { inner: req };',
    ],
    ['a spread of another member', 'touch({ ...req.other });', safe],
    ['a spread of a fresh literal', 'touch({ ...{ n: 1 } });', safe],
  ] as const)(
    'sees a callee change req.body through %s (#4424)',
    (_label, call, result, before = '') => {
      const request = () => ({
        body: {
          host: 'good',
          toString() {
            return this.host;
          },
        },
        query: changed,
        other: {},
      });
      check(`${before} ${guard} ${call} ${sink}`, request, result);
    },
  );

  // A request whose members hold objects at several depths, for validated `data.host` values.
  const nestedRequest = () => ({
    body: { host: 'good' },
    list: [{ host: 'good' }, { host: 'good' }],
    grid: [[{ host: 'good' }]],
    query: changed,
    other: { host: 'other', items: [{ host: 'other' }] },
  });
  const dataHostMech = {
    ...recorder,
    sources: [{ ...MECH.sources[0], objects: ['data'], properties: ['host'] }],
  };
  function checkNested(setup: string, between: string, result: typeof warning) {
    check(
      `${setup} if (!isValidText(data.host)) return; ${between} record(data.host);`,
      nestedRequest,
      result,
      { mech: dataHostMech, flag: true },
    );
  }

  // A key the code cannot read may name any slot: the literal still stores the value
  // somewhere, and the object read back under the runtime key reaches it.
  const unreadable = 'const key = String("host");';
  it.each([
    ['a computed key', '{ [key]: data }', 'wrapper.host', warning],
    ['a computed key beside a named one', '{ other: 1, [key]: data }', 'wrapper.host', warning],
    ['a computed key read with the same key', '{ [key]: data }', 'wrapper[key]', warning],
    ['a computed key in a nested literal', '{ w: { [key]: data } }', 'wrapper.w.host', warning],
    ['a computed key holding an array', '{ [key]: [data] }', 'wrapper.host[0]', warning],
    ['a computed key in a spread literal', '{ ...{ [key]: data } }', 'wrapper.host', warning],
    [
      'a computed key in Object.assign',
      'Object.assign({}, { [key]: data })',
      'wrapper.host',
      warning,
    ],
    ['a computed key after a named slot', '{ d: data, [key]: req.other }', 'wrapper.d', warning],
    ['a computed key before a named slot', '{ [key]: req.other, d: data }', 'wrapper.d', warning],
    ['a template key', '{ [`h${key}`]: data }', 'wrapper.hhost', warning],
    ['a numeric key', '{ 0: data }', 'wrapper[0]', warning],
    [
      'a spread of a conditional literal',
      '{ ...(flag ? { d: req.other } : { d: data }) }',
      'wrapper.d',
      warning,
    ],
    ['a computed key for another member', '{ [key]: req.other }', 'wrapper.host', safe],
    ['a named slot beside a computed key', '{ [key]: req.other, d: req.other }', 'wrapper.d', safe],
    // The key names `host`, which the later entry replaces: lost precision.
    [
      'a computed key whose slot is replaced',
      '{ d: req.other, [key]: data }',
      'wrapper.d',
      overReported,
    ],
    ['a prototype setter', '{ __proto__: data }', 'wrapper.__proto__', warning],
    [
      'a value read through the prototype',
      '{ __proto__: { inner: data } }',
      'wrapper.inner',
      warning,
    ],
  ] as const)(
    'stores a value in an object literal with %s (#4424)',
    (_label, literal, slot, result) => {
      check(
        `const data = req.body; ${unreadable} const wrapper = ${literal}; if (!isValidText(data.host)) return; ${slot}.host = req.query; record(data.host);`,
        nestedRequest,
        result,
        { mech: dataHostMech },
      );
    },
  );

  // `Object.assign` writes to its first argument. A spread the code cannot read may
  // supply that argument, or leave the next one in its place.
  const patch = '{ host: req.query }';
  it.each([
    [
      'a spread of a local array',
      'const list = [data, ' + patch + '];',
      'Object.assign(...list);',
      warning,
    ],
    [
      'a spread then a source',
      'const list = [data];',
      `Object.assign(...list, ${patch});`,
      warning,
    ],
    [
      'a spread in a spread literal',
      'const list = [data];',
      `Object.assign(...[...list], ${patch});`,
      warning,
    ],
    [
      'an empty spread before the target',
      'const none = [];',
      `Object.assign(...none, data, ${patch});`,
      warning,
    ],
    [
      'a spread of a conditional',
      'const list = [data];',
      `Object.assign(...(flag ? [] : list), ${patch});`,
      warning,
    ],
    ['a comment in a spread literal', '', `Object.assign(...[/* c */ data, ${patch}]);`, warning],
    [
      'a conditional target',
      'const other = { host: "o" };',
      `Object.assign(flag ? other : data, ${patch});`,
      warning,
    ],
    [
      'a call result as target',
      'const id = (v) => v;',
      `Object.assign(id(data), ${patch});`,
      warning,
    ],
    ['a computed method name', '', `Object["assign"](data, ${patch});`, warning],
    ['a spread that is only read', '', `Object.assign({ host: "x" }, ...[data]);`, safe],
    ['a target that is only written', 'const t = {};', 'Object.assign(t, data);', safe],
    ['a spread after a fresh target', 'const list = [data];', 'Object.assign({}, ...list);', safe],
  ] as const)('sees Object.assign write through %s (#4424)', (_label, setup, call, result) => {
    check(
      `const data = req.body; ${setup} if (!isValidText(data.host)) return; ${call} record(data.host);`,
      nestedRequest,
      result,
      { mech: dataHostMech },
    );
  });

  // A value that an expression hands over may be one of the values it is made of: a call
  // result, a conditional, a sequence, a default, an element of a loop.
  const helpers =
    'const id = (v) => v; const pick = (v) => [v]; const other = { host: "o" }; function Box(v) { this.v = v; }';
  const write = 'y.host = req.query;';
  const loop = (header: string) => `${header} { ${write} }`;
  it.each([
    ['a call result', 'const y = id(data);', write, warning],
    ['a method call result', 'const y = [data].map((v) => v)[0];', write, warning],
    ['a constructed object', 'const y = new Box(data);', 'y.v.host = req.query;', warning],
    ['a call result of another member', 'const y = id(req.other);', write, safe],
    ['a sequence', 'const y = (0, data);', write, warning],
    ['a conditional', 'const y = flag ? other : data;', write, warning],
    ['a chained assignment', 'let z; const y = (z = data);', write, warning],
    ['an array pattern over a literal', 'const [y] = [flag ? other : data];', write, warning],
    ['an object pattern over a call result', 'const { x: y } = { x: id(data) };', write, warning],
    ['a default of an object pattern', 'const { d: y = data } = {};', write, warning],
    ['a default of an array pattern', 'const [y = data] = [];', write, warning],
    ['a default in an assignment', 'let y; ({ y = data } = {});', write, warning],
    ['a nested default', 'const { a: { y = data } = {} } = {};', write, warning],
    ['a loop over a literal', '', loop('for (const y of [data])'), warning],
    ['a loop over a call result', '', loop('for (const y of pick(data))'), warning],
    ['a loop over a conditional', '', loop('for (const y of flag ? [] : [data])'), warning],
    ['a loop over a spread literal', 'const l = [data];', loop('for (const y of [...l])'), warning],
    ['a default in a loop pattern', '', loop('for (const [y = data] of [[]])'), warning],
    ['a loop over another member', '', loop('for (const y of pick(req.other))'), safe],
    // `other || data` is `other`, a truthy object: lost precision.
    ['a logical expression', 'const y = other || data;', write, overReported],
  ] as const)('follows a value that comes out of %s (#4424)', (_label, before, after, result) => {
    check(
      `const data = req.body; ${helpers} ${before} if (!isValidText(data.host)) return; ${after} record(data.host);`,
      nestedRequest,
      result,
      { mech: dataHostMech },
    );
  });

  // A store has no statement of its own that defines the container, and a callee may keep
  // an operand in another one.
  const holderHelpers = `${unreadable} const o = {}; const m = new Map(); const l = [];`;
  it.each([
    ['a member assignment', 'o.d = data;', 'o.d', warning],
    ['a member assignment of another member', 'o.d = req.other;', 'o.d', safe],
    // `writeValue` is a global of the function: nothing in it defines the binding.
    ['a store into a global', 'writeValue.d = data;', 'writeValue.d', warning],
    ['a store of another member into a global', 'writeValue.d = req.other;', 'writeValue.d', safe],
    ['a deep member assignment', 'const deep = { a: {} }; deep.a.d = data;', 'deep.a.d', warning],
    ['a computed member assignment', 'o[key] = data;', 'o.host', warning],
    ['a conditional member assignment', 'o.d = flag ? req.other : data;', 'o.d', warning],
    ['a logical assignment to a member', 'o.d ??= data;', 'o.d', warning],
    ['a write through a literal', '', '({ d: data }).d', warning],
    [
      'a fresh Object.assign of a spread list',
      'const list = [{ d: data }]; const fresh = Object.assign({}, ...list);',
      'fresh.d',
      warning,
    ],
    [
      'a fresh Object.assign of a spread list of another member',
      'const list = [{ d: req.other }]; const fresh = Object.assign({}, ...list);',
      'fresh.d',
      safe,
    ],
    ['a destructuring assignment to a member', '[o.d] = [data];', 'o.d', warning],
    ['a push', 'l.push(data);', 'l[0]', warning],
    ['a push of another member', 'l.push(req.other);', 'l[0]', safe],
    ['a map entry', 'm.set("k", data);', 'm.get("k")', warning],
    [
      'a call that keeps the operand',
      'const put = (t, v) => { t.d = v; }; put(o, data);',
      'o.d',
      warning,
    ],
    ['Object.assign of a literal', 'Object.assign(o, { d: data });', 'o.d', warning],
    ['Object.assign of another member', 'Object.assign(o, { d: req.other });', 'o.d', safe],
    [
      'Object.assign of a copied source',
      'const src = { d: data }; Object.assign(o, src);',
      'o.d',
      warning,
    ],
    ['Object.assign with a spread', 'Object.assign(o, { ...{ d: data } });', 'o.d', warning],
  ] as const)(
    'keeps the operand a callee or a store holds: %s (#4424)',
    (_label, store, read, result) => {
      check(
        `const data = req.body; ${holderHelpers} ${store} if (!isValidText(data.host)) return; ${read}.host = req.query; record(data.host);`,
        nestedRequest,
        result,
        { mech: dataHostMech },
      );
    },
  );

  it('sees a method of a shallow copy change req.body through its receiver (#4424)', () => {
    check(
      'const copy = { ...req, run() { touch(this); } }; if (!isValidText(req.body)) return; copy.run(); record(req.body);',
      () => ({
        body: {
          host: 'good',
          toString() {
            return this.host;
          },
        },
        query: changed,
      }),
      warning,
    );
  });

  // Calls that write a slot named by an argument, with arguments the code reads or not.
  it.each([
    ['Reflect.set', 'Reflect.set(data, key, req.query);', warning],
    [
      'Reflect.set with a spread of a local list',
      'const a = [data, key, req.query]; Reflect.set(...a);',
      warning,
    ],
    ['Object.defineProperty', 'Object.defineProperty(data, key, { value: req.query });', warning],
    [
      'Object.defineProperty with a spread of a local list',
      'const a = [data, key, { value: req.query }]; Object.defineProperty(...a);',
      warning,
    ],
    ['Reflect.set on another member', 'Reflect.set(req.other, key, req.query);', safe],
    ['a tagged template', 'const tag = (s, v) => { v.host = req.query; }; tag`${data}`;', warning],
  ] as const)('sees %s change the member (#4424)', (_label, call, result) => {
    check(
      `const data = req.body; ${unreadable} if (!isValidText(data.host)) return; ${call} record(data.host);`,
      nestedRequest,
      result,
      { mech: dataHostMech },
    );
  });

  // The value `data` holds is what was checked, through its string form, so a change to
  // any slot of it, or of an alias of it, changes what the recorder reads.
  it.each([
    ['a member write', 'data.host = req.query;', warning],
    ['a computed member write', `${unreadable} data[key] = req.query;`, warning],
    ['a write through an alias', 'const t = data; t.host = req.query;', warning],
    ['a write through a stored alias', 'const o = {}; o.d = data; o.d.host = req.query;', warning],
    ['Object.assign', 'Object.assign(data, { host: req.query });', warning],
    ['a write to another member', 'req.other.host = req.query;', safe],
    ['a write to a copy', 'const c = { ...data }; c.host = req.query;', safe],
  ] as const)(
    'sees %s change a value that was checked whole (#4424)',
    (_label, between, result) => {
      check(
        `const data = req.body; if (!isValidText(data)) return; ${between} record(data);`,
        () => ({
          body: {
            host: 'good',
            toString() {
              return this.host;
            },
          },
          query: changed,
          other: {},
        }),
        result,
      );
    },
  );

  // The same bodies as the rows that report a string member, with an object member.
  it.each([
    ['a spread of the checked object', 'touch({ ...data });'],
    ['an object with the member copied in', 'const box = { n: data.host }; touch(box);'],
  ])('sees a callee change an object member through %s (#4424)', (_label, between) => {
    const member = () => ({
      host: 'good',
      toString() {
        return this.host;
      },
    });
    check(
      `const data = req.body; ${guard.replace('req.body', 'data.host')} ${between} record(data.host);`,
      () => ({ body: { host: member() }, query: changed }),
      warning,
      { mech: dataHostMech },
    );
  });

  // `arr["1"]` names the slot the runtime stores the element in: the offset of a spread
  // literal counts, and after a spread of unknown length any slot may hold it.
  it.each([
    [
      'a spread literal after an element',
      'const arr = [req.query, ...[data]];',
      'arr["1"]',
      warning,
    ],
    ['an element before the spread', 'const arr = [req.query, ...[data]];', 'arr["0"]', safe],
    [
      'a spread literal in a spread literal',
      'const arr = [req.query, ...[req.query, ...[data]]];',
      'arr["2"]',
      warning,
    ],
    [
      'a spread literal in the middle',
      'const arr = [...[req.query, ...[data]], req.query];',
      'arr["1"]',
      warning,
    ],
    ['a hole before the spread', 'const arr = [, ...[data]];', 'arr["1"]', warning],
    ['a hole before an element', 'const arr = [, data];', 'arr["1"]', warning],
    [
      'a spread of an array after an element',
      'const list = [req.query, data]; const arr = [req.query, ...list];',
      'arr["2"]',
      warning,
    ],
    [
      'a spread of an array at the start',
      'const list = [req.query, data]; const arr = [...list];',
      'arr["1"]',
      warning,
    ],
    [
      'an element after a spread of unknown length',
      'const none = []; const arr = [...none, data];',
      'arr["0"]',
      warning,
    ],
    [
      'an element after a spread of a conditional',
      'const none = []; const arr = [...(flag ? [req.query] : none), data];',
      'arr["0"]',
      warning,
    ],
    [
      'a conditional spread of the array that holds it',
      'const list = [data]; const arr = [...(flag ? [] : list)];',
      'arr["0"]',
      warning,
    ],
    [
      'a spread literal inside a literal that fills a slot',
      'const box = { list: [req.query, ...[data]] };',
      'box.list["1"]',
      warning,
    ],
  ] as const)('reads the slot of an array literal: %s (#4424)', (_label, setup, slot, result) => {
    check(
      `const data = req.body; ${setup} if (!isValidText(data.host)) return; ${slot}.host = req.query; record(data.host);`,
      nestedRequest,
      result,
      { mech: dataHostMech },
    );
  });

  // `{ ...req }` is a new object, but its `body` slot holds the same object as `req.body`.
  it.each([
    ['a spread of the container', 'touch({ ...req });', warning],
    ['a spread inside a nested literal', 'touch({ wrap: { ...req } });', warning],
    ['a spread of a conditional container', 'touch({ ...(flag ? req : req.other) });', warning],
    ['a spread of the checked object', 'touch({ ...data });', overReported],
    ['a spread of another member', 'touch({ ...req.other });', safe],
    ['a spread of a fresh literal', 'touch({ ...{ n: 1 } });', safe],
    [
      'a copy whose slot is replaced',
      'const copy = { ...req }; copy.body = { host: req.query };',
      safe,
    ],
  ] as const)(
    'checks the object a call can reach through %s (#4424)',
    (_label, between, result) => {
      checkNested('const data = req.body;', between, result);
    },
  );

  // `[...req.list]` is a new array whose elements are the objects of `req.list`.
  it.each([
    ['a spread of a member array', 'touch([...req.list]);', warning],
    [
      'a spread of a conditional array',
      'touch([...(flag ? req.list : req.other.items)]);',
      warning,
    ],
    ['a spread next to elements', 'touch([1, ...req.list, 2]);', warning],
    ['a spread inside an object literal', 'touch({ items: [...req.list] });', warning],
    ['a spread of another array', 'touch([...req.other.items]);', safe],
    ['a spread of a fresh array', 'touch([...[1, 2]]);', safe],
    ['elements that are not the checked object', 'touch([1, 2]);', safe],
    [
      'a copy whose slot is replaced',
      'const copy = [...req.list]; copy[0] = { host: req.query };',
      safe,
    ],
  ] as const)(
    'checks the object a call can reach through %s (#4424)',
    (_label, between, result) => {
      checkNested('const data = req.list[0];', between, result);
    },
  );

  // `const [x] = req.list` makes `x` the object stored in `req.list`, not a copy of it.
  const first = 'const data = req.list[0];';
  const second = 'const data = req.list[1];';
  const nestedElement = 'const data = req.grid[0][0];';
  it.each([
    ['an element', 'const [x] = req.list; x.host = req.query;', warning],
    ['the second element', 'const [, x] = req.list; x.host = req.query;', warning, second],
    ['an element with a default', 'const [x = {}] = req.list; x.host = req.query;', warning],
    ['a nested pattern', 'const [[x]] = req.grid; x.host = req.query;', warning, nestedElement],
    ['an object pattern in it', 'const [{ ...x }] = req.list; x.host = req.query;', safe],
    ['an assignment', 'let x; [x] = req.list; x.host = req.query;', warning],
    [
      'the first of a rest pattern',
      'const [x, ...others] = req.list; x.host = req.query;',
      warning,
    ],
    [
      'a rest element',
      'const [x, ...others] = req.list; others[0].host = req.query;',
      warning,
      second,
    ],
    [
      'a rest element that is nested',
      'const [x, ...[y]] = req.list; y.host = req.query;',
      warning,
      second,
    ],
    [
      'a rest element replaced in',
      'const [x, ...others] = req.list; others[0] = { host: req.query };',
      safe,
    ],
    ['a primitive read out', 'const [{ host: h }] = req.list; let t = h; t = req.query;', safe],
    ['an array of another member', 'const [x] = req.other.items; x.host = req.query;', safe],
    ['an element that is a new literal', 'const [x] = [{ host: "n" }]; x.host = req.query;', safe],
    [
      'a default that is a new literal',
      'const [x = { host: "n" }] = []; x.host = req.query;',
      safe,
    ],
  ] as const)(
    'checks a write through an array pattern binding %s (#4424)',
    (_label, between, result, setup = first) => {
      checkNested(setup, between, result);
    },
  );

  // `for (const x of req.list)` binds `x` to each object stored in `req.list`.
  it.each([
    ['an element', 'for (const x of req.list) { x.host = req.query; }', warning],
    ['an element pattern', 'for (const [x] of req.grid) { x.host = req.query; }', warning],
    ['an object pattern element', 'for (const { ...x } of req.list) { x.host = req.query; }', safe],
    [
      'a primitive read out',
      'for (const { host: h } of req.list) { let t = h; t = req.query; }',
      safe,
    ],
    ['a key of for-in', 'for (const k in req.list) { let t = k; t = req.query; }', safe],
    ['another member', 'for (const x of req.other.items) { x.host = req.query; }', safe],
  ] as const)(
    'checks a write through the variable of a for-of loop over %s (#4424)',
    (_label, between, result) => {
      checkNested(between.includes('[x]') ? nestedElement : first, between, result);
    },
  );

  // A container that holds the validated object itself lets a callee or a write reach it.
  const holder = 'const data = req.body; const box = { data };';
  const renamed = 'const data = req.body; const box = { inner: data };';
  const listed = 'const data = req.body; const box = [data];';
  it.each([
    ['an object handed to a call', holder, 'touch(box);', warning],
    ['an object with a renamed slot handed to a call', renamed, 'touch(box);', warning],
    ['an object written through', holder, 'box.data.host = req.query;', warning],
    ['an array handed to a call', listed, 'touch(box);', warning],
    ['an array written through', listed, 'box[0].host = req.query;', warning],
    ['a spread of it handed to a call', holder, 'touch({ ...box });', warning],
    [
      'an array of spread elements',
      'const data = req.body; const box = [...[data]];',
      'touch(box);',
      warning,
    ],
    [
      'an object built after the check',
      'const data = req.body;',
      'const box = { data }; touch(box);',
      warning,
    ],
    [
      'an object nested in a literal',
      'const data = req.body; const box = { wrap: { data } };',
      'touch(box);',
      warning,
    ],
    [
      'an object chosen by a conditional',
      'const data = req.body; const box = { d: flag ? data : req.other };',
      'touch(box);',
      warning,
    ],
    [
      'an object copied from a literal',
      'const data = req.body; const box = { ...{ data } };',
      'touch(box);',
      warning,
    ],
    ['an object never handed on', holder, '', safe],
    [
      'an object nested in a literal, never handed on',
      'const data = req.body; const box = { wrap: { data } };',
      '',
      safe,
    ],
    [
      'another member nested in a literal',
      'const data = req.body; const box = { wrap: { d: req.other } };',
      'touch(box);',
      safe,
    ],
    [
      'an object of another member',
      'const data = req.body; const box = { data: req.other };',
      'touch(box);',
      safe,
    ],
    [
      'an object with a primitive copied in',
      'const data = req.body; const box = { n: data.host };',
      'touch(box);',
      overReported,
    ],
    [
      'an array of another member',
      'const data = req.body; const box = [req.other];',
      'touch(box);',
      safe,
    ],
    ['an unrelated object', 'const data = req.body; const box = { a: 1 };', 'touch(box);', safe],
  ] as const)(
    'checks a validated object stored in a fresh container: %s (#4424)',
    (_label, setup, between, result) => {
      checkNested(setup, between, result);
    },
  );

  it.each([
    ['', '[req.body] = [req.query];'],
    ['', 'req[ "body" ] = req.query;'],
    ['', String.raw`req["\u0062ody"] = req.query;`],
    ['', String.raw`req["bo\u0064y"] = req.query;`],
    ['', 'Object.assign((req), {body: req.query});'],
    ['', 'Object.assign(...[req, {body: req.query}]);'],
    ['', '(<any>req).body = req.query;'],
    ['', 'writeValue?.(req, req.query);'],
    ['', '(writeValue)(req, req.query);'],
    ['req.update = function(value) { this.body = value; };', 'req.update?.(req.query);'],
    ['const a = req;', 'a.body = req.query;'],
  ])('observes a changed source property after %s %s', (before, write) => {
    check(`${before} ${guard} ${write} ${sink}`, scalar, warning);
  });

  it('does not rescan the statement text for each binding in a long alias chain', () => {
    const aliases = Array.from(
      { length: 256 },
      (_, i) => `const alias${i} = ${i ? 'alias' + (i - 1) : 'req'};`,
    ).join('\n');
    const scans = vi.spyOn(String.prototype, 'matchAll');
    try {
      check(`${guard} ${aliases} ${sink}`, scalar, safe);
      const fullBlockPasses = scans.mock.contexts.filter((text) =>
        String(text).includes('const alias255 ='),
      );
      expect(fullBlockPasses.length).toBeLessThan(32);
    } finally {
      scans.mockRestore();
    }
  });

  it('distinguishes an alias to the previous receiver from the checked receiver', () => {
    check(
      `const old = req; req = {body: 'good', query: old.query}; ${guard} old.body = req.query; ${sink}`,
      scalar,
      safe,
    );
  });

  it('distinguishes the operand from the result of typeof', () => {
    check(
      'if (!isValidText(typeof req.body)) return; record(req.body);',
      () => ({ body: changed }),
      { ...warning, checked: 'string' },
    );
  });

  it.each([
    'const note = "🎈";',
    'const ratio = 4/2; const note = "ignore(req)";',
    'const note = `v${"ignore(req)"}`;',
    'delete req.other;',
    'const a = req.other; a.body = req.query;',
    'Object.assign(req.other, {body: req.query});',
    'observe(req.other);',
    'Object.freeze(req);',
    'Object.assign(req, {other: req.query});',
    'Object.assign(req, { "": req.query });',
    '(<any>req).other = req.query;',
    'let a = req; a = {}; a.body = req.query;',
  ])('keeps the checked source property through %s', (between) => {
    check(`${guard} ${between} ${sink}`, scalar, safe);
  });

  // A callee handed a copy of the container holds the checked member in a slot of it,
  // so it can change an object member. This body is a string: lost precision.
  it('reports observe({...req}) although a string body cannot change', () => {
    check(`${guard} observe({...req}); ${sink}`, scalar, overReported);
  });

  it.each(['observe(req.body);', "observe(req['body']);", 'observe(flag ? req.body : req.other);'])(
    'sees %s replace what an object body reads as at the recorder',
    (between) => {
      check(
        `${guard} ${between} ${sink}`,
        () => ({ body: { toString: () => 'good' }, query: changed, other: {} }),
        warning,
        { flag: true },
      );
    },
  );

  it('keeps the warning for observe(req.body) even when this body is a string', () => {
    // node: a string cannot be changed, so this run records `good`. The analysis
    // cannot know the member holds a string, and an object body is replaced (rows
    // above), so a member handed to a call is a possible write. This is the
    // deliberately conservative result that replaced the old scalar-only row.
    check(`${guard} observe(req.body); ${sink}`, scalar, { ...safe, finding: true });
  });

  it('a copy of a checked scalar leaves the original binding intact', () => {
    check(
      'const host = req.body; if (!isValidText(host)) return; const copy = host; record(host);',
      scalar,
      safe,
    );
  });

  it.each([false, true])(
    'a write followed by return cannot reach the recorder (flag %s)',
    (flag) => {
      check(
        `${guard} if (flag) { delete req.body; return; } ${sink}`,
        scalar,
        { ...safe, recorded: flag ? [] : ['good'] },
        { flag },
      );
    },
  );
});

describe('barrier-guards via computeTaintFlows (#3913)', () => {
  it('suppresses dns-sync early-return shape', () => {
    // #3913: barriers require a resolved alphabet body (auto-appended HOST).
    const { flows } = analyze(`
      function f(req: any) {
        const hostname = req.body;
        if (!isValidHostName(hostname)) return;
        exec(hostname);
      }
    `);
    expect(flows.status).toBe('computed');
    expect(flows.findings).toHaveLength(0);
    expect(flows.kills.length).toBeGreaterThan(0);
  });

  it('suppresses then-branch shape', () => {
    const { flows } = analyze(`
      function f(req: any) {
        const hostname = req.body;
        if (isValidHostName(hostname)) {
          exec(hostname);
        }
      }
    `);
    expect(flows.findings).toHaveLength(0);
  });

  it('suppresses sinks nested under a further condition on the validated branch', () => {
    const { flows } = analyze(`
      function f(req: any, ready: boolean) {
        const hostname = req.body;
        if (!isValidHostName(hostname)) return;
        if (ready) {
          exec(hostname);
        }
      }
    `);
    expect(flows.findings).toHaveLength(0);
    expect(flows.kills.length).toBeGreaterThan(0);
  });

  it('suppresses direct source use at the sink (no intermediate binding def)', () => {
    // sourceOcc.point is the sink statement — must not be treated as a
    // post-check reassignment of the validated binding.
    const { flows } = analyze(`
      function f(req: any) {
        if (!isValidHostName(req.body)) return;
        exec(req.body);
      }
    `);
    expect(flows.findings).toHaveLength(0);
  });

  it('does not suppress a different member of the same object', () => {
    const { flows } = analyze(`
      function f(req: any) {
        if (!isValidHostName(req.body)) return;
        exec(req.query);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });

  it('does not suppress when only a nested member was validated', () => {
    // CFG records only root-most property; req.body.foo must not barrier req.body.
    const { flows } = analyze(`
      function f(req: any) {
        if (!isValidHostName(req.body.foo)) return;
        exec(req.body);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it.each([
    ['a nested property', 'exec(req.body.cmd);'],
    ['a computed nested key', 'exec(req.body[k]);'],
    ['a string-literal nested key', 'exec(req.body["cmd"]);'],
    ['the property beside a nested read', 'exec(req.body + req.body.cmd);'],
  ])('a req.body check does not cover %s', (_l, sink) => {
    // The check tests String(req.body); it says nothing about req.body.cmd.
    const { flows } = analyze(
      `function f(req: any, k: string) {\n  if (!isValidHostName(req.body)) return;\n  ${sink}\n}`,
    );
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it('does not suppress when a sink arg mixes validated and unvalidated members', () => {
    const { flows } = analyze(`
      function f(req: any) {
        if (!isValidHostName(req.body)) return;
        exec(req.body + req.query);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });

  it('does not suppress after the validated member is overwritten', () => {
    const { flows } = analyze(`
      function f(req: any) {
        if (!isValidHostName(req.body)) return;
        req.body = req.query;
        exec(req.body);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });

  it('does not suppress after a compound member write reintroduces taint', () => {
    // `req.body += req.query` must invalidate the barrier the same as `=`.
    const { flows } = analyze(`
      function f(req: any) {
        if (!isValidHostName(req.body)) return;
        req.body += req.query;
        exec(req.body);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it('does not suppress after a destructuring write to the validated property', () => {
    const { flows } = analyze(`
      function f(req: any) {
        if (!isValidHostName(req.body)) return;
        ({ body: req.body } = req.query);
        exec(req.body);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it('does not suppress after a same-line conditional member write before the sink', () => {
    // Distinct CFG blocks can share endLine; write must still invalidate.
    const { flows } = analyze(`
      function f(req: any, rewrite: boolean) {
        if (!isValidHostName(req.body)) return;
        if (rewrite) req.body = req.query; exec(req.body);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });

  it('does not suppress after a same-line conditional object rebinding before the sink', () => {
    const { flows } = analyze(`
      function f(req: any, other: any, rebind: boolean) {
        if (!isValidHostName(req.body)) return;
        if (rebind) req = other; exec(req.body);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });

  it('does not suppress after a same-statement comma rebinding before the sink', () => {
    // Rebind and sink share one program point — text order must invalidate.
    const { flows } = analyze(`
      function f(req: any, other: any) {
        if (!isValidHostName(req.body)) return;
        (req = other, exec(req.body));
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });

  it('does not suppress when the subject is rebound inside the sink argument', () => {
    // Args evaluate before invoke — `req = other` is after call.at but still
    // mutates the value read for exec's argument.
    const { flows } = analyze(`
      function f(req: any, other: any) {
        if (!isValidHostName(req.body)) return;
        exec((req = other, req.body));
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it.each([
    ['string literal', 'exec(")" + (req.body = attackerInput, req.body))'],
    ['block comment', 'exec(/* ) */ (req.body = attackerInput, req.body))'],
  ])('does not suppress an in-arg member write after a %s that contains )', (_label, sink) => {
    // A raw paren scan would treat the quoted/commented `)` as closing the
    // call, miss the write, and keep the barrier kill. The sink sits at a
    // shallow indent: a deeper one let the old column-based sink anchor start
    // scanning past the decoy, so the row passed without testing the scan.
    const { flows } = analyze(
      `function f(req: any, attackerInput: any) {\n  if (!isValidHostName(req.body)) return;\n  ${sink};\n}`,
    );
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it('does not suppress when a loop body writes the member after the sink', () => {
    // Next iteration reads the unvalidated assignment.
    const { flows } = analyze(`
      function f(req: any, again: any) {
        if (!isValidHostName(req.body)) return;
        while (again) {
          exec(req.body);
          req.body = req.query;
        }
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it('does not suppress when a later loop-body block rewrites the member', () => {
    // The write sits on a later line, in its own block, yet the next
    // iteration's sink reads it.
    const { flows } = analyze(`
      function f(req: any, again: any, c: any) {
        if (!isValidHostName(req.body)) return;
        while (again) {
          exec(req.body);
          if (c) req.body = req.query;
        }
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it.each(['req.body++', '++req.body'])(
    'does not suppress after a member update (%s) before the sink',
    (update) => {
      const { flows } = analyze(`
      function f(req: any) {
        if (!isValidHostName(req.body)) return;
        ${update};
        exec(req.body);
      }
    `);
      expect(flows.findings.length).toBeGreaterThanOrEqual(1);
      expect(flows.kills).toHaveLength(0);
    },
  );

  it('barrier kill records only the suppressed sink kind', () => {
    const { flows } = analyze(`
      function f(req: any) {
        const hostname = req.body;
        if (!isValidHostName(hostname)) return;
        exec(hostname);
      }
    `);
    expect(flows.findings).toHaveLength(0);
    expect(flows.kills.length).toBeGreaterThan(0);
    for (const kill of flows.kills) {
      expect([...kill.neutralized]).toEqual(['command-injection']);
    }
  });

  it('does not suppress after a $-prefixed receiver member is overwritten', () => {
    // `\b` does not match before `$`; identifier lookbehind must.
    const { flows } = analyze(`
      function f($req: any) {
        if (!isValidHostName($req.body)) return;
        $req.body = $req.query;
        exec($req.body);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });

  it('still suppresses when a different property of the object is prefix-updated', () => {
    // ++req.other must not count as rebinding `req` (bareBindingWriteIndex).
    const { flows } = analyze(`
      function f(req: any) {
        if (!isValidHostName(req.body)) return;
        ++req.other;
        exec(req.body);
      }
    `);
    expect(flows.findings).toHaveLength(0);
    expect(flows.kills.length).toBeGreaterThan(0);
  });

  it('still suppresses when a different object writes the same property name', () => {
    // Fresh local `other` cannot alias `req` — documents binding-sensitive
    // write matching without encoding a same-object parameter alias FN.
    const { flows } = analyze(`
      function f(req: any) {
        if (!isValidHostName(req.body)) return;
        const other = { body: "" as any };
        other.body = req.query;
        exec(req.body);
      }
    `);
    expect(flows.findings).toHaveLength(0);
  });

  it('does not suppress same-line member overwrite before the sink', () => {
    const { flows } = analyze(`
      function f(req: any) {
        if (!isValidHostName(req.body)) return;
        req.body = req.query; exec(req.body);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });

  it('does not suppress when an earlier call precedes a pre-sink member overwrite', () => {
    // audit() must not be used as the sink anchor for assign-vs-call ordering.
    const { flows } = analyze(`
      function f(req: any) {
        if (!isValidHostName(req.body)) return;
        (audit(), (req.body = req.query), exec(req.body));
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });

  it('still suppresses when the member write is after the sink', () => {
    const { flows } = analyze(`
      function f(req: any) {
        if (!isValidHostName(req.body)) return;
        exec(req.body);
        req.body = req.query;
      }
    `);
    expect(flows.findings).toHaveLength(0);
  });

  it('still suppresses when a prior stmt exists and the member write is after the sink', () => {
    const { flows } = analyze(`
      function f(req: any) {
        if (!isValidHostName(req.body)) return;
        const unused = 1;
        exec(req.body);
        req.body = req.query;
      }
    `);
    expect(flows.findings).toHaveLength(0);
  });

  // Rows carry their own indentation: the sink-call anchor used to depend on it.
  it.each([
    ['a ")" string', '  exec(")" + (req.body = req.query, req.body));'],
    ['a ")" template', '  exec(`)` + (req.body = req.query, req.body));'],
    ['a ")" comment', '  exec(/* ) */ "" + (req.body = req.query, req.body));'],
    ['a ")" regex', String.raw`  exec(/\)/.source + (req.body = req.query, req.body));`],
    ['an earlier nested call', '        exec((g(), req.body = req.query, req.body));'],
    [
      'a blank line after an earlier exec',
      '  exec("ls");\n\n  exec((req.body = req.query, req.body));',
    ],
    [
      'a comment line after an earlier exec',
      '  exec("ls");\n  // then\n  exec((req.body = req.query, req.body));',
    ],
  ])('does not suppress a member overwrite inside the sink arguments behind %s', (_l, sink) => {
    const guard = '  if (!isValidHostName(req.body)) return;';
    const { flows } = analyze(`function f(req: any) {\n${guard}\n${sink}\n}`);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it.each([
    ['a ")" string', '  exec(")" + (host = req.query, host));'],
    ['a blank line after an earlier exec', '  exec("ls");\n\n  exec((host = req.query, host));'],
  ])('does not suppress a rebinding inside the sink arguments behind %s', (_l, sink) => {
    const guard = '  let host = req.body;\n  if (!isValidHostName(host)) return;';
    const { flows } = analyze(`function f(req: any) {\n${guard}\n${sink}\n}`);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  // Rows from #4521 (#4518): a string key is compared by its decoded value, so
  // an escaped spelling of the validated property invalidates it and an
  // escaped spelling of another property does not.
  it.each([
    'req[k] = req.query;',
    'req[`body`] = req.query;',
    'req[`${k}`] = req.query;',
    'req[k] += req.query;',
    'req["\\x62ody"] = req.query;',
    'req[("\\x62ody")] = req.query;',
    'req[("body")] = req.query;',
    'req[(("body"))] = req.query;',
    'req[((k))] = req.query;',
    'req[(("other") + k)] = req.query;',
    "req['\\u0062ody'] = req.query;",
    'req["\\u{62}ody"] = req.query;',
    'req["bo\\u0064y"] = req.query;',
    'req["b\\ody"] = req.query;',
    'req[ "body" ] = req.query;',
    'req["oth\\x65r"] = req.query;\nreq.body = req.query;',
    '({ x: req["\\x62ody"] } = req);',
    // A nested function is read as text. Its escaped key still names `body`.
    '[1].forEach(() => { req["\\x62ody"] = req.query; });',
  ])('does not suppress after a computed or matching escaped member write (%s)', (write) => {
    const { flows } = analyze(`
      function f(req: any, k: string) {
        if (!isValidHostName(req.body)) return;
        ${write}
        exec(req.body);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  // The recorded name of an escaped key is a stored fact. It exempts a write only
  // where the literal itself decodes to that name.
  it.each([
    ['req["\\x62ody"] = req.query;', 'other'],
    ["req['\\u0062ody'] = req.query;", 'other'],
    ['[1].forEach(() => { req["\\x62ody"] = req.query; });', 'other'],
    ['({ x: req["\\x62ody"] } = req);', 'other'],
  ])(
    'does not trust a recorded key name its literal does not decode to (%s as %s)',
    (write, name) => {
      const { flows } = analyze(
        `
      function f(req: any) {
        if (!isValidHostName(req.body)) return;
        ${write}
        exec(req.body);
      }
    `,
        0,
        { escapedKeysNamed: name },
      );
      expect(flows.findings).toHaveLength(1);
      expect(flows.kills).toHaveLength(0);
    },
  );

  it.each([
    ['req["oth\\x65r"] = req.query;', 'other'],
    ['req[("oth\\x65r")] = req.query;', 'other'],
    ['req[("other")] = req.query;', 'other'],
    ['req[(("oth\\x65r"))] = req.query;', 'other'],
    ["req[( ( 'other' ) )] = req.query;", 'other'],
    ['req["oth\\x65r"] = req.query;', 'another'],
    ['[1].forEach(() => { req["oth\\x65r"] = req.query; });', 'body'],
  ])('reads what an escaped key names from its literal (%s recorded as %s)', (write, name) => {
    const { flows } = analyze(
      `
      function f(req: any) {
        if (!isValidHostName(req.body)) return;
        ${write}
        exec(req.body);
      }
    `,
      0,
      { escapedKeysNamed: name },
    );
    expect(flows.findings).toHaveLength(0);
    expect(flows.kills.length).toBeGreaterThan(0);
  });

  describe.each(['all', 'escaped-keys'] as const)('without the %s operand facts', (omitted) => {
    it.each([
      ['req["\\x62ody"] = req.query;', 1],
      ["req['\\u0062ody'] = req.query;", 1],
      // Only its decoded name proves that this key is another property.
      ['req["oth\\x65r"] = req.query;', 1],
      ['[1].forEach(() => { req["oth\\x65r"] = req.query; });', 1],
      ["req['other'] = req.query;", 0],
    ])('reads an escaped key as a possible write (%s)', (write, found) => {
      const { flows } = analyze(
        `
      function f(req: any) {
        if (!isValidHostName(req.body)) return;
        ${write}
        exec(req.body);
      }
    `,
        0,
        { omitBarrierEffects: omitted },
      );
      expect(flows.findings).toHaveLength(found);
    });
  });

  it.each([
    "req['other'] = req.query;",
    'req[ "other" ] = req.query;',
    'req["oth\\x65r"] = req.query;',
    "req['oth\\u0065r'] = req.query;",
    'req["oth\\u{65}r"] = req.query;',
    'req["oth\\er"] = req.query;',
    'req["oth\\\ner"] = req.query;',
    'req["a]b"] = req.query;',
    '({ x: req["oth\\x65r"] } = req);',
    '[1].forEach(() => { req["oth\\x65r"] = req.query; });',
  ])('still suppresses after a bracket write to a different constant property (%s)', (write) => {
    const { flows } = analyze(`
      function f(req: any) {
        if (!isValidHostName(req.body)) return;
        ${write}
        exec(req.body);
      }
    `);
    expect(flows.findings).toHaveLength(0);
  });

  it('does not suppress a property-validated local used whole in the same sink argument', () => {
    // Harvest marks bare `data` via argBare so a `data.host` check cannot
    // prove the mixed `data.host + data` argument (#4399).
    const { flows } = analyze(`
      function f(req: any) {
        const data = req.body;
        if (!isValidHostName(data.host)) return;
        exec(data.host + data);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it('does not suppress when a dynamic index shares the sink argument (#4424)', () => {
    // `data[key]` is unproven — root is marked bare so the host barrier cannot win.
    const { flows } = analyze(`
      function f(req: any, key: string) {
        const data = req.body;
        if (!isValidHostName(data.host)) return;
        exec(data.host + data[key]);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it('keeps a finding when a tainted local property is read a second time (#4399)', () => {
    // The same function can receive an accessor. Only a captured value has one read.
    const { flows } = analyze(`
      function f(req: any) {
        const data = req.body;
        if (!isValidHostName(data.host)) return;
        exec(data.host);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it('under-kills property matching when the call site omits argBare (#4424)', () => {
    // Non-TS providers leave argBare absent; a lone member-read must not look
    // like a pure property use (mixed `data.host + data` would otherwise suppress).
    const member: SiteRecord = {
      kind: 'member-read',
      object: 0,
      property: 'host',
      parent: [0, 0],
    };
    const callNoBare: SiteRecord = { kind: 'call', callee: 'exec', args: [[0]] };
    expect(sinkBarrierArgMatch([callNoBare, member], 0, 0, 0).kind).toBe('underKill');
    // Presence of argBare (even empty) restores property precision.
    expect(sinkBarrierArgMatch([{ ...callNoBare, argBare: [] }, member], 0, 0, 0)).toEqual({
      kind: 'property',
      property: 'host',
    });
  });

  it('never classifies a dynamic-index read as a plain whole-binding use (#4424)', () => {
    const call: SiteRecord = { kind: 'call', callee: 'exec', args: [[0]], argBare: [] };
    expect(sinkBarrierArgMatch([call], 0, 0, 0)).toEqual({ kind: 'plain' });
    expect(sinkBarrierArgMatch([{ ...call, argDynamic: [[0]] }], 0, 0, 0)).toEqual({
      kind: 'underKill',
    });
    // Another argument's dynamic read does not change this argument.
    expect(sinkBarrierArgMatch([{ ...call, argDynamic: [[], [0]] }], 0, 0, 0)).toEqual({
      kind: 'plain',
    });
  });

  it('does not suppress a deeper read past a property-validated local (#4399)', () => {
    // `data.host.foo` still records property `host`, but SiteRecord.deeper
    // means the sink value is past what the barrier proved.
    const { flows } = analyze(`
      function f(req: any) {
        const data = req.body;
        if (!isValidHostName(data.host)) return;
        exec(data.host.foo);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it.each([
    ['Object.assign', 'Object.assign(req, attacker);'],
    ['Object.assign on member', 'Object.assign(req.body, attacker);'],
    ['delete', 'delete req.body;'],
    ['alias write', 'const r = req; r.body = req.query;'],
    ['parenthesized alias write', 'const r = (req); r.body = req.query;'],
    ['second-level alias write', 'const r = req; const s = r; s.body = req.query;'],
    ['mutating call', 'mutate(req);'],
    ['mutating call via alias', 'const r = req; mutate(r);'],
    ['mutating call with nested args', 'mutate(makeArg(), req);'],
    ['computed method call', "req['mutate']();"],
    ['nested computed key', 'req[a[b]] = req.query;'],
    ['deeply nested computed key', 'req[a[b[c]]] = req.query;'],
    ['computed destructuring write', '({x: req[k]} = attacker);'],
  ])('does not suppress after %s on the validated object (#4399)', (_label, stmt) => {
    const { flows } = analyze(`
      function f(req: any, attacker: any, a: any, b: any, c: any, k: any) {
        if (!isValidHostName(req.body)) return;
        ${stmt}
        exec(req.body);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it('does not suppress after a computed write whose key contains a regex (#4424)', () => {
    // The key depends on a runtime expression.
    const { flows } = analyze(`
      function f(req: any) {
        if (!isValidHostName(req.body)) return;
        req[/[\\]]/.source] = req.query;
        exec(req.body);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it('keeps the barrier when a mutating call runs after the sink in a non-loop block (#4399)', () => {
    // Ordering: post-sink mutate must not invalidate unless the block can reenter.
    const { flows } = analyze(`
      function f(req: any) {
        if (!isValidHostName(req.body)) return;
        exec(req.body);
        mutate(req);
      }
    `);
    expect(flows.findings).toHaveLength(0);
    expect(flows.kills.length).toBeGreaterThanOrEqual(1);
  });

  it('does not let an unpinable sink self-invalidate via the call channel (#4399)', () => {
    // The division and the recorder are separate AST nodes.
    const { flows } = analyze(`
      function f(req: any, a: number, b: number) {
        if (!isValidHostName(req.body)) return;
        const ratio = a / b;
        exec(req.body);
      }
    `);
    expect(flows.findings).toHaveLength(0);
    expect(flows.kills.length).toBeGreaterThanOrEqual(1);
  });

  it('still sees mutate(req) in an unreadable sink block (#4424)', () => {
    const { flows } = analyze(`
      function f(req: any, a: number, b: number) {
        if (!isValidHostName(req.body)) return;
        mutate(req);
        const ratio = a / b;
        exec(req.body);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it('still sees an earlier same-callee call in an unreadable sink block (#4424)', () => {
    // The first invocation receives the entire object before the second invocation reads it.
    const { flows } = analyze(`
      function f(req: any, a: number, b: number) {
        if (!isValidHostName(req.body)) return;
        exec(req);
        const ratio = a / b;
        exec(req.body);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it.each([
    ['a mutating call named in a string', 'const note = "mutate(req)";'],
    ['a mutating call named in a template', 'const note = `calls mutate(req) later`;'],
    ['Object.assign named in a string', "const note = 'Object.assign(req, x)';"],
    ['delete named in a string', 'const note = "delete req.body";'],
    ['an alias named in a string', 'const note = "const r = req"; r.body = req.query;'],
  ])('keeps the barrier when %s is only text (#4424)', (_label, stmt) => {
    const { flows } = analyze(`
      function f(req: any, r: any) {
        if (!isValidHostName(req.body)) return;
        ${stmt}
        exec(req.body);
      }
    `);
    expect(flows.findings).toHaveLength(0);
    expect(flows.kills.length).toBeGreaterThanOrEqual(1);
  });

  // node: the validated member OBJECT is passed by reference, so the callee can
  // replace what the later read observes (`mutate(req.body)` swaps `toString`).
  it.each([
    ['a member argument', 'mutate(req.body);'],
    ['a subscripted member argument', "mutate(req['body']);"],
    ['a nested member argument', 'mutate(req.body.inner);'],
    ['a spread member argument', 'mutate(...req.body);'],
    ['a member inside a spread array', 'mutate(...[req.body]);'],
    ['a member in a conditional argument', 'mutate(flag ? req.body : fallback);'],
    ['a member in a short-circuit argument', 'mutate(req.body || fallback);'],
    ['a member constructor argument', 'new Mutator(req.body);'],
    ['a method call on the member', 'req.body.mutate();'],
    ['an optional-chained argument', 'mutate?.(req.body);'],
  ])('does not suppress after %s is handed to a call (#4424)', (_label, stmt) => {
    const { flows } = analyze(`
      function f(req: any, flag: boolean, fallback: any) {
        if (!isValidHostName(req.body)) return;
        ${stmt}
        exec(req.body);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it.each([
    ['another member of the object', 'mutate(req.query);'],
    ['a member of another object', 'mutate(other.body);'],
    ['a fresh container', 'mutate({ ...req.body });'],
  ])('keeps the barrier when %s is handed to a call (#4424)', (_label, stmt) => {
    const { flows } = analyze(`
      function f(req: any, other: any) {
        if (!isValidHostName(req.body)) return;
        ${stmt}
        exec(req.body);
      }
    `);
    // A copy cannot reach the checked object; the other property or object is not the checked slot.
    expect(flows.findings).toHaveLength(0);
    expect(flows.kills.length).toBeGreaterThanOrEqual(1);
  });

  it('still sees a mutating call inside a template interpolation (#4424)', () => {
    const { flows } = analyze(`
      function f(req: any) {
        if (!isValidHostName(req.body)) return;
        const note = \`done: \${mutate(req)}\`;
        exec(req.body);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it('does not let a sink that is not the last same-callee call self-invalidate (#4424)', () => {
    // The later invocation receives a different object.
    const { flows } = analyze(`
      function f(req: any, other: any, a: number, b: number) {
        if (!isValidHostName(req.body)) return;
        const ratio = a / b;
        exec(req.body);
        exec(other);
      }
    `);
    expect(flows.findings).toHaveLength(0);
    expect(flows.kills.length).toBeGreaterThanOrEqual(1);
  });

  it('reports only the second sink call on a member handed to the first one (#4424)', () => {
    // Deliberate: the first call hands the member to a callee, which is a possible
    // write for the call after it, as `exec(req)` already is ("an earlier
    // same-callee call", above). Only the first sink itself is exempt.
    const { flows } = analyze(`
      function f(req: any) {
        if (!isValidHostName(req.body)) return;
        exec(req.body);
        exec(req.body);
      }
    `);
    expect(flows.findings).toHaveLength(1);
    expect(flows.kills).toHaveLength(1);
  });

  it('does not suppress after a method call on the validated receiver (#4424)', () => {
    const { flows } = analyze(`
      function f(req: any) {
        if (!isValidHostName(req.body)) return;
        req.mutate();
        exec(req.body);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it('does not suppress after an optional-chained method call on the receiver (#4424)', () => {
    const { flows } = analyze(`
      function f(req: any) {
        if (!isValidHostName(req.body)) return;
        req?.mutate();
        exec(req.body);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it('does not suppress after mutate($req) for a $prefixed receiver (#4424)', () => {
    const { flows } = analyze(`
      function f($req: any) {
        if (!isValidHostName($req.body)) return;
        mutate($req);
        exec($req.body);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it('does not suppress after the validated object binding is rebound', () => {
    const { flows } = analyze(`
      function f(req: any) {
        if (!isValidHostName(req.body)) return;
        req = other;
        exec(req.body);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });

  it('does not treat compound validator args as validating each member', () => {
    const { flows } = analyze(`
      function f(req: any) {
        if (!isValidHostName(req.body + req.query)) return;
        exec(req.body);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });

  it('does not treat member+binding compounds as validating the member', () => {
    const { flows } = analyze(`
      function f(req: any) {
        const suffix = req.query;
        if (!isValidHostName(req.body + suffix)) return;
        exec(req.body);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });

  it('does not treat compound plain-binding validator args as validating each part', () => {
    const { flows } = analyze(`
      function f(req: any) {
        const command = req.body;
        const suffix = req.query;
        if (!isValidHostName(command + suffix)) return;
        exec(command);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });

  it('does not suppress after a post-validation transform into the sink', () => {
    const { flows } = analyze(`
      function f(req: any) {
        const host = req.body;
        if (!isValidHostName(host)) return;
        exec(host.replaceAll(".", ";"));
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });

  it('does not suppress after a kind-partial sanitizer transform into the sink', () => {
    // escape neutralizes xss only; barrier must still refuse — validated
    // pre-escape value ≠ sink arg (sanitizer hop or args-narrow miss).
    // Uses analyze() so HOST_VALIDATOR + validators are wired — otherwise
    // there is no barrier to refuse and the assertion is vacuous.
    const mech: SourceSinkSanitizerSpec = {
      ...MECH,
      sanitizers: [{ name: 'escape', neutralizes: ['xss'], global: true }],
    };
    for (const code of [
      `
      function f(req: any) {
        if (!isValidHostName(req.body)) return;
        exec(escape(req.body));
      }
    `,
      `
      function f(req: any) {
        const host = req.body;
        if (!isValidHostName(host)) return;
        exec(escape(host));
      }
    `,
    ]) {
      const { flows } = analyze(code, 0, { mech });
      expect(flows.findings.length).toBeGreaterThanOrEqual(1);
      expect(flows.kills).toHaveLength(0);
    }
  });

  it('does not suppress through a matched sanitizer at a non-cleared arg position', () => {
    // sanitize clears only arg 1 — arg 0 still transforms; barrier must refuse.
    const mech: SourceSinkSanitizerSpec = {
      ...MECH,
      sanitizers: [
        { name: 'sanitize', args: [1], neutralizes: ['command-injection'], global: true },
      ],
    };
    const { flows } = analyze(
      `
      function f(req: any, other: any) {
        if (!isValidHostName(req.body)) return;
        exec(sanitize(req.body, other));
      }
    `,
      0,
      { mech },
    );
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it('does not suppress through a matched sanitizer receiver TITO path', () => {
    // Global sanitizers match bare `escape` only — inject a match on
    // `host.escape()` so the receiver path is a matched sanitizer that does
    // not neutralize the receiver (must still refuse the barrier).
    const mech: SourceSinkSanitizerSpec = {
      ...MECH,
      sanitizers: [{ name: 'escape', neutralizes: ['xss'], global: true }],
    };
    const source = `
      function f(req: any) {
        const host = req.body;
        if (!isValidHostName(host)) return;
        exec(host.escape());
      }
    \n${HOST_VALIDATOR}`;
    const cfgs = cfgsOf(source);
    const cfg = cfgs[0];
    expect(hasTaintSafeSites(cfg)).toBe(true);
    const defUse = computeReachingDefs(cfg);
    const imports = importsFor(source);
    const base = matchFunctionSites(cfg, mech, buildTaintImportIndex(imports));
    const statements = base.statements.map((sm) => {
      const sites = cfg.blocks[sm.blockIndex]?.statements?.[sm.statementIndex]?.sites ?? [];
      const idx = sites.findIndex((s) => s.callee?.endsWith('.escape'));
      if (idx < 0) return sm;
      return {
        ...sm,
        sanitizers: [
          ...sm.sanitizers,
          {
            siteIndex: idx,
            entry: { name: 'escape', neutralizes: ['xss'] as const, global: true },
            resultDefs: sites[idx].resultDefs ?? [],
          },
        ],
      };
    });
    const validators = validatorsFor(cfgs, imports, undefined, cfg.filePath);
    const flows = computeTaintFlows(cfg, defUse, { ...base, statements }, undefined, undefined, {
      validators,
    });
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it('does not suppress when a direct and transformed path share the sink arg', () => {
    const { flows } = analyze(`
      function f(req: any) {
        const host = req.body;
        if (!isValidHostName(host)) return;
        exec(host + wrap(host));
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });

  it('does not treat isValid(command + command) as validating command', () => {
    const { flows } = analyze(`
      function f(req: any) {
        const command = req.body;
        if (!isValidHostName(command + command)) return;
        exec(command);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });

  it('does not suppress after a multiline member overwrite before the sink', () => {
    const { flows } = analyze(`
      function f(req: any) {
        if (!isValidHostName(req.body)) return;
        req
          .body = req.query;
        exec(req.body);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });

  it('still finds the unguarded flow', () => {
    const { flows } = analyze(`
      function f(req: any) {
        const hostname = req.body;
        exec(hostname);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });

  it('still finds the wrong-branch flow', () => {
    const { flows } = analyze(`
      function f(req: any) {
        const hostname = req.body;
        if (!isValidHostName(hostname)) {
          exec(hostname);
        }
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });

  it('does not kill for an unknown non-validating predicate', () => {
    const { flows } = analyze(`
      function f(req: any) {
        const hostname = req.body;
        if (!maybeOk(hostname)) return;
        exec(hostname);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });

  it('does not suppress for checkToken (name is not a value voucher)', () => {
    const { flows } = analyze(`
      function f(req: any) {
        const cmd = req.body;
        if (!checkToken(cmd)) return;
        exec(cmd);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });

  it('does not suppress for isInvalid on the true branch', () => {
    const { flows } = analyze(`
      function f(req: any) {
        const cmd = req.body;
        if (isInvalid(cmd)) {
          exec(cmd);
        }
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });

  it('does not suppress compound || conditions', () => {
    const { flows } = analyze(`
      function f(req: any) {
        const hostname = req.body;
        if (isValidHostName(hostname) || debugMode) {
          exec(hostname);
        }
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });

  it('does not suppress when the binding is reassigned after validation', () => {
    const { flows } = analyze(`
      function f(req: any) {
        let hostname = req.body;
        if (!isValidHostName(hostname)) return;
        hostname = req.query.command;
        exec(hostname);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });

  it('does not treat reduce-object config-flag early-return as a validator barrier', () => {
    // Under-kill: `obj.plain` is not a validating predicate — sink still fires.
    const { flows } = analyze(`
      function reduce(req: any) {
        const obj = req.body;
        if (obj && obj.plain) return obj;
        exec(obj);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });

  it('does not validate secondary args of a multi-arg validator call', () => {
    const { flows } = analyze(`
      function f(req: any) {
        const hostname = req.body;
        const command = req.query;
        if (!isValidHostName(hostname, command)) return;
        exec(command);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });
});

describe('barrier-guards __proto__ callee + filter (#3913 §2)', () => {
  it('detects __proto__ guard bodies and names them via functionName', () => {
    const cfgs = cfgsOf(`
      function safeKey(key: string) {
        return key !== "__proto__" && key !== "constructor";
      }
      function other(key: string) {
        return key.length > 0;
      }
    `);
    expect(cfgs[0].functionName).toBe('safeKey');
    expect(functionContainsProtoGuard(cfgs[0])).toBe(true);
    expect(functionContainsProtoGuard(cfgs[1])).toBe(false);
    expect([...discoverProtoGuardCallees(cfgs)]).toEqual(['safeKey']);
  });

  it('never treats a non-validator-named proto guard (safeKey) as a barrier', () => {
    // Name heuristic, not proto exclusion: `safeKey` is never a barrier
    // candidate. The isValidKey case below exercises proto exclusion.
    expect(isBarrierCalleeName('safeKey')).toBe(false);
    const code = `
      function safeKey(key: string) {
        return key !== "__proto__" && key !== "constructor";
      }
      function write(req: any) {
        const key = req.body;
        if (!safeKey(key)) return;
        exec(key);
      }
    `;
    const { flows } = analyze(code, 1);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it('does not kind-blind suppress isValidKey that only rejects __proto__', () => {
    const code = `
      function isValidKey(key: string) {
        return key !== "__proto__" && key !== "constructor";
      }
      function write(req: any) {
        const key = req.body;
        if (!isValidKey(key)) return;
        exec(key);
      }
    `;
    const { flows } = analyze(code, 1);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });

  it('discovers true/false proto reject helpers and keeps the finding', () => {
    const code = `
      function isValidKey(key: string) {
        if (key !== "__proto__") return true;
        return false;
      }
      function write(req: any) {
        if (!isValidKey(req.body)) return;
        exec(req.body);
      }
    `;
    expect(functionContainsProtoGuard(cfgsOf(code)[0])).toBe(true);
    expect([...discoverProtoGuardCallees(cfgsOf(code))]).toContain('isValidKey');
    const { flows } = analyze(code, 1);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it('does not kind-blind suppress qualified call to same-file proto-only helper', () => {
    const code = `
      function isValidKey(key: string) {
        return key !== "__proto__" && key !== "constructor";
      }
      function write(req: any) {
        const validators = { isValidKey };
        if (!validators.isValidKey(req.body)) return;
        exec(req.body);
      }
    `;
    const { flows } = analyze(code, 1);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it('keeps a genuine local isValidKey barrier despite an unrelated proto-only helper', () => {
    // Repo-wide name clash must not disable this file's real validator.
    const protoOnly = `
      export function isValidKey(key: string) {
        return key !== "__proto__" && key !== "constructor";
      }
    `;
    const genuine = `
      function isValidKey(key: string) {
        return /^[a-z0-9._-]+(?![\\s\\S])/i.test(key);
      }
      function write(req: any) {
        if (!isValidKey(req.body)) return;
        exec(req.body);
      }
    `;
    const { flows } = analyze(genuine, 1, {
      repoProtoGuards: discoverProtoGuardRefs(withFilePath(cfgsOf(protoOnly), 'other.ts')),
    });
    expect(flows.findings).toHaveLength(0);
    expect(flows.kills.length).toBeGreaterThan(0);
  });

  it('keeps a genuine imported isValidKey when another module has a proto-only same name', () => {
    const protoMod = `
      export function isValidKey(key: string) {
        return key !== "__proto__" && key !== "constructor";
      }
    `;
    const genuineMod = `
      export function isValidKey(key: string) {
        return /^[a-z0-9._-]+(?![\\s\\S])/i.test(key);
      }
    `;
    const caller = `
      import { isValidKey } from './validators';
      function write(req: any) {
        if (!isValidKey(req.body)) return;
        exec(req.body);
      }
    `;
    const genuineCfgs = withFilePath(cfgsOf(genuineMod), 'validators.ts');
    const repo = [
      ...discoverProtoGuardRefs(withFilePath(cfgsOf(protoMod), 'proto.ts')),
      ...discoverProtoGuardRefs(genuineCfgs),
    ];
    expect(repo.some((r) => r.name === 'isValidKey' && r.filePath === 'proto.ts')).toBe(true);
    expect(repo.some((r) => r.filePath === 'validators.ts')).toBe(false);
    const excluded = exclusionsFor(cfgsOf(caller), importsFor(caller), repo, 'fixture.ts', [
      'validators.ts',
    ]);
    expect([...excluded]).not.toContain('isValidKey');
    const { flows } = analyze(caller, 0, {
      repoProtoGuards: repo,
      extraCfgs: genuineCfgs,
    });
    expect(flows.findings).toHaveLength(0);
  });

  it('resolves relative proto imports against the importing file path', () => {
    const proto = `
      export function isValidKey(key: string) {
        return key !== "__proto__" && key !== "constructor";
      }
    `;
    const caller = `
      import { isValidKey } from './guards';
      function write(req: any) {
        if (!isValidKey(req.body)) return;
        exec(req.body);
      }
    `;
    const repo = [
      ...discoverProtoGuardRefs(withFilePath(cfgsOf(proto), 'current/guards.ts')),
      ...discoverProtoGuardRefs(withFilePath(cfgsOf(proto), 'other/guards.ts')),
    ];
    const fromCurrent = exclusionsFor(
      withFilePath(cfgsOf(caller), 'current/app.ts'),
      importsFor(caller),
      repo,
      'current/app.ts',
    );
    expect([...fromCurrent]).toContain('isValidKey');
    const fromOther = exclusionsFor(
      withFilePath(cfgsOf(caller), 'elsewhere/app.ts'),
      importsFor(caller),
      repo,
      'elsewhere/app.ts',
    );
    expect([...fromOther]).not.toContain('isValidKey');
  });

  it('does not kind-blind suppress imported proto-only isValidKey from another file', () => {
    // Caller-only discovery misses the helper body; cross-file exclusion must apply.
    const helper = `
      export function isValidKey(key: string) {
        return key !== "__proto__" && key !== "constructor";
      }
    `;
    const caller = `
      import { isValidKey } from './helpers';
      function write(req: any) {
        if (!isValidKey(req.body)) return;
        exec(req.body);
      }
    `;
    const helperCfgs = withFilePath(cfgsOf(helper), 'helpers.ts');
    expect([...discoverProtoGuardCallees(cfgsOf(caller))]).not.toContain('isValidKey');
    expect([...discoverProtoGuardCallees(helperCfgs)]).toContain('isValidKey');
    const { flows } = analyze(caller, 0, { extraCfgs: helperCfgs });
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it('does not kind-blind suppress namespace-imported proto-only helper', () => {
    const helper = `
      export function isValidKey(key: string) {
        return key !== "__proto__" && key !== "constructor";
      }
    `;
    const caller = `
      import * as guards from './helpers';
      function write(req: any) {
        if (!guards.isValidKey(req.body)) return;
        exec(req.body);
      }
    `;
    const helperCfgs = withFilePath(cfgsOf(helper), 'helpers.ts');
    const repo = discoverProtoGuardRefs(helperCfgs);
    const excluded = exclusionsFor(cfgsOf(caller), importsFor(caller), repo, 'fixture.ts');
    expect([...excluded]).toContain('guards.isValidKey');
    expect([...excluded]).not.toContain('isValidKey');
    const { flows } = analyze(caller, 0, { extraCfgs: helperCfgs });
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it('namespace proto exclusion does not disable a separate same-named validator', () => {
    const helper = `
      export function isValidKey(key: string) {
        return key !== "__proto__" && key !== "constructor";
      }
    `;
    const caller = `
      import * as guards from './helpers';
      function isValidKey(key: string) {
        return /^[a-z0-9._-]+(?![\\s\\S])/i.test(key);
      }
      function write(req: any) {
        if (!isValidKey(req.body)) return;
        exec(req.body);
      }
    `;
    const helperCfgs = withFilePath(cfgsOf(helper), 'helpers.ts');
    const { flows } = analyze(caller, 1, { extraCfgs: helperCfgs });
    expect(flows.findings).toHaveLength(0);
  });

  it('does not exclude via ambiguous same-basename modules', () => {
    // Resolver returns two candidates — exclusions require a unique file.
    const protoA = `
      export function isValidKey(key: string) {
        return key !== "__proto__" && key !== "constructor";
      }
    `;
    const protoB = `
      export function isValidKey(key: string) {
        return key !== "__proto__";
      }
    `;
    const caller = `
      import { isValidKey } from './helpers';
      function write(req: any) {
        if (!isValidKey(req.body)) return;
        exec(req.body);
      }
    `;
    const repo = [
      ...discoverProtoGuardRefs(withFilePath(cfgsOf(protoA), 'a/helpers.ts')),
      ...discoverProtoGuardRefs(withFilePath(cfgsOf(protoB), 'b/helpers.ts')),
    ];
    const excluded = resolveBarrierExclusions(cfgsOf(caller), importsFor(caller), repo, () => [
      'a/helpers.ts',
      'b/helpers.ts',
    ]);
    expect([...excluded]).not.toContain('isValidKey');
  });

  it('does not kind-blind suppress aliased import of a proto-only helper', () => {
    // Exclusion set has declared CFG name isValidKey; call site is isValidHostName.
    const helper = `
      export function isValidKey(key: string) {
        return key !== "__proto__" && key !== "constructor";
      }
    `;
    const caller = `
      import { isValidKey as isValidHostName } from './helpers';
      function write(req: any) {
        if (!isValidHostName(req.body)) return;
        exec(req.body);
      }
    `;
    const helperCfgs = withFilePath(cfgsOf(helper), 'helpers.ts');
    const repo = discoverProtoGuardRefs(helperCfgs);
    expect(repo.some((r) => r.name === 'isValidKey')).toBe(true);
    const excluded = [...exclusionsFor(cfgsOf(caller), importsFor(caller), repo, 'fixture.ts')];
    expect(excluded).toContain('isValidHostName');
    expect(excluded).not.toContain('isValidKey');
    const { flows } = analyze(caller, 0, { extraCfgs: helperCfgs });
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it('alias proto exclusion does not disable a separate same-named local validator', () => {
    const helper = `
      export function isValidKey(key: string) {
        return key !== "__proto__" && key !== "constructor";
      }
    `;
    const caller = `
      import { isValidKey as protoKey } from './helpers';
      function isValidKey(key: string) {
        return /^[a-z0-9._-]+(?![\\s\\S])/i.test(key);
      }
      function write(req: any) {
        if (!isValidKey(req.body)) return;
        exec(req.body);
      }
    `;
    const helperCfgs = withFilePath(cfgsOf(helper), 'helpers.ts');
    const excluded = exclusionsFor(
      cfgsOf(caller),
      importsFor(caller),
      discoverProtoGuardRefs(helperCfgs),
      'fixture.ts',
    );
    expect([...excluded]).toContain('protoKey');
    expect([...excluded]).not.toContain('isValidKey');
    const { flows } = analyze(caller, 1, { extraCfgs: helperCfgs });
    expect(flows.findings).toHaveLength(0);
  });

  it('imported proto exclusion does not mask a nested same-named alphabet validator', () => {
    const helper = `
      export function isValidKey(key: string) {
        return key !== "__proto__" && key !== "constructor";
      }
    `;
    const caller = `
      import { isValidKey } from './helpers';
      function write(req: any) {
        function isValidKey(key: string) {
          return /^[a-z0-9._-]+(?![\\s\\S])/i.test(key);
        }
        if (!isValidKey(req.body)) return;
        exec(req.body);
      }
    `;
    const helperCfgs = withFilePath(cfgsOf(helper), 'helpers.ts');
    const excluded = exclusionsFor(
      cfgsOf(caller),
      importsFor(caller),
      discoverProtoGuardRefs(helperCfgs),
      'fixture.ts',
    );
    expect([...excluded]).not.toContain('isValidKey');
    const { flows } = analyze(caller, 0, { extraCfgs: helperCfgs });
    expect(flows.findings).toHaveLength(0);
    expect(flows.kills.length).toBeGreaterThan(0);
  });

  it('discovers member-assigned proto guards by property name', () => {
    const code = `
      const validators: any = {};
      validators.isValidKey = function helper(key: string) {
        return key !== "__proto__" && key !== "constructor";
      };
      function write(req: any) {
        if (!validators.isValidKey(req.body)) return;
        exec(req.body);
      }
    `;
    const cfgs = cfgsOf(code);
    expect(cfgs.some((c) => c.functionName === 'isValidKey')).toBe(true);
    expect(cfgs.some((c) => c.functionName === 'helper')).toBe(false);
    expect([...discoverProtoGuardCallees(cfgs)]).toContain('isValidKey');
    const { flows } = analyze(
      code,
      cfgs.findIndex((c) => c.functionName === 'write'),
    );
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it('decodes unicode escapes in computed member-assigned proto guards', () => {
    for (const prop of ['isValid\\u004bey', 'isValid\\u{4b}ey']) {
      const code = `
      const validators: any = {};
      validators["${prop}"] = function helper(key: string) {
        return key !== "__proto__" && key !== "constructor";
      };
      function write(req: any) {
        if (!validators.isValidKey(req.body)) return;
        exec(req.body);
      }
    `;
      const cfgs = cfgsOf(code);
      expect(cfgs.some((c) => c.functionName === 'isValidKey')).toBe(true);
      expect(cfgs.some((c) => /u0?04b|u\{/i.test(c.functionName ?? ''))).toBe(false);
      const { flows } = analyze(
        code,
        cfgs.findIndex((c) => c.functionName === 'write'),
      );
      expect(flows.findings.length).toBeGreaterThanOrEqual(1);
      expect(flows.kills).toHaveLength(0);
    }
  });

  it('strips line continuations in computed member-assigned proto guards', () => {
    const code = `
      const validators: any = {};
      validators["isValid\\
Key"] = function helper(key: string) {
        return key !== "__proto__" && key !== "constructor";
      };
      function write(req: any) {
        if (!validators.isValidKey(req.body)) return;
        exec(req.body);
      }
    `;
    const cfgs = cfgsOf(code);
    expect(cfgs.some((c) => c.functionName === 'isValidKey')).toBe(true);
    expect(cfgs.some((c) => (c.functionName ?? '').includes('\n'))).toBe(false);
    const { flows } = analyze(
      code,
      cfgs.findIndex((c) => c.functionName === 'write'),
    );
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it.each(['\u2028', '\u2029'])(
    'strips ECMAScript %j line separators in computed member names',
    (sep) => {
      const code = `
      const validators: any = {};
      validators["isValid\\${sep}Key"] = function helper(key: string) {
        return key !== "__proto__" && key !== "constructor";
      };
      function write(req: any) {
        if (!validators.isValidKey(req.body)) return;
        exec(req.body);
      }
    `;
      const cfgs = cfgsOf(code);
      expect(cfgs.some((c) => c.functionName === 'isValidKey')).toBe(true);
      expect(cfgs.some((c) => (c.functionName ?? '').includes(sep))).toBe(false);
      const { flows } = analyze(
        code,
        cfgs.findIndex((c) => c.functionName === 'write'),
      );
      expect(flows.findings.length).toBeGreaterThanOrEqual(1);
      expect(flows.kills).toHaveLength(0);
    },
  );

  it('suppresses when isValidKey vouchers the value (not proto-only)', () => {
    const code = `
      function isValidKey(key: string) {
        return /^[a-z0-9._-]+(?![\\s\\S])/i.test(key);
      }
      function write(req: any) {
        const key = req.body;
        if (!isValidKey(key)) return;
        exec(key);
      }
    `;
    const { flows } = analyze(code, 1);
    expect(flows.findings).toHaveLength(0);
  });

  it('discovers const-arrow __proto__ guards via inferred functionName', () => {
    const code = `
      const safeKey = (key: string) => key !== "__proto__" && key !== "constructor";
      function write(req: any) {
        const key = req.body;
        if (!safeKey(key)) return;
        exec(key);
      }
    `;
    const cfgs = cfgsOf(code);
    expect(cfgs.some((c) => c.functionName === 'safeKey')).toBe(true);
    expect([...discoverProtoGuardCallees(cfgs)]).toContain('safeKey');
    // Discovery only — proto-only name must not kind-blind kill command-injection.
    const { flows } = analyze(code, 1);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });

  it('discovers standalone expression-bodied proto rejectors', () => {
    // No &&/|| — bare `key !== "__proto__"` must still be excluded.
    const code = `
      const isValidKey = (key: string) => key !== "__proto__";
      function write(req: any) {
        if (!isValidKey(req.body)) return;
        exec(req.body);
      }
    `;
    const cfgs = cfgsOf(code);
    expect([...discoverProtoGuardCallees(cfgs)]).toContain('isValidKey');
    const { flows } = analyze(
      code,
      cfgs.findIndex((c) => c.functionName === 'write'),
    );
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it('same-file proto name does not exclude a distinct non-proto validator', () => {
    const code = `
      function isValidKey(key: string) {
        return key !== "__proto__" && key !== "constructor";
      }
      function write(req: any) {
        function isValidKey(key: string) {
          return /^[a-z0-9._-]+(?![\\s\\S])/i.test(key);
        }
        if (!isValidKey(req.body)) return;
        exec(req.body);
      }
    `;
    expect([...discoverProtoGuardCallees(cfgsOf(code))]).not.toContain('isValidKey');
    const { flows } = analyze(
      code,
      cfgsOf(code).findIndex((c) => c.functionName === 'write'),
    );
    expect(flows.findings).toHaveLength(0);
  });

  it('discovers named function expressions by their outer binding name', () => {
    const code = `
      const isValidKey = function helper(key: string) {
        return key !== "__proto__" && key !== "constructor";
      };
      function write(req: any) {
        const key = req.body;
        if (!isValidKey(key)) return;
        exec(key);
      }
    `;
    const cfgs = cfgsOf(code);
    expect(cfgs.some((c) => c.functionName === 'isValidKey')).toBe(true);
    expect(cfgs.some((c) => c.functionName === 'helper')).toBe(false);
    expect([...discoverProtoGuardCallees(cfgs)]).toContain('isValidKey');
    // Excluded by bare call-site name — must not kind-blind suppress.
    const { flows } = analyze(code, 1);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });

  it('discovers string-keyed object-literal proto guards by property name', () => {
    const code = `
      const validators = {
        "isValidKey": function helper(key: string) {
          return key !== "__proto__" && key !== "constructor";
        },
      };
      function write(req: any) {
        if (!validators.isValidKey(req.body)) return;
        exec(req.body);
      }
    `;
    const cfgs = cfgsOf(code);
    expect(cfgs.some((c) => c.functionName === 'isValidKey')).toBe(true);
    expect(cfgs.some((c) => c.functionName === 'helper')).toBe(false);
    expect([...discoverProtoGuardCallees(cfgs)]).toContain('isValidKey');
    const { flows } = analyze(
      code,
      cfgs.findIndex((c) => c.functionName === 'write'),
    );
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it.each([
    [
      'object pair',
      `const validators = { ['isValidKey']: function helper(key: string) { return key !== "__proto__"; } };`,
    ],
    [
      'class method',
      `class V { ['isValidKey'](key: string) { return key !== "__proto__"; } }
       const validators = new V();`,
    ],
  ])('discovers computed string-keyed %s proto guards by key name', (_shape, decl) => {
    const code = `${decl}
      function write(req: any) {
        if (!validators.isValidKey(req.body)) return;
        exec(req.body);
      }
    `;
    const cfgs = cfgsOf(code);
    expect(cfgs.map((c) => c.functionName)).toEqual(['isValidKey', 'write']);
    const { flows } = analyze(code, 1);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  // Sloppy-mode JS values (node): '\141' → 'a', '\0' → NUL, '\01' → U+0001,
  // '\08' → NUL + '8', '\400' → ' 0', '\8' → '8'.
  it.each([
    ['isValid\\141Key', 'isValidaKey'],
    ['k\\0', 'k\0'],
    ['k\\01', 'k\x01'],
    ['k\\08', 'k\x008'],
    ['k\\400', 'k 0'],
    ['k\\8', 'k8'],
  ])('decodes legacy escape in computed member name %s', (raw, name) => {
    const cfgs = cfgsOf(`
      var validators = {};
      validators['${raw}'] = function helper(key) { return key !== "__proto__"; };
    `);
    expect(cfgs[0].functionName).toBe(name);
  });

  it('does not kind-blind suppress a legacy-octal-named proto-only helper', () => {
    const code = `
      var validators = {};
      validators['isValid\\141Key'] = function helper(key) { return key !== "__proto__"; };
      function write(req) {
        if (!validators.isValidaKey(req.body)) return;
        exec(req.body);
      }
    `;
    const { flows } = analyze(code, 1);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it('discovers as-cast assigned proto guards by outer binding name', () => {
    const code = `
      type Validator = (key: string) => boolean;
      const isValidKey = (function helper(key: string) {
        return key !== "__proto__" && key !== "constructor";
      }) as Validator;
      function write(req: any) {
        if (!isValidKey(req.body)) return;
        exec(req.body);
      }
    `;
    const cfgs = cfgsOf(code);
    expect(cfgs.some((c) => c.functionName === 'isValidKey')).toBe(true);
    expect(cfgs.some((c) => c.functionName === 'helper')).toBe(false);
    expect([...discoverProtoGuardCallees(cfgs)]).toContain('isValidKey');
    const { flows } = analyze(
      code,
      cfgs.findIndex((c) => c.functionName === 'write'),
    );
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it('discovers awaited function-expression proto guards by outer binding name', () => {
    const code = `
      async function load() {
        const isValidKey = await (async function helper(key: string) {
          return key !== "__proto__" && key !== "constructor";
        });
        return isValidKey;
      }
    `;
    const cfgs = cfgsOf(code);
    expect(cfgs.some((c) => c.functionName === 'isValidKey')).toBe(true);
    expect(cfgs.some((c) => c.functionName === 'helper')).toBe(false);
  });

  it('does not treat a __proto__ logger that always returns true as a guard', () => {
    const code = `
      function logProto(key: string) {
        if (key === "__proto__") console.log("proto");
        return true;
      }
      function write(req: any) {
        const key = req.body;
        if (!logProto(key)) return;
        exec(key);
      }
    `;
    const cfgs = cfgsOf(code);
    expect([...discoverProtoGuardCallees(cfgs)]).not.toContain('logProto');
    const { flows } = analyze(code, 1);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });

  it('rejects inverted acceptsProto as a proto-guard', () => {
    const cfgs = cfgsOf(`
      function acceptsProto(key: string) {
        if (key !== "__proto__") return false;
        return true;
      }
    `);
    expect(functionContainsProtoGuard(cfgs[0])).toBe(false);
    expect([...discoverProtoGuardCallees(cfgs)]).not.toContain('acceptsProto');
  });

  it('rejects inverted ternary acceptsProto as a proto-guard', () => {
    // `? false : true` returns true for __proto__ — must not enter exclusions.
    const cfgs = cfgsOf(`
      function acceptsProto(key: string) {
        return key !== "__proto__" ? false : true;
      }
    `);
    expect(functionContainsProtoGuard(cfgs[0])).toBe(false);
    expect([...discoverProtoGuardCallees(cfgs)]).not.toContain('acceptsProto');
  });

  it('accepts affirming ternary proto reject as a proto-guard', () => {
    const cfgs = cfgsOf(`
      function safeKey(key: string) {
        return key !== "__proto__" ? true : false;
      }
    `);
    expect(functionContainsProtoGuard(cfgs[0])).toBe(true);
    expect([...discoverProtoGuardCallees(cfgs)]).toContain('safeKey');
  });

  it('rejects equality that accepts __proto__ then returns false elsewhere', () => {
    const cfgs = cfgsOf(`
      function acceptsProto(key: string) {
        if (key === "__proto__") return true;
        return false;
      }
    `);
    expect(functionContainsProtoGuard(cfgs[0])).toBe(false);
  });

  it('accepts if (key === "__proto__") return false as a proto-guard', () => {
    const cfgs = cfgsOf(`
      function safeKey(key: string) {
        if (key === "__proto__") return false;
        return true;
      }
    `);
    expect(functionContainsProtoGuard(cfgs[0])).toBe(true);
  });

  it('does not treat key.includes("__proto__") as a proto-reject guard', () => {
    // Acceptor polarity — true when the key IS __proto__.
    const cfgs = cfgsOf(`
      function isValidKey(key: string) {
        return key.includes("__proto__");
      }
    `);
    expect(functionContainsProtoGuard(cfgs[0])).toBe(false);
    expect([...discoverProtoGuardCallees(cfgs)]).not.toContain('isValidKey');
  });

  it('treats !key.includes("__proto__") as a proto-reject guard', () => {
    const cfgs = cfgsOf(`
      function isValidKey(key: string) {
        return !key.includes("__proto__") && !key.includes("constructor");
      }
    `);
    expect(functionContainsProtoGuard(cfgs[0])).toBe(true);
  });

  it('accepts if (key === "__proto__") throw as a proto-guard', () => {
    const cfgs = cfgsOf(`
      function isValidKey(key: string) {
        if (key === "__proto__") throw new Error();
        return true;
      }
    `);
    expect(functionContainsProtoGuard(cfgs[0])).toBe(true);
    expect([...discoverProtoGuardCallees(cfgs)]).toContain('isValidKey');
  });

  it('does not kind-blind suppress throw-style __proto__-only isValidKey', () => {
    const code = `
      function isValidKey(key: string) {
        if (key === "__proto__") throw new Error();
        return true;
      }
      function write(req: any) {
        const command = req.body;
        if (!isValidKey(command)) return;
        exec(command);
      }
    `;
    const { flows } = analyze(code, 1);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });

  it('rejects helpers that only log a !== __proto__ check then return true', () => {
    const cfgs = cfgsOf(`
      function logOk(key: string) {
        if (key !== "__proto__") console.log("ok");
        return true;
      }
    `);
    expect(functionContainsProtoGuard(cfgs[0])).toBe(false);
  });

  it('does not barrier a member-receiver validators.isValidHostName call', () => {
    // Member receivers never form a barrier (#3913 review) — even with a
    // same-file alphabet body for the bare name.
    const { flows } = analyze(`
      function f(req: any) {
        const hostname = req.body;
        if (!validators.isValidHostName(hostname)) return;
        exec(hostname);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it('suppresses a namespace-imported validator with a proven alphabet', () => {
    const mod = `
      export function isValidHostName(h: string) {
        return /^[a-z0-9.-]+(?![\\s\\S])/i.test(h);
      }
    `;
    const caller = `
      import * as guards from './validators';
      function f(req: any) {
        const hostname = req.body;
        if (!guards.isValidHostName(hostname)) return;
        exec(hostname);
      }
    `;
    const { flows } = analyze(caller, 0, {
      omitHostValidator: true,
      extraCfgs: withFilePath(cfgsOf(mod), 'validators.ts'),
    });
    expect(flows.findings).toHaveLength(0);
    expect(flows.kills.length).toBeGreaterThan(0);
  });

  it('does not barrier when a local class shadows the imported namespace', () => {
    const mod = `
      export function isValidHostName(h: string) {
        return /^[a-z0-9.-]+(?![\\s\\S])/i.test(h);
      }
    `;
    const caller = `
      import * as guards from './validators';
      function f(req: any) {
        class guards {
          static isValidHostName(_: string) { return true; }
        }
        if (!guards.isValidHostName(req.body)) return;
        exec(req.body);
      }
    `;
    const { flows } = analyze(caller, 0, {
      omitHostValidator: true,
      extraCfgs: withFilePath(cfgsOf(mod), 'validators.ts'),
    });
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it.each([
    [
      'a nested function',
      `function isValidHostName(_: string) { return true; }
        if (!isValidHostName(req.body)) return;
        exec(req.body);`,
    ],
    [
      'a catch parameter',
      `try { load(); } catch (isValidHostName) {
          if (!isValidHostName(req.body)) return;
          exec(req.body);
        }`,
    ],
  ])('does not barrier when %s shadows an imported validator', (_label, body) => {
    const mod = `
      export function isValidHostName(h: string) {
        return /^[a-z0-9.-]+(?![\\s\\S])/i.test(h);
      }
    `;
    const caller = `
      import { isValidHostName } from './validators';
      function f(req: any) {
        ${body}
      }
    `;
    const { flows } = analyze(caller, 0, {
      omitHostValidator: true,
      extraCfgs: withFilePath(cfgsOf(mod), 'validators.ts'),
    });
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  describe('an import never inherits an alphabet the module cannot export', () => {
    const proven = String.raw`/^[a-z0-9.-]+(?![\s\S])/i.test(h)`;
    const modules = {
      'a class method': `import * as lib from 'validator-lib';
        export const isValidHostName = lib.isValid;
        export class K { isValidHostName(h: string) { return ${proven}; } }`,
      'a nested function': `export function isValidHostName(h: string) { return true; }
        function outer() { function isValidHostName(h: string) { return ${proven}; } }`,
    };
    const callers = {
      named: `import { isValidHostName } from './validators';
        function f(req: any) { if (!isValidHostName(req.body)) return; exec(req.body); }`,
      namespace: `import * as guards from './validators';
        function f(req: any) { if (!guards.isValidHostName(req.body)) return; exec(req.body); }`,
    };
    it.each(
      Object.entries(modules).flatMap(([shape, mod]) =>
        Object.entries(callers).map(([form, caller]) => [shape, form, mod, caller]),
      ),
    )('keeps the finding when the proven namesake is %s (%s import)', (_s, _f, mod, caller) => {
      const { flows } = analyze(caller, 0, {
        omitHostValidator: true,
        extraCfgs: withFilePath(cfgsOf(mod), 'validators.ts'),
      });
      expect(flows.findings).toHaveLength(1);
      expect(flows.kills).toHaveLength(0);
    });
  });

  it('harvests barrierAlphabet for a single-parameter expression arrow', () => {
    const code = `const isValidHostName = h => /^[a-z0-9.-]+(?![\\s\\S])/i.test(h);`;
    const cfg = cfgsOf(code).find((c) => c.functionName === 'isValidHostName');
    expect(cfg?.barrierAlphabet).toBe(expandCharClassBody('a-z0-9.-'));
  });

  it.each([
    ['const arrow', `const isValidHostName = (h: string) => /^[a-z0-9.-]+(?![\\s\\S])/i.test(h);`],
    [
      'const function expression',
      `const isValidHostName = function (h: string) { return /^[a-z0-9.-]+(?![\\s\\S])/i.test(h); };`,
    ],
    [
      'multiline const arrow',
      `const isValidHostName =\n      (h: string) => /^[a-z0-9.-]+(?![\\s\\S])/i.test(h);`,
    ],
  ])('barriers a nested %s validator for callers in the same function', (_label, decl) => {
    const { flows } = analyze(`
      function f(req: any) {
        ${decl}
        if (!isValidHostName(req.body)) return;
        exec(req.body);
      }
    `);
    expect(flows.findings).toHaveLength(0);
    expect(flows.kills).toHaveLength(1);
  });

  it('does not let a non-function const shadow borrow a later top-level alphabet', () => {
    // `const isValidHostName = v` must not make the file-scope function's
    // alphabet visible inside outer (boundFunction requires a nestled init).
    const { flows } = analyze(
      `
      function outer(v: any, req: any) {
        const isValidHostName = v;
        if (!isValidHostName(req.body)) return;
        exec(req.body);
      }
      ${HOST_VALIDATOR}
    `,
      0,
      { omitHostValidator: true },
    );
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
    expect(flows.kills).toHaveLength(0);
  });

  it('set-value: .filter(protoKey) does not suppress command-injection findings', () => {
    // Kind contract: rejecting __proto__ must not kind-blind kill shell taint.
    const code = `
      function isValidKey(key: string) {
        return key !== "__proto__" && key !== "constructor";
      }
      function set(req: any) {
        const path = req.body;
        const keys = path.split(".").filter(isValidKey);
        for (const key of keys) {
          exec(key);
        }
      }
    `;
    const { flows } = analyze(code, 1);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });

  it('keeps node.extend-style setProperty without a __proto__ guard as a finding', () => {
    // Negative control from #3913: a writer that does NOT call a proto guard.
    const { flows } = analyze(`
      function setProperty(req: any) {
        const key = req.body;
        exec(key);
      }
    `);
    expect(flows.findings.length).toBeGreaterThanOrEqual(1);
  });
});

describe('repo-wide validator discovery survives an unreadable CFG', () => {
  it('drops only the file whose bindings throw', () => {
    const unreadable = withFilePath(cfgsOf(HOST_VALIDATOR), 'bad.ts').map((cfg) =>
      Object.defineProperty({ ...cfg }, 'bindings', {
        get() {
          throw new Error('hostile getter');
        },
      }),
    );
    const readable = withFilePath(cfgsOf(HOST_VALIDATOR), 'good.ts');
    const found = discoverBarrierValidators([...unreadable, ...readable]);
    expect(found.map((v) => v.filePath)).toEqual(['good.ts']);
  });

  it('survives a path getter that throws after the emit-safety check', () => {
    // run.ts filters with isEmitSafeCfg, then discovers validators outside the
    // per-file try. An unreadable path could belong to any file, so no
    // validator is importable (under-kill) — and scope resolution goes on.
    let armed = false;
    const [cfg] = cfgsOf(HOST_VALIDATOR);
    const flaky = Object.defineProperty({ ...cfg }, 'filePath', {
      get() {
        if (armed) throw new Error('hostile getter');
        return 'flaky.ts';
      },
    });
    expect(isEmitSafeCfg(flaky)).toBe(true);
    armed = true;
    const readable = withFilePath(cfgsOf(HOST_VALIDATOR), 'good.ts');
    expect(discoverBarrierValidators([...readable, flaky])).toEqual([]);
  });
});

describe('barrier-guards import shadow checks scale with the file, not the imports', () => {
  const repo: BarrierValidator[] = Array.from({ length: 200 }, (_, i) => ({
    name: `isValidX${i}`,
    filePath: 'guards.ts',
    alphabet: 'a-z',
  }));
  /** Reads of `cfg.bindings` while resolving `imports` named imports in a 40-function file. */
  function bindingReads(imports: number): number {
    const code = [
      ...Array.from({ length: imports }, (_, i) => `import { isValidX${i} } from './guards';`),
      ...Array.from(
        { length: 40 },
        (_, i) => `function f${i}(a${i}: string) { const b${i} = a${i}; return b${i}; }`,
      ),
    ].join('\n');
    let reads = 0;
    const cfgs = cfgsOf(code).map(
      (cfg) =>
        new Proxy(cfg, {
          get(target, key, receiver) {
            if (key === 'bindings') reads++;
            return Reflect.get(target, key, receiver);
          },
        }),
    );
    const visible = resolveVisibleValidators(cfgs, importsFor(code), repo, () => 'guards.ts');
    expect(visible.filter((v) => v.name.startsWith('isValidX'))).toHaveLength(imports);
    return reads;
  }

  it('reads each CFG’s bindings the same number of times for 10 or 200 imports', () => {
    expect(bindingReads(200)).toBe(bindingReads(10));
  });
});
