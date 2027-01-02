import { compilerPath } from '../toolchain.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { compareStringTuples } from '../compare.mjs';

const ENTRY_CANDIDATES = [
  ['src/main.rs', 'bin'],
  ['main.rs', 'bin'],
  ['src/lib.rs', 'lib'],
  ['lib.rs', 'lib'],
];

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function resolveFixtureEntry(dir, explicitEntry) {
  if (explicitEntry) {
    const abs = path.resolve(dir, explicitEntry);
    assert.ok(existsSync(abs), `Missing Rust entry file: ${abs}`);
    const crateType = path.basename(explicitEntry) === 'lib.rs' ? 'lib' : 'bin';
    return { entry: abs, crateType };
  }
  for (const [rel, crateType] of ENTRY_CANDIDATES) {
    const abs = path.join(dir, rel);
    if (existsSync(abs)) return { entry: abs, crateType };
  }
  assert.fail(`No Rust crate entrypoint (src/main.rs, main.rs, src/lib.rs, lib.rs) in ${dir}`);
}

function unescapeLlvmString(raw) {
  const bytes = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === '\\' || next === '"') {
        bytes.push(next.codePointAt(0));
        i += 1;
        continue;
      }
      const hex = raw.slice(i + 1, i + 3);
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
        bytes.push(Number.parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    const cp = raw.codePointAt(i);
    const char = String.fromCodePoint(cp);
    for (const b of Buffer.from(char, 'utf8')) bytes.push(b);
    if (cp > 0xffff) i += 1;
  }
  return Buffer.from(bytes).toString('utf8');
}

function parseMetaFields(body) {
  const fields = Object.create(null);
  // Match at a field boundary only. A comma inside a quoted filename is data.
  const re = /\s*(\w+):\s*("(?:[^"\\]|\\.)*"\s*|[^",\s][^,]*)(?:,|$)/uy;
  for (let m; (m = re.exec(body)) !== null; ) {
    const val = m[2].trim();
    fields[m[1]] =
      val.startsWith('"') && val.endsWith('"') ? unescapeLlvmString(val.slice(1, -1)) : val;
  }
  return fields;
}

function fixtureFile(root, { filename, directory }) {
  if (!filename || filename.startsWith('<')) return undefined;
  const relative = path.relative(root, path.resolve(directory ?? '', filename));
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith('..' + path.sep) ||
    path.isAbsolute(relative)
  )
    return undefined;
  return toPosix(relative);
}

// Debug records can refer to IDs defined later in the file.
function readDebugInfo(lines, root) {
  const files = new Map();
  const programs = new Map();
  const parents = new Map();
  const locations = new Map();
  for (const line of lines) {
    const meta = /^(!\d+)\s*=\s*(?:distinct\s+)?!(DI\w+)\((.*)\)\s*$/u.exec(line);
    if (!meta) continue;
    const [, id, kind, body] = meta;
    switch (kind) {
      case 'DIFile':
        files.set(id, fixtureFile(root, parseMetaFields(body)));
        break;
      case 'DISubprogram':
        programs.set(id, parseMetaFields(body));
        break;
      case 'DILexicalBlock':
      case 'DILexicalBlockFile':
        parents.set(id, parseMetaFields(body).scope);
        break;
      case 'DILocation':
        locations.set(id, parseMetaFields(body));
        break;
    }
  }
  return { files, programs, parents, locations };
}

const definition = /^define\b[^@]*@([^\s(]+)\([^)]*\)[^!]*!dbg\s+(!\d+)/u;

function indexDeclarations(lines, { programs, files }) {
  const byProgram = new Map();
  const bySymbol = new Map();
  for (const [id, program] of programs) {
    const file = files.get(program.file);
    const line = Number(program.line);
    if (!file || !Number.isInteger(line) || line < 1) continue;
    const declaration = { file, line, name: program.name ?? '' };
    byProgram.set(id, declaration);
    if (program.linkageName) bySymbol.set(program.linkageName, declaration);
  }
  // A definition may have a debug record without a linkageName.
  for (const line of lines) {
    const match = definition.exec(line);
    if (!match || bySymbol.has(match[1])) continue;
    const declaration = byProgram.get(match[2]);
    if (declaration) bySymbol.set(match[1], declaration);
  }
  return { byProgram, bySymbol };
}

function sourceCaller(location, { parents, locations }, byProgram) {
  // Both chains can contain external frames. Bound malformed cycles.
  for (let depth = 0; location && depth < 32; depth++) {
    const frame = locations.get(location);
    if (!frame) return undefined;
    let scope = frame.scope;
    for (let level = 0; scope && level < 64; level++) {
      const declaration = byProgram.get(scope);
      if (declaration) return declaration;
      scope = parents.get(scope);
    }
    location = frame.inlinedAt;
  }
  return undefined;
}

function sourceKey(declaration) {
  return declaration.file + '#' + declaration.line;
}

function collectEdges(lines, debug, { byProgram, bySymbol }) {
  const edges = new Map();
  let current;
  for (const [i, line] of lines.entries()) {
    if (line.startsWith('define ')) {
      current = byProgram.get(definition.exec(line)?.[2]);
      continue;
    }
    if (line === '}') current = undefined;
    if (!current) continue;

    // rustc can emit an invoke's destinations and !dbg on the next line.
    const next = lines[i + 1];
    const instruction =
      line.includes('invoke ') && next && /^\s*to label \S+ unwind label /u.test(next)
        ? `${line} ${next}`
        : line;
    const call = /\b(?:call|invoke)\b[^@]*@([^\s(,]+)\([^!]*!dbg\s+(!\d+)/u.exec(instruction);
    if (!call || call[1].startsWith('llvm.')) continue;
    const callee = bySymbol.get(call[1]);
    if (!callee) continue;
    const from = sourceKey(sourceCaller(call[2], debug, byProgram) ?? current);
    const to = sourceKey(callee);
    edges.set(JSON.stringify([from, to]), { from, to });
  }
  return [...edges.values()].sort((a, b) => compareStringTuples([a.from, a.to], [b.from, b.to]));
}

/** Parse the source declarations and direct calls in rustc's debug LLVM IR. */
export function parseRustLlvmIr(llText, fixtureDir) {
  const lines = llText.split(/\r?\n/u);
  const debug = readDebugInfo(lines, path.resolve(fixtureDir));
  const index = indexDeclarations(lines, debug);
  const declarations = new Map();
  for (const decl of index.bySymbol.values()) {
    if (!declarations.has(sourceKey(decl))) declarations.set(sourceKey(decl), decl);
  }
  return {
    producer: 'rustc',
    sites: [],
    edges: collectEdges(lines, debug, index),
    declarations: [...declarations.values()].sort((a, b) =>
      compareStringTuples([a.file, String(a.line)], [b.file, String(b.line)]),
    ),
  };
}

export function runRustcReport(dir, options = {}) {
  const { entry, crateType } = resolveFixtureEntry(dir, options.entry);
  const workDir = mkdtempSync(path.join(tmpdir(), 'gitnexus-rustc-'));
  try {
    const outLl = path.join(workDir, 'out.ll');
    execFileSync(
      compilerPath('rustc'),
      [
        '--edition=2021',
        `--crate-type=${crateType}`,
        '-C',
        'opt-level=0',
        '-g',
        '--emit=llvm-ir',
        '-o',
        outLl,
        entry,
      ],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30000,
      },
    );
    const llText = readFileSync(outLl, 'utf8');
    return parseRustLlvmIr(llText, dir);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2];
  assert.ok(dir, 'Usage: node rustc-report.mjs <fixture-dir> [entry]');
  const report = runRustcReport(path.resolve(dir), { entry: process.argv[3] });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}
