import { runResolutionChecks } from '../check-resolution.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareCodeUnits } from '../compare.mjs';
import { compilerDiagnostics, diagnosticForCall, sourcePositions } from '../native/positions.mjs';
import { checkProjects, readProjects } from '../native/projects.mjs';
import { compilerReport } from '../native/report.mjs';
import { compilerPath } from '../toolchain.mjs';

const swiftc = compilerPath('swiftc');

function parseTree(root, files, file, flags) {
  // -primary-file typechecks against all the other sources and only reports
  // the selected file. Byte offsets are relative to that file.
  const output = spawnSync(
    swiftc,
    [
      '-frontend',
      '-typecheck',
      '-debug-diagnostic-names',
      '-diagnostic-style',
      'llvm',
      '-dump-ast',
      '-dump-ast-format',
      'json',
      ...flags,
      '-primary-file',
      file,
      ...files.filter((other) => other !== file),
    ],
    { cwd: root, encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
  );
  if (output.error) throw output.error;
  const bytes = readFileSync(join(root, file));
  const diagnostics = compilerDiagnostics(output.stderr, file, bytes, diagnosticName);
  assert.equal(output.status, diagnostics.length ? 1 : 0, output.stderr);
  const tree = JSON.parse(output.stdout);
  assert.equal(tree._kind, 'source_file');
  assert.equal(tree.filename, file);
  return { file, tree, bytes, diagnostics };
}

// Compile only the explicitly listed source modules in dependency order.
// The package manifest is input to the analyzer and is never executed.
function* sourceTrees({ root, files, modules }) {
  const temp = mkdtempSync(join(tmpdir(), 'gitnexus-swift-'));
  try {
    const seen = [];
    for (const name of modules ?? ['Fixture']) {
      assert.match(name, /^[A-Za-z]\w*$/);
      const sources = modules
        ? files.filter((file) => file.startsWith('Sources/' + name + '/'))
        : files;
      assert.ok(sources.length, 'No sources for ' + name);
      const flags = [
        '-warnings-as-errors',
        '-module-name',
        name,
        '-package-name',
        'Fixture',
        '-I',
        temp,
      ];
      if (modules) {
        execFileSync(
          swiftc,
          [
            ...flags,
            '-emit-module',
            '-emit-module-path',
            join(temp, name + '.swiftmodule'),
            ...sources,
          ],
          { cwd: root },
        );
      }
      for (const file of sources) {
        seen.push(file);
        yield parseTree(root, sources, file, flags);
      }
    }
    if (modules) seen.push('Package.swift');
    assert.deepEqual(
      seen.toSorted(compareCodeUnits),
      files,
      'Every source must belong to exactly one module',
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

// The front end starts at 'func'. A Swift declaration in the graph
// includes its explicit access modifier. Align the two source anchors.
function declarationStart(bytes, node) {
  const offset = node.range.start;
  const modifier = node.access + ' ';
  const before = offset - modifier.length;
  return before >= 0 && bytes.toString('utf8', before, offset) === modifier ? before : offset;
}

const swiftErrors = new Set([
  'missing_argument_positional',
  'optional_base_not_unwrapped',
  'cannot_convert_argument_value',
  'ambiguous_decl_ref',
  'candidate_inaccessible',
  'could_not_find_value_subscript',
]);

function diagnosticName(line) {
  const code = /\[(\w+)\]$/.exec(line)?.[1];
  return swiftErrors.has(code) ? code : undefined;
}

function collectSwiftCall(node, from, state) {
  const { file, bytes, names, position, diagnostics } = state;
  const fn = node.fn?._kind === 'dot_syntax_call_expr' ? node.fn.fn : node.fn;
  const member = fn?._kind === 'unresolved_dot_expr';
  const overloaded = fn?._kind === 'overloaded_decl_ref_expr';
  const unresolved = member || overloaded;
  const name = unresolved ? (fn.field ?? fn.name) : fn?.decl?.base_name;
  if (!names.has(name)) return;
  // Original initializer nodes can lack a binding. Only an error inside
  // the call supplies evidence of a negative compiler result.
  if (unresolved && !diagnostics.length) return;
  // Swift reports the start of the closing token. The fixtures select
  // parenthesized calls, never trailing closures.
  const { start, end } = node.range;
  assert.equal(bytes[end], 41, 'Expected a closing parenthesis');
  const site = { name, file, start: position(start), end: position(end + 1) };
  if (!unresolved) {
    state.calls.push({ ...site, from, id: fn.decl.decl_usr });
    return;
  }
  const reason = diagnosticForCall(diagnostics, start, end + 1, file + ':' + site.start);
  const status = reason === 'ambiguous_decl_ref' ? 'ambiguous' : 'rejected';
  state.rejected.push({ ...site, status });
}

function collectSwiftFile({ file, tree, bytes, diagnostics }, state) {
  const position = sourcePositions(bytes);
  const context = { ...state, file, bytes, diagnostics, position };
  function visit(node, from) {
    if (node === null || typeof node !== 'object') return;
    if (node._kind === 'func_decl' && !node.implicit) {
      const name = node.name.base_name.name;
      from = file + '#' + position(declarationStart(bytes, node));
      if (state.names.has(name)) {
        assert.ok(
          node.usr && !state.definitions.has(node.usr),
          'Missing or duplicate Swift USR for ' + name,
        );
        state.definitions.set(node.usr, { name, at: from });
      }
    }
    if (node._kind === 'call_expr') collectSwiftCall(node, from, context);
    for (const child of Object.values(node)) visit(child, from);
  }
  visit(tree);
  for (const error of diagnostics) {
    assert.ok(error.used, 'Unmatched Swift diagnostic at ' + file + ':' + position(error.offset));
    state.errors.push(error.reason);
  }
}

function swiftReport(project) {
  const state = {
    names: project.names,
    definitions: new Map(),
    calls: [],
    rejected: [],
    errors: [],
  };
  for (const source of sourceTrees(project)) collectSwiftFile(source, state);
  const report = compilerReport('swiftc', state.definitions, state.calls);
  return { ...report, sites: [...report.sites, ...state.rejected], diagnostics: state.errors };
}

console.log(execFileSync(swiftc, ['--version'], { encoding: 'utf8' }).trim());
await checkProjects(
  readProjects(new URL('./fixtures.json', import.meta.url), ['.swift']),
  swiftReport,
);
runResolutionChecks(import.meta.url);
