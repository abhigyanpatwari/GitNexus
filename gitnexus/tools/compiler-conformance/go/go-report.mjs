import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const GO_DIR = path.dirname(fileURLToPath(import.meta.url));
const ORACLE_DIR = path.join(GO_DIR, 'oracle');

let cachedBinaryPath = null;

function resolveGoBinary() {
  return process.env.GO?.trim() || 'go';
}

function goEnv() {
  return {
    ...process.env,
    GOPROXY: 'off',
    GONOPROXY: 'none',
    GOSUMDB: 'off',
    GOTOOLCHAIN: 'local',
  };
}

export function ensureGoOracleBinary() {
  if (cachedBinaryPath) return cachedBinaryPath;

  const goBin = resolveGoBinary();
  const env = goEnv();
  const probe = spawnSync(goBin, ['version'], { encoding: 'utf8', env });
  if (probe.error || probe.status !== 0) {
    const detail = probe.error?.message || probe.stderr || `exit ${probe.status}`;
    throw new Error(
      `Go toolchain is required for Go compiler conformance (tried "${goBin}"): ${detail}`,
    );
  }

  // Go can reuse its own build cache. Only execute a binary this process built
  // in a newly created private directory, including when several runners overlap.
  const directory = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-go-oracle-'));
  process.once('exit', () => rmSync(directory, { recursive: true, force: true }));
  const ext = process.platform === 'win32' ? '.exe' : '';
  const binPath = path.join(directory, 'go-oracle' + ext);
  execFileSync(goBin, ['build', '-o', binPath, '.'], {
    cwd: ORACLE_DIR,
    env,
    stdio: 'pipe',
    encoding: 'utf8',
  });

  cachedBinaryPath = binPath;
  return binPath;
}

export function runGoOracle(fixtureDir, options = {}) {
  const { includeTests = true } = options;
  const binPath = ensureGoOracleBinary();
  const args = [];
  if (includeTests) {
    args.push('--tests');
  }
  args.push(path.resolve(fixtureDir));
  const stdout = execFileSync(binPath, args, {
    cwd: ORACLE_DIR,
    env: goEnv(),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}

export function goCallReport(report) {
  return {
    producer: report.producer,
    sites: report.sites.map((site) => ({
      file: site.file,
      start: site.start,
      end: site.end,
      status: site.status,
      ...(site.target !== undefined ? { target: site.target } : {}),
      ...(site.description !== undefined ? { description: site.description } : {}),
    })),
    edges: report.edges.map((edge) => ({
      from: edge.from,
      to: edge.to,
    })),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let includeTests = true;
  let fullReport = false;
  let fixtureDir;
  for (const arg of args) {
    if (arg === '--no-tests') {
      includeTests = false;
    } else if (arg === '--full') {
      fullReport = true;
    } else if (!fixtureDir) {
      fixtureDir = arg;
    } else {
      console.error(`Unexpected argument: ${arg}`);
      process.exit(2);
    }
  }
  if (!fixtureDir) {
    console.error('usage: node go-report.mjs [--full] [--no-tests] <fixture-directory>');
    process.exit(2);
  }
  const report = runGoOracle(fixtureDir, { includeTests });
  process.stdout.write(`${JSON.stringify(fullReport ? report : goCallReport(report), null, 2)}\n`);
}
