import { describe, expect, it } from 'vitest';
import type { ParsedFile, SymbolDefinition } from 'gitnexus-shared';
import { emitPythonScopeCaptures } from '../../../../src/core/ingestion/languages/python/captures.js';
import {
  applyPythonSubtypeDispatchSideChannel,
  beginPythonSubtypeDispatchCapture,
  collectPythonSubtypeDispatchSideChannel,
  pythonCallBindsToMember,
  pythonOrdinaryUnionClass,
  pythonSubtypeCallPositionalCount,
  pythonSubtypePositionalCapacity,
  registerPythonImplicitMethodResults,
} from '../../../../src/core/ingestion/languages/python/subtype-dispatch.js';
import { getInferredMethodResults } from '../../../../src/core/ingestion/scope-resolution/passes/inferred-method-results.js';
import type { ScopeResolutionIndexes } from '../../../../src/core/ingestion/model/scope-resolution-indexes.js';
import { pythonMissingReceiverSubtypeCandidateCompatibility } from '../../../../src/core/ingestion/languages/python/scope-resolver.js';

const callerSource = [
  'class Caller:',
  '    def positional(self, value):',
  '        return self.target(value)',
  '    def keyword(self, value):',
  '        return self.target(value=value)',
  '    def too_few(self):',
  '        return self.target()',
  '    def too_many(self, value):',
  '        return self.target(value, value)',
].join('\n');

const targetSource = [
  'class Worker:',
  '    def target(self, value):',
  '        return value',
  'class KeywordOnly:',
  '    def target(self, *, value=0):',
  '        return value',
  'class PositionalOnly:',
  '    def target(self, value, /):',
  '        return value',
  'class RequiredKeywordOnly:',
  '    def target(self, value=0, *, required):',
  '        return value + required',
].join('\n');

const candidate = (line: number): SymbolDefinition => ({
  nodeId: `def:targets.py#${line}:4:Method:target`,
  filePath: 'targets.py',
  type: 'Method',
  parameterCount: 1,
  requiredParameterCount: 1,
});

const positionalSite = {
  arity: 1,
  atRange: { startLine: 3, startCol: 15, endLine: 3, endCol: 33 },
};
const keywordSite = {
  arity: 1,
  atRange: { startLine: 5, startCol: 15, endLine: 5, endCol: 39 },
};
const tooFewSite = {
  atRange: { startLine: 7, startCol: 15, endLine: 7, endCol: 28 },
};
const tooManySite = {
  atRange: { startLine: 9, startCol: 15, endLine: 9, endCol: 40 },
};

/** The member name `target` sits at column 20 of a caller line. */
const nameSite = (line: number) => ({
  nameRange: { startLine: line, startCol: 20, endLine: line, endCol: 26 },
});

describe('Python missing-member subtype argument shapes', () => {
  it('preserves simple positional compatibility across capture snapshot restore', () => {
    const captures = emitPythonScopeCaptures(callerSource, 'caller.py');
    emitPythonScopeCaptures(targetSource, 'targets.py');
    const callerSnapshot = collectPythonSubtypeDispatchSideChannel('caller.py');
    const targetSnapshot = collectPythonSubtypeDispatchSideChannel('targets.py');

    expect(callerSnapshot).toBeDefined();
    expect(targetSnapshot).toBeDefined();
    expect(() => structuredClone(callerSnapshot)).not.toThrow();
    expect(() => structuredClone(targetSnapshot)).not.toThrow();
    expect(captures.every((capture) => capture['@reference.arity'] === undefined)).toBe(true);
    expect(callerSnapshot?.simplePositionalCalls).toEqual([
      [3, 15, 1],
      [7, 15, 0],
      [9, 15, 2],
    ]);

    const fresh = [
      pythonMissingReceiverSubtypeCandidateCompatibility('caller.py', positionalSite, candidate(2)),
      pythonMissingReceiverSubtypeCandidateCompatibility('caller.py', positionalSite, candidate(5)),
      pythonMissingReceiverSubtypeCandidateCompatibility('caller.py', keywordSite, candidate(8)),
      pythonMissingReceiverSubtypeCandidateCompatibility(
        'caller.py',
        positionalSite,
        candidate(11),
      ),
      pythonMissingReceiverSubtypeCandidateCompatibility('caller.py', tooFewSite, candidate(2)),
      pythonMissingReceiverSubtypeCandidateCompatibility('caller.py', tooManySite, candidate(2)),
    ];
    expect(fresh).toEqual([
      'compatible',
      'incompatible',
      'unknown',
      'unknown',
      'incompatible',
      'incompatible',
    ]);

    beginPythonSubtypeDispatchCapture('caller.py');
    beginPythonSubtypeDispatchCapture('targets.py');
    expect(
      pythonMissingReceiverSubtypeCandidateCompatibility('caller.py', positionalSite, candidate(2)),
    ).toBe('unknown');

    applyPythonSubtypeDispatchSideChannel({
      filePath: 'caller.py',
      captureSideChannel: callerSnapshot,
    } as ParsedFile);
    applyPythonSubtypeDispatchSideChannel({
      filePath: 'targets.py',
      captureSideChannel: targetSnapshot,
    } as ParsedFile);

    expect([
      pythonMissingReceiverSubtypeCandidateCompatibility('caller.py', positionalSite, candidate(2)),
      pythonMissingReceiverSubtypeCandidateCompatibility('caller.py', positionalSite, candidate(5)),
      pythonMissingReceiverSubtypeCandidateCompatibility('caller.py', keywordSite, candidate(8)),
      pythonMissingReceiverSubtypeCandidateCompatibility(
        'caller.py',
        positionalSite,
        candidate(11),
      ),
      pythonMissingReceiverSubtypeCandidateCompatibility('caller.py', tooFewSite, candidate(2)),
      pythonMissingReceiverSubtypeCandidateCompatibility('caller.py', tooManySite, candidate(2)),
    ]).toEqual(fresh);
  });

  it('binds keyword calls to the candidate signature across capture snapshot restore', () => {
    emitPythonScopeCaptures(callerSource, 'caller.py');
    emitPythonScopeCaptures(targetSource, 'targets.py');
    const callerSnapshot = collectPythonSubtypeDispatchSideChannel('caller.py');
    const targetSnapshot = collectPythonSubtypeDispatchSideChannel('targets.py');
    expect(callerSnapshot?.keywordCalls).toEqual([[5, 20, 0, ['value']]]);
    expect(() => structuredClone([callerSnapshot, targetSnapshot])).not.toThrow();

    // Worker, KeywordOnly, PositionalOnly, RequiredKeywordOnly: `target` at lines 2, 5, 8, 11.
    const cases: ReadonlyArray<readonly [callerLine: number, targetLine: number]> = [
      [5, 2],
      [5, 5],
      [5, 8],
      [5, 11],
      [3, 2],
      [3, 5],
      [7, 2],
      [7, 11],
    ];
    const verdicts = () =>
      cases.map(([callerLine, targetLine]) =>
        pythonCallBindsToMember('caller.py', nameSite(callerLine), candidate(targetLine)),
      );
    const expected = [
      'compatible',
      'compatible',
      'incompatible',
      'incompatible',
      'compatible',
      'incompatible',
      'incompatible',
      'incompatible',
    ];
    expect(verdicts()).toEqual(expected);

    beginPythonSubtypeDispatchCapture('caller.py');
    beginPythonSubtypeDispatchCapture('targets.py');
    expect(verdicts()).toEqual(Array(8).fill('unknown'));
    for (const [filePath, captureSideChannel] of [
      ['caller.py', callerSnapshot],
      ['targets.py', targetSnapshot],
    ] as const) {
      applyPythonSubtypeDispatchSideChannel({ filePath, captureSideChannel } as ParsedFile);
    }
    expect(verdicts()).toEqual(expected);
  });

  it('ignores malformed keyword call and signature entries on restore', () => {
    beginPythonSubtypeDispatchCapture('caller.py');
    beginPythonSubtypeDispatchCapture('targets.py');
    const valid = { params: [['value', 1, 1]], varArgs: false, varKeywords: false };
    const junk = ['x', null, [5, 20, 'one', ['value']], [5, 20, 0, [1]], [0, 0, 0, []]];
    const restore = (filePath: string, extra: Record<string, unknown>) =>
      applyPythonSubtypeDispatchSideChannel({
        filePath,
        captureSideChannel: {
          kind: 'python-subtype-dispatch',
          simplePositionalCalls: [],
          positionalCapacities: [],
          ...extra,
        },
      } as unknown as ParsedFile);
    restore('caller.py', { keywordCalls: junk });
    restore('targets.py', {
      signatures: [
        [2, 4, { params: 'value', varArgs: false, varKeywords: false }],
        [2, 4, { params: [['value', 7, 1]], varArgs: false, varKeywords: false }],
        [2, 4, valid],
      ],
    });
    expect(pythonCallBindsToMember('caller.py', nameSite(5), candidate(2))).toBe('unknown');
    restore('caller.py', { keywordCalls: [[5, 20, 0, ['value']]] });
    expect(pythonCallBindsToMember('caller.py', nameSite(5), candidate(2))).toBe('compatible');
  });

  it('records notebook side-channel facts in remapped source coordinates', () => {
    emitPythonScopeCaptures('target(value)', 'notebook.ipynb', undefined, {
      sourceKind: 'pre-extracted-script',
      notebookSegments: [
        { extractStartLine: 0, extractEndLine: 0, jsonStartLine: 20, jsonEndLine: 20 },
      ],
    });

    expect(collectPythonSubtypeDispatchSideChannel('notebook.ipynb')).toMatchObject({
      simplePositionalCalls: [[21, 0, 1]],
    });
  });

  it('does not prove a decorated subtype target when the decorator identity is unknown', () => {
    emitPythonScopeCaptures(callerSource, 'caller.py');
    emitPythonScopeCaptures(
      [
        'from abc import abstractmethod as am',
        'class AbstractWorker:',
        '    @am',
        '    def target(self, value):',
        '        return value',
        'class StaticWorker:',
        '    @staticmethod',
        '    def target(value):',
        '        return value',
        'class ClassWorker:',
        '    @classmethod',
        '    def target(cls, value):',
        '        return value',
      ].join('\n'),
      'targets.py',
    );

    expect(
      pythonMissingReceiverSubtypeCandidateCompatibility('caller.py', positionalSite, candidate(4)),
    ).toBe('unknown');
    expect(
      pythonMissingReceiverSubtypeCandidateCompatibility('caller.py', positionalSite, candidate(8)),
    ).toBe('compatible');
    expect(
      pythonMissingReceiverSubtypeCandidateCompatibility(
        'caller.py',
        positionalSite,
        candidate(12),
      ),
    ).toBe('compatible');
  });

  it('does not accept a receiverless ordinary method as a zero-argument instance target', () => {
    emitPythonScopeCaptures(
      'class Caller:\n    def dispatch(self):\n        return self.target()',
      'caller.py',
    );
    emitPythonScopeCaptures(
      'class Worker:\n    def target():\n        pass\n    @staticmethod\n    def static_target():\n        pass',
      'targets.py',
    );

    const site = { atRange: { startLine: 3, startCol: 15, endLine: 3, endCol: 28 } };
    const receiverless = { ...candidate(2), parameterCount: 0, requiredParameterCount: 0 };
    const staticTarget = {
      ...candidate(5),
      nodeId: 'def:targets.py#5:4:Method:static_target',
      parameterCount: 0,
      requiredParameterCount: 0,
    };

    expect(
      pythonMissingReceiverSubtypeCandidateCompatibility('caller.py', site, receiverless),
    ).toBe('unknown');
    expect(
      pythonMissingReceiverSubtypeCandidateCompatibility('caller.py', site, staticTarget),
    ).toBe('compatible');
  });

  it('resolves decorator identity the way CPython evaluates it', () => {
    emitPythonScopeCaptures(callerSource, 'caller.py');
    emitPythonScopeCaptures(
      [
        'from abc import abstractmethod',
        'class Commented:',
        '    @staticmethod  # type: ignore[misc]',
        '    def target(value):',
        '        return value',
        'class Stacked:',
        '    @staticmethod',
        '    @classmethod',
        '    def target(cls, value):',
        '        return value',
        'class Receiverless:',
        '    def target(**options):',
        '        return options',
        'class KeywordOnlyReceiverless:',
        '    def target(*, value=0):',
        '        return value',
      ].join('\n'),
      'targets.py',
    );
    emitPythonScopeCaptures(
      [
        // `import X as Y` binds only Y, so the builtin stays visible.
        'from builtins import staticmethod as sm',
        'class Aliased:',
        '    @staticmethod',
        '    def target(value):',
        '        return value',
      ].join('\n'),
      'aliased.py',
    );
    emitPythonScopeCaptures(
      [
        'from abc import abstractmethod as staticmethod',
        'class Shadowed:',
        '    @staticmethod',
        '    def target(value):',
        '        return value',
      ].join('\n'),
      'shadowed.py',
    );
    const receiverless = (line: number) => ({
      ...candidate(line),
      parameterCount: 0,
      requiredParameterCount: 0,
    });
    const shadowed = { ...candidate(4), nodeId: 'def:shadowed.py#4:4:Method:target' };
    const verdict = (
      site: Parameters<typeof pythonMissingReceiverSubtypeCandidateCompatibility>[1],
      target: SymbolDefinition,
    ) => pythonMissingReceiverSubtypeCandidateCompatibility('caller.py', site, target);

    expect({
      // A trailing comment is not part of the decorator expression.
      commentedStaticOneArg: verdict(positionalSite, candidate(4)),
      commentedStaticNoArg: verdict(tooFewSite, candidate(4)),
      // staticmethod(classmethod(f)) yields a non-callable classmethod object.
      stackedDescriptors: verdict(positionalSite, candidate(9)),
      // Python still passes the instance, which these signatures cannot bind.
      receiverlessKwargs: verdict(tooFewSite, receiverless(12)),
      receiverlessKeywordOnly: verdict(tooFewSite, receiverless(15)),
      // The module rebinds `staticmethod`, so the decorator is not the builtin.
      shadowedStatic: verdict(positionalSite, { ...shadowed, filePath: 'shadowed.py' }),
      aliasedBuiltinImport: verdict(positionalSite, {
        ...candidate(4),
        nodeId: 'def:aliased.py#4:4:Method:target',
        filePath: 'aliased.py',
      }),
    }).toEqual({
      commentedStaticOneArg: 'compatible',
      commentedStaticNoArg: 'incompatible',
      stackedDescriptors: 'unknown',
      receiverlessKwargs: 'unknown',
      receiverlessKeywordOnly: 'unknown',
      shadowedStatic: 'unknown',
      aliasedBuiltinImport: 'compatible',
    });
  });
});

// A snapshot that comes back from a worker or an older cache is untrusted: a truncated
// file or an older layout must lose the entries it cannot vouch for and keep the rest.
describe('Python subtype-dispatch snapshot restore with malformed entries', () => {
  const FILE = 'restore.py';
  const method: SymbolDefinition = {
    nodeId: `def:${FILE}#2:4:Method:target`,
    filePath: FILE,
    type: 'Method',
    parameterCount: 1,
    requiredParameterCount: 1,
  };
  const klass = { nodeId: `def:${FILE}#2:0:Class:Worker`, filePath: FILE, type: 'Class' };
  const signature = { params: [['value', 1, 1]], varArgs: false, varKeywords: false };
  // One well-formed entry per tuple kind of the snapshot.
  const wellFormed: Record<string, readonly unknown[]> = {
    simplePositionalCalls: [[3, 15, 1]],
    memberPositionalCalls: [[5, 20, 1]],
    positionalCapacities: [[2, 4, 1]],
    receiverReturnMethods: [[2, 4]],
    ordinaryClasses: [[2, 0]],
    keywordCalls: [[6, 20, 0, ['value']]],
    signatures: [[2, 4, signature]],
  };
  const KINDS = Object.keys(wellFormed);
  // Not a tuple at all, a tuple of the wrong length, and tuples of the right length with a
  // field that is not a number or string where one is needed, or is out of range.
  // None of them is a well-formed entry of any kind above.
  const malformed: readonly unknown[] = [
    {},
    1,
    null,
    undefined,
    'x',
    true,
    [],
    [1],
    [Number.NaN, 0],
    ['1', '2'],
    [0, 0],
    [-1, 4],
    [1.5, 2],
    [2, 4, 'a'],
    [2, 4, -1],
    [2, 4, {}],
    [2, 4, 0, [1]],
    [2, 4, 0, null],
    // The right fields of a tuple of one kind, plus a field the layout does not have.
    [3, 15, 0, 'extra'],
    [5, 20, 0, 'extra'],
    [6, 20, 0, ['x'], 'extra'],
    [2, 4, { params: [], varArgs: false, varKeywords: false }, 'extra'],
    [2, 4, { params: 'value', varArgs: false, varKeywords: false }],
    [2, 4, { params: [['value', 7, 1]], varArgs: false, varKeywords: false }],
    [2, 4, { params: [null], varArgs: false, varKeywords: false }],
    [2, 4, { params: [], varArgs: 0, varKeywords: false }],
  ];

  const restore = (snapshot: Record<string, unknown>): void => {
    beginPythonSubtypeDispatchCapture(FILE);
    applyPythonSubtypeDispatchSideChannel({
      filePath: FILE,
      captureSideChannel: {
        kind: 'python-subtype-dispatch',
        simplePositionalCalls: [],
        positionalCapacities: [],
        ...snapshot,
      },
    } as unknown as ParsedFile);
  };
  const observe = () => {
    const scopes = {} as ScopeResolutionIndexes;
    registerPythonImplicitMethodResults(
      [{ filePath: FILE, localDefs: [method] } as unknown as ParsedFile],
      scopes,
    );
    return {
      simplePositionalCalls: pythonSubtypeCallPositionalCount(FILE, { startLine: 3, startCol: 15 }),
      memberPositionalCalls: pythonCallBindsToMember(FILE, nameSite(5), method),
      positionalCapacities: pythonSubtypePositionalCapacity(method),
      receiverReturnMethods: getInferredMethodResults(scopes)?.has(method.nodeId) === true,
      ordinaryClasses: pythonOrdinaryUnionClass(klass as SymbolDefinition),
      keywordCalls: pythonCallBindsToMember(FILE, nameSite(6), method),
      signatures: pythonCallBindsToMember(FILE, nameSite(5), method),
    };
  };

  it('restores a snapshot of well-formed entries of every kind', () => {
    restore(wellFormed);
    expect(observe()).toEqual({
      simplePositionalCalls: 1,
      memberPositionalCalls: 'compatible',
      positionalCapacities: 1,
      receiverReturnMethods: true,
      ordinaryClasses: true,
      keywordCalls: 'compatible',
      signatures: 'compatible',
    });
  });

  it.each(KINDS)('drops malformed %s entries and keeps the well-formed ones', (kind) => {
    restore(wellFormed);
    const expected = observe();
    const valid = wellFormed[kind] ?? [];
    for (const entries of [
      [...malformed, ...valid],
      [...valid, ...malformed],
    ]) {
      expect(() => restore({ ...wellFormed, [kind]: entries })).not.toThrow();
      expect(observe()).toEqual(expected);
    }
  });

  // The two kinds the snapshot type requires gate the whole snapshot; the others are optional.
  it.each(KINDS)(
    'does not throw when %s is not an array, and keeps what it can vouch for',
    (kind) => {
      restore({});
      const nothing = observe();
      const gated = kind === 'simplePositionalCalls' || kind === 'positionalCapacities';
      restore({ ...wellFormed, [kind]: [] });
      const withoutKind = observe();
      for (const value of [{}, 1, 'x', null, true]) {
        expect(() => restore({ ...wellFormed, [kind]: value })).not.toThrow();
        expect(observe()).toEqual(gated ? nothing : withoutKind);
      }
    },
  );

  it('restores nothing from a snapshot that is not an object', () => {
    for (const snapshot of [null, 1, 'x', []]) {
      beginPythonSubtypeDispatchCapture(FILE);
      expect(() =>
        applyPythonSubtypeDispatchSideChannel({
          filePath: FILE,
          captureSideChannel: snapshot,
        } as unknown as ParsedFile),
      ).not.toThrow();
    }
  });
});
