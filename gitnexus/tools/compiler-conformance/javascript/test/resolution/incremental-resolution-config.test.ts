import { it } from '../../../support/fixtures.js';
import { checkConfigChanges, type ConfigCase } from '../../../support/incremental.js';

const ambientCaller = {
  'impl.js': 'class User { run() {} hidden() {} }\nmodule.exports = { User };',
  'app.js': `const { User } = require('./impl');
/** @returns {Promise<api.User>} */
async function read() { return new User(); }
async function visible() { const x = await read(); x.run(); }
async function hidden() { const x = await read(); x.hidden(); }`,
};

const ambientTargets = {
  caller: 'Function:app.js:hidden',
  before: ['Function:app.js:read', 'Method:impl.js:User.hidden#0'],
  after: ['Function:app.js:read'],
};

const companionFiles = {
  ...ambientCaller,
  'tsconfig.json': '{"compilerOptions":{"allowJs":true,"checkJs":true},"include":["*.js","*.ts"]}',
  'global.d.ts': 'declare namespace api { type User = { run(): void } }',
  'global.ts': 'export class Placeholder {}',
};

const cases: ConfigCase[] = [
  {
    name: 'a global type alias constrains an unchanged JavaScript caller',
    files: {
      'tsconfig.json':
        '{"compilerOptions":{"allowJs":true,"checkJs":true},"include":["*.js","*.d.ts"]}',
      'types/tsconfig.json': '{"include":["*.d.ts"]}',
      'types/global.d.ts': 'declare namespace api { type User = { run(): void } }',
      'global.d.ts': 'export declare namespace api { type User = { run(): void } }',
      ...ambientCaller,
    },
    edit: { 'global.d.ts': 'declare namespace api { type User = { run(): void } }' },
    ...ambientTargets,
  },
  {
    name: 'an including project constrains a JavaScript caller outside its own directory',
    files: {
      ...ambientCaller,
      'tsconfig.json': '{"files":["other.ts"]}',
      'other.ts': 'export {};',
      'types/global.d.ts': 'declare namespace api { type User = { run(): void } }',
      'types/tsconfig.json':
        '{"compilerOptions":{"allowJs":true,"checkJs":true},"include":["*.d.ts"]}',
    },
    edit: {
      'types/tsconfig.json':
        '{"compilerOptions":{"allowJs":true,"checkJs":true},"include":["*.d.ts","../*.js"]}',
    },
    ...ambientTargets,
  },
  {
    name: 'explicit files restore a declaration beside an unchanged implementation',
    files: companionFiles,
    edit: {
      'tsconfig.json':
        '{"compilerOptions":{"allowJs":true,"checkJs":true},"include":["*.js","*.ts"],"files":["global.d.ts"]}',
    },
    ...ambientTargets,
  },
  {
    name: 'removing an implementation exposes the declaration kept by an unused alias',
    files: {
      ...companionFiles,
      'tsconfig.json':
        '{"compilerOptions":{"allowJs":true,"checkJs":true,"paths":{"unused":["./global.d.ts"]}}}',
    },
    edit: { 'global.ts': null },
    ...ambientTargets,
  },
  {
    name: 'an implementation stops shadowing a declaration retained by another project',
    files: {
      ...companionFiles,
      'types/tsconfig.json': '{"files":["../global.d.ts"]}',
    },
    edit: { 'global.ts': null },
    ...ambientTargets,
  },
  {
    name: 'an ignored nested CommonJS main retargets an unchanged package subpath',
    files: {
      '.gitignore': '.gitnexus/\npackages/lib/kit/package.json\n',
      'package.json': '{"workspaces":["packages/*"]}',
      'packages/lib/package.json': '{"name":"palette","type":"commonjs"}',
      'packages/lib/kit/package.json': '{"main":"./first.js"}',
      'packages/lib/kit/first.js': 'exports.draw = function draw() {};',
      'packages/lib/kit/index.js': 'exports.draw = function draw() {};',
      'app.cjs': 'const {draw} = require("palette/kit"); function render(){draw()}',
    },
    edit: { 'packages/lib/kit/package.json': '{"main":"./index.js"}' },
    sameHead: true,
    importsFrom: 'app.cjs',
    caller: 'Function:app.cjs:render',
    before: ['Function:packages/lib/kit/first.js:draw'],
    after: ['Function:packages/lib/kit/index.js:draw'],
  },
  {
    name: 'an ignored package switches from CommonJS to ESM at unchanged HEAD',
    files: {
      '.gitignore': '.gitnexus/\nlib/package.json\n',
      'lib/package.json': '{"type":"commonjs"}\n',
      'lib/work.js': 'function work() { return 1; }\nmodule.exports = { work };\n',
      'app.js': 'const { work } = require("./lib/work.js");\nfunction main() { return work(); }\n',
    },
    edit: { 'lib/package.json': '{"type":"module"}\n' },
    sameHead: true,
    caller: 'Function:app.js:main',
    before: ['Function:lib/work.js:work'],
    after: [],
  },
];

it.each(cases)('$name matches a cold rebuild', checkConfigChanges, 180_000);
