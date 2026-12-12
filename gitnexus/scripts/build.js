#!/usr/bin/env node
/**
 * Build script that compiles gitnexus and inlines gitnexus-shared into the dist.
 *
 * Steps:
 *  1. Build gitnexus-shared (tsc)
 *  2. Build gitnexus (tsc)
 *  3. Copy gitnexus-shared/dist → dist/_shared
 *  4. Rewrite bare 'gitnexus-shared' specifiers → relative paths
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runWebBuild } from './build-web.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SHARED_ROOT = path.resolve(ROOT, '..', 'gitnexus-shared');
const DIST = path.join(ROOT, 'dist');
const SHARED_DEST = path.join(DIST, '_shared');
const DEFAULT_BUILD_TIMEOUT_MS = 600_000;

function getBuildTimeoutMs() {
  const raw = process.env.GITNEXUS_BUILD_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_BUILD_TIMEOUT_MS;

  const parsed = Number.parseInt(raw, 10);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;

  console.warn(
    `[build] ignoring invalid GITNEXUS_BUILD_TIMEOUT_MS=${JSON.stringify(raw)}; using ${DEFAULT_BUILD_TIMEOUT_MS}ms`,
  );
  return DEFAULT_BUILD_TIMEOUT_MS;
}

const BUILD_TIMEOUT_MS = getBuildTimeoutMs();

// Published-package guard: when installed from the npm registry the
// monorepo sibling `gitnexus-shared` does not exist and `dist/` is
// already pre-built. Skip the build to avoid a misleading ENOENT
// crash (#1795).
if (!fs.existsSync(SHARED_ROOT)) {
  if (fs.existsSync(DIST)) {
    console.log('[build] skipping — dist/ already present (published package).');
    process.exit(0);
  }
  console.error(
    `[build] gitnexus-shared not found at ${SHARED_ROOT} and no dist/ exists.\n` +
      'Are you running from the monorepo checkout? Run `npm install` from the repo root first.',
  );
  process.exit(1);
}

const HOOK_LAUNCHER_SOURCE = path.resolve(
  ROOT,
  '..',
  'gitnexus-claude-plugin',
  'hooks',
  'gitnexus-hook.js',
);
if (!fs.existsSync(HOOK_LAUNCHER_SOURCE)) {
  console.error(
    `[build] Claude hook launcher source not found at ${HOOK_LAUNCHER_SOURCE}.\n` +
      'Build from the full monorepo checkout, or include ' +
      'gitnexus-claude-plugin/hooks/gitnexus-hook.js in the build context before running npm ci or npm run build.',
  );
  process.exit(1);
}

// Launch tsc as `node typescript/lib/tsc.js` on every OS. The `.bin/tsc` /
// `tsc.cmd` shims are Windows-only wrappers; `execFileSync` cannot spawn a
// `.cmd` without a shell, and a separate `npm ci` in gitnexus-shared would
// pull a second TypeScript 7 optional-platform install (7+ minutes in CI).
const tscJs = path.join(ROOT, 'node_modules', 'typescript', 'lib', 'tsc.js');
if (!fs.existsSync(tscJs)) {
  console.error(
    `[build] missing ${tscJs}. Install gitnexus dependencies first (npm ci in gitnexus/).`,
  );
  process.exit(1);
}

const sourceMaps = process.env.GITNEXUS_BUILD_SOURCE_MAPS === '1';

function runTsc(cwd, flags = []) {
  execFileSync(process.execPath, [tscJs, ...flags], {
    cwd,
    stdio: 'inherit',
    timeout: BUILD_TIMEOUT_MS,
  });
}

// ── 1. Build gitnexus-shared ───────────────────────────────────────
console.log('[build] compiling gitnexus-shared…');
runTsc(SHARED_ROOT, sourceMaps ? ['--inlineSources'] : []);

// ── 2. Build gitnexus ──────────────────────────────────────────────
console.log('[build] compiling gitnexus…');
runTsc(ROOT, sourceMaps ? ['--sourceMap', '--inlineSources'] : []);

// Package the thin launcher from its single authored source. It contains no
// hook behavior; setup installs it to recover if an npm execution cache moves.
fs.copyFileSync(HOOK_LAUNCHER_SOURCE, path.join(DIST, 'cli', 'claude-hook-launcher.cjs'));

// ── 3. Copy shared dist ────────────────────────────────────────────
console.log('[build] copying shared module into dist/_shared…');
const sharedDist = path.join(SHARED_ROOT, 'dist');
const { relocateSharedSourceMap, rewriteSharedImports } =
  await import('./rewrite-shared-imports.js');
fs.cpSync(sharedDist, SHARED_DEST, { recursive: true });
if (sourceMaps) {
  walk(SHARED_DEST, ['.map'], (copy) => {
    relocateSharedSourceMap(path.join(sharedDist, path.relative(SHARED_DEST, copy)), copy);
  });
}

// ── 4. Rewrite imports ─────────────────────────────────────────────
console.log('[build] rewriting gitnexus-shared imports…');
let rewritten = 0;

function rewriteFile(filePath) {
  const target = path.relative(path.dirname(filePath), path.join(SHARED_DEST, 'index.js'));
  const specifier = target.split(path.sep).join('/');
  if (
    rewriteSharedImports(
      filePath,
      specifier.startsWith('.') ? specifier : './' + specifier,
      sourceMaps,
    )
  ) {
    rewritten++;
  }
}

function walk(dir, extensions, cb) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, extensions, cb);
    } else if (extensions.some((ext) => entry.name.endsWith(ext))) {
      cb(full);
    }
  }
}

walk(DIST, ['.js', '.d.ts'], rewriteFile);

// ── 4b. Bundle worker entries ───────────────────────────────────────
// Node worker threads share no ESM module cache: every worker isolate
// re-loads the whole unbundled module graph (measured ~2.0s per worker).
// Bundle the worker's internal module graph to reduce startup time.
console.log('[build] bundling worker entries…');
const parseWorkerIn = path.join(DIST, 'core', 'ingestion', 'workers', 'parse-worker.js');
const parseWorkerOut = path.join(DIST, 'core', 'ingestion', 'workers', 'parse-worker.bundled.js');
if (fs.existsSync(parseWorkerIn)) {
  const { build } = await import('esbuild');
  const { workerBundleInputs } = await import('./worker-bundle-inputs.js');
  const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const inputs = new Map();
  const { outputFiles, metafile } = await build({
    write: false,
    metafile: true,
    sourcemap: sourceMaps ? 'linked' : false,
    plugins: [
      {
        name: 'record-worker-inputs',
        setup(context) {
          context.onLoad({ filter: /.*/, namespace: 'file' }, ({ path: input }) => {
            const contents = fs.readFileSync(input);
            const relative = path.relative(DIST, input).split(path.sep).join('/');
            inputs.set(relative, digest(contents));
            return { contents, loader: 'default', resolveDir: path.dirname(input) };
          });
        },
      },
    ],
    absWorkingDir: ROOT,
    entryPoints: [parseWorkerIn],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: parseWorkerOut,
    // Keep package resolution in the installed runtime. The parent and its workers
    // share query definitions, and each dynamic loader resolves from its own module.
    packages: 'external',
    external: [
      path.join(DIST, 'core', 'ingestion', 'tree-sitter-queries.js'),
      path.join(DIST, 'core', 'logger.js'),
      path.join(DIST, 'core', 'tree-sitter', 'grammar-sources.js'),
    ],
    banner: {
      js: "import{createRequire as __createRequire}from'node:module';const require=__createRequire(import.meta.url);",
    },
    logLevel: 'error',
  });
  for (const file of outputFiles) fs.writeFileSync(file.path, file.contents);
  const contents = outputFiles.find((file) => file.path === parseWorkerOut).contents;
  const receipt = {
    bundle: digest(contents),
    inputs: workerBundleInputs(metafile.inputs, inputs, ROOT, DIST),
  };
  fs.appendFileSync(parseWorkerOut, '// gitnexus-worker-receipt ' + JSON.stringify(receipt) + '\n');
} else {
  console.warn('[build] parse-worker.js missing — skipping worker bundle');
}

// ── 5. Make CLI entry executable ────────────────────────────────────
const cliEntry = path.join(DIST, 'cli', 'index.js');
if (process.platform !== 'win32' && fs.existsSync(cliEntry)) {
  fs.chmodSync(cliEntry, 0o755);
}

// ── 6. Build & copy web UI (opt-in) ─────────────────────────────────
// Web UI is a separate package and is only required in the published
// tarball, so it is built by `prepack --web`, not by `prepare`. Serve
// falls back to the landing page when web/ is absent. CLI-only builds
// delete stale web/ except during npm pack/publish prepare, which must
// keep the prepack output.
runWebBuild({ root: ROOT, dist: DIST, timeoutMs: BUILD_TIMEOUT_MS });

console.log(`[build] done — rewrote ${rewritten} files.`);
