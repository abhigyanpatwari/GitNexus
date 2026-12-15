import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { compilerReport } from '../native/report.mjs';

export function phpReport(php, { root, files }) {
  assert.deepEqual(files, ['Dispatch.php']);
  const [file] = files;
  const source = join(root, file);
  const options = { encoding: 'utf8', timeout: 5_000 };
  execFileSync(php, ['-n', '-l', source], options);
  // Only the checked-in reporter can load a program. It has no path arguments.
  const output = execFileSync(php, ['-n', join(import.meta.dirname, 'report.php')], options);
  const trace = JSON.parse(output);
  assert.equal(trace.file, realpathSync(source));
  const lines = readFileSync(source, 'utf8').split(/\r?\n/);

  function declaration(line) {
    const text = lines[line - 1];
    assert.match(text, /^\s*(?:public )?function \w+\(/);
    return file + '#' + line + ':' + text.search(/\S/);
  }

  // Recover columns from PHP trace lines. Each line contains one chain of
  // zero-argument calls with exactly one occurrence of the traced name.
  function site({ line, name }) {
    const text = lines[line - 1];
    const chain = /^(\s*(?:return )?)(?:\$\w+|self|parent)(?:(?:->|::)\w+\(\))+;$/.exec(text);
    assert.ok(chain, 'Unsupported PHP call at ' + file + ':' + line);
    const calls = [...text.matchAll(/(?:->|::)(\w+)\(\)/g)].filter((match) => match[1] === name);
    assert.equal(calls.length, 1, 'Expected one ' + name + ' call at ' + file + ':' + line);
    const [call] = calls;
    const start = line + ':' + chain[1].length;
    const end = line + ':' + (call.index + call[0].length);
    return { file, name, start, end };
  }

  const definitions = new Map(
    trace.definitions.map(({ line, name }) => [line, { name, at: declaration(line) }]),
  );
  assert.equal(definitions.size, trace.definitions.length, 'Duplicate PHP declaration line');
  const calls = trace.calls.map((call) => ({
    ...site(call),
    id: call.id,
    from: declaration(call.from),
  }));
  const report = compilerReport('PHP CLI', definitions, calls);
  report.sites.push({ ...site(trace.rejected), status: 'rejected' });
  report.diagnostics.push(trace.rejected.message);
  return report;
}
