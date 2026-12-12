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

/** Return the compiler command used for Rust conformance checks. */
export const rustcBin = () => process.env.RUSTC_BIN?.trim() || 'rustc';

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
        bytes.push(next.charCodeAt(0));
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
  const re = /(\w+):\s*("(?:[^"\\]|\\.)*"|!\d+|[^,)]+)/g;
  for (let m; (m = re.exec(body)) !== null; ) {
    const val = m[2].trim();
    fields[m[1]] =
      val.startsWith('"') && val.endsWith('"') ? unescapeLlvmString(val.slice(1, -1)) : val;
  }
  return fields;
}

/**
 * Parse LLVM IR debug metadata and call/invoke instructions emitted by `rustc -C opt-level=0 -g --emit=llvm-ir`.
 */
export function parseRustLlvmIr(llText, fixtureDir) {
  const rootAbs = path.resolve(fixtureDir);
  const files = new Map();
  const subprograms = new Map();
  const scopes = new Map();
  const locations = new Map();

  for (const line of llText.split(/\r?\n/u)) {
    const metaMatch = /^(!\d+)\s*=\s*(?:distinct\s+)?!(DI\w+)\((.*)\)\s*$/u.exec(line);
    if (!metaMatch) continue;
    const [, id, kind, body] = metaMatch;
    const fields = parseMetaFields(body);
    if (kind === 'DIFile') {
      const filename = fields.filename ?? '';
      const directory = fields.directory ?? '';
      if (!filename || filename.startsWith('<')) continue;
      const abs = path.isAbsolute(filename)
        ? path.resolve(filename)
        : path.resolve(directory, filename);
      const rel = path.relative(rootAbs, abs);
      if (rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
        files.set(id, toPosix(rel));
      }
    } else if (kind === 'DISubprogram') {
      subprograms.set(id, {
        name: fields.name ?? '',
        linkageName: fields.linkageName ?? '',
        fileId: fields.file,
        line: fields.line ? Number(fields.line) : undefined,
        scopeId: fields.scope,
      });
    } else if (kind === 'DILexicalBlock' || kind === 'DILexicalBlockFile') {
      if (fields.scope) scopes.set(id, fields.scope);
    } else if (kind === 'DILocation') {
      locations.set(id, {
        line: fields.line ? Number(fields.line) : undefined,
        column: fields.column ? Number(fields.column) : undefined,
        scopeId: fields.scope,
        inlinedAt: fields.inlinedAt,
      });
    }
  }

  const enclosingSubprogram = (scopeId) => {
    let cur = scopeId;
    for (let depth = 0; cur && depth < 64; depth++) {
      if (subprograms.has(cur)) return subprograms.get(cur);
      cur = scopes.get(cur);
    }
    return undefined;
  };

  const resolveLoc = (locId) => {
    let cur = locId;
    for (let depth = 0; cur && depth < 32; depth++) {
      const loc = locations.get(cur);
      if (!loc) return undefined;
      const sp = enclosingSubprogram(loc.scopeId);
      const file = sp?.fileId ? files.get(sp.fileId) : undefined;
      if (file && sp?.line) {
        return {
          callerFile: file,
          callerLine: sp.line,
          callerName: sp.name,
          line: loc.line,
          column: loc.column,
        };
      }
      cur = loc.inlinedAt;
    }
    return undefined;
  };

  // Map LLVM symbol name -> fixture declaration { file, line, name }
  const fnBySymbol = new Map();
  for (const sp of subprograms.values()) {
    const file = sp.fileId ? files.get(sp.fileId) : undefined;
    if (!file || !sp.line) continue;
    if (sp.linkageName) {
      fnBySymbol.set(sp.linkageName, { file, line: sp.line, name: sp.name });
    }
  }

  for (const line of llText.split(/\r?\n/u)) {
    const defMatch = /^define\b[^@]*@([^\s(]+)\([^)]*\)[^!]*!dbg\s+(!\d+)/u.exec(line);
    if (!defMatch) continue;
    const [, sym, spId] = defMatch;
    const sp = subprograms.get(spId);
    const file = sp?.fileId ? files.get(sp.fileId) : undefined;
    if (file && sp?.line && !fnBySymbol.has(sym)) {
      fnBySymbol.set(sym, { file, line: sp.line, name: sp.name });
    }
  }

  const edgeMap = new Map();
  const declarations = [];
  const seenDecl = new Set();
  for (const decl of fnBySymbol.values()) {
    const key = `${decl.file}#${decl.line}`;
    if (seenDecl.has(key)) continue;
    seenDecl.add(key);
    declarations.push(decl);
  }

  let currentCaller = undefined;
  for (const line of llText.split(/\r?\n/u)) {
    if (line.startsWith('define ')) {
      const defMatch = /^define\b[^@]*@([^\s(]+)\([^)]*\)[^!]*!dbg\s+(!\d+)/u.exec(line);
      if (defMatch) {
        const sp = subprograms.get(defMatch[2]);
        const file = sp?.fileId ? files.get(sp.fileId) : undefined;
        currentCaller = file && sp?.line ? { file, line: sp.line, name: sp.name } : undefined;
      } else {
        currentCaller = undefined;
      }
      continue;
    }
    if (line === '}') {
      currentCaller = undefined;
      continue;
    }
    if (!currentCaller) continue;

    const callMatch = /\b(?:call|invoke)\b[^@]*@([^\s(,]+)\([^!]*!dbg\s+(!\d+)/u.exec(line);
    if (!callMatch) continue;
    const [, calleeSym, locId] = callMatch;
    if (calleeSym.startsWith('llvm.')) continue;
    const callee = fnBySymbol.get(calleeSym);
    if (!callee) continue;

    const loc = resolveLoc(locId);
    const fromFile = loc?.callerFile ?? currentCaller.file;
    const fromLine = loc?.callerLine ?? currentCaller.line;
    const from = `${fromFile}#${fromLine}`;
    const to = `${callee.file}#${callee.line}`;
    edgeMap.set(JSON.stringify([from, to]), { from, to });
  }

  const edges = [...edgeMap.values()].sort((a, b) =>
    compareStringTuples([a.from, a.to], [b.from, b.to]),
  );
  declarations.sort((a, b) =>
    compareStringTuples([a.file, String(a.line)], [b.file, String(b.line)]),
  );

  return {
    producer: 'rustc',
    sites: [],
    edges,
    declarations,
  };
}

export function runRustcReport(dir, options = {}) {
  const { entry, crateType } = resolveFixtureEntry(dir, options.entry);
  const workDir = mkdtempSync(path.join(tmpdir(), 'gitnexus-rustc-'));
  try {
    const outLl = path.join(workDir, 'out.ll');
    execFileSync(
      rustcBin(),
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
