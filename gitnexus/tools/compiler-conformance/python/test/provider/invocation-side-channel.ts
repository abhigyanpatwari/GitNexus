import assert from 'node:assert/strict';
import test from 'node:test';
import { pythonProvider } from '../../../../../dist/core/ingestion/languages/python.js';
import { invocationFacts } from '../../../../../dist/core/ingestion/languages/python/invocation.js';
import { applyPythonCaptureSideChannel } from '../../../../../dist/core/ingestion/languages/python/module-accessors.js';

const source = `class C:
    def empty():
        return 1


def run():
    return C().empty()
`;

test('capture records invocation facts, and a worker or cache restore returns the same facts', () => {
  const file = 'facts.py';
  pythonProvider.emitScopeCaptures?.(source, file);
  const collected = pythonProvider.collectCaptureSideChannel?.(file) as {
    kind: string;
    invocation: { calls: Record<string, unknown>; declarations: Record<string, unknown> };
  };
  assert.equal(collected.kind, 'python-capture');
  assert.equal(Object.keys(collected.invocation.declarations).length, 2);
  assert.equal(Object.keys(collected.invocation.calls).length, 2);
  assert.ok(
    Object.values(collected.invocation.calls).some(
      (call) => (call as { constructedOwner?: string }).constructedOwner === 'C',
    ),
  );
  assert.deepEqual(invocationFacts(file), collected.invocation);

  // The worker serializes the side channel; the parent restores it after clearing its own state.
  const restored = structuredClone(collected);
  applyPythonCaptureSideChannel({ filePath: 'other.py', captureSideChannel: restored } as never);
  assert.deepEqual(invocationFacts('other.py'), collected.invocation);
  applyPythonCaptureSideChannel({ filePath: 'other.py' } as never);
  assert.equal(invocationFacts('other.py'), undefined);
});
