import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runResolutionChecks } from '../check-resolution.mjs';
import { diagnosticForCall, sourcePositions } from '../native/positions.mjs';
import { checkProjects, readProjects } from '../native/projects.mjs';
import { compilerReport } from '../native/report.mjs';
import { compilerPath } from '../toolchain.mjs';
import { objectiveCGraphReport } from './graph.mjs';

const projects = readProjects(new URL('./fixtures.json', import.meta.url), ['.h', '.m', '.mm']);

function buildReporter(temp) {
  const clang = compilerPath('clang');
  const prefix = path.resolve(realpathSync(clang), '../..');
  const lib = path.join(prefix, 'lib');
  const reporter = path.join(temp, 'messages');
  execFileSync(
    clang,
    [
      '-std=c11',
      '-Wall',
      '-Wextra',
      '-Werror',
      '-I' + path.join(prefix, 'include'),
      '-L' + lib,
      '-Wl,-rpath,' + lib,
      fileURLToPath(new URL('./report.c', import.meta.url)),
      '-lclang',
      '-o',
      reporter,
    ],
    { timeout: 60_000 },
  );
  return reporter;
}

function objectiveCReport(reporter, { root, files, names }) {
  const units = files.filter((file) => !file.endsWith('.h'));
  assert.equal(units.length, 1, 'Expected one translation unit per project');
  const positions = new Map(
    files.map((file) => [file, sourcePositions(readFileSync(path.join(root, file)))]),
  );
  const output = execFileSync(reporter, units, { cwd: root, encoding: 'utf8', timeout: 60_000 });
  const { symbols, declarations, messages, errors } = parseClangOutput(output, positions, names);
  const calls = [];
  const rejected = [];
  for (const { file, offset, start, end, finish, name, id, owner } of messages) {
    const site = { file, start, end, name };
    const diagnostics = errors.filter((e) => e.file === file);
    // Recovery can supply an unrelated method even when Clang diagnoses the receiver.
    if (diagnostics.some((e) => offset <= e.offset && e.offset < finish)) {
      diagnosticForCall(diagnostics, offset, finish, file + ':' + start);
      rejected.push({ ...site, status: 'rejected' });
    } else {
      calls.push({ ...site, id, from: symbols.get(owner)?.at });
    }
  }
  assert.ok(
    errors.every((error) => error.used),
    'Unexpected compiler error: ' + JSON.stringify(errors),
  );
  const report = compilerReport('Clang', symbols, calls);
  return {
    ...report,
    declarations,
    sites: [...report.sites, ...rejected],
    diagnostics: errors.map((e) => e.reason),
  };
}

function parseClangOutput(output, positions, names) {
  const symbols = new Map();
  const declarations = [];
  const messages = [];
  const errors = [];
  for (const line of output.trimEnd().split('\n')) {
    const [kind, source, begin, finish, name, id, owner] = line.split('\t');
    const file = path.normalize(source);
    const position = positions.get(file);
    assert.ok(position, 'Unexpected Clang source ' + file);
    const offset = Number(begin);
    const start = position(offset);
    if (kind === 'diagnostic') {
      errors.push({ file, offset, reason: file + ':' + start + ' ' + finish });
    } else if (kind === 'function') {
      // A function definition can enclose a send but cannot be its target.
      assert.ok(id, 'Expected a function USR for ' + name);
      symbols.set(id, { name, at: file + '#' + start });
    } else if (kind === 'method') {
      // Clang gives a declaration and its implementation the same USR.
      // Compare every physical declaration and prefer the interface for edges.
      assert.ok(id, 'Expected a method USR for ' + name);
      const method = { name, at: file + '#' + start };
      if (names.has(name)) declarations.push(method);
      if (!symbols.has(id) || owner === '0') symbols.set(id, method);
    } else {
      assert.equal(kind, 'message');
      if (names.has(name))
        messages.push({
          file,
          offset,
          start,
          end: position(Number(finish)),
          finish: Number(finish),
          name,
          id,
          owner,
        });
    }
  }
  return { symbols, declarations, messages, errors };
}

const temp = mkdtempSync(path.join(tmpdir(), 'gitnexus-objc-'));
try {
  const reporter = buildReporter(temp);
  await checkProjects(
    projects,
    (project) => objectiveCReport(reporter, project),
    objectiveCGraphReport,
  );
} finally {
  rmSync(temp, { recursive: true, force: true });
}
runResolutionChecks(import.meta.url);
