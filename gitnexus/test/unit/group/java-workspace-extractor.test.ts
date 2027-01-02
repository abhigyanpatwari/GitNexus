import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import * as treeRelease from '../../../src/core/tree-sitter/native-tree-release.js';
import { extractJavaWorkspaceLinks } from '../../../src/core/group/extractors/java-workspace-extractor.js';

describe('JavaWorkspaceExtractor', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-java-ws-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function writeFile(relPath: string, content: string) {
    const absPath = path.join(tmpDir, relPath);
    await fs.mkdir(path.dirname(absPath), { recursive: true });
    await fs.writeFile(absPath, content, 'utf-8');
  }

  const pomTemplate = (g: string, a: string, deps: string[] = []) => {
    const depXml = deps
      .map((d) => {
        const [gid, aid] = d.split(':');
        return `<dependency><groupId>${gid}</groupId><artifactId>${aid}</artifactId></dependency>`;
      })
      .join('\n');
    return `<project><groupId>${g}</groupId><artifactId>${a}</artifactId><dependencies>${depXml}</dependencies></project>`;
  };

  const inheritedPomTemplate = (artifactId: string, deps: string[] = []) => {
    const depXml = deps
      .map((d) => {
        const [gid, aid] = d.split(':');
        return `<dependency><groupId>${gid}</groupId><artifactId>${aid}</artifactId></dependency>`;
      })
      .join('\n');
    return `<project xmlns="http://maven.apache.org/POM/4.0.0">
      <parent>
        <groupId>com.example</groupId>
        <artifactId>parent</artifactId>
        <version>1</version>
      </parent>
      <artifactId>${artifactId}</artifactId>
      <dependencies>${depXml}</dependencies>
    </project>`;
  };

  async function extractNamed(names: string[]) {
    return extractJavaWorkspaceLinks(
      Object.fromEntries(names.map((name) => [name, name])),
      new Map(names.map((name) => [name, path.join(tmpDir, name)])),
    );
  }

  it('counts import parses before any declaration lookup', async function releasesImportTrees() {
    await writeFile('lib/pom.xml', pomTemplate('com.acme', 'auth'));
    await writeFile('app/pom.xml', pomTemplate('org.example', 'app', ['com.acme:auth']));
    await writeFile('app/src/Foo.kt', 'import java.util.List\nclass Foo');
    await writeFile('app/src/Bar.kt', 'import java.util.Map\nclass Bar');
    await writeFile('app/src/Plain.kt', 'class Plain');

    const release = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const factory = vi.spyOn(treeRelease, 'createTreeReleaser').mockReturnValue(release);
    try {
      await extractNamed(['lib', 'app']);
      expect(release).toHaveBeenCalledTimes(2);
    } finally {
      factory.mockRestore();
    }
  });

  it('skips POMs that cannot yield a child artifact identity', async () => {
    await writeFile('broken/pom.xml', '<project><unclosed');
    await writeFile('not-maven/pom.xml', '<notproject></notproject>');
    await writeFile('empty/pom.xml', '<project></project>');
    await writeFile(
      'parent-only/pom.xml',
      `<project>
        <parent>
          <groupId>com.example</groupId>
          <artifactId>parent</artifactId>
          <version>1</version>
        </parent>
      </project>`,
    );
    await writeFile('no-group/pom.xml', '<project><artifactId>orphan</artifactId></project>');

    const result = await extractNamed(['broken', 'not-maven', 'empty', 'parent-only', 'no-group']);

    expect(result.discoveredProjects.size).toBe(0);
    expect(result.links).toHaveLength(0);
    expect(result.discoveredProjects.has('parent-only')).toBe(false);
  });

  it('uses an explicit child groupId instead of its Maven parent groupId', async () => {
    await writeFile(
      'service/pom.xml',
      `<project>
        <parent>
          <groupId>com.parent</groupId>
          <artifactId>parent</artifactId>
          <version>1</version>
        </parent>
        <groupId>com.child</groupId>
        <artifactId>service</artifactId>
      </project>`,
    );

    const result = await extractJavaWorkspaceLinks(
      { service: 'service' },
      new Map([['service', path.join(tmpDir, 'service')]]),
    );

    expect(result.discoveredProjects.get('service')).toMatchObject({
      groupId: 'com.child',
      artifactId: 'service',
    });
  });

  it('still rejects genuinely duplicate effective Maven coordinates', async () => {
    await writeFile('first/pom.xml', inheritedPomTemplate('shared-lib'));
    await writeFile('second/pom.xml', inheritedPomTemplate('shared-lib'));

    const result = await extractJavaWorkspaceLinks(
      { first: 'first', second: 'second' },
      new Map([
        ['first', path.join(tmpDir, 'first')],
        ['second', path.join(tmpDir, 'second')],
      ]),
    );

    expect(result.discoveredProjects.size).toBe(1);
    expect(result.discoveredProjects.has('first')).toBe(true);
    expect(result.discoveredProjects.has('second')).toBe(false);
  });

  it('resolves Kotlin DSL named args, catalog get(), and type-safe project accessors', async () => {
    await writeFile('shared-lib/build.gradle.kts', 'group = "com.example"\n');
    await writeFile(
      'shared-lib/src/main/kotlin/com/example/shared/lib/SharedType.kt',
      'package com.example.shared.lib\nclass SharedType\n',
    );
    await writeFile('models/build.gradle.kts', 'group = "com.example"\n');
    await writeFile(
      'models/src/main/kotlin/com/example/models/User.kt',
      'package com.example.models\ndata class User(val id: Int)\n',
    );

    await writeFile(
      'app/gradle/libs.versions.toml',
      '[libraries]\nmodels = { group = "com.example", name = "models" }\n',
    );
    await writeFile(
      'app/build.gradle.kts',
      `group = "com.example"
kotlin {
  sourceSets {
    commonMain {
      dependencies {
        implementation(name = "shared-lib", group = "com.example", version = "1.0")
        implementation(projects.sharedLib)
        implementation(libs.models.get())
        ksp(libs.models)
      }
    }
  }
}
`,
    );
    await writeFile(
      'app/src/commonMain/kotlin/com/example/app/App.kt',
      'package com.example.app\nimport com.example.shared.lib.SharedType as ST\nimport com.example.models.User\nclass App(val user: User, val shared: ST)\n',
    );

    const result = await extractNamed(['shared-lib', 'models', 'app']);

    expect(result.discoveredProjects.get('app')?.deps.sort()).toEqual([
      'com.example:models',
      'com.example:shared-lib',
    ]);
    expect(result.links).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          from: 'shared-lib',
          to: 'app',
          contract: 'shared-lib::SharedType',
        }),
        expect.objectContaining({ from: 'models', to: 'app', contract: 'models::User' }),
      ]),
    );
    expect(result.links).toHaveLength(2);
  });

  it('skips repos without Java manifest', async () => {
    await writeFile('rs-app/Cargo.toml', '[package]\nname = "rapp"\n');

    const repos = { app: 'rapp' };
    const repoPaths = new Map([['app', path.join(tmpDir, 'rs-app')]]);

    const result = await extractJavaWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(0);
    expect(result.discoveredProjects.size).toBe(0);
  });

  it('links Kotlin projects whose package differs from the artifact', async () => {
    await writeFile('lib/pom.xml', pomTemplate('com.acme', 'auth-client'));
    await writeFile(
      'lib/src/main/kotlin/Models.kt',
      'package com.acme.auth\n\ndata class Token(val id: String) {\n  class Claims\n}\n\nobject Tokens\n',
    );
    await writeFile('app/pom.xml', pomTemplate('com.acme', 'app', ['com.acme:auth-client']));
    await writeFile(
      'app/src/main/kotlin/Main.kt',
      'package com.acme.app\n\nimport com.acme.auth.Token\nimport com.acme.auth.Token.Claims\nimport com.acme.auth.Tokens\nimport com.acme.auth.Missing\n\nclass Main\n',
    );

    const result = await extractNamed(['lib', 'app']);

    expect(result.links.map((link) => link.contract)).toEqual([
      'auth-client::Token',
      'auth-client::Claims',
      'auth-client::Tokens',
    ]);
  });

  it('discovers Kotlin file imports from Java projects', async () => {
    await writeFile('lib/pom.xml', pomTemplate('com.acme', 'lib'));
    await writeFile(
      'lib/src/main/kotlin/com/acme/lib/Model.kt',
      'package com.acme.lib\ndata class Model(val id: Int)\n',
    );

    await writeFile('app/pom.xml', pomTemplate('com.acme', 'app', ['com.acme:lib']));
    await writeFile(
      'app/src/main/kotlin/com/acme/app/Main.kt',
      'package com.acme.app\nimport com.acme.lib.Model\nfun main() {}\n',
    );

    const repos = { lib: 'lib', app: 'app' };
    const repoPaths = new Map([
      ['lib', path.join(tmpDir, 'lib')],
      ['app', path.join(tmpDir, 'app')],
    ]);

    const result = await extractJavaWorkspaceLinks(repos, repoPaths);

    expect(result.links).toHaveLength(1);
    expect(result.links[0].contract).toBe('lib::Model');
  });

  it.each([
    ['jvmTest', 'Token', 'class Token', 'Token'],
    ['iosSimulatorArm64Test', 'Token', 'class Token', 'Token'],
    ['main', 'Tokens.VALUE', 'object Tokens { const val VALUE = 1 }', 'Tokens'],
    ['main', 'Tokens.*', 'object Tokens { const val VALUE = 1 }', 'Tokens'],
  ])(
    'keeps the declared Kotlin owner with %s and %s',
    async (source, imported, declaration, target) => {
      await writeFile('lib/pom.xml', pomTemplate('org.example', 'auth-client'));
      await writeFile('lib/src/main/kotlin/Models.kt', `package sample.auth\n${declaration}\n`);
      await writeFile(
        'app/pom.xml',
        pomTemplate('org.example', 'app', ['org.example:auth-client']),
      );
      if (source !== 'main')
        await writeFile(`app/src/${source}/kotlin/Double.kt`, 'package sample.auth\nclass Token\n');
      await writeFile(
        'app/src/main/kotlin/App.kt',
        `package app\nimport sample.auth.${imported}\nclass App\n`,
      );
      const result = await extractNamed(['lib', 'app']);
      expect(result.links.map((l) => l.contract)).toEqual(['auth-client::' + target]);
    },
  );

  it.each(['VALUE', '*', 'parse'])(
    'prefers a declared object over a package prefix for Tokens.%s',
    async (member) => {
      await writeFile('lib/pom.xml', pomTemplate('org.example', 'auth'));
      await writeFile(
        'lib/src/main/kotlin/Models.kt',
        'package org.example.auth\nobject Tokens { const val VALUE = 1; fun parse() = 2 }\n',
      );
      await writeFile('app/pom.xml', pomTemplate('org.example', 'app', ['org.example:auth']));
      await writeFile(
        'app/src/main/kotlin/App.kt',
        `package app\nimport org.example.auth.Tokens.${member}\nclass App\n`,
      );
      const result = await extractNamed(['lib', 'app']);
      expect(result.links.map((l) => l.contract)).toEqual(['auth::Tokens']);
    },
  );

  it('pins the provider file if two packages declare the same class', async () => {
    await writeFile('lib/pom.xml', pomTemplate('com.acme', 'auth-client'));
    for (const name of ['a', 'z'])
      await writeFile(`lib/src/main/kotlin/${name}/Token.kt`, `package ${name}\nclass Token\n`);
    await writeFile('app/pom.xml', pomTemplate('org.example', 'app', ['com.acme:auth-client']));
    await writeFile('app/src/main/kotlin/App.kt', 'package app\nimport z.Token\nclass App\n');
    expect((await extractNamed(['lib', 'app'])).links).toMatchObject([
      { contract: 'auth-client::Token', providerFile: 'src/main/kotlin/z/Token.kt' },
    ]);
  });

  it('keeps a proven declaration ahead of a method with the same name in another file', async () => {
    await writeFile('lib/pom.xml', pomTemplate('com.acme', 'auth'));
    await writeFile('lib/src/main/kotlin/Models.kt', 'package p\nclass Token\n');
    await writeFile('lib/src/main/kotlin/Another.kt', 'package a\nfun Token() = 1\n');
    await writeFile('app/pom.xml', pomTemplate('org.example', 'app', ['com.acme:auth']));
    await writeFile('app/src/main/kotlin/App.kt', 'package app\nimport p.Token\nclass App\n');
    expect((await extractNamed(['lib', 'app'])).links).toMatchObject([
      { contract: 'auth::Token', providerFile: 'src/main/kotlin/Models.kt' },
    ]);
  });

  it('keeps the class line when a function in the same file shares its name', async () => {
    await writeFile('lib/pom.xml', pomTemplate('com.acme', 'auth'));
    await writeFile(
      'lib/src/main/kotlin/Models.kt',
      'package p\nclass Token\nfun Token(value: String) = value\n',
    );
    await writeFile('app/pom.xml', pomTemplate('org.example', 'app', ['com.acme:auth']));
    await writeFile('app/src/main/kotlin/App.kt', 'package app\nimport p.Token\nclass App\n');
    expect((await extractNamed(['lib', 'app'])).links).toMatchObject([
      { contract: 'auth::Token', providerFile: 'src/main/kotlin/Models.kt', providerLine: 1 },
    ]);
  });

  it('distinguishes nested classes declared in one file and keeps generated member owners', async () => {
    await writeFile('lib/pom.xml', pomTemplate('com.acme', 'auth'));
    await writeFile(
      'lib/src/main/kotlin/Models.kt',
      'package p\nclass A { class Token }\nclass Z { class Token }\n',
    );
    await writeFile('app/pom.xml', pomTemplate('org.example', 'app', ['com.acme:auth']));
    await writeFile(
      'app/src/main/kotlin/App.kt',
      'package app\nimport p.A.Token as First\nimport p.Z.Token as Last\nimport com.acme.auth.Generated.parse\nclass App\n',
    );
    const { links } = await extractNamed(['lib', 'app']);
    expect(
      links
        .filter((l) => l.contract === 'auth::Token')
        .map((l) => l.providerLine)
        .sort(),
    ).toEqual([1, 2]);
    expect(links.map((l) => l.contract)).toContain('auth::Generated');
  });

  it('blocks coordinate fallback for local and ambiguous Kotlin owners', async () => {
    for (const lib of ['auth', 'other']) {
      await writeFile(`${lib}/pom.xml`, pomTemplate('com.acme', lib));
      await writeFile(`${lib}/src/main/kotlin/Models.kt`, 'package com.acme.auth\nclass Shared\n');
    }
    await writeFile(
      'app/pom.xml',
      pomTemplate('org.example', 'app', ['com.acme:auth', 'com.acme:other']),
    );
    await writeFile('app/src/main/kotlin/Local.kt', 'package com.acme.auth\nclass Local\n');
    await writeFile(
      'app/src/main/kotlin/App.kt',
      'package app\nimport com.acme.auth.Local\nimport com.acme.auth.Shared\nclass App\n',
    );
    expect((await extractNamed(['auth', 'other', 'app'])).links).toEqual([]);
  });
});
