import {
  describe,
  it,
  expect,
  beforeAll,
  CROSS_FILE_FIXTURES,
  getRelationships,
  getNodesByLabel,
  runPipelineFromRepo,
  type PipelineResult,
} from '../../../support/fixtures.js';
import path from 'node:path';
import { assertCachedCalls } from '../../../support/cached-calls.js';

it('limits assigned return types to their lexical owner and reaching write', async () => {
  await assertCachedCalls(
    {
      'models.js': `export class User { save() {} }
/** @returns {User} */
export function getUser() { return new User(); }
`,
      'entry.js': `import { getUser } from './models.js';
class User { save() {} }
export function run() { let u; u = getUser(); u.save(); }
export function before() { let u; u.save(); u = getUser(); }
export function after(value) { let u; u = getUser(); u = value; u.save(); }
export function between(value) { let u; u = getUser(); u.save(); u = value; }
export function shadow(getUser) { let u; u = getUser(); u.save(); }
export function hidden(value) { let u; u = getUser(); { let u = value; u.save(); } }
export function conditional(ok) { let u; if (ok) u = getUser(); u.save(); }
export function sibling(ok) { let u; if (ok) { u = getUser(); } else { u.save(); } }
export function temporal() { let u; u = getUser(); u.save(); let getUser; }
export function rewritten(value) { let u; u = getUser(); if (value) u = value; u.save(); }
export function local() { /** @type {User} */ let u; u = getUser(); u.save(); }
export function loop(value) { let u; u = getUser(); while (value) { u.save(); u = value; } }
export function replaced(ok) { let u; u = getUser(); if (ok) u = new User(); u.save(); }
export function nestedWrite(value) { let u; u = getUser(); u = (u = value, u.save()); }
export function escaped(value) { let u; u = getUser(); \\u0075 = value; u.save(); }
export function deferred(value, run) { let u; u = getUser(); run(() => { u = value; }); u.save(); }
`,
    },
    [
      'Function:models.js:getUser -> Class:models.js:User',
      'Function:entry.js:run -> Method:models.js:User.save#0',
      'Function:entry.js:between -> Method:models.js:User.save#0',
      'Function:entry.js:local -> Method:entry.js:User.save#0',
      'Function:entry.js:replaced -> Class:entry.js:User',
      ...[
        'run',
        'before',
        'after',
        'between',
        'hidden',
        'conditional',
        'sibling',
        'rewritten',
        'local',
        'loop',
        'replaced',
        'nestedWrite',
        'escaped',
        'deferred',
      ].map((name) => `Function:entry.js:${name} -> Function:models.js:getUser`),
    ],
  );
});

describe('Phase 9 — Cross-File Call-Result Binding: JavaScript', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(CROSS_FILE_FIXTURES, 'js-cross-file'), () => {});
  }, 60000);

  it('detects User class with save and getName methods', () => {
    expect(getNodesByLabel(result, 'Class')).toContain('User');
    expect(getNodesByLabel(result, 'Method')).toContain('save');
    expect(getNodesByLabel(result, 'Method')).toContain('getName');
  });

  it('detects getUser factory and run function', () => {
    expect(getNodesByLabel(result, 'Function')).toContain('getUser');
    expect(getNodesByLabel(result, 'Function')).toContain('run');
  });

  it('resolves u.save() in run() to User#save via cross-file return type', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) => c.target === 'save' && c.source === 'run' && c.targetFilePath.includes('models'),
    );
    expect(saveCall).toBeDefined();
  });
});

describe('Consumer-Before-Provider: JavaScript', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(
      path.join(CROSS_FILE_FIXTURES, 'js-consumer-before-provider'),
      () => {},
    );
  }, 60000);

  it('detects User class and save method', () => {
    expect(getNodesByLabel(result, 'Class')).toContain('User');
    expect(getNodesByLabel(result, 'Method')).toContain('save');
  });

  it('resolves u.save() in main() to User#save', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) => c.target === 'save' && c.source === 'main' && c.targetFilePath.includes('b-provider'),
    );
    expect(saveCall).toBeDefined();
  });
});
