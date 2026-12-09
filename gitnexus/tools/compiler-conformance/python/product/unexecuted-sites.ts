import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { compareCodeUnits } from '../../compare.mjs';
import { staticCallSites } from '../support/static-call-sites.js';

interface ManifestProject {
  unexecuted?: { file: string; start: string; end: string }[];
}

it('requires a graph assertion for each unreachable CPython call', () => {
  const manifest: Record<string, ManifestProject> = JSON.parse(
    readFileSync(new URL('../fixtures.json', import.meta.url), 'utf8'),
  );
  const reviewed = Object.entries(manifest).flatMap(([fixture, project]) =>
    (project.unexecuted ?? []).map((site) => `${fixture} ${site.file} ${site.start}..${site.end}`),
  );
  const checked = Object.entries(staticCallSites).flatMap(([fixture, callers]) =>
    Object.entries(callers).flatMap(([caller, sites]) =>
      sites.map(([span]) => `${fixture} ${caller.split(':', 2)[1]} ${span}`),
    ),
  );
  assert.deepEqual(checked.sort(compareCodeUnits), reviewed.sort(compareCodeUnits));
});
