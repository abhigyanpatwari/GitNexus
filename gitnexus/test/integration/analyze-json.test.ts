import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const cli = fileURLToPath(new URL('../../dist/cli/index.js', import.meta.url));

it.each([0, 3000])(
  'publishes coverage and emits one JSON document with %i extra extensions',
  async (extraExtensions) => {
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-json-'));
    const repo = path.join(temp, 'repo');
    await fs.mkdir(repo);
    try {
      await fs.writeFile(
        path.join(repo, 'main.ts'),
        'export function greet() { return "hello"; }\n',
      );
      await fs.writeFile(path.join(repo, 'README.md'), '# Example\n## Usage\n');
      await fs.writeFile(path.join(repo, 'run.sh'), 'echo hello\n');
      await fs.copyFile(
        fileURLToPath(new URL('../fixtures/cobol/AUDITLOG.cbl', import.meta.url)),
        path.join(repo, 'AUDITLOG.cbl'),
      );
      await fs.writeFile(path.join(repo, 'job.jcl'), '//EXAMPLE JOB\n//STEP EXEC PGM=HELLO\n');
      for (let i = 0; i < extraExtensions; i++)
        await fs.writeFile(path.join(repo, `data.format${i}`), 'data');
      const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
      git('init');
      git('add', '.');
      git(
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-m',
        'fixture',
      );
      const env = {
        ...process.env,
        GITNEXUS_HOME: path.join(temp, 'home'),
        GITNEXUS_SHARED_STORE: 'off',
        GITNEXUS_WORKER_POOL_SIZE: '1',
        GITNEXUS_NO_UPDATE_CHECK: '1',
      };
      const analyze = () => {
        const child = spawnSync(
          process.execPath,
          [cli, 'analyze', repo, '--index-only', '--skip-fts', '--json'],
          { cwd: repo, env, encoding: 'utf8', timeout: 90_000 },
        );
        expect(child.error, child.stderr).toBeUndefined();
        expect(child.status, child.stderr).toBe(0);
        return JSON.parse(child.stdout);
      };
      const first = analyze();
      const coverage = first.parserCoverage;
      expect(coverage.unsupportedByExtension).toHaveLength(extraExtensions + 1);
      expect(coverage.supportedFiles).toBe(4);
      expect(coverage.unsupportedByExtension).toContainEqual({ extension: '.sh', count: 1 });
      expect(coverage.totalFiles).toBe(
        coverage.supportedFiles + coverage.unsupportedFiles + coverage.unavailableParserFiles,
      );
      const canonical = JSON.parse(
        await fs.readFile(path.join(repo, '.gitnexus', 'gitnexus.json'), 'utf8'),
      );
      const legacy = JSON.parse(
        await fs.readFile(path.join(repo, '.gitnexus', 'meta.json'), 'utf8'),
      );
      expect(canonical.stats.parserCoverage).toEqual(coverage);
      expect(legacy.stats.parserCoverage).toEqual(coverage);
      expect(analyze().parserCoverage).toEqual(coverage);
      if (extraExtensions === 0) {
        // Removing the only unsupported file must trigger a real publication,
        // not reuse the previous fast-path stats.
        await fs.rm(path.join(repo, 'run.sh'));
        git('add', '-u');
        git(
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.invalid',
          '-c',
          'commit.gpgsign=false',
          'commit',
          '-m',
          'Remove unsupported fixture',
        );
        const expected = {
          ...coverage,
          totalFiles: coverage.totalFiles - 1,
          unsupportedFiles: 0,
          unsupportedByExtension: [],
        };
        expect(analyze().parserCoverage).toEqual(expected);
        const updated = JSON.parse(
          await fs.readFile(path.join(repo, '.gitnexus', 'gitnexus.json'), 'utf8'),
        );
        const updatedLegacy = JSON.parse(
          await fs.readFile(path.join(repo, '.gitnexus', 'meta.json'), 'utf8'),
        );
        expect(updated.lastCommit).not.toBe(canonical.lastCommit);
        expect(updated.stats.parserCoverage).toEqual(expected);
        expect(updatedLegacy.stats.parserCoverage).toEqual(expected);
      }
    } finally {
      await fs.rm(temp, { recursive: true, force: true });
    }
  },
  200_000,
);
