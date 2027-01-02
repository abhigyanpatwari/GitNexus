// Maintainer check for the six JavaScript binaries. Never run during installation.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import coverage from '../../scripts/assert-publish-grammar-coverage.cjs';

const root = path.resolve(import.meta.dirname, '../..');
const upstream = path.join(root, 'node_modules/tree-sitter-javascript');
const bundled = path.join(root, 'prebuilds/bundled/tree-sitter-javascript@0.25.0');
const headers = path.resolve(path.dirname(process.execPath), '../include/node');
const binary = 'tree-sitter-javascript.node';
const hash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const [zigPath, treeSitterPath] = process.argv.slice(2);
for (const tool of [zigPath, treeSitterPath]) {
  assert(tool && path.isAbsolute(tool), 'Pass absolute paths to Zig and the tree-sitter CLI');
}

function generate(work) {
  assert.equal(
    hash(path.join(upstream, 'grammar.js')),
    '80b3c803ee463fa769dbaf71537b8b7d432e108c28d7ba16cc0511cce8b110ab',
  );
  for (const file of ['package.json', 'tree-sitter.json', 'src']) {
    cpSync(path.join(upstream, file), path.join(work, file), { recursive: true });
  }
  const original = readFileSync(path.join(upstream, 'grammar.js'), 'utf8');
  // Do not relax the identifier token itself. An import with no local alias
  // shares the first token with an aliased import and still needs a binding.
  const grammarFile = path.join(upstream, 'src/grammar.json');
  assert.equal(
    hash(grammarFile),
    '7d9364b824be9250ba023065784550475d277b9dc9a7d20f9bebe9e471c908c3',
  );
  const { reserved } = JSON.parse(readFileSync(grammarFile, 'utf8'));
  const named = new Set(['false', 'null', 'super', 'this', 'true']);
  const keywords = reserved.global
    .map(({ value }) => value)
    .filter((word) => word !== 'default') // Already an explicit alternative.
    .map((word) => (named.has(word) ? '$.' + word : JSON.stringify(word)));
  const prefix = '_module_export_name: $ => choice(\n      ';
  const marker = prefix + '$.identifier,';
  assert.equal(original.split(marker).length, 2);
  writeFileSync(
    path.join(work, 'grammar.js'),
    original.replace(
      marker,
      marker + '\n      alias(choice(' + keywords.join(', ') + '), $.identifier),',
    ),
  );
  execFileSync(treeSitterPath, ['generate', '--abi', '15'], {
    cwd: work,
    stdio: 'inherit',
    env: { PATH: path.dirname(process.execPath), HOME: work },
  });
  const sources = {
    'parser.c': 'b06ad754b8ba34b649afbbc7f6ce257f38e50e65953e7947243138b00f5c3348',
    'scanner.c': 'b3d3f64284d97bf80749c026862427782cf7ecc0b7dc094e6698ab311c9a42c7',
    'tree_sitter/parser.h': '180b893c8734778fd32f372dfbc27bd6ad1cd2221f26150b31256ff6716320d2',
    'node-types.json': '188a8baa97018edaf63bf7ece372c07bc0d74d1301004bc8f211eb7dee5a6e70',
  };
  for (const [file, expected] of Object.entries(sources)) {
    assert.equal(hash(path.join(work, 'src', file)), expected, file);
  }
  copyFileSync(path.join(import.meta.dirname, 'binding.c'), path.join(work, 'binding.c'));
  writeFileSync(
    path.join(work, 'node.def'),
    'LIBRARY node.exe\nEXPORTS\nnapi_create_external\nnapi_type_tag_object\nnapi_set_named_property\nnapi_throw_error\n',
  );
}

function compile(work, tuple) {
  const [platform, arch] = tuple.split('-');
  const cpu = { x64: 'x86_64', arm64: 'aarch64' }[arch];
  const system = { linux: 'linux-gnu.2.17', darwin: 'macos', win32: 'windows-gnu' }[platform];
  assert(cpu && system, tuple);
  const zig = (...args) =>
    execFileSync(zigPath, args, {
      cwd: work,
      stdio: 'inherit',
      env: {
        PATH: path.dirname(zigPath),
        HOME: work,
        SOURCE_DATE_EPOCH: '0',
        ZIG_GLOBAL_CACHE_DIR: path.join(work, 'zig-cache'),
        ZIG_LOCAL_CACHE_DIR: path.join(work, 'zig-local'),
      },
    });
  const flags = [];
  if (platform === 'win32') {
    const lib = 'node-' + arch + '.lib';
    zig(
      'dlltool',
      '-m',
      arch === 'x64' ? 'i386:x86-64' : 'arm64',
      '-D',
      'node.exe',
      '-d',
      'node.def',
      '-l',
      lib,
    );
    flags.push(lib);
  } else if (platform === 'darwin') {
    flags.push('-Wl,-undefined,dynamic_lookup', '-Wl,-install_name,@rpath/' + binary);
  }
  zig(
    'cc',
    '-target',
    cpu + '-' + system,
    '-shared',
    '-s',
    '-O2',
    '-fno-sanitize=all',
    '-fvisibility=hidden',
    '-std=c11',
    '-Isrc',
    '-I' + headers,
    '-DBUILDING_NODE_EXTENSION',
    '-DNAPI_VERSION=8',
    'src/parser.c',
    'src/scanner.c',
    'binding.c',
    ...flags,
    '-o',
    binary,
  );
  const actual = hash(path.join(work, binary));
  console.log(tuple, actual);
  assert.equal(actual, hash(path.join(bundled, tuple, binary)), tuple);
}

assert.equal(process.versions.node, '22.23.3');
assert.equal(execFileSync(zigPath, ['version'], { encoding: 'utf8' }).trim(), '0.13.0');
assert.match(
  execFileSync(treeSitterPath, ['--version'], { encoding: 'utf8' }),
  /^tree-sitter 0\.25\.10\b/,
);
const work = mkdtempSync(path.join(tmpdir(), 'gitnexus-javascript-'));
try {
  generate(work);
  for (const tuple of coverage.TUPLES) compile(work, tuple);
} finally {
  rmSync(work, { recursive: true, force: true });
}
