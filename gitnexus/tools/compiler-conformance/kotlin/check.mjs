import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runResolutionChecks } from '../check-resolution.mjs';
import { checkProjects, readProjects } from '../native/projects.mjs';
import { compilerReport } from '../native/report.mjs';
import { compilerPath } from '../toolchain.mjs';

function buildReporter(cwd) {
  // Locate the standalone distribution by its launcher. Invoke K2 directly
  // with JDK 21 so Windows never needs a shell to execute kotlinc.bat.
  const kotlinc = compilerPath('kotlinc');
  const home = path.resolve(path.dirname(realpathSync(kotlinc)), '..');
  const java = compilerPath('java');
  const jar = path.join(home, 'lib/kotlin-compiler.jar');
  // The distribution's manifest supplies both K2's Main-Class and its runtime Class-Path.
  const k2 = ['-Dkotlin.home=' + home, '-jar', jar];
  const plugin = path.join(cwd, 'plugin');
  const source = fileURLToPath(new URL('./Reporter.kt', import.meta.url));
  execFileSync(java, [...k2, '-Xcontext-parameters', '-cp', jar, source, '-d', plugin], {
    cwd,
    timeout: 120_000,
  });
  const services = path.join(plugin, 'META-INF/services');
  mkdirSync(services, { recursive: true });
  writeFileSync(
    path.join(services, 'org.jetbrains.kotlin.compiler.plugin.CompilerPluginRegistrar'),
    'Reporter\n',
  );
  return (project) => {
    const result = spawnSync(
      java,
      [
        ...k2,
        '-Xrender-internal-diagnostic-names',
        '-Xplugin=' + plugin,
        '-d',
        path.join(cwd, project.project),
        ...project.files.map((file) => path.join(project.root, file)),
      ],
      { cwd, encoding: 'utf8', timeout: 120_000 },
    );
    if (result.error) throw result.error;
    assert.equal(result.status, project.diagnostics?.length ? 1 : 0, result.stderr);
    return kotlinReport(project, cwd, result);
  };
}

function kotlinReport({ root, files, names }, cwd, { stdout, stderr }) {
  const definitions = new Map();
  const calls = [];
  const failed = [];
  const diagnostics = [];
  const relative = (source) => {
    const file = path.relative(root, path.resolve(cwd, source)).split(path.sep).join('/');
    assert.ok(files.includes(file), 'Unexpected Kotlin source ' + source);
    return file;
  };
  for (const line of stderr.split(/\r?\n/)) {
    if (!/^(?:.+:\d+:\d+: )?error:/.test(line)) continue;
    const match = /^(.+):(\d+):(\d+): error: \[([A-Z_0-9]+)\]/.exec(line);
    assert.ok(match, line);
    const [, source, row, col, reason] = match;
    diagnostics.push({ file: relative(source), at: row + ':' + (Number(col) - 1), reason });
  }
  for (const row of stdout.trimEnd().split(/\r?\n/)) {
    const [kind, source, start, name, id, end, caller] = row.split('\t');
    assert.ok(kind === 'def' || kind === 'call', 'Unexpected Kotlin output ' + row);
    if (!names.has(name)) continue;
    const file = relative(source);
    if (kind === 'def') {
      assert.ok(!definitions.has(id), 'Duplicate Kotlin symbol ' + id);
      definitions.set(id, { name, at: file + '#' + start });
    } else if (id === '-') {
      failed.push({ file, start, end, name });
    } else {
      assert.notEqual(caller, 'null', 'Missing Kotlin caller ' + row);
      calls.push({ file, start, end, name, id, from: file + '#' + caller });
    }
  }
  const report = compilerReport('Kotlin FIR', definitions, calls);
  const offset = (location) => location.split(':').map(Number);
  for (const error of diagnostics) {
    const [line, col] = offset(error.at);
    const matches = failed.filter(({ file, start, end }) => {
      const [first, left] = offset(start);
      const [last, right] = offset(end);
      return (
        file === error.file &&
        (line > first || (line === first && col >= left)) &&
        (line < last || (line === last && col < right))
      );
    });
    assert.equal(matches.length, 1, 'Unmatched compiler error ' + error.reason);
    const status = error.reason === 'OVERLOAD_RESOLUTION_AMBIGUITY' ? 'ambiguous' : 'rejected';
    report.sites.push({ ...matches[0], status });
    report.diagnostics.push(error.file + ':' + error.at + ' ' + error.reason);
  }
  assert.equal(failed.length, diagnostics.length, 'Unclassified Kotlin calls');
  return report;
}

const projects = readProjects(new URL('./fixtures.json', import.meta.url), ['.kt']);
const temp = mkdtempSync(path.join(tmpdir(), 'gitnexus-kotlin-'));
try {
  await checkProjects(projects, buildReporter(temp));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
runResolutionChecks(import.meta.url);
