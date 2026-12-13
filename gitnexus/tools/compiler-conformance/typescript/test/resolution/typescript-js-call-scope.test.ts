import {
  describe,
  expect,
  it,
  getRelationships,
  useFixture,
  type PipelineResult,
} from '../../../support/fixtures.js';

const config = JSON.stringify({ compilerOptions: { allowJs: true, lib: ['es2022', 'dom'] } });

function callTargets(result: PipelineResult, file: string, caller: string): string[][] {
  return getRelationships(result, 'CALLS')
    .filter((edge) => edge.sourceFilePath === file && edge.source === caller)
    .map((edge) => [edge.targetFilePath, edge.target])
    .sort();
}

describe('TypeScript calls in a JavaScript import closure', () => {
  const result = useFixture('js-ts-free-call-scope', {
    'tsconfig.json': config,
    'consumer.ts': `
      import { readFlag, ImportedClass } from './flags.js';
      export function tsCall() {
        const own = new ImportedClass();
        own.inspect();
        const ctrl = new AbortController();
        ctrl.abort();
        new AbortController().abort();
        const channel = new MessageChannel();
        const answer = confirm('ready');
        requestAnimationFrame(() => {});
        return [answer, channel, own, structuredClone(readFlag())];
      }
    `,
    'entry.js': `
      import { tsCall } from './consumer';
      function confirm(value) { return Boolean(value); }
      function requestAnimationFrame(callback) { return 2; }
      function structuredClone(value) { return value; }
      class AbortController { abort() {} }
      class MessageChannel {}
      export const locals = [confirm, requestAnimationFrame, structuredClone, AbortController, MessageChannel];
      export function jsEntry() { projectGlobalHook(); return tsCall(); }
    `,
    'flags.js':
      'export function readFlag() { return true; } export class ImportedClass { inspect() {} }',
    'runtime.js': 'function projectGlobalHook() {}',
  });

  it('keeps browser globals separate from functions, constructors and methods in the JS importer', () => {
    expect(callTargets(result(), 'consumer.ts', 'tsCall')).toEqual([
      ['flags.js', 'ImportedClass'],
      ['flags.js', 'inspect'],
      ['flags.js', 'readFlag'],
    ]);
    expect(callTargets(result(), 'entry.js', 'jsEntry')).toEqual([
      ['consumer.ts', 'tsCall'],
      ['runtime.js', 'projectGlobalHook'],
    ]);
  });
});

describe('JavaScript calls into a TypeScript module', () => {
  const result = useFixture('ts-js-free-call-scope', {
    'tsconfig.json': config,
    'entry.js': `
      import { fromTS } from './library';
      export function jsProbe() {
        const clock = new SharedClock();
        projectGlobalHook();
        ambiguousHook();
        return [clock.tick(), new MessageChannel(), requestIdleCallback(() => {}), fromTS()];
      }
    `,
    'library.ts': `
      function requestIdleCallback(callback: () => void) { return 0; }
      class MessageChannel {}
      function projectGlobalHook() { return 0; }
      class SharedClock { tick() { return 1; } }
      export const privateSymbols = [requestIdleCallback, MessageChannel, SharedClock];
      export function fromTS() { return projectGlobalHook(); }
    `,
    'runtime.js': 'function projectGlobalHook() {} class SharedClock { tick() { return 2; } }',
    'first.js': 'function ambiguousHook() {}',
    'second.js': 'function ambiguousHook() {}',
  });

  it('imports a named function without making other declarations in that file visible', () => {
    expect(callTargets(result(), 'entry.js', 'jsProbe')).toEqual([
      ['library.ts', 'fromTS'],
      ['runtime.js', 'SharedClock'],
      ['runtime.js', 'projectGlobalHook'],
      ['runtime.js', 'tick'],
    ]);
    expect(callTargets(result(), 'library.ts', 'fromTS')).toEqual([
      ['library.ts', 'projectGlobalHook'],
    ]);
  });
});
