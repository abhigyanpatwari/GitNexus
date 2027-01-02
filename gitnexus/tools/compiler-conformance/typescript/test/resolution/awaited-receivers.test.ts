import { assertCachedCalls } from '../../../support/cached-calls.js';
import { it } from '../../../support/fixtures.js';

for (const extension of ['ts', 'js']) {
  const file = 'app.' + extension;
  const typed = extension === 'ts';
  const result = typed ? ': Promise<Service>' : '';
  const doc = typed ? '' : '/** @returns {Promise<Service>} */';
  const param = typed ? ': Api' : '';
  const paramDoc = typed ? '' : '/** @param {Api} api */';
  const fn = 'Function:' + file + ':';
  const method = 'Method:' + file + ':';

  it(
    'requires both an invocation and an await to reach the returned service in ' + file,
    async () => {
      await assertCachedCalls(
        {
          [file]: `export {};
class Service { run() {} }
class Other { run() {} }
${doc}
async function load()${result} { return new Service(); }
class Api {
  ${doc}
  async request()${result} { return new Service(); }
}
${paramDoc}
export async function valid(api${param}) {
  const task = load();
  (await task).run();
  const value = await api.request();
  value.run();
}
${paramDoc}
export async function invalid(api${param}) {
  load().run();
  api.request().run();
  (await load).run();
  (await (load)).run();
  (await api.request).run();
  const ref = await load;
  ref.run();
}
export async function escaped() {
  (await lo\\u0061d()).run();
  (await lo\\u0061d).run();
  const callback = await l\\u{6F}ad;
  callback.run();
}
export function pending() {
  const task = load();
  task.run();
}`,
        },
        [
          fn + 'load -> Class:' + file + ':Service',
          method + 'Api.request#0 -> Class:' + file + ':Service',
          fn + 'valid -> ' + fn + 'load',
          fn + 'valid -> ' + method + 'Service.run#0',
          fn + 'valid -> ' + method + 'Api.request#0',
          fn + 'valid -> ' + method + 'Service.run#0',
          fn + 'invalid -> ' + fn + 'load',
          fn + 'invalid -> ' + method + 'Api.request#0',
          fn + 'escaped -> ' + fn + 'load',
          fn + 'escaped -> ' + method + 'Service.run#0',
          fn + 'pending -> ' + fn + 'load',
        ],
      );
    },
  );
}

it('requires an invocation to deliver an awaited function result in Vue scripts', async () => {
  await assertCachedCalls(
    {
      'App.vue': `<script setup lang="ts">
class Service { run() {} }
async function load(): Promise<Service> { return new Service(); }
async function bare() { const ref = await load; ref.run(); }
async function called() { const ref = await load(); ref.run(); }
</script>`,
    },
    [
      'Function:App.vue:load -> Class:App.vue:Service',
      'Function:App.vue:called -> Function:App.vue:load',
      'Function:App.vue:called -> Method:App.vue:Service.run',
    ],
  );
});

it('selects the delivered value once and rejects unproved thenable results', async () => {
  await assertCachedCalls(
    {
      'box.ts': `export class Left { run() {} }
export class Fixed<T> { then(resolve: (item: Left) => void) {} run() {} }
export class Pair<T> { then(resolve: (item: T) => void) {} run() {} }`,
      'app.ts': `import type { Pair, Fixed } from './box.js';
class Left { run() {} }
class Right { run() {} }
class Static { static then(resolve: (item: Left) => void) {} run() {} }
class Unknown { then(resolve: (item: any) => void) {} run() {} }
export async function use(pair: Pair<Left>, fixed: Fixed<Right>, stat: Static) {
  (await pair).run();
  pair.run();
  const v = await fixed;
  v.run();
  (await stat).run();
}
export async function reject(pair: Pair<Left | Right>, p: Unknown) {
  (await pair).run();
  const unknown = await p;
  unknown.run();
  (await p).run();
}`,
    },
    [
      'Function:app.ts:use -> Method:app.ts:Left.run#0',
      'Function:app.ts:use -> Method:box.ts:Pair.run#0',
      'Function:app.ts:use -> Method:box.ts:Left.run#0',
      'Function:app.ts:use -> Method:app.ts:Static.run#0',
    ],
  );
});

it('stops at a shadowed inner wrapper and preserves a same-named outer decoy', async () => {
  await assertCachedCalls(
    {
      'nested.ts': `class PromiseLike<T> { run() {} }
class Decoy { run() {} }
export async function use(p: Promise<PromiseLike<Decoy>>, xs: Promise<PromiseLike<Decoy>>[]) {
  (await p).run();
  const value = await p;
  value.run();
  for await (const x of xs) x.run();
  p.run();
}`,
    },
    Array(3).fill('Function:nested.ts:use -> Method:nested.ts:PromiseLike.run#0'),
  );
});

it('keeps a thenable distinct from an ambiguous fulfillment value', async () => {
  await assertCachedCalls(
    {
      'custom.ts': `class Left { run() {} }
class Right { run() {} }
class Promise<T> { then(resolve: (value: T) => void) {} run() {} }
export async function use(p: Promise<Left | Right>) {
  p.run();
  (await p).run();
  const value = await p;
  value.run();
}`,
    },
    ['Function:custom.ts:use -> Method:custom.ts:Promise.run#0'],
  );
});

it.each(['Promise', 'PromiseLike'])(
  'resolves %s method returns in the declaring class across files',
  async (wrapper) => {
    await assertCachedCalls(
      {
        'types.ts': `class Payload { run() {} }
class ${wrapper}<T> { run() {} }
export class Base { load(): ${wrapper}<Payload> { return new ${wrapper}(); } }
export class Child extends Base {}
export class Other { load(): ${wrapper}<Payload> { return new ${wrapper}(); } }`,
        'app.ts': `import type { Child, Other } from './types.js';
class Payload { run() {} }
class ${wrapper}<T> { run() {} }
export async function read(child: Child, other: Other) {
  (await child.load()).run();
  const saved = await other.load();
  saved.run();
  other.load().run();
}`,
      },
      [
        'Method:types.ts:Base.load#0 -> Class:types.ts:' + wrapper,
        'Method:types.ts:Other.load#0 -> Class:types.ts:' + wrapper,
        'Function:app.ts:read -> Method:types.ts:Base.load#0',
        'Function:app.ts:read -> Method:types.ts:Other.load#0',
        'Function:app.ts:read -> Method:types.ts:Other.load#0',
        ...Array<string>(3).fill('Function:app.ts:read -> Method:types.ts:' + wrapper + '.run#0'),
      ],
    );
  },
);

it('assimilates a promised thenable at its producer or generic argument scope', async () => {
  await assertCachedCalls(
    {
      'box.ts': `class Payload { run() {} }
export class Fixed { then(done: (item: Payload) => void) {} run() {} }
export class Box<T> { then(done: (item: T) => void) {} run() {} }
export class Unknown { then(done: (item: any) => void) {} run() {} }
export class Api { get(): Promise<Fixed> { throw 0; } }`,
      'app.ts': `import type { Api, Box, Fixed, Unknown } from './box.js';
class Payload { run() {} }
function load(): Promise<Fixed> { throw 0; }
export async function direct(value: Promise<Fixed>) { (await value).run(); }
export async function stored(value: Promise<Box<Payload>>) {
  const result = await value;
  result.run();
}
export async function called() { (await load()).run(); }
export async function saved() { const copy = await load(); copy.run(); }
export async function method(api: Api) { (await api.get()).run(); }
export async function iter(items: Promise<Box<Payload>>[]) {
  for await (const item of items) item.run();
}
export async function fixed(items: Promise<Fixed>[]) {
  for await (const item of items) item.run();
}
export async function blocked(value: Promise<Unknown>) {
  (await value).run();
  const x = await value;
  x.run();
}
export function unwrapped(value: Box<Payload>) { value.run(); }`,
    },
    [
      'Function:app.ts:direct -> Method:box.ts:Payload.run#0',
      'Function:app.ts:stored -> Method:app.ts:Payload.run#0',
      'Function:app.ts:called -> Function:app.ts:load',
      'Function:app.ts:called -> Method:box.ts:Payload.run#0',
      'Function:app.ts:saved -> Function:app.ts:load',
      'Function:app.ts:saved -> Method:box.ts:Payload.run#0',
      'Function:app.ts:method -> Method:box.ts:Api.get#0',
      'Function:app.ts:method -> Method:box.ts:Payload.run#0',
      'Function:app.ts:iter -> Method:app.ts:Payload.run#0',
      'Function:app.ts:fixed -> Method:box.ts:Payload.run#0',
      'Function:app.ts:unwrapped -> Method:box.ts:Box.run#0',
    ],
  );
});

it('follows immutable aliases from their initializer and excludes hidden thenables', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Payload { run() {} }
class Fixed { then(done: (item: Payload) => void) {} run() {} }
class Unknown { then(done: (item: any) => void) {} run() {} }
function load(): Promise<Fixed> { throw 0; }
export async function twice(value: Promise<Fixed>) { const x = await value; const y = x; y.run(); }
export async function deep(value: Promise<Fixed>) { const x = await value; const y = x; const z = y; z.run(); }
export async function called() { const x = await load(); const y = x; y.run(); }
export async function shadowed(value: Promise<Fixed>, other: Fixed) {
  const x = await value;
  const y = x;
  { const x = other; y.run(); x.run(); }
}
export async function decoy(value: Promise<Fixed>, other: Fixed) {
  const x = await value;
  { const x = other; const y = x; y.run(); }
}
export async function generic<Fixed extends { run(): void }>(value: Promise<Fixed>) {
  const x = await value;
  const y = x;
  x.run();
  y.run();
}
export async function unknown(value: Promise<Unknown>) { const x = await value; const y = x; y.run(); }`,
    },
    [
      'Function:app.ts:twice -> Method:app.ts:Payload.run#0',
      'Function:app.ts:deep -> Method:app.ts:Payload.run#0',
      'Function:app.ts:called -> Function:app.ts:load',
      'Function:app.ts:called -> Method:app.ts:Payload.run#0',
      'Function:app.ts:shadowed -> Method:app.ts:Payload.run#0',
      'Function:app.ts:shadowed -> Method:app.ts:Fixed.run#0',
      'Function:app.ts:decoy -> Method:app.ts:Fixed.run#0',
    ],
  );
});

it('keeps either order of a nullable promise on its own receiver until await', async () => {
  await assertCachedCalls(
    {
      'app.ts': `export class Service { read() {} catch() {} finally() {} }
export function pending(a: null | Promise<Service>, b: Promise<Service> | null) {
  a?.catch(); b?.catch();
}
export function optional(a: undefined | Promise<Service>, b: Promise<Service> | undefined) {
  a?.finally(); b?.finally();
}
export async function direct(task: null | Promise<Service>) { if (task) (await task).read(); }
export async function saved(task: Promise<Service> | null) { const v = await task; v?.read(); }
export function ordinary(task: null | Service) { task?.catch(); }`,
      'shadow.ts': `import { Service } from './app.js';
class Promise<T> { read() {} }
class PromiseLike<T> { read() {} }
export function first(task: null | Promise<Service>) { task?.read(); }
export function last(task: Promise<Service> | null) { task?.read(); }
export function like(task: undefined | PromiseLike<Service>) { task?.read(); }
export async function same(task: Promise<Service> | undefined) { if (task) (await task).read(); }`,
    },
    [
      'Function:app.ts:direct -> Method:app.ts:Service.read#0',
      'Function:app.ts:saved -> Method:app.ts:Service.read#0',
      'Function:app.ts:ordinary -> Method:app.ts:Service.catch#0',
      'Function:shadow.ts:first -> Method:shadow.ts:Promise.read#0',
      'Function:shadow.ts:last -> Method:shadow.ts:Promise.read#0',
      'Function:shadow.ts:like -> Method:shadow.ts:PromiseLike.read#0',
      'Function:shadow.ts:same -> Method:shadow.ts:Promise.read#0',
    ],
  );
});

it('routes Vue awaits to the delivered class and keeps direct calls on the wrapper', async () => {
  await assertCachedCalls(
    {
      'App.vue': `<script setup lang="ts">
class Left { run() {} }
class Right { run() {} }
class Pair<T> { then(resolve: (item: T) => void) {} run() {} }
class Opaque { then(resolve: (item: any) => void) {} run() {} }
class Source { get(): Pair<Left> { throw 1 } }
async function direct(pair: Pair<Left>) { (await pair).run() }
function plain(pair: Pair<Left>) { pair.run() }
async function saved(pair: Pair<Right>) { const v = await pair; v.run() }
async function invoked(source: Source) { (await source.get()).run() }
async function reject(pair: Pair<Left | Right>, opaque: Opaque) {
  (await pair).run();
  (await opaque).run();
}
</script>`,
    },
    [
      'Function:App.vue:direct -> Method:App.vue:Left.run',
      'Function:App.vue:plain -> Method:App.vue:Pair.run',
      'Function:App.vue:saved -> Method:App.vue:Right.run',
      'Function:App.vue:invoked -> Method:App.vue:Source.get',
      'Function:App.vue:invoked -> Method:App.vue:Left.run',
    ],
  );
});

it('keeps the declaration scope of imported thenables in Vue', async () => {
  await assertCachedCalls(
    {
      'box.ts': `export class Left { run() {} }
export class Fixed<T> { then(resolve: (item: Left) => void) {} run() {} }
export class Pair<T> { then(resolve: (item: T) => void) {} run() {} }`,
      'App.vue': `<script setup lang="ts">
import type { Fixed, Pair } from './box.js';
class Left { run() {} }
class Right { run() {} }
async function direct(pair: Pair<Left>) { (await pair).run() }
async function saved(fixed: Fixed<Right>) { const v = await fixed; v.run() }
function plain(pair: Pair<Left>) { pair.run() }
</script>`,
    },
    [
      'Function:App.vue:direct -> Method:App.vue:Left.run',
      'Function:App.vue:plain -> Method:box.ts:Pair.run#0',
      'Function:App.vue:saved -> Method:box.ts:Left.run#0',
    ],
  );
});
