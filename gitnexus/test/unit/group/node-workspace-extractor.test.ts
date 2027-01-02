import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { extractNodeWorkspaceLinks } from '../../../src/core/group/extractors/node-workspace-extractor.js';
import * as safeParse from '../../../src/core/tree-sitter/safe-parse.js';
import { _captureLogger } from '../../../src/core/logger.js';

describe('NodeWorkspaceExtractor', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-node-ws-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function writeFile(relPath: string, content: string) {
    const absPath = path.join(tmpDir, relPath);
    await fs.mkdir(path.dirname(absPath), { recursive: true });
    await fs.writeFile(absPath, content, 'utf-8');
  }

  it('discovers cross-package ES imports', async () => {
    await writeFile(
      'pkg-a/package.json',
      JSON.stringify({ name: '@myorg/shared', version: '1.0.0' }),
    );
    await writeFile('pkg-a/src/index.ts', 'export class Config {}\nexport class Logger {}\n');

    await writeFile(
      'pkg-b/package.json',
      JSON.stringify({
        name: '@myorg/api',
        version: '1.0.0',
        dependencies: { '@myorg/shared': 'workspace:*' },
      }),
    );
    await writeFile(
      'pkg-b/src/server.ts',
      "import { Config } from '@myorg/shared';\nconst c = new Config();\n",
    );

    const repos = {
      'libs/shared': '@myorg/shared',
      'services/api': '@myorg/api',
    };
    const repoPaths = new Map([
      ['libs/shared', path.join(tmpDir, 'pkg-a')],
      ['services/api', path.join(tmpDir, 'pkg-b')],
    ]);

    const result = await extractNodeWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
    expect(result.links[0]).toEqual({
      from: 'libs/shared',
      to: 'services/api',
      type: 'custom',
      contract: '@myorg/shared::Config',
      role: 'provider',
      providerFile: 'src/index.ts',
    });
  });

  it('handles default imports (PascalCase)', async () => {
    await writeFile(
      'ui-lib/package.json',
      JSON.stringify({ name: 'ui-components', version: '1.0.0' }),
    );
    await writeFile('ui-lib/src/index.ts', 'export default class Button {}\n');

    await writeFile(
      'app/package.json',
      JSON.stringify({
        name: 'web-app',
        version: '1.0.0',
        dependencies: { 'ui-components': '^1.0.0' },
      }),
    );
    await writeFile(
      'app/src/page.tsx',
      "import Button from 'ui-components';\nexport default function Page() { return <Button />; }\n",
    );

    const repos = { 'libs/ui': 'ui-components', 'apps/web': 'web-app' };
    const repoPaths = new Map([
      ['libs/ui', path.join(tmpDir, 'ui-lib')],
      ['apps/web', path.join(tmpDir, 'app')],
    ]);

    const result = await extractNodeWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
    expect(result.links[0].contract).toBe('ui-components::Button');
  });

  it('handles CommonJS destructured require', async () => {
    await writeFile('lib/package.json', JSON.stringify({ name: 'auth-lib', version: '1.0.0' }));
    await writeFile('lib/src/index.js', 'module.exports = { Authenticator: class {} };\n');

    await writeFile(
      'svc/package.json',
      JSON.stringify({
        name: 'api-svc',
        version: '1.0.0',
        dependencies: { 'auth-lib': 'workspace:*' },
      }),
    );
    await writeFile('svc/src/handler.js', "const { Authenticator } = require('auth-lib');\n");

    const repos = { lib: 'auth-lib', svc: 'api-svc' };
    const repoPaths = new Map([
      ['lib', path.join(tmpDir, 'lib')],
      ['svc', path.join(tmpDir, 'svc')],
    ]);

    const result = await extractNodeWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
    expect(result.links[0].contract).toBe('auth-lib::Authenticator');
  });

  it('handles scoped package imports with subpaths', async () => {
    await writeFile('core/package.json', JSON.stringify({ name: '@acme/core', version: '2.0.0' }));
    await writeFile('core/src/models.ts', 'export class User {}\n');

    await writeFile(
      'web/package.json',
      JSON.stringify({
        name: '@acme/web',
        version: '1.0.0',
        dependencies: { '@acme/core': 'workspace:*' },
      }),
    );
    await writeFile('web/src/routes.ts', "import { User } from '@acme/core/models';\n");

    const repos = { core: '@acme/core', web: '@acme/web' };
    const repoPaths = new Map([
      ['core', path.join(tmpDir, 'core')],
      ['web', path.join(tmpDir, 'web')],
    ]);

    const result = await extractNodeWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
    expect(result.links[0].contract).toBe('@acme/core::User');
  });

  it('ignores camelCase/snake_case imports (non-type exports)', async () => {
    await writeFile('lib/package.json', JSON.stringify({ name: 'utils', version: '1.0.0' }));
    await writeFile('lib/src/index.ts', 'export function helper() {}\nexport class Formatter {}\n');

    await writeFile(
      'app/package.json',
      JSON.stringify({
        name: 'myapp',
        version: '1.0.0',
        dependencies: { utils: 'workspace:*' },
      }),
    );
    await writeFile('app/src/main.ts', "import { helper, Formatter } from 'utils';\n");

    const repos = { lib: 'utils', app: 'myapp' };
    const repoPaths = new Map([
      ['lib', path.join(tmpDir, 'lib')],
      ['app', path.join(tmpDir, 'app')],
    ]);

    const result = await extractNodeWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
    expect(result.links[0].contract).toBe('utils::Formatter');
  });

  it('skips repos without package.json', async () => {
    await writeFile('rust-app/Cargo.toml', '[package]\nname = "rapp"\nversion = "0.1.0"\n');
    await writeFile('rust-app/src/main.rs', 'fn main() {}\n');

    const repos = { app: 'rapp' };
    const repoPaths = new Map([['app', path.join(tmpDir, 'rust-app')]]);

    const result = await extractNodeWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(0);
    expect(result.discoveredPackages.size).toBe(0);
  });

  it('deduplicates identical imports from multiple files', async () => {
    await writeFile('lib/package.json', JSON.stringify({ name: 'shared', version: '1.0.0' }));
    await writeFile('lib/src/index.ts', 'export class Config {}\n');

    await writeFile(
      'app/package.json',
      JSON.stringify({
        name: 'myapp',
        version: '1.0.0',
        dependencies: { shared: 'workspace:*' },
      }),
    );
    await writeFile('app/src/a.ts', "import { Config } from 'shared';\n");
    await writeFile('app/src/b.ts', "import { Config } from 'shared';\n");

    const repos = { lib: 'shared', app: 'myapp' };
    const repoPaths = new Map([
      ['lib', path.join(tmpDir, 'lib')],
      ['app', path.join(tmpDir, 'app')],
    ]);

    const result = await extractNodeWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
  });

  it('handles aliased imports (import { Foo as Bar })', async () => {
    await writeFile('lib/package.json', JSON.stringify({ name: 'models', version: '1.0.0' }));
    await writeFile('lib/src/index.ts', 'export class Entity {}\n');

    await writeFile(
      'app/package.json',
      JSON.stringify({
        name: 'myapp',
        version: '1.0.0',
        dependencies: { models: 'workspace:*' },
      }),
    );
    await writeFile('app/src/main.ts', "import { Entity as BaseEntity } from 'models';\n");

    const repos = { lib: 'models', app: 'myapp' };
    const repoPaths = new Map([
      ['lib', path.join(tmpDir, 'lib')],
      ['app', path.join(tmpDir, 'app')],
    ]);

    const result = await extractNodeWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
    expect(result.links[0].contract).toBe('models::Entity');
  });

  it('handles multiple packages importing from the same provider', async () => {
    await writeFile(
      'shared/package.json',
      JSON.stringify({ name: '@org/shared', version: '1.0.0' }),
    );
    await writeFile('shared/src/index.ts', 'export class Schema {}\n');

    await writeFile(
      'api/package.json',
      JSON.stringify({
        name: '@org/api',
        version: '1.0.0',
        dependencies: { '@org/shared': 'workspace:*' },
      }),
    );
    await writeFile('api/src/index.ts', "import { Schema } from '@org/shared';\n");

    await writeFile(
      'worker/package.json',
      JSON.stringify({
        name: '@org/worker',
        version: '1.0.0',
        dependencies: { '@org/shared': 'workspace:*' },
      }),
    );
    await writeFile('worker/src/index.ts', "import { Schema } from '@org/shared';\n");

    const repos = {
      libs: '@org/shared',
      api: '@org/api',
      worker: '@org/worker',
    };
    const repoPaths = new Map([
      ['libs', path.join(tmpDir, 'shared')],
      ['api', path.join(tmpDir, 'api')],
      ['worker', path.join(tmpDir, 'worker')],
    ]);

    const result = await extractNodeWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(2);
    const targets = result.links.map((l) => l.to).sort();
    expect(targets).toEqual(['api', 'worker']);
    expect(result.links.every((l) => l.contract === '@org/shared::Schema')).toBe(true);
  });

  async function contractsFor(...args: Parameters<typeof linksFor>): Promise<string[]> {
    const links = await linksFor(...args);
    return links.map((link) => link.contract).sort();
  }

  async function linksFor(
    appSource: string,
    files: Record<string, string> = {
      'index.ts': 'export default interface User {}\nexport class Account {}\n',
    },
    manifest: Record<string, unknown> = {},
  ) {
    await writeFile('lib/package.json', JSON.stringify({ name: '@myorg/shared', ...manifest }));
    await writeFile(
      'app/package.json',
      JSON.stringify({ name: '@myorg/api', dependencies: { '@myorg/shared': 'workspace:*' } }),
    );
    for (const [file, content] of Object.entries(files)) await writeFile(`lib/${file}`, content);
    await writeFile('app/src/main.ts', appSource);
    const result = await extractNodeWorkspaceLinks(
      { lib: '@myorg/shared', app: '@myorg/api' },
      new Map([
        ['lib', path.join(tmpDir, 'lib')],
        ['app', path.join(tmpDir, 'app')],
      ]),
    );
    return result.links;
  }

  it.each([
    ['a value import (control)', "import { User } from '@myorg/shared';\n", ['User']],
    ['import type { … }', "import type { User } from '@myorg/shared';\n", ['User']],
    [
      'an inline type modifier',
      "import { type User, Repo } from '@myorg/shared';\n",
      ['Repo', 'User'],
    ],
    ['an aliased inline type', "import { type User as U } from '@myorg/shared';\n", ['User']],
    ['a renamed type-only default', "import type Account from '@myorg/shared';\n", ['User']],
    [
      'a mixed default and named import',
      "import Local, {type Account} from '@myorg/shared';\n",
      ['Account', 'User'],
    ],
    [
      'a dollar-prefixed default and named import',
      "import $default, { Account } from '@myorg/shared';",
      ['Account', 'User'],
    ],
    ['a named default binding', "import type {default as Local} from '@myorg/shared';", ['User']],
    [
      'an aliased destructured require',
      "const {Account: A} = require('@myorg/shared');",
      ['Account'],
    ],
    ['commented imports', "/*\nimport type {Ghost} from '@myorg/shared';\n*/", []],
    ['a computed module path', 'const {Ghost} = require(`@myorg/shared/${name}`);', []],
    ['a type-only default import', "import type User from '@myorg/shared';\n", ['User']],
  ])('links %s', async (_name, source, symbols) => {
    expect(await contractsFor(source)).toEqual(symbols.map((s) => `@myorg/shared::${s}`));
  });

  it('honors conditional package exports and excludes undeclared subpaths', async () => {
    const links = await contractsFor(
      `import Local from '@myorg/shared';
       import type Model from '@myorg/shared';
       const { default: Legacy } = require('@myorg/shared');
       import Feature from '@myorg/shared/feature';
       import More from '@myorg/shared/ui/more';
       import Hidden from '@myorg/shared/hidden';`,
      {
        'index.ts': 'export default class Wrong {}',
        'hidden.ts': 'export default class Hidden {}',
        'src/Button.ts': 'export default class Button {}',
        'src/types.ts': 'export default interface Props {}',
        'src/legacy.js': 'export default class LegacyButton {}',
        'src/Feature.ts': 'export default function Switch() {}',
        'src/views/more.tsx': 'export default class MoreButton {}',
      },
      {
        main: './index.ts',
        exports: {
          '.': { types: './src/types.ts', require: './src/legacy.js', import: './src/Button.ts' },
          './feature': { default: './src/Feature.js' },
          './ui/*': './src/views/*.tsx',
        },
      },
    );
    expect(links).toEqual(
      ['Button', 'LegacyButton', 'MoreButton', 'Props', 'Switch'].map(
        (name) => `@myorg/shared::${name}`,
      ),
    );
  });

  it('applies export exclusions and conditions to named, type and CommonJS imports', async () => {
    const links = await contractsFor(
      `import { Open, type Closed } from '@myorg/shared';
       import type { Hidden } from '@myorg/shared/private';
       import { Unlisted } from '@myorg/shared/internal';
       const { Blocked } = require('@myorg/shared');
       const { Legacy: Local } = require('@myorg/shared/ui/one');
       import type { Props } from '@myorg/shared/ui/one';
       import { Runtime } from '@myorg/shared/ui/one';
       const { Secret } = require('@myorg/shared/ui/private');`,
      {},
      {
        exports: {
          '.': { types: null, import: './dist/index.js' },
          './private': null,
          './ui/*': { types: './dist/*.d.ts', require: './dist/*.cjs' },
          './ui/private': null,
        },
      },
    );
    expect(links).toEqual(['@myorg/shared::Legacy', '@myorg/shared::Open', '@myorg/shared::Props']);
  });

  it.each([true, false])(
    'breaks wildcard prefix ties by suffix length (generic first %s)',
    async (genericFirst) => {
      const patterns = [
        ['./foo/*', './src/generic/*'],
        ['./foo/*.js', './src/special/*.js'],
      ];
      if (!genericFirst) patterns.reverse();
      const links = await contractsFor(
        "import Local from '@myorg/shared/foo/a.js';",
        {
          'src/generic/a.js': 'export default class Fallback {}',
          'src/special/a.js': 'export default class Specific {}',
        },
        { exports: Object.fromEntries(patterns) },
      );
      expect(links).toEqual(['@myorg/shared::Specific']);
    },
  );

  it.each(['./index', './dir'])(
    'keeps JS runtime and TS source resolution separate for %s',
    async (main) => {
      const statement = "import Local from '@myorg/shared';";
      await writeFile('app/src/browser.js', statement);
      const files = main === './dir' ? 'dir/index' : 'index';
      const links = await contractsFor(
        statement,
        {
          [files + '.js']: 'module.exports = class Runtime {};',
          [files + '.ts']: 'export default class Source {}',
        },
        { main },
      );
      expect(links).toEqual(['@myorg/shared::Runtime', '@myorg/shared::Source']);
    },
  );

  it.each([
    ['actual.js', 'service/actual.js'],
    ['./nested', 'service/nested/index.js'],
    ['nested/', 'service/nested/index.js'],
    ['nested///', 'service/nested/index.js'],
    ['missing.js', 'service/index.js'],
    ['.', 'service/index.js'],
  ])('resolves a required directory with main %s before its index', async (main, provider) => {
    const links = await linksFor(
      "const Service = require('@myorg/shared');",
      {
        'index.js': "module.exports = require('./service');",
        'service/package.json': JSON.stringify({ main }),
        'service/actual.js': 'module.exports = class Actual {};',
        'service/nested/index.js': 'module.exports = class Nested {};',
        'service/index.js': 'module.exports = class Directory {};',
      },
      { main: './index.js' },
    );
    expect(links.map((link) => link.providerFile)).toEqual([provider]);
  });

  it('keeps require resolution through TypeScript re-exports', async () => {
    const links = await linksFor(
      "const { Service } = require('@myorg/shared');",
      {
        'index.ts': "export * from './barrel';",
        'barrel.ts': "export { Service } from './service';",
        'service/package.json': JSON.stringify({ main: 'actual.js' }),
        'service/actual.js': 'exports.Service = class Service {};',
        'service/index.js': 'exports.Service = class Other {};',
      },
      { main: './index.ts' },
    );
    expect(links.map((link) => link.providerFile)).toEqual(['service/actual.js']);
  });

  it.each(['mjs', 'cjs'])(
    'continues past an implicit .%s to a supported source',
    async (extension) => {
      const links = await linksFor(
        "const Button = require('@myorg/shared');",
        {
          'index.js': "module.exports = require('./Button');",
          ['Button.' + extension]: 'module.exports = class Wrong {};',
          'Button/index.ts': 'class Button {} export = Button;',
        },
        { main: './index.js' },
      );
      expect(links.map((link) => link.providerFile)).toEqual(['Button/index.ts']);
    },
  );

  it('prefers a plain JavaScript file to a sibling directory manifest', async () => {
    const links = await linksFor("const Service = require('@myorg/shared');", {
      'index.js': "module.exports = require('./service');",
      'service.js': 'module.exports = class Direct {};',
      'service/package.json': '{"main":"nested.js"}',
      'service/nested.js': 'module.exports = class Nested {};',
    });
    expect(links.map((link) => link.providerFile)).toEqual(['service.js']);
  });

  it('treats a require ending in a slash as a directory even beside a JavaScript file', async () => {
    const links = await linksFor("const Service = require('@myorg/shared');", {
      'index.js': "module.exports = require('./service/');",
      'service.js': 'module.exports = class Direct {};',
      'service/package.json': '{"main":"actual.js"}',
      'service/actual.js': 'module.exports = class Nested {};',
    });
    expect(links.map((link) => link.providerFile)).toEqual(['service/actual.js']);
  });

  it.each([
    ['service.ts', 'service.ts'],
    ['service/index.ts', 'service/nested.ts'],
  ])(
    'orders unbuilt sources around the directory main with %s present',
    async (source, expected) => {
      const links = await linksFor("const Service = require('@myorg/shared');", {
        'index.js': "module.exports = require('./service');",
        [source]: 'class Direct {} export = Direct;',
        'service/package.json': '{"main":"nested.js"}',
        'service/nested.ts': 'class Nested {} export = Nested;',
      });
      expect(links.map((link) => link.providerFile)).toEqual([expected]);
    },
  );

  it.each(['package entry', 'forwarder'])(
    'keeps a JSX source fallback for a CommonJS %s without a runtime file',
    async (entry) => {
      await writeFile('app/src/server.js', "const Button = require('@myorg/shared');");
      const links = await contractsFor(
        '',
        {
          'index.js': "module.exports = require('./Button');",
          'Button.jsx': 'module.exports = class Direct {};',
        },
        { main: entry === 'forwarder' ? './index.js' : './Button' },
      );
      expect(links).toEqual(['@myorg/shared::Direct']);
    },
  );

  it.each(['jsx', 'mjs', 'cjs'])(
    'prefers a .%s file over a JS directory index',
    async (extension) => {
      await writeFile('app/src/browser.js', "import Button from '@myorg/shared';");
      const links = await contractsFor(
        '',
        {
          'index.js': "export {default} from './Button';",
          ['Button.' + extension]: 'export default class Direct {}',
          'Button/index.js': 'export default class Directory {}',
        },
        { main: './index.js' },
      );
      expect(links).toEqual(['@myorg/shared::Direct']);
    },
  );

  it.each([
    ["import Api from '@myorg/shared';", "module.exports = require('./service');"],
    ["const Api = require('@myorg/shared');", "module.exports = require('./service');"],
    [
      "const Api = require('@myorg/shared');",
      "const Impl = require('./service'); module.exports = Impl;",
    ],
  ])('traces CommonJS forwarding for %s via %s', async (statement, entry) => {
    const links = await contractsFor(
      statement,
      {
        'index.js': entry,
        'service.js': 'module.exports = class Service {};',
      },
      { main: './index.js' },
    );
    expect(links).toEqual(['@myorg/shared::Service']);
  });

  it('respects a namespace export that shadows a star export', async () => {
    const links = await contractsFor(
      "import { User, Item } from '@myorg/shared';",
      {
        'index.ts': "export * as User from './namespace'; export * from './models';",
        'namespace.ts': 'export class Account {}',
        'models.ts': 'export class User {} export class Item {}',
      },
      { exports: './index.ts' },
    );
    expect(links).toEqual(['@myorg/shared::Item']);
  });

  it.each(['jsx', 'mjs', 'cjs'])(
    'uses a directory index before a non-implicit .%s extension for a CommonJS forwarder',
    async (extension) => {
      await writeFile('app/src/server.js', "const Button = require('@myorg/shared');");
      const links = await contractsFor(
        '',
        {
          'index.js': "module.exports = require('./Button');",
          ['Button.' + extension]: 'module.exports = class Direct {};',
          'Button/index.js': 'module.exports = class Directory {};',
        },
        { main: './index.js' },
      );
      expect(links).toEqual(['@myorg/shared::Directory']);
    },
  );

  it('does not guess a local declaration when a package forwards an external name', async () => {
    const links = await contractsFor(
      "import { User, Local } from '@myorg/shared';",
      {
        'index.ts': "export { User } from 'other-package'; export class Local {}",
        'unrelated.ts': 'export class User {}',
      },
      { exports: './index.ts' },
    );
    expect(links).toEqual(['@myorg/shared::Local']);
  });

  it.each([
    ['', []],
    ["const Service = require('@myorg/shared');", ['@myorg/shared::Runtime']],
  ] as const)(
    'resolves plain require to the JavaScript module value separately from a default property with %s',
    async (additional, expected) => {
      await writeFile(
        'app/src/server.js',
        `const { default: Missing } = require('@myorg/shared');
      ${additional}`,
      );
      expect(
        await contractsFor(
          '',
          {
            'index.js': 'module.exports = class Runtime {};',
            'index.ts': 'export default class Source {}',
          },
          { main: './index' },
        ),
      ).toEqual(expected);
    },
  );

  it.each(['dist', 'build', 'out', 'output'])(
    'resolves only the corresponding source for unbuilt %s package exports',
    async (dir) => {
      const links = await contractsFor(
        `import Local from '@myorg/shared';
       import Nested from '@myorg/shared/ui/tabs';
       import Missing from '@myorg/shared/missing';`,
        {
          'src/index.ts': 'export default class Button {}',
          'src/ui/tabs.tsx': 'export default class Tabs {}',
          'src/missing.ts': 'export default class Unrelated {}',
        },
        {
          exports: {
            '.': `./${dir}/index.js`,
            './ui/*': `./${dir}/ui/*.js`,
            './missing': `./${dir}/other.js`,
          },
        },
      );
      expect(links).toEqual(['@myorg/shared::Button', '@myorg/shared::Tabs']);
    },
  );

  it('falls through unmatched nested conditions and stops at an explicit exclusion', async () => {
    const links = await contractsFor(
      `import Local from '@myorg/shared';
       import { Blocked } from '@myorg/shared/blocked';
       import { Missing } from '@myorg/shared/missing';`,
      { 'index.js': 'export default class Button {}' },
      {
        exports: {
          '.': { node: { require: './index.cjs' }, default: './index.js' },
          './blocked': { node: { import: null }, default: './index.js' },
          './missing': { node: { require: './index.cjs' } },
        },
      },
    );
    expect(links).toEqual(['@myorg/shared::Button']);
  });

  it.each(['ts', 'mts', 'cts'])(
    'maps an unbuilt .d.%s entry to the declared source',
    async (suffix) => {
      expect(
        await contractsFor(
          "import type Local from '@myorg/shared';",
          {
            [`src/models/item.${suffix}`]: 'export default interface Item {}',
            'src/index.ts': 'export default class Wrong {}',
          },
          { exports: { types: `./dist/models/item.d.${suffix}`, import: './dist/index.js' } },
        ),
      ).toEqual(['@myorg/shared::Item']);
    },
  );

  it('reads the export table only once for several imports from one entry', async () => {
    const parse = vi.spyOn(safeParse, 'parseSourceSafe');
    try {
      expect(
        await contractsFor("import { User, Account, type Token } from '@myorg/shared';", {
          'index.ts': 'export class User {} export class Account {} export type Token = string;',
        }),
      ).toEqual(['@myorg/shared::Account', '@myorg/shared::Token', '@myorg/shared::User']);
      expect(parse.mock.calls.filter((args) => args[4] === 'index.ts')).toHaveLength(1);
    } finally {
      parse.mockRestore();
    }
  });

  it('keeps the declaration when a public type alias has a private spelling', async () => {
    expect(
      await contractsFor("import type { Api } from '@myorg/shared';", {
        'index.ts': "export { api_v1 as Api } from './model';",
        'model.ts': 'export interface api_v1 {}',
      }),
    ).toEqual(['@myorg/shared::api_v1']);
  });

  it('uses the resolved declaration of a default export regardless of private spelling', async () => {
    const links = await linksFor("import Client, { helper } from '@myorg/shared';", {
      'index.ts': 'export default function createClient() {} export function helper() {}',
    });
    expect(links.map((link) => [link.contract, link.providerFile])).toEqual([
      ['@myorg/shared::createClient', 'index.ts'],
    ]);
  });

  it.each([
    "const { Foo } = require('./foo'); export { Foo };",
    "const { Foo: Local } = require('./foo'); export { Local as Foo };",
  ])('follows an exported require binding in %s', async (barrel) => {
    const links = await linksFor("import { Foo } from '@myorg/shared';", {
      'index.ts': barrel,
      'foo.ts': 'export class Foo {}',
    });
    expect(links.map((link) => [link.contract, link.providerFile])).toEqual([
      ['@myorg/shared::Foo', 'foo.ts'],
    ]);
  });

  it.each([
    "const { Foo } = require('./foo'); module.exports = { Foo };",
    "const { Foo: Impl } = require('./foo'); module.exports = { Foo: Impl };",
    "const { Foo: Impl } = require('./foo'); module.exports = { 'Foo': Impl };",
    "const { Foo } = require('./foo'); module.exports = { ['Foo']: Foo };",
    "const { Foo } = require('./foo'); module.exports = { Foo }; exports.Foo = Other;",
    "const { Foo } = require('./foo'); exports.Foo = Other; module.exports = { Foo };",
    "const { Foo } = require('./foo'); module.exports.Foo = Foo;",
    "const { Foo } = require('./foo'); exports.Foo = Foo;",
    "module.exports = require('./foo');",
    "exports.Foo = require('./foo').Foo;",
  ])('pins a named CommonJS re-export to its defining file in %s', async (barrel) => {
    const links = await linksFor("const { Foo } = require('@myorg/shared');", {
      'index.js': barrel,
      'foo.js': 'class Foo {} module.exports = { Foo };',
      'other.js': 'class Foo {}',
    });
    expect(links.map((link) => [link.contract, link.providerFile])).toEqual([
      ['@myorg/shared::Foo', 'foo.js'],
    ]);
  });

  it('follows a destructured require through a CommonJS export assignment', async () => {
    const links = await linksFor("const Service = require('@myorg/shared');", {
      'index.js': "const { Foo: Impl } = require('./foo'); module.exports = Impl;",
      'foo.ts': 'export class Foo {}',
      'foo.js': 'export class Foo {}',
    });
    expect(links.map((link) => [link.contract, link.providerFile])).toEqual([
      ['@myorg/shared::Foo', 'foo.js'],
    ]);
  });

  it.each([
    "if (debug) { const { Foo } = require('./mock'); }",
    "function load() { const { Foo } = require('./mock'); }",
  ])('ignores a nested require when exporting a local declaration in %s', async (nested) => {
    const links = await linksFor("import { Foo } from '@myorg/shared';", {
      'index.ts': nested + ' class Foo {} export { Foo };',
      'mock.ts': 'export class Foo {}',
    });
    expect(links.map((link) => link.providerFile)).toEqual(['index.ts']);
  });

  it('pins named value and type imports to separate exported subpaths', async () => {
    const links = await linksFor(
      "import { Client } from '@myorg/shared/a'; import type { Client as Z } from '@myorg/shared/z';",
      { 'a.ts': 'export class Client {}', 'z.ts': 'export class Client {}' },
      { exports: { './a': './a.ts', './z': './z.ts' } },
    );
    expect(links.map((link) => link.providerFile).sort()).toEqual(['a.ts', 'z.ts']);
  });

  it.each([
    ['model.d.ts', 'model.ts', 'model.ts'],
    ['model.d.ts', 'model.tsx', 'model.tsx'],
    ['model.d.mts', 'model.mts', 'model.mts'],
    ['model.d.cts', 'model.cts', 'model.cts'],
    ['model.d.ts', 'model.js', 'model.d.ts'],
    ['model.d.cts', 'model.ts', 'model.d.cts'],
  ])('uses the indexed provider for %s beside %s', async (types, source, expected) => {
    const links = await linksFor(
      "import type Model from '@myorg/shared';",
      {
        ['src/' + types]: 'export default class Model {}',
        ['src/' + source]: 'export default class Model {}',
      },
      { types: './src/' + types },
    );
    expect(links.map((link) => link.providerFile)).toEqual(['src/' + expected]);
  });

  it('follows an indexed implementation instead of a forwarded declaration companion', async () => {
    const links = await linksFor("import type { Model } from '@myorg/shared';", {
      'index.ts': "export { Model } from './model.d.ts';",
      'model.d.ts': 'export class Model {}',
      'model.ts': "export { Model } from './runtime';",
      'runtime.ts': 'export class Model {}',
    });
    expect(links.map((link) => link.providerFile)).toEqual(['runtime.ts']);
  });

  it('uses the declaration behind a named type export and rejects conflicting star exports', async () => {
    expect(
      await contractsFor(
        "import type { PublicModel as Local, Conflict } from '@myorg/shared';",
        {
          'index.ts':
            "export { Model as PublicModel } from './a'; export * from './a'; export * from './b';",
          'a.ts': 'export class Model {} export class Conflict {}',
          'b.ts': 'export class Conflict {}',
        },
        { exports: './index.ts' },
      ),
    ).toEqual(['@myorg/shared::Model']);
  });

  it('keeps separate default declarations when two subpaths export the same name', async () => {
    const links = await linksFor(
      "import type A from '@myorg/shared/a'; import type Z from '@myorg/shared/z';",
      { 'a.ts': 'export default class Client {}', 'z.ts': 'export default class Client {}' },
      { exports: { './a': './a.ts', './z': './z.ts' } },
    );
    expect(links.map((link) => link.contract)).toEqual([
      '@myorg/shared::Client',
      '@myorg/shared::Client',
    ]);
    expect(links.map((link) => link.providerFile).sort()).toEqual(['a.ts', 'z.ts']);
  });

  it.each([
    ["function load(require) { const X = require('@myorg/shared'); } load(() => Mock);", false],
    ["const load = require => { const X = require('@myorg/shared'); };", false],
    ["function* require() {} const X = require('@myorg/shared');", false],
    ["const load = function* require() { const X = require('@myorg/shared'); };", false],
    ["import require = require('./mock'); const X = require('@myorg/shared');", false],
    ["import require from './mock'; const X = require('@myorg/shared');", false],
    ["import type { require } from './types'; const X = require('@myorg/shared');", true],
    ["import { type require } from './types'; const X = require('@myorg/shared');", true],
    ["import type * as require from './types'; const X = require('@myorg/shared');", true],
    ["import type require from './types'; const X = require('@myorg/shared');", true],
    ["import type require = require('./types'); const X = require('@myorg/shared');", true],
    ["import { type as require } from './mock'; const X = require('@myorg/shared');", false],
    ["const require = stub; const { Service } = require('@myorg/shared');", false],
    ["{ require = stub; } const { Service } = require('@myorg/shared');", false],
    ["((require)) = stub; const Service = require('@myorg/shared');", false],
    ["const loader = (require); const Service = require('@myorg/shared');", true],
    ["stub = (require); const Service = require('@myorg/shared');", true],
    ["{ ({ require } = mocks); } const Service = require('@myorg/shared');", false],
    ["for (require of mocks) {} const Service = require('@myorg/shared');", false],
    ["{ let require; require = stub; } const Service = require('@myorg/shared');", true],
    ["function load(require) { require = stub; } const Service = require('@myorg/shared');", true],
    ["function useMock() { require = stub; } const Service = require('@myorg/shared');", true],
    [
      "const mock = () => { require = stub; }; function load() { const X = require('@myorg/shared'); }",
      true,
    ],
    ["function load() { require = stub; const X = require('@myorg/shared'); }", false],
    [
      "function load() { require = stub; return () => { const X = require('@myorg/shared'); }; }",
      false,
    ],
    ["(() => { require = stub; })(); const X = require('@myorg/shared');", false],
    ["namespace Outer { namespace require {} const X = require('@myorg/shared'); }", false],
    ["const Service = require('@myorg/shared'); { require = stub; }", true],
    ["function load(require) {} const X = require('@myorg/shared');", true],
    ["function load(x = (() => { const X = require('@myorg/shared'); })()) { var require; }", true],
    ["interface T { m(require: string): void } const X = require('@myorg/shared');", true],
    ["declare function f(require: string): void; const X = require('@myorg/shared');", true],
    ["type F = (require: string) => void; const X = require('@myorg/shared');", true],
    ["type C = new (require: string) => T; const X = require('@myorg/shared');", true],
    ["interface C { (require: string): void } const X = require('@myorg/shared');", true],
    ["function load() { const X = require('@myorg/shared'); }", true],
  ] as const)('respects the binding of require in %s', async (source, linked) => {
    const links = await contractsFor(
      source,
      { 'index.js': 'module.exports = class Service {}' },
      { main: './index.js' },
    );
    expect(links).toEqual(linked ? ['@myorg/shared::Service'] : []);
  });

  it('distinguishes a CommonJS export assignment from a property named default', async () => {
    const links = await contractsFor(
      `import type Local from '@myorg/shared';
       const { default: Missing } = require('@myorg/shared');`,
      {
        'index.d.ts': 'declare class Model {} export = Model;',
        'index.js': 'class Runtime {} module.exports = Runtime;',
      },
      { types: './index.d.ts', main: './index.js' },
    );
    expect(links).toEqual(['@myorg/shared::Model']);
  });

  it('selects legacy package entries according to the import mode', async () => {
    const links = await contractsFor(
      `import Local from '@myorg/shared';
       import type Model from '@myorg/shared';
       const { default: Common } = require('@myorg/shared');`,
      {
        'index.d.ts': 'export default interface Props {}',
        'module.js': 'export default class Button {}',
        'main.js': 'export default class Legacy {}',
      },
      { types: './index.d.ts', module: './module.js', main: './main.js' },
    );
    expect(links).toEqual([
      '@myorg/shared::Button',
      '@myorg/shared::Legacy',
      '@myorg/shared::Props',
    ]);
  });

  it.each([
    'module.exports = class Authenticator {};',
    'module.exports = function Authenticator() {};',
    'class Authenticator {} module.exports = Authenticator;',
  ])('uses the CommonJS runtime default from %s', async (source) => {
    const links = await contractsFor(
      "import Local from '@myorg/shared';",
      { 'index.d.ts': 'export = Wrong;', 'index.js': source },
      { types: './index.d.ts', main: './index.js' },
    );
    expect(links).toEqual(['@myorg/shared::Authenticator']);
  });

  it.each([
    { exports: './src/Button.ts' },
    { exports: { '.': './src/Button.ts' } },
    { exports: { import: ['./dist/Button.js', './src/Button.ts'] } },
  ])('uses the declared root entry in %j', async (manifest) => {
    const links = await contractsFor(
      "import Local from '@myorg/shared';",
      { 'src/Button.ts': 'class Button {} export { Button as default };' },
      manifest,
    );
    expect(links).toEqual(['@myorg/shared::Button']);
  });

  it('follows relative default and named re-exports to their original declarations', async () => {
    const links = await contractsFor(
      "import Local from '@myorg/shared';\nimport Other from '@myorg/shared/other';",
      {
        'src/index.ts': "export { default } from './widgets';",
        'src/widgets/index.ts': "export { Button as default } from '../Button.js';",
        'src/Button.ts': "export { Control as Button } from './controls';",
        'src/controls.ts': 'export class Control {}',
        'src/other.ts': "export { default } from './OtherComponent';",
        'src/OtherComponent.tsx': 'export default class Widget {}',
      },
    );
    expect(links).toEqual(['@myorg/shared::Control', '@myorg/shared::Widget']);
  });

  it('follows named star re-exports through cyclic barrels without forwarding defaults', async () => {
    const links = await contractsFor(
      "import Local from '@myorg/shared'; import Hidden from '@myorg/shared/barrel';",
      {
        'index.ts': "export { Button as default } from './barrel';",
        'barrel.ts': "export * from './more'; export * from './other';",
        'more.ts': "export * from './barrel'; export * from './Button';",
        'Button.ts': 'export class Button {}',
        'other.ts': 'export default class Other {}',
      },
    );
    expect(links).toEqual(['@myorg/shared::Button']);
  });

  it('rejects conflicting star exports and respects explicit re-exports', async () => {
    const links = await contractsFor(
      "import Local from '@myorg/shared'; import Other from '@myorg/shared/other';",
      {
        'index.ts': "export { Item as default } from './both';",
        'other.ts': "export { Item as default } from './explicit';",
        'both.ts': "export * from './a'; export * from './b';",
        'explicit.ts': "export * from './a'; export { Control as Item } from './b';",
        'a.ts': 'export class Item {}',
        'b.ts': 'export class Item {} export class Control {}',
      },
    );
    expect(links).toEqual(['@myorg/shared::Control']);
  });

  it('traces local import aliases to the original default and named declarations', async () => {
    const links = await contractsFor(
      `import Local from '@myorg/shared';
       import Another from '@myorg/shared/other';
       import External from '@myorg/shared/external';`,
      {
        'index.ts': "import { Button as local } from './Button'; export { local as default };",
        'Button.ts': 'export class Button {}',
        'other.ts': "import Widget from './original'; export default Widget;",
        'original.ts': 'export default class Original {}',
        'external.ts': "import Foreign from 'outside'; export default Foreign;",
      },
    );
    expect(links).toEqual(['@myorg/shared::Button', '@myorg/shared::Original']);
  });

  it.each([
    ['app', 'src/skipped.ts'],
    ['lib', 'index.ts'],
  ])('warns about a parse timeout in %s/%s and continues scanning', async (repo, file) => {
    const capture = _captureLogger();
    const original = safeParse.parseSourceSafe;
    const parse = vi.spyOn(safeParse, 'parseSourceSafe').mockImplementation((...args) => {
      if (args[4] === file) throw new safeParse.ParseTimeoutError(417);
      return original(...args);
    });
    try {
      await writeFile('app/src/skipped.ts', "import Skipped from '@myorg/shared';");
      expect(await contractsFor("import { Kept } from '@myorg/shared';")).toEqual([
        '@myorg/shared::Kept',
      ]);
      expect(capture.records()).toContainEqual(
        expect.objectContaining({
          file,
          repo: path.join(tmpDir, repo),
          budgetMs: 417,
          msg: expect.stringMatching(/timeout/i),
        }),
      );
    } finally {
      parse.mockRestore();
      capture.restore();
    }
  });

  it('does not guess names across cycles, missing re-exports or private entry points', async () => {
    const links = await contractsFor(
      `import Root from '@myorg/shared';
       import Cycle from '@myorg/shared/cycle';
       import Missing from '@myorg/shared/missing';`,
      {
        'index.ts': 'export default class Root {}',
        'a.ts': "export { Item as default } from './b';",
        'b.ts': "export { default as Item } from './a';",
        'missing.ts': "export { Missing as default } from './absent';",
      },
      { exports: { './cycle': './a.ts', './missing': './missing.ts' } },
    );
    expect(links).toEqual([]);
  });
});
