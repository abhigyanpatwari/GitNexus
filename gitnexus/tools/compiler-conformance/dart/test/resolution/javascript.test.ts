import { summarizeUnresolvedReceivers } from '../../../../../dist/core/ingestion/scope-resolution/unresolved-receivers.js';
import { it, expect, getRelationships, useFixture } from '../../../support/fixtures.js';
const run = useFixture('dart-masked-field', {
  'owned.dart': `class DartWorker { void go() {} }
class DartBundle { DartWorker worker = DartWorker(); }
class DartOwner {
  DartBundle task = DartBundle();
  void loop(xs) {
    for (final task in xs) { task.worker.go(); }
  }
}
`,
});
it('records a Dart chain on a masked field base as owned but unbound', () => {
  const result = run();
  expect(getRelationships(result, 'CALLS').filter((e) => e.source === 'loop')).toEqual([]);
  expect(
    result.resolutionOutcomes?.some(
      (o) =>
        o.kind === 'suppressed' &&
        o.reason === 'receiver-owned-but-unbound' &&
        o.filePath === 'owned.dart' &&
        o.name === 'go',
    ),
  ).toBe(true);
  const owned =
    result.resolutionOutcomes?.filter((outcome) => outcome.filePath === 'owned.dart') ?? [];
  expect(summarizeUnresolvedReceivers(owned)?.counts.go).toBe(1);
});
