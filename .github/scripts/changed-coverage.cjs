const { execFileSync } = require('node:child_process');
const { createReadStream } = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { gitExecutable } = require('./git-executable.cjs');
const {
  resolveReportPath,
  supplementConformanceCoverage,
} = require('./conformance-coverage-evidence.cjs');

// Production sources instrumented by the two vitest.config.ts files, with
// tests and fixtures excluded as they were in the scanner's coverage scope.
const packages = {
  gitnexus: {
    include: 'src/**/*.ts',
    exclude: ['src/cli/index.ts', 'src/core/wiki/**'],
  },
  'gitnexus-web': {
    include: 'src/**/*.{ts,tsx}',
    exclude: ['src/main.tsx', 'src/workers/**', 'src/core/{lbug,tree-sitter,embeddings}/**'],
  },
};
const testAndTypeFiles = [
  '**/*.d.ts',
  '**/*.{test,spec}.*',
  '**/{test,tests,fixtures,__snapshots__}/**',
];

function git(...args) {
  return execFileSync(gitExecutable, ['--literal-pathspecs', ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

function changedLineNumbers(diff) {
  const changed = new Set();
  for (const hunk of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(hunk[1]);
    const count = Number(hunk[2] ?? 1);
    for (let offset = 0; offset < count; offset++) changed.add(start + offset);
  }
  return changed;
}

function changedSources() {
  const files = new Map();
  // -z preserves arbitrary path names. Score the post-image of each hunk in
  // the same merge commit used to generate the reports, including on forks.
  const paths = git(
    'diff',
    '--name-status',
    '--find-renames',
    '--diff-filter=AMRT',
    '-z',
    'HEAD^1',
    'HEAD',
  ).split('\0');
  for (let i = 0; i < paths.length - 1; ) {
    const status = paths[i++];
    const before = paths[i++];
    const renamed = status.startsWith('R');
    const file = renamed ? paths[i++] : before;
    const [pkg, ...parts] = file.split('/');
    const scope = Object.hasOwn(packages, pkg) && packages[pkg];
    const source = parts.join('/');
    if (!scope || !path.posix.matchesGlob(source, scope.include)) continue;
    if (
      [...scope.exclude, ...testAndTypeFiles].some((glob) => path.posix.matchesGlob(source, glob))
    )
      continue;
    // Diff the two named blobs for a rename so unmodified moved lines do not
    // become additions when filtering by the destination path.
    const revisions = renamed
      ? [`HEAD^1:${before}`, `HEAD:${file}`]
      : ['HEAD^1', 'HEAD', '--', file];
    const diff = git(
      'diff',
      '--no-color',
      '--no-textconv',
      '--no-ext-diff',
      '--no-renames',
      '--text',
      '-U0',
      '--inter-hunk-context=0',
      ...revisions,
    );
    const changed = changedLineNumbers(diff);
    if (changed.size)
      files.set(file, { changed, seen: false, lines: new Map(), branches: new Map() });
  }
  return files;
}

function readEntry(record, text) {
  if (text.startsWith('DA:')) {
    const entry = /^DA:(\d+),(-?\d+)(?:,[^,]+)?$/.exec(text);
    if (!entry) throw new Error(`Invalid DA entry for ${record.source}`);
    const line = Number(entry[1]);
    record.lines++;
    if (record.file.changed.has(line)) record.file.lines.set(line, Number(entry[2]) > 0);
  } else if (text.startsWith('BRDA:')) {
    const entry = /^BRDA:(\d+),(\d+),(\d+),(-?\d+|-)$/.exec(text);
    if (!entry) throw new Error(`Invalid BRDA entry for ${record.source}`);
    const line = Number(entry[1]);
    record.branches++;
    if (record.file.changed.has(line)) {
      record.file.branches.set(`${line},${entry[2]},${entry[3]}`, Number(entry[4]) > 0);
    }
  } else if (/^(LF|BRF):/.test(text)) {
    const [key, value] = text.split(':');
    record[key] = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  }
}

function finishRecord(record, report) {
  if (!record) throw new Error(`Unexpected end_of_record in ${report}`);
  if (!record.file) return;
  // These reporters emit totals even for type-only files with LF:0.
  if (record.lines !== record.LF || record.branches !== record.BRF) {
    throw new Error(`Incomplete LCOV totals for ${record.source} in ${report}`);
  }
  record.file.seen = true;
}

async function readReport(report, pkg, files) {
  const input = createInterface({
    input: createReadStream(resolveReportPath(report)),
    crlfDelay: Infinity,
  });
  let record;
  let records = 0;
  for await (const text of input) {
    if (text.startsWith('SF:')) {
      if (record) throw new Error(`Unterminated LCOV record in ${report}`);
      // Vitest produces SF paths relative to its package.
      const source = `${pkg}/${path.posix.normalize(text.slice(3))}`;
      const file = files.get(source);
      if (file?.seen) throw new Error(`Expected a single Vitest LCOV record for ${source}`);
      record = { source, file, lines: 0, branches: 0 };
    } else if (text === 'end_of_record') {
      finishRecord(record, report);
      records++;
      record = undefined;
    } else if (record?.file) {
      readEntry(record, text);
    }
  }
  if (record || !records) throw new Error(`Incomplete LCOV report: ${report}`);
}

async function readCoverageReports(files, args) {
  const cli = process.env.CLI === 'true';
  const web = process.env.WEB === 'true';
  const conformance = cli && process.env.CONFORMANCE === 'true';
  const lcovSelected = [cli, web];
  // Selected reports are validated by their readers. An unused artifact may be absent.
  for (const [index, argument] of args.entries()) {
    if (!(lcovSelected[index] ?? conformance)) resolveReportPath(argument, false);
  }
  const [cliReport, webReport, baseline, ...evidence] = args;
  if (cli) await readReport(cliReport, 'gitnexus', files);
  if (conformance) {
    if (!evidence.length) throw new Error('Conformance coverage evidence reports are required');
    supplementConformanceCoverage(files, baseline, evidence);
  }
  if (web) await readReport(webReport, 'gitnexus-web', files);
}

async function main() {
  const files = changedSources();
  await readCoverageReports(files, process.argv.slice(2));
  let changed = 0;
  let covered = 0;
  let coverable = 0;
  for (const [file, { seen, lines, branches, changed: additions }] of files) {
    if (!seen) throw new Error(`Missing LCOV record for changed source ${file}`);
    changed += additions.size;
    const hits = [...lines.values(), ...branches.values()].filter(Boolean).length;
    const total = lines.size + branches.size;
    console.log(`${JSON.stringify(file)}: ${hits}/${total} line and branch hits`);
    coverable += total;
    covered += hits;
  }
  if (changed < 20 || !coverable) {
    console.log(
      `Coverage threshold does not apply (${changed} changed source lines, ${coverable} lines and branches to cover).`,
    );
    return;
  }
  // A failing 79.995% must not display as the passing 80.00% threshold.
  const percent = (Math.floor((10_000 * covered) / coverable) / 100).toFixed(2);
  console.log(
    `Changed coverage: ${covered}/${coverable} (${percent}%) across ${changed} changed source lines. Required: 80%.`,
  );
  if (100 * covered < 80 * coverable) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
