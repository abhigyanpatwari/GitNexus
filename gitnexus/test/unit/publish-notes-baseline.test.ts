import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { load } from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

type Step = { id?: string; name?: string; run?: string; with?: Record<string, unknown> };
const workflow = load(
  readFileSync(path.resolve(__dirname, '../../../.github/workflows/publish.yml'), 'utf8'),
) as { jobs: { publish: { steps: Step[] } } };
const steps = workflow.jobs.publish.steps;
const script = steps.find((step) => step.id === 'notes-baseline')?.run;
if (!script) throw new Error('Missing release notes baseline step');
const release = steps.find((step) => step.name === 'Create GitHub Release');

describe('publish.yml release notes', () => {
  it('passes the resolved baseline and real line breaks to the release', () => {
    expect(release?.with?.previous_tag).toBe('${{ steps.notes-baseline.outputs.previous }}');
    expect(release?.with?.body).toContain(`fromJSON('"\\n"')`);
  });

  // Runs the workflow's own script against real Git tags.
  describe.skipIf(process.platform === 'win32')('baseline', () => {
    let dir: string;

    beforeEach(() => {
      dir = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-notes-baseline-'));
      const git = (...args: string[]) => execFileSync('git', args, { cwd: dir });
      git('init', '--quiet');
      git(
        ...['-c', 'user.name=Test', '-c', 'user.email=test@example.com'],
        ...['-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', 'fixture'],
      );
    });

    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it.each([
      {
        name: 'compares the first RC of a version with the last stable release',
        tags: ['v1.6.9', 'v1.6.12', 'v1.6.13-rc.260', 'v1.7.0-rc.1'],
        vtag: 'v1.7.0-rc.1',
        previous: 'v1.6.12',
      },
      {
        name: 'compares a later RC with the previous RC in numeric order',
        tags: ['v1.6.12', 'v1.7.0-rc.2', 'v1.7.0-rc.9', 'v1.7.0-rc.10'],
        vtag: 'v1.7.0-rc.10',
        previous: 'v1.7.0-rc.9',
      },
      {
        name: 'skips an RC number that was never published',
        tags: ['v1.6.12', 'v1.7.0-rc.1', 'v1.7.0-rc.3'],
        vtag: 'v1.7.0-rc.3',
        previous: 'v1.7.0-rc.1',
      },
      {
        name: 'compares a stable release with the last stable release, not an RC',
        tags: ['v1.6.12', 'v1.7.0-rc.1', 'v1.7.0-rc.2', 'v1.7.0', 'v1.8.0'],
        vtag: 'v1.7.0',
        previous: 'v1.6.12',
      },
      {
        name: 'leaves the baseline empty for the first release',
        tags: ['aptos-v1.6.10-aptos.0', 'v1.0.0'],
        vtag: 'v1.0.0',
        previous: '',
      },
    ])('$name', ({ tags, vtag, previous }) => {
      for (const tag of tags) execFileSync('git', ['tag', tag], { cwd: dir });
      const output = path.join(dir, 'output');
      execFileSync('bash', ['-c', script], {
        cwd: dir,
        env: { ...process.env, VTAG: vtag, GITHUB_OUTPUT: output },
      });
      expect(readFileSync(output, 'utf8')).toBe(`previous=${previous}\n`);
    });
  });
});
