import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { buildEnvironment } = require('../../scripts/rebuild-bundled-grammar-prebuilds.cjs') as {
  buildEnvironment: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
};

describe('bundled grammar rebuild environment', () => {
  it('keeps compiler and flag overrides out of the recorded GCC build', () => {
    const inherited = {
      PATH: '/usr/bin:/bin',
      HOME: '/home/builder',
      CC: 'clang',
      CXX: 'clang++',
      CC_target: 'clang',
      CXX_target: 'clang++',
      LINK_target: 'clang++',
      CFLAGS: '-O1',
      CXXFLAGS: '-O1',
      CPPFLAGS: '-DOVERRIDE',
      LDFLAGS: '-fuse-ld=lld',
      MAKEFLAGS: 'CC=clang',
      GYP_DEFINES: 'clang=1',
    };

    expect(buildEnvironment(inherited)).toEqual({
      PATH: inherited.PATH,
      HOME: inherited.HOME,
      CC: 'gcc',
      CXX: 'g++',
    });
    expect(inherited.CC).toBe('clang');
  });

  it('rejects PREBUILDS_ONLY when it skips the rebuilt runtime', ({ onTestFinished }) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'gitnexus-runtime-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const prebuild = `prebuilds/${process.platform}-${process.arch}/tree-sitter.node`;
    const source = require.resolve(`tree-sitter/${prebuild}`);
    const binary = path.join(dir, 'build/Release/tree_sitter_runtime_binding.node');
    // Both copies can parse. Only the path distinguishes the one under test.
    for (const file of [binary, path.join(dir, prebuild)]) {
      mkdirSync(path.dirname(file), { recursive: true });
      copyFileSync(source, file);
    }

    // node-gyp-build reads PREBUILDS_ONLY at module load time.
    const probe = (prebuildsOnly?: string) =>
      spawnSync(
        process.execPath,
        [
          '-e',
          `const { verifyBindings } = require('./scripts/rebuild-bundled-grammar-prebuilds.cjs');
           verifyBindings(process.cwd(), [{ entry: { name: 'tree-sitter' }, binary: process.argv[1] }]);`,
          binary,
        ],
        {
          cwd: path.resolve(import.meta.dirname, '../..'),
          env: { ...process.env, TREE_SITTER_PREBUILD: dir, PREBUILDS_ONLY: prebuildsOnly },
          encoding: 'utf8',
          timeout: 10_000,
        },
      );
    const normal = probe();
    expect(normal.status, normal.stderr).toBe(0);
    const forced = probe('1');
    expect(forced.status).toBe(1);
    expect(forced.stderr).toContain(`tree-sitter did not load the rebuilt runtime: ${binary}`);
  });
});
