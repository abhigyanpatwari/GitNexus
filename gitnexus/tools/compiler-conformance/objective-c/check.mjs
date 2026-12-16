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

// A diagnostic belongs to the innermost send, even if the outer selector
// is also under test. Include unselected sends so their errors cannot be
// attributed to a selected parent.
function messageDiagnostics(messages, errors) {
  const size = (message) => message.finish - message.offset;
  const innerFirst = messages.toSorted((a, b) => size(a) - size(b));
  return Map.groupBy(errors, (error) =>
    innerFirst.find(
      (send) =>
        send.file === error.file && send.offset <= error.offset && error.offset < send.finish,
    ),
  );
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
  const byMessage = messageDiagnostics(messages, errors);
  for (const message of messages) {
    const { file, offset, start, end, finish, name, id, owner } = message;
    if (!names.has(name)) continue;
    const site = { file, start, end, name };
    const diagnostics = byMessage.get(message);
    // Recovery can supply an unrelated method even when Clang diagnoses the receiver.
    if (diagnostics) {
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
  // All enclosing functions contribute caller locations. Only the selected
  // selectors contribute declarations, including both interface and body.
  const { producer, sites, edges } = compilerReport('Clang', symbols, calls);
  return {
    producer,
    edges,
    declarations,
    sites: [...sites, ...rejected],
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
