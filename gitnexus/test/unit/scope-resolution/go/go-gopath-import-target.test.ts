import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { resolveGoImportTarget } from '../../../../src/core/ingestion/languages/go/import-target.js';
import { captureGoWorkspaceConfig } from '../../../../src/core/ingestion/languages/go/workspace-config.js';

describe('Go single-component GOPATH imports', () => {
  it('imports all package files directly below the source root', () => {
    const files = new Set([
      'main.go',
      'models/user.go',
      'nested/models/decoy.go',
      'models/repo.go',
      'models/spec_test.go',
    ]);
    expect(resolveGoImportTarget('models', 'main.go', files)).toEqual([
      'models/user.go',
      'models/repo.go',
    ]);
  });

  it('recognizes the src directory of an indexed GOPATH', () => {
    const files = new Set(['src/app/main.go', 'src/models/user.go', 'other/models/decoy.go']);
    expect(resolveGoImportTarget('models', 'src/app/main.go', files)).toEqual([
      'src/models/user.go',
    ]);
  });

  it('declines two possible source roots and unrelated suffix matches', () => {
    const files = new Set(['models/a.go', 'src/models/b.go', 'src/app/main.go']);
    expect(resolveGoImportTarget('models', 'src/app/main.go', files)).toBeNull();
    expect(resolveGoImportTarget('unrelated/models', 'src/app/main.go', files)).toBeNull();
    expect(resolveGoImportTarget('models', 'main.go', new Set(['nested/models/a.go']))).toBeNull();
  });

  it('uses the root package for a command directly at GOPATH/src', () => {
    const files = new Set(['main.go', 'models/root.go', 'vendor/models/decoy.go']);
    expect(resolveGoImportTarget('models', 'main.go', files)).toEqual(['models/root.go']);
  });

  it('uses the nearest vendor package before the source-root namesake', () => {
    const files = new Set([
      'src/models/root.go',
      'src/app/vendor/models/near.go',
      'src/app/run/main.go',
    ]);
    expect(resolveGoImportTarget('models', 'src/app/run/main.go', files)).toEqual([
      'src/app/vendor/models/near.go',
    ]);
  });

  it.each(['app/main.go', 'app/source_test.go'])(
    'skips the root namesake of an excluded vendor package from %s',
    async (fromFile) => {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'gn-go-bare-vendor-'));
      onTestFinished(() => rm(dir, { recursive: true, force: true }));
      await mkdir(path.join(dir, 'app/vendor/models'), { recursive: true });
      await writeFile(path.join(dir, 'app/vendor/models/model.go'), 'package models');
      await mkdir(path.join(dir, 'app/vendor/other'));
      await writeFile(path.join(dir, 'app/vendor/other/README'), 'assets');
      const files = new Set([fromFile, 'models/root.go', 'other/root.go']);
      await Promise.all(
        [...files].map(async (file) => {
          await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
          await writeFile(path.join(dir, file), 'package ' + path.dirname(file));
        }),
      );
      const config = await captureGoWorkspaceConfig(dir, [...files]);
      expect(resolveGoImportTarget('models', fromFile, files, config)).toBeNull();
      expect(resolveGoImportTarget('other', fromFile, files, config)).toEqual(['other/root.go']);
    },
  );

  it.each(['fmt', 'time', 'unsafe', 'C'])('does not redirect %s to a local directory', (name) => {
    const files = new Set(['main.go', `${name}/lookalike.go`]);
    expect(resolveGoImportTarget(name, 'main.go', files)).toBeNull();
  });

  it('requires a module import path when the importer belongs to a module', () => {
    const files = new Set(['main.go', 'models/user.go']);
    const config = { modules: [{ modulePath: 'example.com/app', dir: '' }], workFiles: [] };
    expect(resolveGoImportTarget('models', 'main.go', files, config)).toBeNull();
    expect(resolveGoImportTarget('example.com/app/models', 'main.go', files, config)).toEqual([
      'models/user.go',
    ]);
  });
});
