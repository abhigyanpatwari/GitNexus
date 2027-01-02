import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { extractElixirWorkspaceLinks } from '../../../src/core/group/extractors/elixir-workspace-extractor.js';

describe('ElixirWorkspaceExtractor', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-ex-ws-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function writeFile(relPath: string, content: string) {
    const absPath = path.join(tmpDir, relPath);
    await fs.mkdir(path.dirname(absPath), { recursive: true });
    await fs.writeFile(absPath, content, 'utf-8');
  }

  it('discovers cross-app alias imports', async () => {
    await writeFile(
      'core/mix.exs',
      'defmodule Core.MixProject do\n  use Mix.Project\n  def project do\n    [app: :core, version: "0.1.0"]\n  end\nend\n',
    );
    await writeFile('core/lib/core/schema.ex', 'defmodule Core.Schema do\nend\n');

    await writeFile(
      'web/mix.exs',
      'defmodule Web.MixProject do\n  use Mix.Project\n  def project do\n    [app: :web, version: "0.1.0"]\n  end\n  defp deps do\n    [{:core, in_umbrella: true}]\n  end\nend\n',
    );
    await writeFile(
      'web/lib/web/controller.ex',
      'defmodule Web.Controller do\n  alias Core.Schema\nend\n',
    );

    const repos = { core: 'core', web: 'web' };
    const repoPaths = new Map([
      ['core', path.join(tmpDir, 'core')],
      ['web', path.join(tmpDir, 'web')],
    ]);

    const result = await extractElixirWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
    expect(result.links[0]).toEqual({
      from: 'core',
      to: 'web',
      type: 'custom',
      contract: 'Core.Schema',
      role: 'provider',
    });
  });

  it.each([
    ['{:auth, github: "acme/auth"}', 1],
    ['{:auth, github: "acme/auth", branch: "main"}', 1],
    ['{:auth, "~> 1.0", organization: "acme"}', 1],
    ['{:auth, "~> 1.0", only: [:dev, :test], runtime: false}', 1],
    ['{:auth, "~> 1.0", [hex: :acme_auth]}', 1],
    ['{\n  :auth,\n  ">= 1.0.0",\n  override: true\n}', 1],
    ['{:plug, "~> 1.0"}, {:auth, "~> 1.0"}', 1],
    ['# {:auth, github: "acme/auth"}', 0],
    ['{:auth_client, "~> 1.0"}', 0],
    ['{:auth, @auth_version}', 1],
    ['{:auth, auth_version(), path: "../auth"}', 1],
    ['{:auth, Versions.required(:auth)}', 1],
    ['{:auth, false, path: "../auth"}', 0],
    ['{:auth, false}', 0],
    ['{:auth, true}', 0],
    ['{:auth, nil}', 0],
    ['{:auth, :enabled}', 0],
    ['{:auth, 10}', 0],
  ])('reads the dependency %j', async (dependency, links) => {
    await writeFile('auth/mix.exs', 'defmodule Auth.MixProject do\n  [app: :auth]\nend\n');
    await writeFile(
      'web/mix.exs',
      `defmodule Web.MixProject do\n  [app: :web]\n  defp deps, do: [\n${dependency}\n  ]\nend\n`,
    );
    await writeFile('web/lib/login.ex', 'defmodule Web.Login do\n  alias Auth.Token\nend\n');

    const result = await extractElixirWorkspaceLinks(
      { auth: 'auth', web: 'web' },
      new Map(['auth', 'web'].map((repo) => [repo, path.join(tmpDir, repo)])),
    );

    expect(result.links).toHaveLength(links);
  });

  it.each([
    ['an acronym', 'my_api', 'MyAPI.MixProject', 'MyAPI.Token', 'MyAPI.Token'],
    [
      'a namespace',
      'acme_auth',
      'Acme.Auth.MixProject',
      'Acme.Auth.Token.Claims',
      'Acme.Auth.Token',
    ],
    ['the old project name', 'my_api', 'MyAPI.Mixfile', 'MyAPI.Token', 'MyAPI.Token'],
    ['the default name', 'my_api', 'Build.MixProject', 'MyApi.Token', 'MyApi.Token'],
    [
      'a name that another project copied',
      'my_api',
      'Acme.MixProject',
      'MyApi.Token',
      'MyApi.Token',
    ],
  ])('finds modules with %s', async (_, app, project, module, contract) => {
    await writeFile(
      'lib/mix.exs',
      `defmodule ${project} do\n  def project, do: [app: :${app}]\nend\n`,
    );
    await writeFile(
      'acme/mix.exs',
      'defmodule Acme.MixProject do\n  def project, do: [app: :acme]\nend\n',
    );
    await writeFile(
      'web/mix.exs',
      `defmodule Web.MixProject do\n  def project, do: [app: :web, deps: deps()]\n  defp deps, do: [{:acme, "~> 1.0"}, {:${app}, "~> 1.0"}]\nend\n`,
    );
    await writeFile(
      'web/lib/alias.ex',
      `defmodule Web.A do\n  alias ${contract.split('.').slice(0, -1).join('.')}.Other\nend\n`,
    );
    await writeFile('web/lib/acme.ex', 'defmodule Web.C do\n  alias Acme.Money\nend\n');
    await writeFile('web/lib/direct.ex', `defmodule Web.B do\n  def b, do: ${module}.new()\nend\n`);

    const result = await extractElixirWorkspaceLinks(
      { acme: 'acme', lib: 'lib', web: 'web' },
      new Map(['acme', 'lib', 'web'].map((repo) => [repo, path.join(tmpDir, repo)])),
    );

    expect(result.links.map((link) => `${link.from} ${link.contract}`).sort()).toEqual(
      [
        'acme Acme.Money',
        `lib ${contract}`,
        `lib ${contract.split('.').slice(0, -1).join('.')}.Other`,
      ].sort(),
    );
  });

  it('handles grouped alias (alias MyApp.{ModA, ModB})', async () => {
    await writeFile(
      'shared/mix.exs',
      'defmodule Shared.MixProject do\n  use Mix.Project\n  def project do\n    [app: :shared, version: "0.1.0"]\n  end\nend\n',
    );
    await writeFile('shared/lib/shared/config.ex', 'defmodule Shared.Config do\nend\n');
    await writeFile('shared/lib/shared/logger.ex', 'defmodule Shared.Logger do\nend\n');

    await writeFile(
      'app/mix.exs',
      'defmodule App.MixProject do\n  use Mix.Project\n  def project do\n    [app: :app, version: "0.1.0"]\n  end\n  defp deps do\n    [{:shared, "~> 0.1"}]\n  end\nend\n',
    );
    await writeFile(
      'app/lib/app/main.ex',
      'defmodule App.Main do\n  alias Shared.{Config, Logger}\nend\n',
    );

    const repos = { shared: 'shared', app: 'app' };
    const repoPaths = new Map([
      ['shared', path.join(tmpDir, 'shared')],
      ['app', path.join(tmpDir, 'app')],
    ]);

    const result = await extractElixirWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(2);
    const contracts = result.links.map((l) => l.contract).sort();
    expect(contracts).toEqual(['Shared.Config', 'Shared.Logger']);
  });

  it('handles direct module references (no alias)', async () => {
    await writeFile(
      'auth/mix.exs',
      'defmodule Auth.MixProject do\n  use Mix.Project\n  def project do\n    [app: :auth, version: "0.1.0"]\n  end\nend\n',
    );
    await writeFile('auth/lib/auth/token.ex', 'defmodule Auth.Token do\nend\n');

    await writeFile(
      'api/mix.exs',
      'defmodule Api.MixProject do\n  use Mix.Project\n  def project do\n    [app: :api, version: "0.1.0"]\n  end\n  defp deps do\n    [{:auth, path: "../auth"}]\n  end\nend\n',
    );
    await writeFile(
      'api/lib/api/handler.ex',
      'defmodule Api.Handler do\n  def verify do\n    Auth.Token.verify()\n  end\nend\n',
    );

    const repos = { auth: 'auth', api: 'api' };
    const repoPaths = new Map([
      ['auth', path.join(tmpDir, 'auth')],
      ['api', path.join(tmpDir, 'api')],
    ]);

    const result = await extractElixirWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
    expect(result.links[0].contract).toBe('Auth.Token');
  });

  it('handles underscore app names (my_app -> MyApp)', async () => {
    await writeFile(
      'data-store/mix.exs',
      'defmodule DataStore.MixProject do\n  use Mix.Project\n  def project do\n    [app: :data_store, version: "0.1.0"]\n  end\nend\n',
    );
    await writeFile('data-store/lib/data_store/repo.ex', 'defmodule DataStore.Repo do\nend\n');

    await writeFile(
      'web/mix.exs',
      'defmodule Web.MixProject do\n  use Mix.Project\n  def project do\n    [app: :web, version: "0.1.0"]\n  end\n  defp deps do\n    [{:data_store, in_umbrella: true}]\n  end\nend\n',
    );
    await writeFile('web/lib/web/page.ex', 'defmodule Web.Page do\n  alias DataStore.Repo\nend\n');

    const repos = { store: 'data_store', web: 'web' };
    const repoPaths = new Map([
      ['store', path.join(tmpDir, 'data-store')],
      ['web', path.join(tmpDir, 'web')],
    ]);

    const result = await extractElixirWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
    expect(result.links[0].contract).toBe('DataStore.Repo');
  });

  it('skips repos without mix.exs', async () => {
    await writeFile('js-app/package.json', '{"name": "js-app"}');

    const repos = { app: 'js-app' };
    const repoPaths = new Map([['app', path.join(tmpDir, 'js-app')]]);

    const result = await extractElixirWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(0);
    expect(result.discoveredApps.size).toBe(0);
  });

  it('deduplicates identical module refs from multiple files', async () => {
    await writeFile(
      'lib/mix.exs',
      'defmodule Lib.MixProject do\n  use Mix.Project\n  def project do\n    [app: :lib, version: "0.1.0"]\n  end\nend\n',
    );
    await writeFile('lib/lib/lib/config.ex', 'defmodule Lib.Config do\nend\n');

    await writeFile(
      'app/mix.exs',
      'defmodule App.MixProject do\n  use Mix.Project\n  def project do\n    [app: :app, version: "0.1.0"]\n  end\n  defp deps do\n    [{:lib, "~> 0.1"}]\n  end\nend\n',
    );
    await writeFile('app/lib/app/a.ex', 'defmodule App.A do\n  alias Lib.Config\nend\n');
    await writeFile('app/lib/app/b.ex', 'defmodule App.B do\n  alias Lib.Config\nend\n');

    const repos = { lib: 'lib', app: 'app' };
    const repoPaths = new Map([
      ['lib', path.join(tmpDir, 'lib')],
      ['app', path.join(tmpDir, 'app')],
    ]);

    const result = await extractElixirWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
  });

  it('collapses nested submodules to top-level module contract', async () => {
    await writeFile(
      'core/mix.exs',
      'defmodule Core.MixProject do\n  use Mix.Project\n  def project do\n    [app: :core, version: "0.1.0"]\n  end\nend\n',
    );
    await writeFile('core/lib/core/auth/token.ex', 'defmodule Core.Auth.Token do\nend\n');
    await writeFile('core/lib/core/auth/session.ex', 'defmodule Core.Auth.Session do\nend\n');

    await writeFile(
      'web/mix.exs',
      'defmodule Web.MixProject do\n  use Mix.Project\n  def project do\n    [app: :web, version: "0.1.0"]\n  end\n  defp deps do\n    [{:core, in_umbrella: true}]\n  end\nend\n',
    );
    await writeFile(
      'web/lib/web/ctrl.ex',
      'defmodule Web.Ctrl do\n  alias Core.Auth.Token\n  alias Core.Auth.Session\nend\n',
    );

    const repos = { core: 'core', web: 'web' };
    const repoPaths = new Map([
      ['core', path.join(tmpDir, 'core')],
      ['web', path.join(tmpDir, 'web')],
    ]);

    const result = await extractElixirWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
    expect(result.links[0].contract).toBe('Core.Auth');
  });

  it('does not produce false positives from module references in comments', async () => {
    await writeFile(
      'auth/mix.exs',
      'defmodule Auth.MixProject do\n  use Mix.Project\n  def project do\n    [app: :auth, version: "0.1.0"]\n  end\nend\n',
    );
    await writeFile('auth/lib/auth/token.ex', 'defmodule Auth.Token do\nend\n');

    await writeFile(
      'api/mix.exs',
      'defmodule Api.MixProject do\n  use Mix.Project\n  def project do\n    [app: :api, version: "0.1.0"]\n  end\n  defp deps do\n    [{:auth, path: "../auth"}]\n  end\nend\n',
    );
    await writeFile(
      'api/lib/api/handler.ex',
      'defmodule Api.Handler do\n  # See Auth.Token for details\n  # Auth.Token.verify() is deprecated\n  def handle, do: :ok\nend\n',
    );

    const repos = { auth: 'auth', api: 'api' };
    const repoPaths = new Map([
      ['auth', path.join(tmpDir, 'auth')],
      ['api', path.join(tmpDir, 'api')],
    ]);

    const result = await extractElixirWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(0);
  });

  it('handles git and path deps alongside umbrella deps', async () => {
    await writeFile(
      'utils/mix.exs',
      'defmodule Utils.MixProject do\n  use Mix.Project\n  def project do\n    [app: :utils, version: "0.1.0"]\n  end\nend\n',
    );
    await writeFile('utils/lib/utils/helper.ex', 'defmodule Utils.Helper do\nend\n');

    await writeFile(
      'svc/mix.exs',
      'defmodule Svc.MixProject do\n  use Mix.Project\n  def project do\n    [app: :svc, version: "0.1.0"]\n  end\n  defp deps do\n    [{:utils, git: "https://github.com/org/utils.git"}]\n  end\nend\n',
    );
    await writeFile(
      'svc/lib/svc/worker.ex',
      'defmodule Svc.Worker do\n  alias Utils.Helper\nend\n',
    );

    const repos = { utils: 'utils', svc: 'svc' };
    const repoPaths = new Map([
      ['utils', path.join(tmpDir, 'utils')],
      ['svc', path.join(tmpDir, 'svc')],
    ]);

    const result = await extractElixirWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
    expect(result.links[0].contract).toBe('Utils.Helper');
  });
  it('ignores settings, release tuples, comments and unrelated build modules', async () => {
    await writeFile('auth/mix.exs', 'defmodule Build.MixProject do\n [app: :auth]\nend');
    await writeFile(
      'web/mix.exs',
      `defmodule Web.MixProject do
      def project, do: [app: :web, releases: [{:web, [include_executables_for: [:unix]]}],
        custom: {:auth, [enabled: true]}, deps: []] # {:auth, github: "other/auth"}
    end`,
    );
    await writeFile('web/lib/login.ex', 'defmodule Web.Login do\n alias Auth.Token\nend');
    const paths = new Map(['auth', 'web'].map((repo) => [repo, path.join(tmpDir, repo)]));
    const scan = () => extractElixirWorkspaceLinks({ auth: 'auth', web: 'web' }, paths);
    expect((await scan()).links).toEqual([]);
    await writeFile('web/mix.exs', '[app: :web, deps: [{:auth, github: "org/auth"}]]');
    await writeFile('web/lib/login.ex', 'alias Build.Controller');
    expect((await scan()).links).toEqual([]);
  });

  it('preserves references to the consuming app even if a dependency claims the same namespace', async () => {
    await writeFile('auth/mix.exs', 'defmodule Web.MixProject do\n [app: :auth]\nend');
    await writeFile('auth/lib/utils.ex', 'defmodule Web.Utils do\nend');
    await writeFile('web/mix.exs', '[app: :web, deps: [{:auth,"1"}]]');
    await writeFile('web/lib/login.ex', 'defmodule Web.Login do\n Web.Router.run()\nend');
    const result = await extractElixirWorkspaceLinks(
      { auth: 'auth', web: 'web' },
      new Map(['auth', 'web'].map((n) => [n, path.join(tmpDir, n)])),
    );
    expect(result.links).toEqual([]);
  });

  it('keeps dependencies after nested blocks and skips character and sigil literals', async () => {
    await writeFile('auth/mix.exs', '[app: :auth]');
    await writeFile(
      'web/mix.exs',
      `defmodule Web.MixProject do
 def project, do: [app: :web, deps: deps()]
 defp deps do
   env = if enabled?() do
     :dev
   end
   [{:auth, path: "../auth", only: env}]
 end
end`,
    );
    await writeFile(
      'web/lib/login.ex',
      `defmodule Web.Login do
 def quote, do: ?"
 def matcher, do: ~r/Auth.Token/
 def text, do: ~S|Auth.Hidden|
 def msg, do: ~s[#{Auth.User.name()}]
 alias Auth.Visible
end`,
    );
    const result = await extractElixirWorkspaceLinks(
      { web: 'web', auth: 'auth' },
      new Map(['web', 'auth'].map((n) => [n, path.join(tmpDir, n)])),
    );
    expect(result.links.map((l) => l.contract).sort()).toEqual(['Auth.User', 'Auth.Visible']);
  });
  it.each([
    [
      '@libraries [{:auth, path: "../auth"}]\n def project, do: [app: :web, deps: @libraries]',
      true,
    ],
    ['@base [{:auth, "~> 1"}]\n @all @base ++ []\n def project, do: [app: :web, deps: @all]', true],
    ['@libraries ([{:auth, "~> 1"}])\n def project, do: [app: :web, deps: @libraries]', true],
    [
      '@libraries Enum.concat([[{:auth, "~> 1"}]])\n def project, do: [app: :web, deps: @libraries]',
      true,
    ],
    [
      '@libraries Enum.concat([], [{:auth, "~> 1"}])\n def project, do: [app: :web, deps: @libraries]',
      true,
    ],
    [
      '@base []\n @libraries Enum.concat([@base, [{:auth, "~> 1"}]])\n def project, do: [app: :web, deps: @libraries]',
      true,
    ],
    [
      '@libraries Enum.concat([[{:other, "~> 1", env: [{:auth, "nested"}]}]])\n def project, do: [app: :web, deps: @libraries]',
      false,
    ],
    [
      '@base []\n @extra Enum.concat([], [{:auth, "~> 1"}])\n def project, do: [app: :web, deps: @base]',
      false,
    ],
    [
      '@base [{:auth, "~> 1"}]\n @all (@base ++ [])\n def project, do: [app: :web, deps: @all]',
      true,
    ],
    ['@base []\n @extra ([{:auth, "~> 1"}])\n def project, do: [app: :web, deps: @base]', false],
    [
      '@base []\n @extra @base ++ [{:auth, "~> 1"}]\n def project, do: [app: :web, deps: @base]',
      false,
    ],
    [
      'def project, do: [app: :web, deps: deps()]\n defp deps do\n version = "~> 1.0"\n [{:auth, version, path: "../auth"}]\n end',
      true,
    ],
    [
      'def project, do: [app: :web, deps: deps()]\n defp deps do\n version = "~> 1.0"\n [{:auth, version}]\n end',
      true,
    ],
    [
      'def project, do: [app: :web, deps: common_deps()]\n defp common_deps, do: [{:auth, "~> 1"}]',
      true,
    ],
    [
      'def project, do: [app: :web, deps: deps()]\n defp deps, do: if(Mix.env() == :prod, do: prod_deps, else: dev_deps)\n defp prod_deps, do: [{:auth, "~> 1"}]\n defp dev_deps, do: []',
      true,
    ],
    [
      'def project, do: [app: :web, deps: deps()]\n defp deps, do: if(Mix.env() == :prod, do: prod_deps, else: dev_deps)\n defp prod_deps, do: []\n defp dev_deps, do: [{:auth, "~> 1"}]',
      true,
    ],
    [
      'def project, do: [app: :web, deps: choose(:unused, Other.unused)]\n defp unused, do: [{:auth, "~> 1"}]',
      false,
    ],
    [
      'def project, do: [app: :web, deps: deps()]\n defp deps, do: common() ++ extra()\n defp common, do: [{:auth, "~> 1"}]\n defp extra, do: []',
      true,
    ],
    [
      'def project, do: [app: :web, deps: base_deps() ++ extra_deps()]\n defp base_deps, do: []\n defp extra_deps, do: [{:auth, "~> 1"}]',
      true,
    ],
    [
      '@extra [{:auth, "~> 1"}]\n def project, do: [app: :web, deps: (base([], []) ++\n @extra)]\n defp base(_, _), do: []',
      true,
    ],
    ['def project, do: [app: :web, deps: base() ++ [{:auth, "~> 1"}]]\n defp base, do: []', true],
    [
      'def project, do: [app: :web, deps: base() ++ [], aliases: aliases()]\n defp base, do: []\n defp aliases, do: [{:auth, "mix test"}]',
      false,
    ],
    [
      'def project, do: [app: :web, deps: deps()]\n defp deps, do: helper()\n defp helper, do: deps()\n defp unused, do: [{:auth, "~> 1"}]',
      false,
    ],
    [
      'def project, do: [app: :web, deps: deps()]\n defp deps do\n stage = :end\n [{:auth, "1"}]\n end',
      true,
    ],
    ['@unused [{:auth, "~> 1"}]\n def project, do: [app: :web, deps: []]', false],
  ] as const)('follows only reachable Mix dependencies in %s', async (body, matched) => {
    await writeFile('auth/mix.exs', '[app: :auth]');
    await writeFile('web/mix.exs', `defmodule Web.MixProject do\n ${body}\nend`);
    await writeFile('web/lib/login.ex', 'alias Auth.Token');
    const result = await extractNamed(['auth', 'web']);
    expect(result.links.map((l) => l.contract)).toEqual(matched ? ['Auth.Token'] : []);
  });

  async function extractNamed(names: string[]) {
    return extractElixirWorkspaceLinks(
      Object.fromEntries(names.map((n) => [n, n])),
      new Map(names.map((n) => [n, path.join(tmpDir, n)])),
    );
  }

  it.each([
    '@moduledoc """\n A literal " quote and Auth.Hidden\n """\n alias Auth.Token',
    '@doc ~S"""\n " Auth.Hidden.call() "\n """\n alias Auth.Token',
    '@text ~s((example\\) Auth.Hidden)\n alias Auth.Token',
    '@text ~s((example)\n alias Auth.Token',
    String.raw`@quote ?\"` + '\n alias Auth.Token',
    'def first, do: (alias Other.Auth; Auth.ignore())\n def second, do: Auth.Token.check()',
    'defmacro first, do: (alias Other.Auth; :ok)\n def second, do: Auth.Token.check()',
    'defmacrop first, do: (alias Other.Auth; :ok)\n def second, do: Auth.Token.check()',
    'if ok do\n alias Other.Auth\n Auth.Hidden.check()\nelse\n Auth.Token.check()\nend',
    'if flag, do: (alias Other.Auth; Auth.Hidden.check())\n Auth.Token.check()',
    'unless flag, do: (alias Other.Auth; Auth.Hidden.check()), else: Auth.Token.check()',
    'if(flag, do: (alias Other.Auth; Auth.Hidden.check()))\n Auth.Token.check()',
    'def run(flag), do: (alias Other.Auth; if flag, do: :ok, else: Auth.Hidden.check())\n def next, do: Auth.Token.check()',
    'case x do :one -> alias Other.Auth; Auth.Hidden.check(); :two -> Auth.Token.check() end',
    'cond do\n first? -> alias Other.Auth\n true -> Auth.Token.check()\nend',
    'receive do\n :one -> alias Other.Auth\n :two -> Auth.Token.check()\nend',
    'alias Web.Auth\n cond do\n first? -> alias Other.Auth\n true -> Auth.Hidden.check()\nend\n Elixir.Auth.Token.check()',
    'case x do\n :one -> alias Other.Auth\n %Auth.Token{} -> :two\nend',
    'case x do\n :one -> alias Other.Auth; Enum.map(xs, fn x -> Auth.Hidden.check(x) end)\n :do -> Auth.Token.check()\nend',
    'alias Web.Auth\n case x do\n :one -> alias Other.Auth\n :two -> Auth.Hidden.check()\nend\n Elixir.Auth.Token.check()',
    'alias Web.Auth\n @spec run((term() -> term())) :: term()\n def run(f), do: f.(Auth.Hidden)\n alias Elixir.Auth.Token',
    'alias Web.Auth\n if ok do\n alias Other.Auth\nelse\n Auth.Hidden.check()\nend\n Elixir.Auth.Token.check()',
    'def state, do: :Auth\n alias Auth.Token',
  ])('only links executable, in-scope references in %s', async (source) => {
    await writeFile('auth/mix.exs', '[app: :auth]');
    await writeFile('web/mix.exs', '[app: :web, deps: [{:auth, "~> 1"}]]');
    await writeFile('web/lib/login.ex', `defmodule Web.Login do\n ${source}\nend`);
    expect((await extractNamed(['auth', 'web'])).links.map((l) => l.contract)).toEqual([
      'Auth.Token',
    ]);
  });

  it('distinguishes character literals from module references', async () => {
    await writeFile('a/mix.exs', '[app: :a]');
    await writeFile('web/mix.exs', '[app: :web, deps: [{:a, "1"}]]');
    await writeFile(
      'web/lib/login.ex',
      'defmodule Web.Login do\n def code, do: ?A\n def ready?, do: A.Token.ready?()\nend',
    );
    expect((await extractNamed(['a', 'web'])).links.map((link) => link.contract)).toEqual([
      'A.Token',
    ]);
  });

  it('prefers a declared project namespace over another dependency’s inferred prefix', async () => {
    await writeFile('one/mix.exs', 'defmodule Two.MixProject do\n [app: :one]\nend');
    await writeFile('one/lib/token.ex', 'defmodule Two.Token do\nend');
    await writeFile('two/mix.exs', 'defmodule Other.MixProject do\n [app: :two]\nend');
    await writeFile('two/lib/helper.ex', 'defmodule Other.Helper do\nend');
    await writeFile('web/mix.exs', '[app: :web, deps: [{:one,"1"}, {:two,"1"}]]');
    await writeFile('web/lib/login.ex', 'alias Two.Token');
    expect((await extractNamed(['one', 'two', 'web'])).links).toMatchObject([
      { from: 'one', contract: 'Two.Token' },
    ]);
  });

  it('uses the longest full module name for root calls and never links its suffix', async () => {
    const names = ['acme', 'auth', 'acme_auth', 'web'];
    await writeFile('acme/mix.exs', '[app: :acme]');
    await writeFile('auth/mix.exs', '[app: :auth]');
    await writeFile(
      'acme_auth/mix.exs',
      'defmodule Acme.Auth.MixProject do\n [app: :acme_auth]\nend',
    );
    await writeFile(
      'web/mix.exs',
      '[app: :web, deps: [{:auth, "1"}, {:acme, "1"}, {:acme_auth, "1"}]]',
    );
    await writeFile(
      'web/lib/login.ex',
      'alias Acme.Auth.Token\nalias Acme.Auth, as: Auth\nAuth.verify()\nAuth.Token.new()\nAcme.Auth.verify()\n',
    );
    const result = await extractElixirWorkspaceLinks(
      Object.fromEntries(names.map((n) => [n, n])),
      new Map(names.map((n) => [n, path.join(tmpDir, n)])),
    );
    expect(result.links.map((l) => [l.from, l.contract])).toEqual([
      ['acme_auth', 'Acme.Auth.Token'],
      ['acme_auth', 'Acme.Auth'],
    ]);
  });

  it('prefers a declared dependency namespace over an inferred local app name', async () => {
    await writeFile(
      'one/mix.exs',
      'defmodule Two.MixProject do\n def project, do: [app: :one]\nend',
    );
    await writeFile('one/lib/token.ex', 'defmodule Two.Token do\nend');
    await writeFile(
      'two/mix.exs',
      'defmodule Client.MixProject do\n def project, do: [app: :two, deps: [{:one, "1"}]]\nend',
    );
    await writeFile('two/lib/login.ex', 'defmodule Client.Login do\n alias Two.Token\nend');
    const result = await extractElixirWorkspaceLinks(
      { one: 'one', two: 'two' },
      new Map(['one', 'two'].map((name) => [name, path.join(tmpDir, name)])),
    );
    expect(result.links.map(({ from, to, contract }) => [from, to, contract])).toEqual([
      ['one', 'two', 'Two.Token'],
    ]);
  });

  it.each([
    'defp deps, do: extra_deps(Mix.env())\n  defp extra_deps(_env), do: [{:auth, "1"}]',
    'defp deps, do: common() ++ [{:auth, path: "../auth"}]',
    'def deps do\n    chosen = [{:auth, "1"}]\n    chosen\n  end',
  ])('keeps dependencies in %s and executable interpolations', async (definition) => {
    await writeFile('auth/mix.exs', '[app: :auth]');
    await writeFile(
      'web/mix.exs',
      `defmodule Web.MixProject do\n def project, do: [app: :web, deps: deps()]\n  ${definition}\nend`,
    );
    await writeFile(
      'web/lib/login.ex',
      `defmodule Web.Login do
  def call, do: "Auth.Hidden #{Auth.Token.issue()} #{Elixir.Auth.User.name()}"
  def ignored, do: "\\#{Auth.Skipped.fetch()}"
end`,
    );
    const result = await extractElixirWorkspaceLinks(
      { auth: 'auth', web: 'web' },
      new Map(['auth', 'web'].map((n) => [n, path.join(tmpDir, n)])),
    );
    expect(result.links.map((l) => l.contract).sort()).toEqual(['Auth.Token', 'Auth.User']);
  });

  it.each([
    'def first, do: :ok',
    'def first, do: (\n alias Web.Auth\n Auth.Hidden.check()\n)',
    'def first, do: :ok; :done',
  ])('keeps module aliases after %s', async (definition) => {
    await writeFile('auth/mix.exs', '[app: :auth]');
    await writeFile('web/mix.exs', '[app: :web, deps: [{:auth, "1"}]]');
    await writeFile(
      'web/lib/login.ex',
      `defmodule Web.Login do
  ${definition}
  alias Web.Auth
  def second, do: Auth.Token.check()
  def third, do: Elixir.Auth.Real.check()
end`,
    );
    expect((await extractNamed(['auth', 'web'])).links.map((l) => l.contract)).toEqual([
      'Auth.Real',
    ]);
  });

  it('scopes implicit aliases and preserves explicit root references', async () => {
    const names = ['auth', 'other', 'web'];
    await writeFile('auth/mix.exs', '[app: :auth]');
    await writeFile('other/mix.exs', '[app: :other]');
    await writeFile('web/mix.exs', '[app: :web, deps: [{:auth, "1"}, {:other, "1"}]]');
    await writeFile(
      'web/lib/one.ex',
      `defmodule One do
  alias Other.Auth
  Auth.sign()
  Elixir.Auth.Real.check()
end
defmodule Two do
  Auth.Next.call()
end`,
    );
    const result = await extractElixirWorkspaceLinks(
      Object.fromEntries(names.map((n) => [n, n])),
      new Map(names.map((n) => [n, path.join(tmpDir, n)])),
    );
    expect(result.links.map((l) => l.contract).sort()).toEqual([
      'Auth.Next',
      'Auth.Real',
      'Other.Auth',
    ]);
  });
});
