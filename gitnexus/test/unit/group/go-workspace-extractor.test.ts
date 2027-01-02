import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { extractGoWorkspaceLinks } from '../../../src/core/group/extractors/go-workspace-extractor.js';

describe('GoWorkspaceExtractor', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-go-ws-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function writeFile(relPath: string, content: string) {
    const absPath = path.join(tmpDir, relPath);
    await fs.mkdir(path.dirname(absPath), { recursive: true });
    await fs.writeFile(absPath, content, 'utf-8');
  }

  async function contractsFor(files: Record<string, string>) {
    return (await linksFor(files)).map((link) => link.contract).sort();
  }

  async function linksFor(files: Record<string, string>) {
    await writeFile('lib/go.mod', 'module org/lib\n');
    await writeFile('app/go.mod', 'module org/app\nrequire org/lib v1.0.0\n');
    for (const [file, source] of Object.entries(files)) await writeFile(file, source);
    const result = await extractGoWorkspaceLinks(
      { lib: 'lib', app: 'app' },
      new Map(['lib', 'app'].map((repo) => [repo, path.join(tmpDir, repo)])),
    );
    return result.links;
  }

  it('links a quoted module path without its trailing comment', async () => {
    const contracts = await contractsFor({
      'lib/go.mod': '// module stale\nmodule `org/lib` // local library\r\n',
      'lib/lib.go': 'package lib\ntype Config struct{}\n',
      'app/main.go': 'package main\nimport "org/lib"\nvar _ lib.Config\n',
    });
    expect(contracts).toEqual(['org/lib::Config']);
  });

  it('selects package names separately for each importing file’s build constraints', async () => {
    const contracts = await contractsFor({
      'lib/lib_linux.go': 'package lib\ntype Native struct{}\n',
      'lib/lib_windows.go': 'package winlib\ntype Windows struct{}\n',
      'app/a_linux.go': `package main
import (
  "org/lib"
  "other/winlib"
)
var _ lib.Native
var _ winlib.External
`,
      'app/b.go': `//go:build windows

package main
import (
  "org/lib"
  "other/lib"
)
var _ winlib.Windows
var _ lib.Other
`,
    });
    expect(contracts).toEqual(['org/lib::Native', 'org/lib::Windows']);
  });

  it('keeps incompatible package names out of the import-path fallback', async () => {
    const contracts = await contractsFor({
      'lib/tag.go': '//go:build premium\n\npackage lib\n',
      'app/main.go': '//go:build !premium\n\npackage main\nimport "org/lib"\nvar _ lib.Other\n',
    });
    expect(contracts).toEqual([]);
  });

  it('keeps a package selected by the tools tag when the importing file can use it', async () => {
    expect(
      await contractsFor({
        'lib/tool.go': '//go:build tools\n\npackage toolkit\ntype Config struct{}\n',
        'app/main.go': '//go:build tools\n\npackage main\nimport "org/lib"\nvar _ toolkit.Config\n',
        'app/other.go':
          '//go:build !tools\n\npackage main\nimport "org/lib"\nvar _ toolkit.Other\n',
      }),
    ).toEqual(['org/lib::Config']);
  });

  it('does not capture an unrelated implicit import under an alternative package name', async () => {
    expect(
      await contractsFor({
        'lib/lib_linux.go': 'package lib\ntype Native struct{}\n',
        'lib/lib_windows.go': 'package winlib\ntype Windows struct{}\n',
        'app/main.go':
          'package main\nimport "org/lib"\nimport "other/winlib"\nvar _ lib.Native\nvar _ winlib.External\n',
      }),
    ).toEqual(['org/lib::Native']);
  });

  it('binds a type-switch variable in the case body after evaluating each case type', async () => {
    expect(
      await contractsFor({
        'lib/config.go': 'package lib\ntype Config struct{}\n',
        'app/main.go': `package main
import "org/lib"
func f(x any) {
  switch lib := x.(type) {
  case lib.Config: _ = lib.Field
  default: _ = lib.Other
  }
}`,
      }),
    ).toEqual(['org/lib::Config']);
  });

  it.each([
    ['foo_linux.go', 'foo_windows.go', '', ''],
    ['one.go', 'two.go', '//go:build premium\n\n', '//go:build !premium\n\n'],
  ])(
    'links mutually exclusive declarations in %s and %s separately',
    async (first, second, a, b) => {
      const links = await linksFor({
        ['lib/' + first]: a + 'package lib\ntype Native struct{}\nfunc Open() {}\n',
        ['lib/' + second]: b + 'package lib\ntype Native struct{}\nfunc Open() {}\n',
        'lib/common.go': 'package lib\ntype Other struct{}\nfunc (o Other) Open() {}\n',
        'app/main.go':
          'package main\nimport "org/lib"\nvar _ lib.Native\nfunc main() { lib.Open() }\n',
      });
      expect(links.map((link) => [link.contract, link.providerFile]).sort()).toEqual([
        ['org/lib::Native', first],
        ['org/lib::Native', second],
        ['org/lib::Open', first],
        ['org/lib::Open', second],
      ]);
    },
  );

  it('pinpoints a Go package function beside a same-named method', async () => {
    const links = await linksFor({
      'lib/api.go': 'package lib\ntype T struct{}\nfunc (T) Open() {}\nfunc Open() {}\n',
      'app/main.go': 'package main\nimport "org/lib"\nfunc main() { lib.Open() }\n',
    });
    expect(links).toMatchObject([
      { contract: 'org/lib::Open', providerFile: 'api.go', providerLine: 3 },
    ]);
  });

  it('keeps Go function lookup ambiguous for overlapping declarations', async () => {
    const [link] = await linksFor({
      'lib/a.go': '//go:build linux\n\npackage lib\nfunc Open() {}\n',
      'lib/b.go': '//go:build amd64\n\npackage lib\nfunc Open() {}\n',
      'app/main.go': 'package main\nimport "org/lib"\nfunc main() { lib.Open() }\n',
    });
    expect(link.providerFiles?.slice().sort()).toEqual(['a.go', 'b.go']);
    expect(link.providerLine).toBeUndefined();
  });

  it('retains every platform declaring a later name in a constant spec', async () => {
    const links = await linksFor({
      'lib/config_linux.go': 'package lib\nconst A, Token = 1, 2\n',
      'lib/config_windows.go': 'package lib\nconst Token = 3\n',
      'app/main.go': 'package main\nimport "org/lib"\nconst Selected = lib.Token\n',
    });
    expect(links.map(({ providerFile }) => providerFile).sort()).toEqual([
      'config_linux.go',
      'config_windows.go',
    ]);
  });

  it('keeps overlapping candidate declarations in one ambiguous lookup', async () => {
    const links = await linksFor({
      'lib/a.go': '//go:build linux\n\npackage lib\ntype Token struct{}\n',
      'lib/b.go': '//go:build amd64\n\npackage lib\ntype Token struct{}\n',
      'app/main.go': 'package main\nimport "org/lib"\nvar _ lib.Token\n',
    });
    expect(links.map((link) => link.contract)).toEqual(['org/lib::Token']);
    expect(links[0].providerFiles?.slice().sort()).toEqual(['a.go', 'b.go']);
  });

  it('retains the selected subpackage and build-compatible files for aliased imports', async () => {
    const links = await linksFor({
      'lib/a/decoy.go': 'package a\ntype Token struct{}\n',
      'lib/z/token.go': 'package z\ntype Token struct{}\n',
      'lib/z/other_windows.go': 'package z\ntype Other struct{}\n',
      'app/main_linux.go': 'package main\nimport api "org/lib/z"\nvar _ api.Token\n',
    });
    expect(links).toMatchObject([{ contract: 'org/lib::Token', providerFile: 'z/token.go' }]);
  });

  it('keeps an unreadable Go package from claiming a symbol in another folder', async () => {
    const links = await linksFor({
      'lib/models/generated.go':
        'package models\ntype Config struct{}\n//' + 'x'.repeat(512 * 1024),
      'lib/other/config.go': 'package other\ntype Config struct{}\n',
      'app/main.go': 'package main\nimport m "org/lib/models"\nvar _ m.Config\n',
    });
    expect(links).toEqual([]);
  });

  it('selects the parent module when the longer workspace prefix lacks the imported directory', async () => {
    await writeFile('lib/go.mod', 'module org/lib\n');
    await writeFile('lib/nested/legacy/model.go', 'package legacy\ntype Config struct{}\n');
    await writeFile('sub/go.mod', 'module org/lib/nested\n');
    await writeFile('sub/current/decoy.go', 'package current\ntype Config struct{}\n');
    await writeFile(
      'app/go.mod',
      'module org/app\nrequire (\norg/lib v1.0.0\norg/lib/nested v1.0.0\n)\n',
    );
    await writeFile(
      'app/main.go',
      'package main\nimport "org/lib/nested/legacy"\nvar _ legacy.Config\n',
    );
    const result = await extractGoWorkspaceLinks(
      { lib: 'lib', sub: 'sub', app: 'app' },
      new Map(['lib', 'sub', 'app'].map((repo) => [repo, path.join(tmpDir, repo)])),
    );
    expect(result.links).toMatchObject([{ from: 'lib', contract: 'org/lib::Config' }]);
  });

  it('reads import declarations without treating block comments or strings as imports', async () => {
    await writeFile('lib/go.mod', 'module org/lib\n');
    await writeFile('lib/lib.go', 'package lib\ntype Schema struct{}\n');
    await writeFile('fake/go.mod', 'module org/fake\n');
    await writeFile('fake/fake.go', 'package fake\ntype Ghost struct{}\n');
    await writeFile(
      'app/go.mod',
      'module org/app\nrequire (\n org/lib v1.0.0\n org/fake v1.0.0\n)\n',
    );
    await writeFile(
      'app/main.go',
      `package main
/*
import "org/fake"
*/
import (
  /* excluded
  "org/fake"
  */
  "org/lib"
)
const doc = \`
import "org/fake"
\`
var _ lib.Schema
var _ fake.Ghost
`,
    );
    const result = await extractGoWorkspaceLinks(
      { lib: 'lib', fake: 'fake', app: 'app' },
      new Map(['lib', 'fake', 'app'].map((name) => [name, path.join(tmpDir, name)])),
    );
    expect(result.links.map((link) => link.contract)).toEqual(['org/lib::Schema']);
  });

  it('keeps imported result types visible until the function body begins', async () => {
    const contracts = await contractsFor({
      'lib/lib.go': 'package json\ntype RawMessage []byte\n',
      'app/main.go': `package main
import "org/lib"
func f(json struct{ Field int }) json.RawMessage {
  _ = json.Field
  return nil
}
`,
    });
    expect(contracts).toEqual(['org/lib::RawMessage']);
  });

  it('ends both kinds of switch initializer bindings at the end of their switch', async () => {
    const contracts = await contractsFor({
      'lib/lib.go': 'package json\nfunc Marshal() {}\nfunc Unmarshal() {}\n',
      'app/main.go': `package main
import "org/lib"
func f(value struct{ Field int }, x any) {
  switch json := value; { default: _ = json.Field }
  json.Marshal()
  switch json := value; x.(type) { default: _ = json.Field }
  json.Unmarshal()
}
`,
    });
    expect(contracts).toEqual(['org/lib::Marshal', 'org/lib::Unmarshal']);
  });

  it('ignores uppercase extensions and test files on both sides of the link', async () => {
    const contracts = await contractsFor({
      'lib/lib.go': 'package lib\n',
      'lib/wrong.GO': 'package wrong\n',
      'app/main.go': 'package main\nimport "org/lib"\nvar _ lib.Real\nvar _ wrong.Ghost\n',
      'app/example.GO': 'package main\nimport "org/lib"\nvar _ lib.Upper\n',
      'app/example_test.go': 'package main\nimport "org/lib"\nvar _ lib.Test\n',
    });
    expect(contracts).toEqual(['org/lib::Real']);
  });

  it('discovers cross-module type usage via require', async () => {
    await writeFile('models/go.mod', 'module github.com/org/models\n\ngo 1.21\n');
    await writeFile('models/schema.go', 'package models\n\ntype Schema struct {}\n');

    await writeFile(
      'api/go.mod',
      'module github.com/org/api\n\ngo 1.21\n\nrequire github.com/org/models v0.1.0\n',
    );
    await writeFile(
      'api/main.go',
      'package main\n\nimport "github.com/org/models"\n\nfunc main() {\n\tvar s models.Schema\n\t_ = s\n}\n',
    );

    const repos = {
      'libs/models': 'models',
      'services/api': 'api',
    };
    const repoPaths = new Map([
      ['libs/models', path.join(tmpDir, 'models')],
      ['services/api', path.join(tmpDir, 'api')],
    ]);

    const result = await extractGoWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
    expect(result.links[0]).toEqual({
      from: 'libs/models',
      to: 'services/api',
      type: 'custom',
      contract: 'github.com/org/models::Schema',
      providerFile: 'schema.go',
      role: 'provider',
    });
  });

  it('handles block require syntax', async () => {
    await writeFile('auth/go.mod', 'module github.com/org/auth\n\ngo 1.21\n');
    await writeFile('auth/token.go', 'package auth\n\ntype Token struct {}\n');

    await writeFile(
      'svc/go.mod',
      'module github.com/org/svc\n\ngo 1.21\n\nrequire (\n\tgithub.com/org/auth v1.0.0\n)\n',
    );
    await writeFile(
      'svc/main.go',
      'package main\n\nimport (\n\t"github.com/org/auth"\n)\n\nfunc handle() auth.Token { return auth.Token{} }\n',
    );

    const repos = { auth: 'auth', svc: 'svc' };
    const repoPaths = new Map([
      ['auth', path.join(tmpDir, 'auth')],
      ['svc', path.join(tmpDir, 'svc')],
    ]);

    const result = await extractGoWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
    expect(result.links[0].contract).toBe('github.com/org/auth::Token');
  });

  it('handles subpackage imports (module/pkg)', async () => {
    await writeFile('core/go.mod', 'module github.com/org/core\n\ngo 1.21\n');
    await writeFile('core/types/entity.go', 'package types\n\ntype Entity struct {}\n');

    await writeFile(
      'app/go.mod',
      'module github.com/org/app\n\ngo 1.21\n\nrequire github.com/org/core v0.1.0\n',
    );
    await writeFile(
      'app/main.go',
      'package main\n\nimport "github.com/org/core/types"\n\nvar e types.Entity\n',
    );

    const repos = { core: 'core', app: 'app' };
    const repoPaths = new Map([
      ['core', path.join(tmpDir, 'core')],
      ['app', path.join(tmpDir, 'app')],
    ]);

    const result = await extractGoWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
    expect(result.links[0].contract).toBe('github.com/org/core::Entity');
  });

  it.each([
    ['a major version', 'org/lib/v2', '', 'lib', 'package lib'],
    ['a folder below a major version', 'org/lib/v2', '/types', 'types', 'package types'],
    [
      'a repository name that is not the package name',
      'org/go-models',
      '',
      'models',
      'package models',
    ],
    [
      'a comment before the package name',
      'org/go-models',
      '',
      'models',
      '/*\npackage old\n*/\npackage models',
    ],
    ['a version after a dot', 'gopkg.in/yaml.v3', '', 'yaml', 'package yaml'],
    ['a package name in Chinese', 'org/model', '', '模型', 'package 模型'],
    ['files for one system only', 'org/lib/v2', '', 'lib', '//go:build linux\n\npackage lib'],
  ])('finds the types of a module with %s', async (_, modulePath, folder, name, clause) => {
    await writeFile('lib/go.mod', `module ${modulePath}\n`);
    await writeFile(`lib${folder}/config.go`, `${clause}\n\ntype Config struct {}\n`);
    // None of these files is a part of the package
    await writeFile(`lib${folder}/a_test.go`, 'package lib_test\n');
    await writeFile(`lib${folder}/a_gen.go`, '//go:build ignore\n\npackage gen\n');
    await writeFile(`lib${folder}/a_old.go`, '// +build ignore\n\npackage old\n');
    await writeFile(
      `lib${folder}/a_note.go`,
      '/*\npackage note\n*/\n//go:build ignore\n\npackage gen\n',
    );
    await writeFile(`lib${folder}/a_cmd.go`, 'package main\n');
    await writeFile(`lib${folder}/a_doc.go`, 'package documentation\n');
    await writeFile(`lib${folder}/_a.go`, 'package draft\n');
    await writeFile('app/go.mod', `module org/app\n\nrequire ${modulePath} v2.0.0\n`);
    await writeFile(
      'app/main.go',
      `package main\n\nimport "${modulePath}${folder}"\n\nvar c ${name}.Config\n`,
    );

    const result = await extractGoWorkspaceLinks(
      { lib: 'lib', app: 'app' },
      new Map(['lib', 'app'].map((repo) => [repo, path.join(tmpDir, repo)])),
    );

    expect(result.links.map((link) => link.contract)).toEqual([`${modulePath}::Config`]);
  });

  it('keeps two major versions of a module apart', async () => {
    await writeFile('v1/go.mod', 'module org/lib\n');
    await writeFile('v1/old.go', 'package lib\n\ntype Old struct {}\n');
    await writeFile('v2/go.mod', 'module org/lib/v2\n');
    await writeFile('v2/new.go', 'package lib\n\ntype New struct {}\n');
    await writeFile(
      'app/go.mod',
      'module org/app\n\nrequire (\n\torg/lib v1.0.0\n\torg/lib/v2 v2.0.0\n)\n',
    );
    await writeFile('app/old.go', 'package main\n\nimport "org/lib"\n\nvar a lib.Old\n');
    await writeFile('app/new.go', 'package main\n\nimport "org/lib/v2"\n\nvar b lib.New\n');
    await writeFile(
      'app/both.go',
      'package main\n\nimport (\n\t"org/lib"\n\tv2 "org/lib/v2"\n\t_ "org/lib/v2"\n)\n\nvar c lib.Shared\nvar d v2.Option\n',
    );

    const result = await extractGoWorkspaceLinks(
      { v1: 'v1', v2: 'v2', app: 'app' },
      new Map(['v1', 'v2', 'app'].map((repo) => [repo, path.join(tmpDir, repo)])),
    );

    expect(result.links.map((link) => `${link.from} ${link.contract}`).sort()).toEqual([
      'v1 org/lib::Old',
      'v1 org/lib::Shared',
      'v2 org/lib/v2::New',
      'v2 org/lib/v2::Option',
    ]);
  });

  it('handles replace directive with local paths', async () => {
    await writeFile('lib/go.mod', 'module github.com/org/lib\n\ngo 1.21\n');
    await writeFile('lib/config.go', 'package lib\n\ntype Config struct {}\n');

    await writeFile(
      'app/go.mod',
      'module github.com/org/app\n\ngo 1.21\n\nrequire github.com/org/lib v0.0.0\n\nreplace github.com/org/lib => ./lib\n',
    );
    await writeFile(
      'app/main.go',
      'package main\n\nimport "github.com/org/lib"\n\nvar c lib.Config\n',
    );

    const repos = { lib: 'lib', app: 'app' };
    const repoPaths = new Map([
      ['lib', path.join(tmpDir, 'lib')],
      ['app', path.join(tmpDir, 'app')],
    ]);

    const result = await extractGoWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
    expect(result.links[0].contract).toBe('github.com/org/lib::Config');
  });

  it('ignores unexported (lowercase) identifiers', async () => {
    await writeFile('lib/go.mod', 'module github.com/org/lib\n\ngo 1.21\n');
    await writeFile('lib/util.go', 'package lib\n\nfunc helper() {}\ntype Config struct {}\n');

    await writeFile(
      'app/go.mod',
      'module github.com/org/app\n\ngo 1.21\n\nrequire github.com/org/lib v0.1.0\n',
    );
    await writeFile(
      'app/main.go',
      'package main\n\nimport "github.com/org/lib"\n\nvar c lib.Config\n',
    );

    const repos = { lib: 'lib', app: 'app' };
    const repoPaths = new Map([
      ['lib', path.join(tmpDir, 'lib')],
      ['app', path.join(tmpDir, 'app')],
    ]);

    const result = await extractGoWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
    expect(result.links[0].contract).toBe('github.com/org/lib::Config');
  });

  it.each([
    ['a generator', { 'a_gen.go': '//go:build ignore\n\npackage gen', 'lib.go': 'package lib' }],
    [
      'a tools file',
      {
        'a_tools.go': '//go:build tools\n\npackage tools',
        'lib.go': '//go:build linux\n\npackage lib',
      },
    ],
    ['another system', { 'a_windows.go': 'package winlib', 'b_linux.go': 'package lib' }],
  ])('finds a package next to a file with another name for %s', async (_, files) => {
    await writeFile('lib/go.mod', 'module org/lib/v2\n');
    for (const [name, content] of Object.entries(files)) await writeFile(`lib/${name}`, content);
    await writeFile('app/go.mod', 'module org/app\n\nrequire org/lib/v2 v2.0.0\n');
    await writeFile('app/a.go', 'package main\n\nimport "org/lib/v2"\n\nvar c lib.Config\n');

    const result = await extractGoWorkspaceLinks(
      { lib: 'lib', app: 'app' },
      new Map(['lib', 'app'].map((repo) => [repo, path.join(tmpDir, repo)])),
    );

    expect(result.links.map((link) => link.contract)).toEqual(['org/lib/v2::Config']);
  });

  it.each(['"other/tools"', '"other/tools/v3"', 'tools "other/kit"'])(
    'does not take the types of %s for types of a package with a tools file',
    async (otherImport) => {
      await writeFile('lib/go.mod', 'module org/lib\n');
      await writeFile('lib/a_tools.go', '//go:build tools\n\npackage tools\n');
      await writeFile('lib/lib.go', 'package lib\n');
      await writeFile('app/go.mod', 'module org/app\n\nrequire org/lib v1.0.0\n');
      await writeFile(
        'app/a.go',
        `package main\n\nimport (\n\t"org/lib"\n\t${otherImport}\n)\n\nvar a lib.Config\nvar b tools.Hammer\n`,
      );

      const result = await extractGoWorkspaceLinks(
        { lib: 'lib', app: 'app' },
        new Map(['lib', 'app'].map((repo) => [repo, path.join(tmpDir, repo)])),
      );

      expect(result.links.map((link) => link.contract)).toEqual(['org/lib::Config']);
    },
  );

  it('finds types through the name of the import', async () => {
    await writeFile('shared/go.mod', 'module github.com/org/shared\n\ngo 1.21\n');
    await writeFile('shared/config.go', 'package shared\n\ntype Config struct {}\n');

    await writeFile(
      'app/go.mod',
      'module github.com/org/app\n\ngo 1.21\n\nrequire github.com/org/shared v0.1.0\n',
    );
    await writeFile(
      'app/main.go',
      'package main\n\nimport cfg "github.com/org/shared"\n\nvar c cfg.Config\n',
    );

    const repos = { shared: 'shared', app: 'app' };
    const repoPaths = new Map([
      ['shared', path.join(tmpDir, 'shared')],
      ['app', path.join(tmpDir, 'app')],
    ]);

    const result = await extractGoWorkspaceLinks(repos, repoPaths);

    expect(result.links.map((link) => link.contract)).toEqual(['github.com/org/shared::Config']);
  });

  it('skips repos without go.mod', async () => {
    await writeFile('js-app/package.json', '{"name": "js-app"}');

    const repos = { app: 'js-app' };
    const repoPaths = new Map([['app', path.join(tmpDir, 'js-app')]]);

    const result = await extractGoWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(0);
    expect(result.discoveredModules.size).toBe(0);
  });

  it('deduplicates identical type usage from multiple files', async () => {
    await writeFile('lib/go.mod', 'module github.com/org/lib\n\ngo 1.21\n');
    await writeFile('lib/model.go', 'package lib\n\ntype Model struct {}\n');

    await writeFile(
      'app/go.mod',
      'module github.com/org/app\n\ngo 1.21\n\nrequire github.com/org/lib v0.1.0\n',
    );
    await writeFile('app/a.go', 'package main\n\nimport "github.com/org/lib"\n\nvar x lib.Model\n');
    await writeFile('app/b.go', 'package main\n\nimport "github.com/org/lib"\n\nvar y lib.Model\n');

    const repos = { lib: 'lib', app: 'app' };
    const repoPaths = new Map([
      ['lib', path.join(tmpDir, 'lib')],
      ['app', path.join(tmpDir, 'app')],
    ]);

    const result = await extractGoWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
  });

  it('discovers multiple types from the same module', async () => {
    await writeFile('lib/go.mod', 'module github.com/org/lib\n\ngo 1.21\n');
    await writeFile(
      'lib/types.go',
      'package lib\n\ntype Request struct {}\ntype Response struct {}\n',
    );

    await writeFile(
      'app/go.mod',
      'module github.com/org/app\n\ngo 1.21\n\nrequire github.com/org/lib v0.1.0\n',
    );
    await writeFile(
      'app/main.go',
      'package main\n\nimport "github.com/org/lib"\n\nfunc handle(r lib.Request) lib.Response { return lib.Response{} }\n',
    );

    const repos = { lib: 'lib', app: 'app' };
    const repoPaths = new Map([
      ['lib', path.join(tmpDir, 'lib')],
      ['app', path.join(tmpDir, 'app')],
    ]);

    const result = await extractGoWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(2);
    const contracts = result.links.map((l) => l.contract).sort();
    expect(contracts).toEqual(['github.com/org/lib::Request', 'github.com/org/lib::Response']);
  });
  it('uses real package declarations and ignores tools, local fields, and external versions', async () => {
    await writeFile('lib/go.mod', 'module org/lib\n');
    await writeFile('lib/lib.go', 'package lib\n');
    await writeFile('lib/tools.go', '//go:build tools\n\npackage tools\n');
    await writeFile('lib/.gitnexusignore', 'hidden.go\n');
    await writeFile('lib/hidden.go', 'package hidden\n');
    await writeFile('tools/go.mod', 'module org/go-tools\n');
    await writeFile('tools/tool.go', 'package tools\ntype Hammer struct{}\n');
    await writeFile(
      'app/go.mod',
      'module org/app\nrequire (\norg/lib v1.0.0\norg/lib/v2 v2.0.0\norg/go-tools v1.0.0\n)\n',
    );
    await writeFile(
      'app/main.go',
      `package main
import (
  "org/lib"
  "org/go-tools"
  next "org/lib/v2"
)
var x tools.Hammer
var v next.Other
func run() { lib := lib.Config{}; _ = lib.Port; _ = hidden.Ghost }
`,
    );
    const result = await extractGoWorkspaceLinks(
      { lib: 'lib', tools: 'tools', app: 'app' },
      new Map(['lib', 'tools', 'app'].map((n) => [n, path.join(tmpDir, n)])),
    );
    expect(result.links.map((link) => link.contract).sort()).toEqual([
      'org/go-tools::Hammer',
      'org/lib::Config',
    ]);
  });

  it('does not attribute imports from the current nested module to a required parent', async () => {
    await writeFile('lib/go.mod', 'module org/lib\n');
    await writeFile('lib/config.go', 'package lib\ntype Config struct{}\n');
    await writeFile('app/go.mod', 'module org/lib/v2\nrequire org/lib v1.0.0\n');
    await writeFile(
      'app/main.go',
      `package main
import (
  first "org/lib"
  own "org/lib/v2/types"
)
var a first.Config
var b own.Token
`,
    );
    const result = await extractGoWorkspaceLinks(
      { lib: 'lib', app: 'app' },
      new Map(['lib', 'app'].map((n) => [n, path.join(tmpDir, n)])),
    );
    expect(result.links.map((link) => link.contract)).toEqual(['org/lib::Config']);
  });

  it('gives an external explicit alias priority over a guessed package basename', async () => {
    const links = await contractsFor({
      'lib/.gitnexusignore': 'models.generated.go\n',
      'lib/models.generated.go': 'package models\n',
      'app/main.go': `package main
import (
  "org/lib"
  lib "other/kit"
)
var x lib.Foreign
var y models.Token
`,
    });
    expect(links).toEqual([]);
  });
});
