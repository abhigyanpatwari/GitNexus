import assert from 'node:assert/strict';
import { callsFrom } from '../../../../test/helpers/callable-value-flow.js';
import { describeInlineProjects, type PipelineResult } from '../support/fixtures.js';

function checkCallback(caller: string) {
  return (result: PipelineResult) => {
    assert.partialDeepStrictEqual(callsFrom(result, caller), [
      { target: 'target', reason: 'callable-value-flow' },
    ]);
  };
}

describeInlineProjects('callable value flow', [
  {
    name: 'resolves assign → copy → argument → invoke for python',
    id: 'inline/callable-copy',
    files: {
      'main.py': `
def target():
    pass
def invoke(callback):
    callback()
first = target
second = first
invoke(second)
`,
    },
    verify: checkCallback('invoke'),
  },
  {
    name: 'keeps function-scoped callable assignments visible outside nested Python blocks',
    id: 'inline/callable-nested-block',
    files: {
      'main.py': `
def target():
    pass

def entry(enabled):
    if enabled:
        callback = target
    callback()
`,
    },
    verify: checkCallback('entry'),
  },
  {
    name: 'verifies complete Python call spans in original source coordinates',
    id: 'inline/callable-source-spans',
    files: {
      'main.py': `class Service:
    def ping(self):
        pass

def caller(service: Service):
    service.ping()
`,
    },
    verify({ relationshipIntegrity }) {
      assert.ok(relationshipIntegrity && relationshipIntegrity.checkedSites > 0);
      assert.equal(relationshipIntegrity.unverifiedEdges, 0);
    },
  },
]);
