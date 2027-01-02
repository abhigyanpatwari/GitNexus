import { it } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

for (const ext of ['js', 'ts']) {
  it('keeps CommonJS class expressions on their assigned properties in .' + ext, async () => {
    await assertCachedCalls(
      {
        ['models.' + ext]: `class Public { static run() { return 0; } }
exports.Public = class Inner { static run() { return 1; } };
module.exports.Child = class Child { static run() { return 2; } };
exports['Third'] = (class Inner { static run() { return 3; } });
function local() { return Public.run(); }
void module.exports.Public;
const read = exports.Child;
exports.Owner = class Stateful { static ['self'] = this; ['context'] = this; static run() {} };`,
        ['replaced.' + ext]:
          'exports = {}; exports.Lost = class Lost { static run() {} }; module.exports.Kept = class Live { static run() {} };',
        ['reset.' + ext]:
          'module.exports.Lost = class Lost { static run() {} }; module.exports = {};',
        ['written.' + ext]: `exports.Lost = class Old { static run() {} };
exports.Lost = class New { static run() {} };`,
        ['escaped.' + ext]: `const alias = exports;
exports.Lost = class Lost { static run() {} };
alias.Lost = undefined;`,
        ['computed.' + ext]: `exports.Lost = class Lost { static run() {} };
exports[process.env.KEY] = undefined;`,
        ['local.' + ext]:
          'function shadow(exports) { exports.Lost = class Lost { static run() {} }; }',
        ['method.' + ext]: `exports.Lost = class Old { static run() {} };
class Reset { [(this.Lost = 0, 'key')]() {} }`,
        ['field.' + ext]: `exports.Lost = class Old { static run() {} };
class Reset { static [(this.Lost = 0, 'key')] = 1; }`,
        ['deleted.' + ext]: `exports.Lost = class Old { static run() {} };
delete (exports.Lost);`,
        ['aliased.' + ext]: `exports.Lost = class Old { static run() {} };
function reset() { saved.run = undefined; }
const saved = exports.Lost;
reset();`,
        ['forwarded.' + ext]: `exports.Lost = class Old { static run() {} };
const saved = exports.Lost || undefined;
saved.run = undefined;`,
        ['shadowed.' + ext]: `class exports { static Lost; }
exports.Lost = class Old { static run() {} };
module.exports.Other = 1;`,
        ['dynamic.' + ext]: 'exports.Lost = class Lost { static run() {} }; eval(source);',
        ['app.' + ext]:
          `const { Public: Pick, Child, Third, Owner, Inner: Hidden } = require('./models');
const { Lost: A, Kept } = require('./replaced');
const { Lost: B } = require('./reset');
const { Lost: C } = require('./written');
const { Lost: D } = require('./escaped');
const { Lost: E } = require('./computed');
const { Lost: F } = require('./local');
const { Lost: G } = require('./method');
const { Lost: H } = require('./field');
const { Lost: I } = require('./deleted');
const { Lost: J } = require('./aliased');
const { Lost: K } = require('./forwarded');
const { Lost: L } = require('./shadowed');
const { Lost: M } = require('./dynamic');
export function kept() { return Kept.run(); }
export function self() { return Owner.run(); }
export function first() { return Pick.run(); }
export function direct() { return Child.run(); }
export function grouped() { return Third.run(); }
export function invalid() { Hidden.run(); A.run(); B.run(); C.run(); D.run(); E.run(); F.run(); G.run(); H.run(); I.run(); J.run(); K.run(); L.run(); M.run(); }`,
      },
      [
        `File:aliased.${ext} -> Function:aliased.${ext}:reset`,
        `Function:app.${ext}:kept -> Method:replaced.${ext}:Live@0:83.run#0`,
        `Function:app.${ext}:self -> Method:models.${ext}:Stateful@7:16.run#0`,
        `Function:models.${ext}:local -> Method:models.${ext}:Public.run#0`,
        `Function:app.${ext}:first -> Method:models.${ext}:Inner@1:17.run#0`,
        `Function:app.${ext}:direct -> Method:models.${ext}:Child@2:23.run#0`,
        `Function:app.${ext}:grouped -> Method:models.${ext}:Inner@3:20.run#0`,
      ],
    );
  });
}

it('keeps unassigned local classes private while retaining real CommonJS stores', async () => {
  const declaration = 'class Child { static run() {} }\n';
  await assertCachedCalls(
    {
      'read.js': declaration + 'void exports.Child;',
      'sibling.js': declaration + 'exports.Other = class Child { static run() {} };',
      'unrelated.js': declaration + 'exports.other = function () {};',
      'same.js': declaration + 'exports.Child = Child;',
      'reset.js':
        declaration +
        'exports.Child = class Discarded { static run() {} }; module.exports = { Child };',
      'omitted.js': declaration + 'exports.Child = 1;',
      'cleared.js':
        declaration + 'exports.Child = class Temp { static run() {} }; module.exports = {};',
      'detached.js':
        declaration +
        'module.exports = {}; exports.Child = Child; module.exports.Other = class Kept { static run() {} };',
      'copied.js':
        declaration +
        'module.exports.Child = Child; exports = {}; exports.Child = 1; exports.Other = Child;',
      'late.js':
        declaration +
        'function change() { module.exports.Child = 0; } module.exports = {}; module.exports.Child = class Temp { static run() {} }; change();',
      'early.js':
        declaration +
        'module.exports.Child = class Temp { static run() {} }; change(); exports = {}; function change() { exports.Child = 0; }',
      'rewritten.js':
        declaration + 'Child = class Changed { static run() {} }; module.exports = { Child };',
      'use.js': `const { Child: A } = require('./read');
const { Child: B, Other } = require('./sibling');
const { Child: C } = require('./unrelated');
const { Child: D } = require('./same');
const { Child: E } = require('./reset');
const { Child: F } = require('./omitted');
const { Child: G } = require('./cleared');
const { Child: H, Other: Kept } = require('./detached');
const { Child: Copy, Other: I } = require('./copied');
const { Child: J } = require('./late');
const { Child: K } = require('./early');
const { Child: L } = require('./rewritten');
function privateNames() { A.run(); B.run(); C.run(); F.run(); G.run(); H.run(); I.run(); J.run(); K.run(); L.run(); }
function live() { Kept.run(); Copy.run(); }
function sibling() { Other.run(); }
function same() { D.run(); }
function restored() { E.run(); }`,
    },
    [
      'Function:use.js:sibling -> Method:sibling.js:Child@1:16.run#0',
      'File:early.js -> Function:early.js:change',
      'File:late.js -> Function:late.js:change',
      'Function:use.js:live -> Method:detached.js:Kept@1:67.run#0',
      'Function:use.js:live -> Method:copied.js:Child.run#0',
      'Function:use.js:same -> Method:same.js:Child.run#0',
      'Function:use.js:restored -> Method:reset.js:Child.run#0',
    ],
  );
});

it('preserves an exported object through a CommonJS entry point check', async () => {
  await assertCachedCalls(
    {
      'lib.js': `class Service { static run() {} }
function helper() {}
module.exports = { Service, helper };
if (require.main === module) helper();`,
      'entry.js': `const { Service, helper } = require('./lib.js');
function call() { helper(); Service.run() }`,
    },
    [
      'File:lib.js -> Function:lib.js:helper',
      'Function:entry.js:call -> Function:lib.js:helper',
      'Function:entry.js:call -> Method:lib.js:Service.run#0',
    ],
  );
});

it('distinguishes a shadowing parameter from writes and escapes of CommonJS exports', async () => {
  const publish = 'function run() {} module.exports = { go: run }; ';
  const read = ' module.exports.go();';
  await assertCachedCalls(
    {
      'shadow.js': publish + 'function change(exports) { exports.go = undefined }' + read,
      'nested.js':
        publish +
        'function change(module) { return () => { module.exports.go = undefined } }' +
        read,
      'changed.js': publish + 'module.exports.go = undefined;' + read,
      'parameter.js':
        publish +
        'function change(box = module) { var module; box.exports.go = undefined } change();' +
        read,
      'runtime.js': 'function run() {} module.exports = { count: 1, go: run };' + read,
      'escape.js': publish + 'consume(module.exports);' + read,
      'global.js': publish + 'function change(box) { module.exports.go = undefined }' + read,
    },
    [
      'File:shadow.js -> Function:shadow.js:run',
      'File:nested.js -> Function:nested.js:run',
      'File:parameter.js -> Function:parameter.js:change',
      'File:runtime.js -> Function:runtime.js:run',
    ],
  );
});
