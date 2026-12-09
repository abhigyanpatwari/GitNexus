import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { summarizeUnresolvedReceivers } from '../../../../dist/core/ingestion/scope-resolution/unresolved-receivers.js';
import { getRelationships, useFixture } from '../support/fixtures.js';
describe('Python module accessor receivers', () => {
  const result = useFixture(
    'inline/module-accessors',
    {
      'pkg/__init__.py': '',
      'pkg/facade.py': 'def target(): return 1\n',
      'pkg/decoy.py': 'def target(): return 2\n',
      'pkg/values.py': 'facade = object()\n',
      'pkg/user.py': `def _pc():
    from pkg import facade
    return facade
def caller():
    _pc().target()
def caller_via_local():
    m = _pc()
    m.target()
def spaced_caller():
    _pc (
    ).target()
`,
      'pkg/control.py': 'from pkg import facade\ndef direct_caller():\n    facade.target()\n',
      'pkg/accessors.py': `def lazy():
    from . import facade as module
    return module
`,
      'pkg/imported.py': `from pkg.accessors import lazy as renamed
from pkg import decoy as facade
def imported_direct():
    renamed().target()
def imported_local():
    m = renamed()
    m.target()
`,
      'pkg/shadows.py': `from pkg.user import _pc
def parameter(_pc):
    _pc().target()
def before_assignment():
    m.target()
    m = _pc()
def reassigned():
    m = _pc()
    m = object()
    m.target()
def deleted():
    m = _pc()
    del m
    m.target()
def sibling():
    m.target()
def local_name():
    def _pc():
        from pkg import decoy
        return decoy
    _pc().target()
def later_local():
    _pc().target()
    _pc = object()
def two_assignments():
    m = _pc()
    m.target()
    m = object()
    m.target()
def only_sibling_accessor():
    def unrelated():
        def missing():
            from pkg import facade
            return facade
    missing().target()
`,
      'pkg/rejected.py': `def rebound():
    from pkg import facade
    facade = object()
    return facade
def ordinary_export():
    from pkg.values import facade
    return facade
def parameterized(facade):
    from pkg import facade
    return facade
def asynchronous():
    async def lazy():
        from pkg import facade
        return facade
    lazy().target()
def rejected_callers():
    rebound().target()
    ordinary_export().target()
    parameterized().target()
    m = rebound()
    m.target()
def builtin_member_collision():
    m = list()
    m.target()
def positive_external():
    m = list()
    m.count(0)
`,
      'pkg/unsupported.py': `def mixed():
    from pkg import facade
    if flag:
        return facade
    return None
def unsupported_direct():
    mixed().target()
def unsupported_local():
    m = mixed()
    m.target()
def property_only():
    m = mixed()
    value = m.target
    m.target = value
`,
      'pkg/conditional.py': `def first():
    from pkg import facade
    return facade
def second():
    from pkg import decoy
    return decoy
def conditional_modules(flag):
    if flag:
        m = first()
    else:
        m = second()
    m.target()
def conditional_builtin(flag):
    if flag:
        m = first()
    else:
        m = list()
    m.target()
def suppressed_assignment():
    from contextlib import suppress
    m = first()
    with suppress(Exception):
        raise RuntimeError()
        m = second()
    m.target()
def sequential():
    m = first()
    m = second()
    m.target()
`,
      'pkg/classes.py': `class Service:
    def work(self): return 1
def factory() -> Service:
    return Service()
def existing():
    Service().work()
    factory().work()
    item = factory()
    item.work()
`,
    },
    { skipGraphPhases: true },
    120_000,
  );

  const calls = () => getRelationships(result(), 'CALLS');
  const targetCalls = () => calls().filter((edge) => edge.target === 'target');

  it('resolves direct, assigned, imported and aliased module accessors by lexical identity', () => {
    const supported = new Set([
      'Function:pkg/conditional.py:sequential',
      'Function:pkg/control.py:direct_caller',
      'Function:pkg/imported.py:imported_direct',
      'Function:pkg/imported.py:imported_local',
      'Function:pkg/shadows.py:local_name',
      'Function:pkg/shadows.py:two_assignments',
      'Function:pkg/user.py:caller',
      'Function:pkg/user.py:caller_via_local',
      'Function:pkg/user.py:spaced_caller',
    ]);
    assert.deepEqual(
      targetCalls().filter((edge) => !supported.has(edge.rel.sourceId)),
      [],
    );
    const accessorUsers = new Set([
      'Function:pkg/user.py:caller',
      'Function:pkg/user.py:caller_via_local',
      'Function:pkg/user.py:spaced_caller',
    ]);
    const unexpected = calls().filter(
      (edge) =>
        edge.sourceFilePath === 'pkg/user.py' &&
        edge.target === '_pc' &&
        !accessorUsers.has(edge.rel.sourceId),
    );
    assert.deepEqual(unexpected, []);
  });

  it('records each unsupported direct and assigned call once, excluding property accesses', () => {
    const outcomes = result().resolutionOutcomes.filter(
      (outcome) => outcome.filePath === 'pkg/unsupported.py',
    );
    assert.partialDeepStrictEqual(summarizeUnresolvedReceivers(outcomes), {
      counts: { target: 2 },
      totalSites: 2,
    });
  });

  it('declines conditional assignment proofs without treating a last-branch built-in as external', () => {
    assert.ok(
      targetCalls().every(
        (edge) =>
          edge.sourceFilePath !== 'pkg/conditional.py' ||
          edge.rel.sourceId === 'Function:pkg/conditional.py:sequential',
      ),
    );
    const outcomes = result().resolutionOutcomes.filter(
      (outcome) => outcome.filePath === 'pkg/conditional.py',
    );
    assert.deepEqual(
      outcomes.map((outcome) => {
        if (outcome.kind === 'suppressed') return [outcome.range.startLine, outcome.receiverOrigin];
        if (outcome.kind === 'resolved')
          return [outcome.range.startLine, outcome.kind, outcome.name];
        return [outcome.kind, outcome.name];
      }),
      [
        [12, 'unknown'],
        [18, 'unknown'],
        [25, 'unknown'],
        [9, 'resolved', 'first'],
        [11, 'resolved', 'second'],
        [15, 'resolved', 'first'],
        [21, 'resolved', 'first'],
        [24, 'resolved', 'second'],
        [27, 'resolved', 'first'],
        [28, 'resolved', 'second'],
      ],
    );
    assert.deepEqual(summarizeUnresolvedReceivers(outcomes), {
      counts: { target: 3 },
      totalSites: 3,
    });
  });

  it('preserves constructor and class-returning factory dispatch without dropped calls', () => {
    const publications = calls().filter(
      (edge) =>
        edge.rel.sourceId === 'Function:pkg/classes.py:existing' && edge.targetLabel === 'Method',
    );
    assert.equal(publications.length, 3);
    assert.equal(
      summarizeUnresolvedReceivers(
        result().resolutionOutcomes.filter((outcome) => outcome.filePath === 'pkg/classes.py'),
      ),
      undefined,
    );
  });

  it('keeps namespace failures and library member collisions uncertain, with external calls separate', () => {
    const accessorFiles = new Set(['pkg/user.py', 'pkg/imported.py']);
    const summary = summarizeUnresolvedReceivers(
      result().resolutionOutcomes.filter((outcome) => outcome.filePath === 'pkg/rejected.py'),
    );
    assert.partialDeepStrictEqual(summary, {
      // The workspace declares target(), so list().target() must keep hedging.
      // count() has no program declaration and supplies genuine library evidence.
      counts: { target: 6 },
      totalSites: 6,
      externalCounts: { count: 1 },
      externalSites: 1,
    });
    assert.equal(
      summarizeUnresolvedReceivers(
        result().resolutionOutcomes.filter((outcome) => accessorFiles.has(outcome.filePath)),
      ),
      undefined,
    );
  });
});
