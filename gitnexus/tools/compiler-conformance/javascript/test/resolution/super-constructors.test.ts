import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Script } from 'node:vm';
import { compilerReport } from '../../../typescript/compiler-report.mjs';
import { writeFixtureRepo } from '../../../support/fixtures.js';
import { it } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

it('keeps the base constructor separate from static methods and fields named constructor', async () => {
  await assertCachedCalls(
    {
      'app.js': String.raw`class Base { constructor() {} static constructor(){} }
class Child extends Base { constructor(){super(2)} static run(){super.constructor()} }
class Escaped { c\u006fnstructor(){} }
class Quote extends Escaped { 'constructor'(){super()} }
class Static { static constructor(){} }
class Derived extends Static { constructor(){super()} static run(){super.constructor()} }
class Field { static ['constructor'] = () => 2; }
class Getter extends Field { constructor(){super()} static run(){super.constructor()} }
class Dom { get ['constructor'](){return ()=>0} }
class Skip extends Dom {constructor(){super()} run(){super.constructor()} }`,
    },
    [
      'Method:app.js:Child.constructor#0 -> Method:app.js:Base.constructor#0@1:13',
      'Method:app.js:Child.run#0 -> Method:app.js:Base.constructor#0@1:30',
      'Method:app.js:Quote.constructor#0 -> Method:app.js:Escaped.constructor#0',
      'Method:app.js:Derived.run#0 -> Method:app.js:Static.constructor#0',
      'Method:app.js:Getter.run#0 -> Method:app.js:Field.constructor',
    ],
  );
});

it('inherits super() in JavaScript arrows even when checkJs rejects that placement', async (t) => {
  const source = `class Root { constructor() {} }
class Child extends Root { constructor() { const run = () => super(); run(); } }`;
  // Parse without executing the constructor.
  assert.doesNotThrow(() => new Script(source));
  const root = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-super-js-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFixtureRepo(root, {
    'entry.js': source,
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        allowJs: true,
        checkJs: true,
        target: 'ES2022',
        module: 'NodeNext',
        types: [],
        noEmit: true,
      },
    }),
  });
  compilerReport(root, ['entry.js:2:27 TS2377', 'entry.js:2:61 TS2337']);
  const arrow = 'Function:entry.js:Child.constructor.run@1:43';
  await assertCachedCalls({ 'entry.js': source }, [
    'Method:entry.js:Child.constructor#0 -> ' + arrow,
    arrow + ' -> Method:entry.js:Root.constructor#0',
  ]);
});
