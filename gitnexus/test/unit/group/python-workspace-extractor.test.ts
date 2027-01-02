import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { extractPythonWorkspaceLinks } from '../../../src/core/group/extractors/python-workspace-extractor.js';

describe('PythonWorkspaceExtractor', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-py-ws-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function writeFile(relPath: string, content: string) {
    const absPath = path.join(tmpDir, relPath);
    await fs.mkdir(path.dirname(absPath), { recursive: true });
    await fs.writeFile(absPath, content, 'utf-8');
  }

  function twoRepos(aDir: string, aName: string, bDir: string, bName: string) {
    return {
      repos: { [aDir]: aName, [bDir]: bName },
      repoPaths: new Map([
        [aDir, path.join(tmpDir, aDir)],
        [bDir, path.join(tmpDir, bDir)],
      ]),
    };
  }

  async function writeDatalibMyapp(appMainPy: string) {
    await writeFile(
      'lib/pyproject.toml',
      '[project]\nname = "datalib"\nversion = "0.1.0"\ndependencies = []\n',
    );
    await writeFile('lib/datalib/models.py', 'class Record: pass\n');
    await writeFile(
      'app/pyproject.toml',
      '[project]\nname = "myapp"\nversion = "0.1.0"\ndependencies = ["datalib"]\n',
    );
    await writeFile('app/myapp/main.py', appMainPy);
    return twoRepos('lib', 'datalib', 'app', 'myapp');
  }

  async function writeUtilsMyapp(appMainPy: string) {
    await writeFile(
      'lib/pyproject.toml',
      '[project]\nname = "utils"\nversion = "0.1.0"\ndependencies = []\n',
    );
    await writeFile('lib/utils/__init__.py', 'def helper(): pass\nclass Config: pass\n');
    await writeFile(
      'app/pyproject.toml',
      '[project]\nname = "myapp"\nversion = "0.1.0"\ndependencies = ["utils"]\n',
    );
    await writeFile('app/myapp/main.py', appMainPy);
    return twoRepos('lib', 'utils', 'app', 'myapp');
  }

  it('discovers cross-package imports via pyproject.toml', async () => {
    await writeFile(
      'models/pyproject.toml',
      '[project]\nname = "shared-models"\nversion = "0.1.0"\ndependencies = []\n',
    );
    await writeFile('models/shared_models/__init__.py', 'class Schema: pass\n');

    await writeFile(
      'api/pyproject.toml',
      '[project]\nname = "api-server"\nversion = "0.1.0"\ndependencies = [\n  "shared-models>=0.1.0",\n]\n',
    );
    await writeFile('api/api_server/main.py', 'from shared_models import Schema\n');

    const repos = { models: 'shared-models', api: 'api-server' };
    const repoPaths = new Map([
      ['models', path.join(tmpDir, 'models')],
      ['api', path.join(tmpDir, 'api')],
    ]);

    const result = await extractPythonWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
    expect(result.links[0]).toEqual({
      from: 'models',
      to: 'api',
      type: 'custom',
      contract: 'shared-models::Schema',
      role: 'provider',
    });
  });

  it('does not emit contracts from a nested Python virtual environment', async () => {
    await writeFile(
      'provider/pyproject.toml',
      '[project]\nname = "provider"\nversion = "0.1.0"\ndependencies = []\n',
    );
    await writeFile('provider/provider/__init__.py', 'class SecretClient: pass\n');

    await writeFile(
      'consumer/pyproject.toml',
      '[project]\nname = "consumer"\nversion = "0.1.0"\ndependencies = ["provider"]\n',
    );
    await writeFile('consumer/backend/env/pyvenv.cfg', 'home = python\n');
    await writeFile('consumer/backend/env/leaked.py', 'from provider import SecretClient\n');

    const repos = { provider: 'provider', consumer: 'consumer' };
    const repoPaths = new Map([
      ['provider', path.join(tmpDir, 'provider')],
      ['consumer', path.join(tmpDir, 'consumer')],
    ]);

    const result = await extractPythonWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(0);
  });

  it.each(["'mycore'", "'my' 'core'", "'my' # prefix\n  'core'"])(
    'discovers imports via setup.py with name=%s',
    async (name) => {
      await writeFile(
        'core/setup.py',
        `from setuptools import setup\nsetup(name=${name}, version='1.0', install_requires=[])\n`,
      );
      await writeFile('core/mycore/__init__.py', 'class Engine: pass\n');

      await writeFile(
        'app/setup.py',
        "from setuptools import setup\nsetup(name='myapp', version='1.0', install_requires=['mycore>=1.0'])\n",
      );
      await writeFile('app/myapp/run.py', 'from mycore import Engine\n');

      const repos = { core: 'mycore', app: 'myapp' };
      const repoPaths = new Map([
        ['core', path.join(tmpDir, 'core')],
        ['app', path.join(tmpDir, 'app')],
      ]);

      const result = await extractPythonWorkspaceLinks(repos, repoPaths);

      expect(result.links).toHaveLength(1);
      expect(result.links[0].contract).toBe('mycore::Engine');
    },
  );

  it('handles hyphenated package names (normalized to underscore in imports)', async () => {
    await writeFile(
      'lib/pyproject.toml',
      '[project]\nname = "my-utils"\nversion = "0.1.0"\ndependencies = []\n',
    );
    await writeFile('lib/my_utils/__init__.py', 'class Helper: pass\n');

    await writeFile(
      'svc/pyproject.toml',
      '[project]\nname = "my-service"\nversion = "0.1.0"\ndependencies = [\n  "my-utils",\n]\n',
    );
    await writeFile('svc/my_service/main.py', 'from my_utils import Helper\n');

    const repos = { lib: 'my-utils', svc: 'my-service' };
    const repoPaths = new Map([
      ['lib', path.join(tmpDir, 'lib')],
      ['svc', path.join(tmpDir, 'svc')],
    ]);

    const result = await extractPythonWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
    expect(result.links[0].contract).toBe('my-utils::Helper');
  });

  it('handles submodule imports (from pkg.sub import Class)', async () => {
    const { repos, repoPaths } = await writeDatalibMyapp('from datalib.models import Record\n');

    const result = await extractPythonWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
    expect(result.links[0].contract).toBe('datalib::Record');
  });

  it('discovers function-local imports', async () => {
    const { repos, repoPaths } = await writeDatalibMyapp(
      'def load_record():\n    from datalib.models import Record\n    return Record()\n',
    );

    const result = await extractPythonWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
    expect(result.links[0].contract).toBe('datalib::Record');
  });

  it('ignores import-shaped text inside indented docstrings', async () => {
    const { repos, repoPaths } = await writeDatalibMyapp(
      'def describe():\n    """Example:\n    from datalib.models import Record\n    """\n    return None\n',
    );

    const result = await extractPythonWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(0);
  });

  it('ignores import-shaped text inside an unclosed indented docstring', async () => {
    const { repos, repoPaths } = await writeDatalibMyapp(
      'def describe():\n    """\n    from datalib.models import Record\n',
    );

    const result = await extractPythonWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(0);
  });

  it('discovers parenthesized function-local imports', async () => {
    const { repos, repoPaths } = await writeDatalibMyapp(
      'def load_record():\n    from datalib.models import (\n        Record,\n    )\n    return Record()\n',
    );

    const result = await extractPythonWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
    expect(result.links[0].contract).toBe('datalib::Record');
  });

  it('keeps PascalCase from a function-local mixed import', async () => {
    const { repos, repoPaths } = await writeUtilsMyapp(
      'def load():\n    from utils import helper, Config\n    return Config()\n',
    );

    const result = await extractPythonWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
    expect(result.links[0].contract).toBe('utils::Config');
  });

  it('ignores snake_case imports (functions, not types)', async () => {
    const { repos, repoPaths } = await writeUtilsMyapp('from utils import helper, Config\n');

    const result = await extractPythonWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
    expect(result.links[0].contract).toBe('utils::Config');
  });

  it('skips repos without Python manifest', async () => {
    await writeFile('js-app/package.json', '{"name": "js-app"}');

    const repos = { app: 'js-app' };
    const repoPaths = new Map([['app', path.join(tmpDir, 'js-app')]]);

    const result = await extractPythonWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(0);
    expect(result.discoveredPackages.size).toBe(0);
  });

  it('deduplicates identical imports from multiple files', async () => {
    await writeFile(
      'lib/pyproject.toml',
      '[project]\nname = "shared"\nversion = "0.1.0"\ndependencies = []\n',
    );
    await writeFile('lib/shared/__init__.py', 'class Config: pass\n');

    await writeFile(
      'app/pyproject.toml',
      '[project]\nname = "myapp"\nversion = "0.1.0"\ndependencies = [\n  "shared",\n]\n',
    );
    await writeFile('app/myapp/a.py', 'from shared import Config\n');
    await writeFile('app/myapp/b.py', 'from shared import Config\n');

    const repos = { lib: 'shared', app: 'myapp' };
    const repoPaths = new Map([
      ['lib', path.join(tmpDir, 'lib')],
      ['app', path.join(tmpDir, 'app')],
    ]);

    const result = await extractPythonWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
  });

  it('handles aliased imports (from pkg import Foo as Bar)', async () => {
    await writeFile(
      'lib/pyproject.toml',
      '[project]\nname = "models"\nversion = "0.1.0"\ndependencies = []\n',
    );
    await writeFile('lib/models/__init__.py', 'class Entity: pass\n');

    await writeFile(
      'app/pyproject.toml',
      '[project]\nname = "myapp"\nversion = "0.1.0"\ndependencies = [\n  "models",\n]\n',
    );
    await writeFile('app/myapp/main.py', 'from models import Entity as BaseEntity\n');

    const repos = { lib: 'models', app: 'myapp' };
    const repoPaths = new Map([
      ['lib', path.join(tmpDir, 'lib')],
      ['app', path.join(tmpDir, 'app')],
    ]);

    const result = await extractPythonWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
    expect(result.links[0].contract).toBe('models::Entity');
  });

  it('reads optional-dependencies from pyproject.toml', async () => {
    await writeFile(
      'lib/pyproject.toml',
      '[project]\nname = "extras"\nversion = "0.1.0"\ndependencies = []\n',
    );
    await writeFile('lib/extras/__init__.py', 'class Plugin: pass\n');

    await writeFile(
      'app/pyproject.toml',
      '[project]\nname = "myapp"\nversion = "0.1.0"\ndependencies = []\n\n[project.optional-dependencies]\ndev = [\n  "extras>=0.1",\n]\n',
    );
    await writeFile('app/myapp/main.py', 'from extras import Plugin\n');

    const repos = { lib: 'extras', app: 'myapp' };
    const repoPaths = new Map([
      ['lib', path.join(tmpDir, 'lib')],
      ['app', path.join(tmpDir, 'app')],
    ]);

    const result = await extractPythonWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
    expect(result.links[0].contract).toBe('extras::Plugin');
  });

  async function contractsFor(manifest: string, text: string): Promise<string[]> {
    await writeFile('lib/pyproject.toml', '[project]\nname = "datalib"\ndependencies = []\n');
    await writeFile(`app/${manifest}`, text);
    await writeFile('app/myapp/main.py', 'from datalib.models import Record\n');
    const result = await extractPythonWorkspaceLinks(
      { lib: 'datalib', app: 'myapp' },
      new Map([
        ['lib', path.join(tmpDir, 'lib')],
        ['app', path.join(tmpDir, 'app')],
      ]),
    );
    return result.links.map((link) => link.contract);
  }

  it.each([
    [
      'pyproject.toml, literal strings before the project name',
      'pyproject.toml',
      "[project]\ndependencies = ['datalib[postgres]']\nname = 'myapp'\n",
    ],
    [
      'pyproject.toml, no extras (control)',
      'pyproject.toml',
      '[project]\nname = "myapp"\ndependencies = [\n  "uvicorn>=0.30",\n  "datalib>=1.0",\n]\n',
    ],
    [
      'pyproject.toml, an apostrophe in a comment (control)',
      'pyproject.toml',
      '[project]\nname = "myapp"\ndependencies = [\n  "uvicorn>=0.30", # don\'t pin\n  "datalib>=1.0",\n]\n',
    ],
    [
      'pyproject.toml, extras on an earlier entry',
      'pyproject.toml',
      '[project]\nname = "myapp"\ndependencies = [\n  "uvicorn[standard]>=0.30",\n  "datalib>=1.0",\n]\n',
    ],
    [
      'pyproject.toml, extras on the dependency itself',
      'pyproject.toml',
      '[project]\nname = "myapp"\ndependencies = ["datalib[postgres]>=1.0"]\n',
    ],
    [
      'setup.py, aliased setup and prefixed string literals',
      'setup.py',
      "from setuptools import setup as configure\nconfigure(name=u'myapp', install_requires=[r'datalib>=1.0'])\n",
    ],
    [
      'setup.py, module alias',
      'setup.py',
      "import setuptools as st\nst.setup(name='myapp', install_requires=[u'datalib>=1.0'])\n",
    ],
    [
      'setup.py, keyword expansion from dict',
      'setup.py',
      "from setuptools import setup\nopts = dict(name='myapp', install_requires=['datalib'])\nsetup(**opts)\n",
    ],
    [
      'setup.py, literal dictionary expansion',
      'setup.py',
      "from setuptools import setup\nsetup(**{'name':'myapp','install_requires':['datalib']})\n",
    ],
    [
      'setup.py, literal dependencies in concatenation',
      'setup.py',
      "setup(name='myapp', install_requires=['datalib>=1.0'] + extra_requires)\n",
    ],
    [
      'setup.py, distutils core imported by name',
      'setup.py',
      "from distutils import core\ncore.setup(name='myapp', install_requires=['datalib'])\n",
    ],
    [
      'setup.py, qualified distutils',
      'setup.py',
      "import distutils.core\ndistutils.core.setup(name='myapp', install_requires=['datalib'])\n",
    ],
    [
      'setup.py, aliased distutils function after an unrelated setup',
      'setup.py',
      "from distutils.core import setup as configure\nsetup()\nconfigure(name='myapp', install_requires=['datalib'])\n",
    ],
    [
      'setup.py, aliased distutils module',
      'setup.py',
      "import distutils.core as core\ncore.setup(name='myapp', install_requires=['datalib'])\n",
    ],
    [
      'setup.py, literal list passed by name',
      'setup.py',
      "from setuptools import setup\ninstall_requires = ['datalib>=1']\nsetup(name='myapp', install_requires=install_requires)\n",
    ],
    [
      'setup.py, implicit string literal concatenation',
      'setup.py',
      "project = 'myapp'\nsetup(name=project, install_requires=['data' 'lib>=1.0'])\n",
    ],
    [
      'setup.py, static package with a formatted version',
      'setup.py',
      "setup(name='myapp', install_requires=[f'datalib>={MIN_VERSION}'])",
    ],
    [
      'setup.py, adjacent strings before a formatted version',
      'setup.py',
      "setup(name='myapp', install_requires=['data' rf'lib[extra]=={version}'])",
    ],
    [
      'setup.py, global declared after the wrapper but before its call',
      'setup.py',
      "def main():\n    setup(name='myapp', install_requires=REQUIRES)\nREQUIRES = ['datalib']\nmain()",
    ],
    [
      'setup.py, wrapper concatenation with a reassigned global under the main guard',
      'setup.py',
      "base = []\ndef main():\n    setup(name='myapp', install_requires=base + ['other'])\nif __name__ == '__main__':\n    base = ['datalib']\n    main()",
    ],
    [
      'setup.py, options inside the main guard',
      'setup.py',
      "from setuptools import setup\nif __name__ == '__main__':\n    opts = dict(name='myapp', install_requires=['datalib'])\n    setup(**opts)\n",
    ],
    [
      'setup.py, unrelated nested call before project metadata',
      'setup.py',
      "from setuptools import setup as configure\ndef unused():\n    setup(name='unrelated')\nconfigure(name='myapp', install_requires=['datalib'])\n",
    ],
    [
      'setup.py, extras on an earlier entry',
      'setup.py',
      "from setuptools import setup\nsetup(\n    name='myapp',\n    install_requires=['uvicorn[standard]>=0.30', 'datalib>=1.0'],\n)\n",
    ],
    [
      'pyproject.toml, an escaped quote and a # in its marker',
      'pyproject.toml',
      '[project]\nname = "myapp"\ndependencies = ["datalib; platform_version == \\"#1 SMP\\""]\n',
    ],
    [
      'pyproject.toml, a triple-quoted string over several lines',
      'pyproject.toml',
      '[project]\nname = "myapp"\ndependencies = [\n  "uvicorn>=0.30",\n  """\ndatalib>=1.0\n""",\n]\n',
    ],
    [
      'pyproject.toml, a triple-quoted string that ends in a quote',
      'pyproject.toml',
      '[project]\nname = "myapp"\ndependencies = ["""uvicorn; python_version < "3.12"""", "datalib>=1.0"]\n',
    ],
    [
      'pyproject.toml, 150,000 entries before it',
      'pyproject.toml',
      `[project]\nname = "myapp"\ndependencies = [\n${'"uvicorn",\n'.repeat(150_000)}"datalib>=1.0"]\n`,
    ],
    [
      'setup.py, a string continued on the next line',
      'setup.py',
      "from setuptools import setup\nsetup(\n    name='myapp',\n    install_requires=['uvicorn\\\n>=0.30', 'datalib>=1.0'],\n)\n",
    ],
    [
      'setup.py, a triple-quoted string over several lines',
      'setup.py',
      "from setuptools import setup\nsetup(\n    name='myapp',\n    install_requires=['uvicorn>=0.30', '''\n        datalib>=1.0\n    '''],\n)\n",
    ],
  ])('%s', async (_name, manifest, text) => {
    expect(await contractsFor(manifest, text)).toEqual(['datalib::Record']);
  });

  it.each(['\n', '\r\n'])(
    'joins continued setup.py package names and requirements with %j',
    async (newline) => {
      const continued = 'data\\' + newline + 'lib';
      await writeFile('lib/setup.py', `setup(name='${continued}')`);
      await writeFile('app/setup.py', `setup(name='myapp', install_requires=['${continued}>=1'])`);
      await writeFile('app/main.py', 'from datalib.models import Record\n');
      const { repos, repoPaths } = twoRepos('lib', 'datalib', 'app', 'myapp');
      const result = await extractPythonWorkspaceLinks(repos, repoPaths);
      expect(result.discoveredPackages.get('lib')?.name).toBe('datalib');
      expect(result.links.map((link) => link.contract)).toEqual(['datalib::Record']);
    },
  );

  it('preserves a literal backslash and newline in a raw setup.py requirement', async () => {
    const source = "setup(name='myapp', install_requires=[r'data\\\nlib'])";
    expect(await contractsFor('setup.py', source)).toEqual([]);
  });

  it.each([
    [
      'pyproject.toml',
      '[project]\nname = "myapp"\ndependencies = [\n  "uvicorn[standard]>=0.30",\n  # "datalib>=1.0",\n]\n',
    ],
    [
      'setup.py',
      "from setuptools import setup\nsetup(\n    name='myapp',\n    install_requires=[\n        'uvicorn[standard]>=0.30',\n        # 'datalib>=1.0',\n    ],\n)\n",
    ],
  ])('ignores a commented-out dependency in %s', async (manifest, text) => {
    expect(await contractsFor(manifest, text)).toEqual([]);
  });
  it.each([
    "install_requires = ['datalib']\nsetup(name='myapp')",
    "if other:\n    opts = {'install_requires':['datalib']}\nsetup(name='myapp', **opts)",
    "deps = ['datalib']\ndeps = []\nsetup(name='myapp', install_requires=deps)",
    "deps = ['datalib']\ndeps *= 0\nsetup(name='myapp', install_requires=deps)",
    "deps = []\nsetup(name='myapp', install_requires=deps.append('datalib'))",
    "deps = ['datalib']\ndef main():\n    setup(name='myapp', install_requires=deps)\ndeps.clear()\nmain()",
    "deps = ['datalib']\ndef main():\n    setup(name='myapp', install_requires=deps)\ndeps *= 0\nmain()",
    "deps = ['datalib']\ndeps *= 0\nsetup(name='myapp', install_requires=deps + ['other'])",
    "setup(name='myapp', install_requires=[f'datalib{suffix}>=1', f'{prefix}datalib>=1'])",
    "setup(name='my' f'{suffix}', install_requires=['datalib'])",
    "deps = ['datalib']\ndef main():\n    setup(name='myapp', install_requires=deps)\ndeps = []\nmain()",
    "def main():\n    setup(name='myapp', install_requires=deps)\nmain()\ndeps = ['datalib']",
    "def main():\n    deps = []\n    setup(name='myapp', install_requires=deps)\ndeps = ['datalib']\nmain()",
    "def main(deps):\n    setup(name='myapp', install_requires=deps)\ndeps = ['datalib']\nmain([])",
    "def main():\n    if True:\n        deps = []\n    setup(name='myapp', install_requires=deps)\ndeps = ['datalib']\nmain()",
  ])('does not infer unused or out-of-scope dependencies from %s', async (source) => {
    expect(await contractsFor('setup.py', source)).toEqual([]);
  });
  it.each([
    "base = ['datalib']\nsetup(name='myapp', install_requires=base + ['other'])",
    "base = ['datalib']\ndeps = ['other'] + (base + [])\nbase = []\nsetup(name='myapp', install_requires=deps)",
    "base = ['datalib']\nbase = base + ['other']\nsetup(name='myapp', install_requires=base)",
    "base = ['datalib']\nbase += ['other']\nsetup(name='myapp', install_requires=base)",
    "base = ['other']\nbase += ['datalib']\nsetup(name='myapp', install_requires=base)",
    "base = ['datalib']\nbase *= 0\nbase = ['datalib']\nsetup(name='myapp', install_requires=base)",
  ])('resolves named lists at the point of concatenation in %s', async (source) => {
    expect(await contractsFor('setup.py', source)).toEqual(['datalib::Record']);
  });
  it.each([
    ["deps = ['datalib']\ndeps.clear()", []],
    ["deps = ['datalib']\ndeps.pop()", []],
    ["deps = ['datalib']\ndeps.remove('datalib')", []],
    ["deps = []\ndeps.append('datalib')", ['datalib::Record']],
    ["deps = []\ndeps.extend(['datalib'])", ['datalib::Record']],
    ["deps = []\ndeps.insert(0, 'datalib')", ['datalib::Record']],
    ["deps = ['datalib']\ndeps.append('other')", ['datalib::Record']],
    ["deps = ['datalib']\ndeps.clear()\ndeps.append('other')", []],
    ["deps = ['datalib']\nother.clear()", ['datalib::Record']],
    ["deps = []\ndeps.clear()\ndeps = ['datalib']", ['datalib::Record']],
  ] as const)('uses the dependency list after %s', async (source, expected) => {
    const setup = `${source}\nsetup(name='myapp', install_requires=deps)`;
    expect(await contractsFor('setup.py', setup)).toEqual(expected);
  });

  it.each([
    ["'datalib' + '>=1'", ['datalib::Record']],
    ["'data' + ('lib' + '>=1')", ['datalib::Record']],
    ["'data' 'lib' + '[extra]'", ['datalib::Record']],
    ["'datalib' + '-tools'", []],
    ["'datalib' + suffix", []],
    ["'datalib' * 2", []],
  ] as const)(
    'folds only literal string additions in the requirement %s',
    async (item, expected) => {
      const setup = `setup(name='myapp', install_requires=[${item}])`;
      expect(await contractsFor('setup.py', setup)).toEqual(expected);
    },
  );

  it.each(['main()', "if __name__ == '__main__':\n    main()"])(
    'follows a setup wrapper invoked by %s and skips dormant functions',
    async (entry) => {
      const source = `from setuptools import setup
def unused():
    setup(name='unused')
def main():
    deps = ['datalib']
    setup(name='myapp', install_requires=deps)
`;
      expect(await contractsFor('setup.py', source)).toEqual([]);
      expect(await contractsFor('setup.py', source + entry)).toEqual(['datalib::Record']);
    },
  );
  it.each(['# dependencies = ["datalib"]', '[tool.example]\ndependencies = ["datalib"]'])(
    'skips dependencies outside the project table in %s',
    async (setting) => {
      expect(await contractsFor('pyproject.toml', `[project]\nname = "app"\n${setting}\n`)).toEqual(
        [],
      );
    },
  );
});
