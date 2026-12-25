import { test } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

for (const ext of ['ts', 'js']) {
  test('static reads retain the constructor declaration of their getter in ' + ext, async () => {
    const app = 'app.' + ext;
    const models = 'models.' + ext;
    const bound = ext === 'ts' ? '<Source extends Task>' : '';
    const source = `import { Task as Target, Source } from './models';
class Task { run(){return -1} }
class Local { static get current(){return new Target()} }
class Changed { static get current(){return new Target()} }
Object.defineProperty(Changed, 'current', {value:null});
export function direct${bound}(){return Source.current.run()}
export function saved${bound}(){const x=Source.current;return x.run()}
export function local(){return Local.current.run()}
export function shadow(Source){return Source.current.run()}
export function replaced(){const x=Changed.current;return x.run()}`;
    const model = `export class Task { run(){return 4} }
export class Source { static get current(){return new Task()} }`;
    const created = ' -> Class:' + models + ':Task';
    await assertCachedCalls({ [app]: source, [models]: model }, [
      'Method:' + models + ':Source.current#0' + created,
      'Method:' + app + ':Local.current#0' + created,
      'Method:' + app + ':Changed.current#0' + created,
      ...['direct', 'saved', 'local'].map(
        (name) => 'Function:' + app + ':' + name + ' -> Method:' + models + ':Task.run#0',
      ),
    ]);
  });
}

test('a computed field or a class reassignment can replace a getter', async () => {
  const source = `class Task { run(){return 1} }
class Other { run(){return 2} }
class Mutable { static get current(){return new Task()} }
class Computed { static get current(){return new Task()} static [globalThis.key] = null }
Mutable=Other;
export function changed(){return Mutable.current.run()}
export function dynamic(){return Computed.current.run()}`;
  await assertCachedCalls({ 'app.js': source }, [
    'Method:app.js:Mutable.current#0 -> Class:app.js:Task',
    'Method:app.js:Computed.current#0 -> Class:app.js:Task',
  ]);
});

test('static initialization can overwrite a getter through this or a local alias', async () => {
  const source = `class Task { run(){return 1} }
class Changed {
  static get current(){return new Task()}
  static {const self=this; Object.defineProperty(self, 'current', {value:null})}
}
class Same {
  static get current(){return new Task()}
  static {Object.assign({}, {current:null})}
}
class Direct {
  static get current(){return new Task()}
  static {Object.defineProperty(this, 'current', {value:null})}
}
export function read(){return Same.current.run()}
export function overwritten(){return Changed.current.run()}
export function direct(){return Direct.current.run()}`;
  await assertCachedCalls({ 'app.js': source }, [
    ...['Changed', 'Direct', 'Same'].map(
      (name) => 'Method:app.js:' + name + '.current#0 -> Class:app.js:Task',
    ),
    'Function:app.js:read -> Method:app.js:Task.run#0',
  ]);
});
