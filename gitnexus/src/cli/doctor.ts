import { getRuntimeCapabilities, getRuntimeFingerprint } from '../core/platform/capabilities.js';
import { findLegacyLocalIndex } from '../storage/shared-store-lifecycle.js';
import { InvalidEmbeddingConfigError, resolveEmbeddingConfig } from '../core/embeddings/config.js';
import { isHttpMode } from '../core/embeddings/http-client.js';
import {
  getLocalEmbeddingRuntimeBlocker,
  localEmbeddingPrefixUnloadableMessage,
  localEmbeddingStackMissingMessage,
} from '../core/embeddings/runtime-support.js';
import {
  isPrefixRuntimeLoadable,
  resolveEmbeddingRuntime,
  type EmbeddingRuntimeResolution,
} from '../core/embeddings/runtime-install.js';
import { cudaRedirectDoctorStatus } from '../core/embeddings/onnxruntime-node-resolver.js';
import {
  checkLbugNative,
  ftsAvailabilityLabel,
  type NativeCheckResult,
  probeFtsExtensionLoad,
  probeVectorExtensionLoad,
} from '../core/lbug/native-check.js';
import {
  getEffectiveBufferPoolSizes,
  getOsPageSize,
  isPageSizeAwareLadybug,
} from '../core/lbug/lbug-config.js';
import {
  diagnoseExtensionLoad,
  extractExtensionPath,
  reportsMissingWindowsModule,
} from '../core/lbug/extension-load-error.js';
import { resolveFtsVersionPair } from '../core/lbug/vendored-extension-path.js';
import {
  appliesToHost,
  probeWindowsOpenSsl3Bounded,
  windowsDllSearchDirs,
  windowsOpenSslCheckLine,
} from '../core/lbug/windows-openssl-probe.js';
import {
  getExtensionInstallPolicy,
  resolveAnalyzeInstallPolicy,
} from '../core/lbug/extension-loader.js';
import { updateEligibleInstallSync } from '../core/install-context.js';
import { readValidatedUpdateCacheSync, type ValidatedUpdateCache } from '../core/update-cache.js';
import { t } from './i18n/index.js';
import { cachedUpdateNoticeLine } from './update-notice.js';
import { formatSlotSize, staleReasonLabel } from './stale-branch-format.js';
import {
  findRegistryEntryByRepoPath,
  findRepo,
  listRegisteredRepos,
} from '../storage/repo-manager.js';
import {
  isDeleteCandidate,
  listStaleBranchSlots,
  staleListingBlock,
  type StaleBranchSlot,
} from '../storage/stale-branch-slots.js';

function isCombiningMark(codePoint: number): boolean {
  return (
    (codePoint >= 0x0300 && codePoint <= 0x036f) ||
    (codePoint >= 0x1ab0 && codePoint <= 0x1aff) ||
    (codePoint >= 0x1dc0 && codePoint <= 0x1dff) ||
    (codePoint >= 0x20d0 && codePoint <= 0x20ff) ||
    (codePoint >= 0xfe20 && codePoint <= 0xfe2f)
  );
}

function isWideCodePoint(codePoint: number): boolean {
  return (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    codePoint === 0x2329 ||
    codePoint === 0x232a ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1f64f) ||
    (codePoint >= 0x1f900 && codePoint <= 0x1f9ff) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  );
}

export function displayWidth(value: string): number {
  let width = 0;
  for (const char of value) {
    const codePoint = char.codePointAt(0);
    if (codePoint === undefined || codePoint === 0) continue;
    if (isCombiningMark(codePoint)) continue;
    width += isWideCodePoint(codePoint) ? 2 : 1;
  }
  return width;
}

export function padDisplayEnd(value: string, columns: number): string {
  return value + ' '.repeat(Math.max(0, columns - displayWidth(value)));
}

const label = (key: Parameters<typeof t>[0], width: number): string => padDisplayEnd(t(key), width);

/**
 * Embedding-runtime support status for the `doctor` Embeddings section.
 * Pure and DI-friendly so it can be unit-tested without running the whole
 * command. Delegates the platform decision to
 * {@link getLocalEmbeddingRuntimeBlocker} so the wording stays in one place.
 *
 * - HTTP mode: always supported (never touches the native runtime).
 * - Local mode on an unsupported platform (macOS Intel, #1515): reports the
 *   blocker as `detail` so the caller can surface the full guidance.
 */
export function localEmbeddingDoctorStatus(opts: {
  httpMode: boolean;
  platform?: NodeJS.Platform;
  arch?: NodeJS.Architecture;
  /** Injectable for tests; defaults to probing the real install. */
  resolution?: EmbeddingRuntimeResolution | null;
  /** Injectable for tests; defaults to this Node's registerHooks capability. */
  prefixLoadable?: boolean;
}): { status: string; detail: string | null } {
  if (opts.httpMode) {
    return { status: '✓ http endpoint configured', detail: null };
  }
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const blocker = getLocalEmbeddingRuntimeBlocker({ platform, arch });
  if (blocker) {
    return { status: `✗ local embeddings unavailable on ${platform}/${arch}`, detail: blocker };
  }
  const resolution = opts.resolution !== undefined ? opts.resolution : resolveEmbeddingRuntime();
  if (resolution === null) {
    return {
      status: '✗ local embedding stack not installed',
      detail: localEmbeddingStackMissingMessage(),
    };
  }
  // A prefix-sourced stack needs module.registerHooks to load; on Node < 22.15 /
  // < 23.5 it is present but unreachable (#2372). Report loadability, not bare
  // presence, so the diagnostic stops claiming a ✓ the loader can't honour.
  const prefixLoadable = opts.prefixLoadable ?? isPrefixRuntimeLoadable();
  if (resolution.source === 'runtime-prefix' && !prefixLoadable) {
    return {
      status: '✗ embedding stack installed in the prefix but not loadable on this Node',
      detail: localEmbeddingPrefixUnloadableMessage(),
    };
  }
  return { status: '✓ local embeddings supported', detail: null };
}

/**
 * Page-size lines for the `doctor` Runtime section (#1231). Pure so the
 * warning gate can be unit-tested without running the whole command (the
 * `localEmbeddingDoctorStatus` precedent above) — but takes the probed
 * values as plain params rather than injectable probes, because `undefined`
 * is a *meaningful* pageSize state here (probe unavailable / win32) and
 * would collide with a "not provided → use default" DI convention.
 *
 * Returns 0 lines (page size unknown), 1 line (page size), or 2 lines
 * (page size + non-4K warning when the installed @ladybugdb/core does not
 * detect the OS page size at runtime).
 */
export function pageSizeDoctorLines(
  pageSize: number | undefined,
  ladybugVersion: string | undefined,
): string[] {
  if (pageSize === undefined) return [];
  const lines = [`  ${padDisplayEnd('page size', 10)}${pageSize}`];
  if (pageSize > 4096 && !isPageSizeAwareLadybug(ladybugVersion)) {
    // Don't assert "< 0.18.0" as fact when the version is unresolvable
    // (#2424 review R2) — name the unknown state instead.
    const versionClause =
      ladybugVersion === undefined
        ? 'an unknown @ladybugdb/core version (may predate 0.18.0)'
        : `@ladybugdb/core < 0.18.0`;
    lines.push(
      `  ${padDisplayEnd('', 10)}⚠ non-4K page size with ${versionClause} — ` +
        `'gitnexus analyze' may fail during COPY (#1231). Upgrade gitnexus (npm install -g gitnexus@latest).`,
    );
  }
  return lines;
}

/**
 * The hintless buffer-pool doctor line (#2631) — the pool the next Database
 * open in THIS process would get. Same plain-params testable-helper shape as
 * pageSizeDoctorLines above. `pool` and `readPool` are the writable and
 * read-only values from getEffectiveBufferPoolSizes(); when they differ, both
 * are printed and named. `0` is the pass-through sentinel for LadybugDB's
 * native 80%-of-RAM default, never printed as "0 MiB".
 * `envRaw` (the raw GITNEXUS_LBUG_BUFFER_POOL_SIZE value) marks
 * operator-supplied absolute values as "(env override)" — no scaling suffix:
 * the hintless default is deliberately unscaled (#2557), and an env value is
 * absolute, so a "×N" note would misdescribe both.
 */
export function poolSizeDoctorLine(
  pool: number,
  envRaw: string | undefined,
  readPool: number = pool,
): string {
  const format = (bytes: number) =>
    bytes === 0 ? 'native 80% of RAM' : `${Math.round(bytes / (1024 * 1024))} MiB`;
  const value =
    readPool === pool ? format(pool) : `${format(pool)} writers, ${format(readPool)} readers`;
  const envNote = envRaw !== undefined && envRaw.trim().length > 0 ? ' (env override)' : '';
  return `  ${padDisplayEnd('pool size', 10)}${value}${envNote}`;
}

/**
 * The `native` status line. Literal label like the page-size and pool-size lines
 * above (no i18n key).
 *
 * A failed check is not automatically a MISSING binary, and saying so is the
 * same misdiagnosis #2672 fixed one layer down: on a host whose glibc is too
 * old, `lbugjs.node` is present and merely unloadable, so "missing" sent users
 * to reinstall a file that was already there — while the detail written to
 * stderr right below said the opposite. Render what the check actually found.
 */
export function nativeStatusLine(check: NativeCheckResult): string {
  return `  ${padDisplayEnd('native', 10)}${nativeStatusText(check)}`;
}

/**
 * Cwd leftover-slot lines (#3331). Pure: no deletes and no registry scan.
 * When heads cannot be listed, do not title rows as orphaned or name
 * `clean --stale` (#3337): that command refuses to delete in the same state.
 */
export function leftoverBranchSlotDoctorLines(slots: StaleBranchSlot[]): string[] {
  if (slots.length === 0) return [];
  const listingBlock = staleListingBlock(slots);
  if (listingBlock === 'heads-unavailable') {
    return [t('clean.stale.headsUnavailable')];
  }
  if (listingBlock === 'listing-failed') {
    return [t('clean.stale.listingFailed')];
  }
  const lines = [t('doctor.orphanedBranches')];
  let total = 0;
  for (const slot of slots) {
    total += slot.sizeBytes;
    lines.push(
      `  ${slot.branch}  ${staleReasonLabel(slot.reason)}  ${formatSlotSize(slot.sizeBytes)}`,
    );
  }
  lines.push(`  ${t('doctor.orphanedBranches.total', { size: formatSlotSize(total) })}`);
  if (slots.some(isDeleteCandidate)) {
    lines.push(`  ${t('doctor.orphanedBranches.reclaim')}`);
  }
  return lines;
}

function nativeStatusText(check: NativeCheckResult): string {
  if (check.ok) return '✓ lbugjs.node loaded';
  switch (check.kind) {
    case 'package_missing':
      return '✗ @ladybugdb/core not installed';
    case 'load_failed':
      return '✗ lbugjs.node present but failed to load';
    case 'binary_unwritable':
      // The prebuilt exists; only the copy into node_modules was refused. Saying
      // "missing" here would contradict the detail printed underneath (#2672).
      return '✗ lbugjs.node not installed (node_modules not writable)';
    default:
      // 'binary_missing', and any future kind: the conservative claim.
      return '✗ lbugjs.node missing';
  }
}

export function cachedUpdateDoctorLine(options: {
  installedVersion: string;
  eligible: boolean;
  env: NodeJS.ProcessEnv;
  readCache: () => ValidatedUpdateCache | null;
}): string | null {
  return cachedUpdateNoticeLine(options);
}

export const doctorCommand = async () => {
  const fingerprint = getRuntimeFingerprint();
  const capabilities = getRuntimeCapabilities();

  console.log(t('doctor.title') + '\n');
  console.log(t('doctor.runtime'));
  console.log(`  ${label('doctor.labels.os', 10)}${fingerprint.platform}/${fingerprint.arch}`);
  console.log(`  ${label('doctor.labels.node', 10)}${fingerprint.node}`);
  console.log(`  ${label('doctor.labels.gitnexus', 10)}${fingerprint.gitnexus}`);
  const updateLine = cachedUpdateDoctorLine({
    installedVersion: fingerprint.gitnexus,
    eligible: updateEligibleInstallSync(),
    env: process.env,
    readCache: () => readValidatedUpdateCacheSync(),
  });
  if (updateLine) console.log(`  ${updateLine}`);
  console.log(`  ${label('doctor.labels.ladybugdb', 10)}${fingerprint.ladybugdb ?? 'unknown'}`);
  // OS page size next to the LadybugDB version because the two interact:
  // @ladybugdb/core < 0.18.0 assumed 4 KiB pages in its buffer manager and
  // crashes mid-COPY on 16 KiB/64 KiB-page kernels (#1231). Literal label
  // (like the 'native' line below) to avoid adding i18n keys.
  for (const line of pageSizeDoctorLines(getOsPageSize(), fingerprint.ladybugdb)) {
    console.log(line);
  }
  // Hintless buffer pool for the next writable and read-only DB open (#2631).
  // Literal label like the page size line above (no i18n key).
  const pools = getEffectiveBufferPoolSizes();
  console.log(
    poolSizeDoctorLine(pools.write, process.env.GITNEXUS_LBUG_BUFFER_POOL_SIZE, pools.read),
  );
  const nativeCheck = checkLbugNative();
  console.log(nativeStatusLine(nativeCheck));
  if (!nativeCheck.ok) {
    process.stderr.write(`\n${nativeCheck.message?.replace(/^/gm, '  ')}\n\n`);
  }
  console.log(`  ${label('doctor.labels.onnx', 10)}${fingerprint.onnxruntime ?? 'unknown'}`);
  console.log('');
  console.log(t('doctor.capabilities'));
  console.log(`  ${label('doctor.labels.graphStore', 18)}${capabilities.graph}`);
  // Windows error 126 does not name the missing DLL. Check for the OpenSSL 3
  // DLLs the extensions import and name what is missing (#4812). Printed
  // before the shared remedy, which leads with the VC++ runtime, and at most
  // once, under the first extension that needs it.
  let openSslChecked = false;
  const printOpenSslCheck = (reason: string) => {
    if (openSslChecked || !appliesToHost()) return;
    openSslChecked = true;
    // The lookups run in a child process with a time limit, so an unreachable
    // mapped network drive cannot block doctor.
    const search = windowsDllSearchDirs();
    const line = windowsOpenSslCheckLine(
      probeWindowsOpenSsl3Bounded(search.dirs),
      reportsMissingWindowsModule(reason),
      search.skipped,
    );
    console.log(`  ${padDisplayEnd('', 18)}${line}`);
  };
  // Live LOAD probe, not the static platform capability — the static value
  // said "available" while analyze failed to load the extension (#2374).
  const ftsProbe = nativeCheck.ok
    ? await probeFtsExtensionLoad()
    : { loaded: false, reason: 'LadybugDB native module (lbugjs.node) failed to load' };
  console.log(`  ${label('doctor.labels.fullTextSearch', 18)}${ftsAvailabilityLabel(ftsProbe)}`);
  if (!ftsProbe.loaded && ftsProbe.reason) {
    console.log(`  ${padDisplayEnd('', 18)}${ftsProbe.reason}`);
    // Add an actionable remedy for recognized failure classes (#2374). The
    // Windows missing-dependency case is the point of this: the raw error 126
    // ("specified module could not be found") is opaque, so name the fix (VC++
    // redist, then OpenSSL) instead of leaving the user to reinstall in vain.
    // `unknown`'s remedy is "run doctor", which would be circular here.
    // Policy `never` is not a load failure — skip structural diagnosis.
    const { kind, remedy } = ftsProbe.suppressed
      ? { kind: 'unknown' as const, remedy: '' }
      : diagnoseExtensionLoad(
          ftsProbe.reason,
          'FTS',
          extractExtensionPath(ftsProbe.reason),
          resolveFtsVersionPair(extractExtensionPath(ftsProbe.reason)),
        );
    if (kind === 'missing_dependency') printOpenSslCheck(ftsProbe.reason);
    if (kind !== 'unknown') {
      console.log(`  ${padDisplayEnd('', 18)}${remedy}`);
    }
  }
  // Live LOAD probe for VECTOR too (#2623). The static capability is just
  // `platform !== 'win32'`, so it printed "available" on the very machines
  // where analyze was failing to load the extension — the same contradiction
  // #2374 fixed for FTS above, and exactly what #2623's reporter saw while
  // every incremental analyze died on an unloaded VECTOR extension.
  const vectorProbe = nativeCheck.ok
    ? await probeVectorExtensionLoad()
    : { loaded: false, reason: 'LadybugDB native module (lbugjs.node) failed to load' };
  console.log(
    `  ${label('doctor.labels.vectorIndex', 18)}${vectorProbe.loaded ? 'available' : 'unavailable'}`,
  );
  if (!vectorProbe.loaded && vectorProbe.reason) {
    console.log(`  ${padDisplayEnd('', 18)}${vectorProbe.reason}`);
    const { kind, remedy } = diagnoseExtensionLoad(vectorProbe.reason, 'VECTOR');
    if (kind === 'missing_dependency') printOpenSslCheck(vectorProbe.reason);
    if (kind !== 'unknown') {
      console.log(`  ${padDisplayEnd('', 18)}${remedy}`);
    }
  }
  // Doctor has no repository target, so this probe can report only whether the
  // runtime can load VECTOR. It cannot claim that a repository has built the
  // named HNSW index. Keep the capability and repository state distinct.
  console.log(
    `  ${label('doctor.labels.semanticMode', 18)}${t(
      vectorProbe.loaded
        ? 'doctor.vectorCapability.indexUnverified'
        : 'doctor.vectorCapability.exactScanOnly',
    )}`,
  );
  // Surface the optional-extension install policy so offline users can see
  // whether analyze/query will reach the network (extension.ladybugdb.com).
  // Literal label (like the 'native' line) to avoid adding i18n keys.
  const serveQueryPolicy = getExtensionInstallPolicy();
  const analyzePolicy = resolveAnalyzeInstallPolicy();
  const policyHint = (policy: string) =>
    policy === 'load-only'
      ? ' (offline; load only, no network install)'
      : policy === 'never'
        ? ' (optional extensions disabled)'
        : ' (installs missing extensions over network)';
  console.log(
    `  ${padDisplayEnd('Ext install:', 18)}serve/query=${serveQueryPolicy}${policyHint(serveQueryPolicy)}; analyze=${analyzePolicy}${policyHint(analyzePolicy)}`,
  );
  console.log(
    `  ${label('doctor.labels.exactScanLimit', 18)}${t('doctor.chunks', { count: capabilities.exactScanLimit })}`,
  );
  if (capabilities.reason)
    console.log(`  ${label('doctor.labels.note', 18)}${capabilities.reason}`);
  console.log('');
  console.log(t('doctor.embeddings'));
  console.log(`  ${label('doctor.labels.backend', 12)}${isHttpMode() ? 'http' : 'local'}`);
  try {
    const embeddingConfig = resolveEmbeddingConfig();
    console.log(`  ${label('doctor.labels.device', 12)}${embeddingConfig.device}`);
    console.log(`  ${label('doctor.labels.threads', 12)}${embeddingConfig.threads}`);
    console.log(
      `  ${label('doctor.labels.batch', 12)}${t('doctor.nodes', { count: embeddingConfig.batchSize })}`,
    );
    console.log(
      `  ${label('doctor.labels.subBatch', 12)}${t('doctor.chunks', { count: embeddingConfig.subBatchSize })}`,
    );
  } catch (error) {
    if (!(error instanceof InvalidEmbeddingConfigError)) {
      throw error;
    }
    // A diagnostic command must still report the other probes when this
    // configuration is invalid. Do not print fallback settings as effective.
    process.stderr.write(`\n  ${error.message}\n\n`);
    process.exitCode = 1;
  }
  // Surface local-runtime support so macOS Intel users see up front that local
  // embeddings can't load here (the bundled ONNX Runtime ships no darwin/x64
  // native binding, #1515) — rather than discovering it only when
  // `analyze --embeddings` fails. Literal label like the 'native' line above.
  const support = localEmbeddingDoctorStatus({ httpMode: isHttpMode() });
  console.log(`  ${padDisplayEnd('Support:', 12)}${support.status}`);
  if (support.detail) {
    process.stderr.write(`\n${support.detail.replace(/^/gm, '  ')}\n\n`);
  }
  // Surface the CUDA-build-redirect decision so "why is my CUDA-13 host
  // still on CPU" is visible without digging through debug logs (#2341
  // follow-up). Only meaningful on the local runtime path.
  if (!isHttpMode()) {
    const cudaRedirect = cudaRedirectDoctorStatus();
    console.log(`  ${padDisplayEnd('CUDA:', 12)}${cudaRedirect.status}`);
    if (cudaRedirect.detail) {
      console.log(`  ${padDisplayEnd('', 12)}${cudaRedirect.detail}`);
    }
  }
  // Cwd leftover-slot report only; never delete.
  const cwdRepo = await findRepo(process.cwd());
  if (!cwdRepo) return;
  const entries = await listRegisteredRepos();
  const entry = findRegistryEntryByRepoPath(entries, cwdRepo.repoPath);
  const slots = await listStaleBranchSlots({
    repoPath: cwdRepo.repoPath,
    storagePath: cwdRepo.storagePath,
    branches: entry?.branches,
  });
  const leftoverLines = leftoverBranchSlotDoctorLines(slots);
  // A pre-adoption index left in <repo>/.gitnexus after this checkout moved
  // into a shared store (#3352).
  const legacy = await findLegacyLocalIndex(cwdRepo.repoPath, cwdRepo.storagePath);
  if (legacy) {
    leftoverLines.push(
      t('status.legacyLocalIndex', { path: legacy.dir, size: formatSlotSize(legacy.bytes) }),
    );
  }
  if (leftoverLines.length === 0) return;
  console.log('');
  for (const line of leftoverLines) {
    console.log(line);
  }
};
