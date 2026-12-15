import { describe, it, expect, runPipelineFromRepo } from '../../../support/fixtures.js';
import { runBarrelFixture } from '../../../../../test/helpers/barrel-resolution.js';

const run = runBarrelFixture(runPipelineFromRepo);

describe('#3182 review reproductions', () => {
  it.each(['module.exports', "module['exports']", 'module["exports"]'])(
    '2. a CommonJS `%s = { alpha() {} }` member binds an exact destructured require',
    async (exportObject) => {
      const files = {
        'package.json': '{ "name": "r", "private": true }\n',
        'lib.js': `${exportObject} = { alpha() { return 1; } };\n`,
        'caller.js': `const { alpha } = require('./lib');\nfunction run() { return alpha(); }\nmodule.exports = { run };\n`,
      };
      const single = await run('cjs1', files);
      expect(single.calls).toEqual([
        {
          target: 'alpha',
          targetId: 'Method:lib.js:alpha#0',
          targetFile: 'lib.js',
          confidence: 0.85,
          reason: 'import-resolved',
        },
      ]);
      // A second module declaring its own `alpha` must not turn the exact import
      // into an ambiguous guess that disappears.
      const dup = await run('cjs2', {
        ...files,
        'other.js': `function alpha() { return 2; }\nmodule.exports = { alpha };\n`,
      });
      expect(dup.calls).toEqual([
        {
          target: 'alpha',
          targetId: 'Method:lib.js:alpha#0',
          targetFile: 'lib.js',
          confidence: 0.85,
          reason: 'import-resolved',
        },
      ]);
    },
    120000,
  );
});
