import { describe, expect, it } from 'vitest';
import {
  collectResolutionGroupFiles,
  hasResolutionGroups,
} from '../../src/core/incremental/resolution-groups.js';

describe('incremental resolution groups', () => {
  it('refreshes Java across directories when an unmentioned package type changes or is deleted', () => {
    const javaFiles = ['models/Foo.java', 'generated/Mid.java', 'app/A.java'];
    const mixed = [...javaFiles, 'models/Other.py', 'models/Other.ts'];
    for (const changed of ['generated/Mid.java', 'removed/Base.java', 'New.java']) {
      expect(collectResolutionGroupFiles([changed], mixed)).toEqual(new Set(javaFiles));
    }
  });

  it.each([
    ['C#', ['App/Client.cs', 'App/AppHelper.cs', 'Lib/LibHelper.cs'], 'App/Removed.cs'],
    [
      'Kotlin',
      ['app/Client.kt', 'app/AppHelper.kt', 'lib/LibHelper.kt', 'build.gradle.kts'],
      'app/Removed.kt',
    ],
  ])(
    'refreshes every %s file when a namespace or package member is changed or deleted',
    (_label, members, deleted) => {
      const mixed = [...members, 'models/Foo.java', 'web/app.ts'];
      for (const changed of [members[1], deleted]) {
        expect(collectResolutionGroupFiles([changed], mixed)).toEqual(new Set(members));
      }
    },
  );

  const files = [
    'pkg/value_linux.go',
    'pkg/method.go',
    'pkg/internal_test.go',
    'pkg/external_test.go',
    'pkg/other.ts',
    'pkg/sub/value.go',
    'elsewhere/value.go',
  ];

  it('includes current package siblings when the changed path was deleted', () => {
    expect(collectResolutionGroupFiles(['pkg/value_windows.go'], files)).toEqual(
      new Set(files.slice(0, 4)),
    );
  });

  it('groups added and edited members without crossing directories or languages', () => {
    const changed = ['pkg/value_linux.go', 'pkg/method.go', 'pkg/new.go', 'elsewhere/value.go'];
    expect(collectResolutionGroupFiles(changed, [...files, 'pkg/new.go'])).toEqual(
      new Set([...files.slice(0, 4), 'pkg/new.go', 'elsewhere/value.go']),
    );
  });

  it('does not expand files whose provider has no resolution grouping hook', () => {
    expect(collectResolutionGroupFiles(['pkg/other.ts', 'pkg/README.md'], files)).toEqual(
      new Set(),
    );
    expect(collectResolutionGroupFiles([], files)).toEqual(new Set());
  });

  it('supports root packages and normalized directory keys for Windows paths', () => {
    expect(collectResolutionGroupFiles(['removed.go'], ['method.go', 'sub/method.go'])).toEqual(
      new Set(['method.go']),
    );
    expect(collectResolutionGroupFiles(['pkg\\removed.go'], files)).toEqual(
      new Set(files.slice(0, 4)),
    );
  });

  it.each([
    ['a Java file', ['web/app.ts', 'models/Foo.java'], true],
    ['a Go file', ['pkg/method.go'], true],
    ['a C# file', ['web/app.ts', 'App/Client.cs'], true],
    ['a Kotlin file', ['web/app.ts', 'app/Client.kt'], true],
    ['only languages without a group', ['web/app.ts', 'models/other.py', 'README.md'], false],
    ['no files', [], false],
  ])('reports whether a repository with %s has a resolution group', (_label, paths, expected) => {
    expect(hasResolutionGroups(paths)).toBe(expected);
  });
});
