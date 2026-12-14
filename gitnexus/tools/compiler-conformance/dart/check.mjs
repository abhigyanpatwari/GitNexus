import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runResolutionChecks } from '../check-resolution.mjs';
import { checkProjects, readProjects } from '../native/projects.mjs';
import { compilerReport } from '../native/report.mjs';
import { compilerPath } from '../toolchain.mjs';

const dart = compilerPath('dart');
const projects = readProjects(new URL('./fixtures.json', import.meta.url), ['.dart']);

function analyze(cwd, { root, files, names }) {
  const { definitions, calls, diagnostics } = JSON.parse(
    execFileSync(dart, ['report.dart', root, JSON.stringify([...names]), ...files], {
      cwd,
      encoding: 'utf8',
      timeout: 120_000,
    }),
  );
  const selected = new Map(definitions);
  assert.equal(selected.size, definitions.length, 'Duplicate Dart declaration');
  const accepted = [];
  const rejected = [];
  const errors = new Set(diagnostics);
  for (const call of calls) {
    const { file, start, end, name, id, indexError } = call;
    // Recovery can supply a method element even when the receiver is
    // nullable. Require the diagnostic to point at this exact method.
    const unchecked = file + ':' + start + ' UNCHECKED_USE_OF_NULLABLE_VALUE';
    if (id !== null && !errors.has(unchecked)) {
      accepted.push(call);
      continue;
    }
    const error = indexError
      ? file + ':' + indexError + ' ARGUMENT_TYPE_NOT_ASSIGNABLE'
      : file + ':' + start + ' UNDEFINED_METHOD';
    assert.ok(
      errors.has(error) || errors.has(unchecked),
      'No matching diagnostic for ' + name + ' at ' + error,
    );
    rejected.push({ file, start, end, name, status: 'rejected' });
  }
  const report = compilerReport('Dart analyzer', selected, accepted);
  report.sites.push(...rejected);
  return { ...report, diagnostics };
}

const temp = mkdtempSync(path.join(tmpdir(), 'gitnexus-dart-'));
try {
  for (const file of ['report.dart', 'pubspec.yaml', 'pubspec.lock']) {
    copyFileSync(new URL(file, import.meta.url), path.join(temp, file));
  }
  execFileSync(dart, ['pub', 'get', '--enforce-lockfile', '--no-precompile'], {
    cwd: temp,
    timeout: 120_000,
  });
  await checkProjects(projects, (project) => analyze(temp, project));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
runResolutionChecks(import.meta.url);
