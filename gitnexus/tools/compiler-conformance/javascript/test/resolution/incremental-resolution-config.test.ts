import { it } from '../../../support/fixtures.js';
import { checkConfigChanges, type ConfigCase } from '../../../support/incremental.js';

const cases: ConfigCase[] = [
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
