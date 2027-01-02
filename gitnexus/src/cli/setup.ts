/**
 * Setup Command
 *
 * One-time global MCP configuration writer.
 * Detects installed AI editors and writes the appropriate MCP config
 * so the GitNexus MCP server is available in all projects.
 */

import fs from 'fs/promises';
import * as fsSync from 'node:fs';
import { createRequire } from 'node:module';
import path from 'path';
import os from 'os';
import { execFile, execFileSync } from 'child_process';
import { promisify } from 'util';
import { fileURLToPath } from 'url';
import {
  parseTree,
  findNodeAtLocation,
  getNodeValue,
  modify,
  applyEdits,
  ParseError,
  parse as parseJsonc,
} from 'jsonc-parser';
import { parse as parseToml, TomlError } from 'smol-toml';
import { packageVersion } from '../core/package-version.js';
import { composeWin32Command } from '../core/embeddings/runtime-install.js';
import { getGlobalDir } from '../storage/repo-manager.js';
import { writeFileAtomic } from '../storage/fs-atomic.js';
import {
  claudeConfigPaths,
  getEditorTargets,
  mcpTarget,
  skillTarget,
  hookTarget,
  pluginFileTarget,
  detectIndentation,
  splitBom,
  type EditorId,
} from './editor-targets.js';
import { isEnoent } from '../lib/utils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const execFileAsync = promisify(execFile);

// Pin the npx fallback to the installed version. Reason: setup.ts writes
// a config that persists in the user's editor and is invoked on every MCP
// connect. Pinning to the installed version means subsequent invocations
// skip the npm-registry metadata roundtrip (and stay reproducible until
// the user upgrades). The plugin skill mcp.json are likewise pinned and
// re-stamped every release by scripts/sync-plugin-manifests.mjs (#2445),
// since they too execute `gitnexus@<version>` on connect. Only the READMEs
// stay on `gitnexus@latest` — they're quickstart docs, not executed state.
const PKG_VERSION = packageVersion();
if (!PKG_VERSION) {
  throw new Error(
    'gitnexus/package.json#version is missing or not a string — cannot generate MCP fallback config.',
  );
}
// Version-pinned ref for the persisted MCP entry — deliberately distinct from
// the cjs's exported `gitnexus@latest` hint ref (resolve-analyze-cmd.cjs); the
// two are not unified (see the comment above and that file's MCP_PINNED_REF).
const MCP_PINNED_REF = `gitnexus@${PKG_VERSION}`;

/**
 * Build the `command` string written into an editor's hook settings, which the
 * editor shell-evaluates. `hookPath` is already forward-slash-normalized.
 *
 * On POSIX, single-quote the path: a single-quoted shell string expands nothing,
 * so spaces and metacharacters ($, backtick, ;, |, &, newline, parens) in the
 * install path cannot run as commands. The only character needing escaping
 * inside single quotes is the single quote, via the standard `'\''` idiom
 * (close, literal-quote, reopen). The previous double-quoted `node "..."` form
 * left $/backtick live — a code-execution risk for an adversarial $HOME.
 *
 * On Windows, filenames cannot contain these POSIX metacharacters and the path
 * is forward-slashed, so keep the double-quoted form with backslash-then-quote
 * escaping (CodeQL js/incomplete-sanitization safe ordering).
 */
export function formatHookCommand(
  hookPath: string,
  isWindows = process.platform === 'win32',
): string {
  if (isWindows) {
    const escaped = hookPath.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `node "${escaped}"`;
  }
  return `node '${hookPath.replace(/'/g, "'\\''")}'`;
}

// The exact source line the Antigravity adapter ships, rewritten at install time to
// point cliPath at the installed CLI. Kept as a named constant so the install
// patch and its drift guard reference one string — if the adapter source ever
// changes this literal, the guard records an actionable error instead of
// silently shipping a hook with an unresolved relative cliPath.
const CLI_PATH_SOURCE_LITERAL =
  "let cliPath = path.resolve(__dirname, '..', '..', 'dist', 'cli', 'index.js');";

// Same install-time patch contract as CLI_PATH_SOURCE_LITERAL, for the ESM
// OpenCode plugin (which has no __dirname and resolves from import.meta).
const OPENCODE_CLI_PATH_SOURCE_LITERAL =
  "let cliPath = path.resolve(HERE_DIR, '..', '..', 'dist', 'cli', 'index.js');";
const OPENCODE_RUNTIME_PATH_SOURCE_LITERAL = "let runtimePath = 'node';";

interface SetupResult {
  configured: string[];
  skipped: string[];
  errors: string[];
}

const CODING_AGENT_IDS = {
  cursor: 'cursor',
  claude: 'claude',
  antigravity: 'antigravity',
  opencode: 'opencode',
  codebuddy: 'codebuddy',
  qoder: 'qoder',
  codex: 'codex',
  droid: 'droid',
  atomcode: 'atomcode',
} as const satisfies Record<EditorId, EditorId>;
const SUPPORTED_CODING_AGENTS = Object.values(CODING_AGENT_IDS);

function selectedCodingAgents(values: string[] | string | undefined): Set<EditorId> | null {
  if (values == null) return new Set(SUPPORTED_CODING_AGENTS);
  const rawValues = Array.isArray(values) ? values : [values];
  const requested = rawValues
    .flatMap((value) => value.split(','))
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  const invalid = requested.filter(
    (value): value is string => !SUPPORTED_CODING_AGENTS.includes(value as EditorId),
  );
  if (requested.length === 0 || invalid.length > 0) {
    const detail =
      requested.length === 0
        ? 'No coding agents were provided.'
        : `Unknown: ${invalid.join(', ')}.`;
    process.stderr.write(`${detail} Valid values: ${SUPPORTED_CODING_AGENTS.join(', ')}.\n`);
    process.exitCode = 1;
    return null;
  }
  return new Set(requested as EditorId[]);
}

/**
 * Detect a Windows batch launcher or a Windows-native LadybugDB installation behind a
 * GitNexus launcher without executing the launcher or loading its addon.
 *
 * Unknown launcher layouts retain the existing resolution behavior.
 */
function isWindowsNativeLauncher(launcher: string): boolean {
  try {
    const resolved = fsSync.realpathSync.native(launcher);
    const openFlags = fsSync.constants.O_RDONLY | fsSync.constants.O_NONBLOCK;
    let cliEntry = resolved;

    if (!resolved.endsWith(path.sep + path.join('dist', 'cli', 'index.js'))) {
      // Windows npm can expose a POSIX shell shim to WSL.
      // Inspect its target rather than rejecting mounted paths.
      const fd = fsSync.openSync(resolved, openFlags);
      let script: string;

      try {
        if (!fsSync.fstatSync(fd).isFile()) return false;
        const buffer = Buffer.alloc(8192);
        const length = fsSync.readSync(fd, buffer, 0, buffer.length, 0);
        script = buffer.subarray(0, length).toString('utf8');
      } finally {
        fsSync.closeSync(fd);
      }

      // npm's Windows batch shim cannot be launched as a WSL stdio executable.
      // Check the header as a Linux program may legitimately use a .cmd filename.
      if (/\.(?:cmd|bat)$/i.test(resolved) && /^@?echo[ \t]+off(?:\r?\n|$)/i.test(script)) {
        return true;
      }

      if (
        !script.startsWith('#!') ||
        !(
          script.includes('$basedir/node_modules/gitnexus/dist/cli/index.js') ||
          script.includes('${basedir}/node_modules/gitnexus/dist/cli/index.js')
        )
      ) {
        return false;
      }

      // npm's shell shim computes $basedir from the invoked $0, including symlinks.
      const invokedDirectory = fsSync.realpathSync.native(path.dirname(launcher));
      cliEntry = fsSync.realpathSync.native(
        path.join(invokedDirectory, 'node_modules', 'gitnexus', 'dist', 'cli', 'index.js'),
      );
    }

    // Resolve dependencies relative to this candidate installation,
    // not relative to the currently running GitNexus installation.
    const coreEntry = createRequire(cliEntry).resolve('@ladybugdb/core');
    const binaryPath = path.join(path.dirname(coreEntry), 'lbugjs.node');

    const fd = fsSync.openSync(binaryPath, openFlags);

    try {
      if (!fsSync.fstatSync(fd).isFile()) return false;
      const header = Buffer.alloc(64);

      if (fsSync.readSync(fd, header, 0, header.length, 0) !== header.length) {
        return false;
      }

      if (header[0] !== 0x4d || header[1] !== 0x5a) {
        return false;
      }

      const peOffset = header.readUInt32LE(60);
      if (peOffset < header.length) return false;

      const signature = Buffer.alloc(4);

      return (
        fsSync.readSync(fd, signature, 0, signature.length, peOffset) === signature.length &&
        signature.equals(Buffer.from([0x50, 0x45, 0, 0]))
      );
    } finally {
      fsSync.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function runningUnderWsl(): boolean {
  return (
    process.platform === 'linux' && Boolean(process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP)
  );
}

function isExecutableFile(candidate: string): boolean {
  try {
    if (!fsSync.statSync(candidate).isFile()) return false;
    fsSync.accessSync(candidate, fsSync.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function* wslPathExecutables(command: string): Generator<string> {
  for (const directory of process.env.PATH?.split(path.delimiter) ?? []) {
    let candidate: string;
    try {
      // Lexically collapsing '..' across a symlink can select a different installation.
      const prefix = directory.split(path.sep).includes('..')
        ? fsSync.realpathSync.native(directory)
        : directory;
      candidate = path.resolve(prefix, command);
    } catch {
      continue;
    }
    if (isExecutableFile(candidate)) yield candidate;
  }
}

/**
 * Resolve the absolute path to the `gitnexus` binary if it's installed
 * globally (or via npm -g / yarn global). Returns null when not found.
 */
function resolveGitnexusBin(): string | null {
  if (runningUnderWsl()) {
    let foundWindows = false;
    for (const candidate of wslPathExecutables('gitnexus')) {
      if (!isWindowsNativeLauncher(candidate)) return candidate;
      foundWindows = true;
    }
    if (foundWindows) {
      throw new Error(
        'Only Windows-native GitNexus installations were found under WSL. ' +
          'Install GitNexus using Linux npm and a Linux-owned npm prefix, ' +
          'then run gitnexus setup again.',
      );
    }
    return null;
  }

  const isWin = process.platform === 'win32';
  try {
    const output = execFileSync(isWin ? 'where' : 'which', ['gitnexus'], {
      encoding: 'utf-8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const lines = output
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    if (isWin) return lines.find((line) => /\.(cmd|bat)$/i.test(line)) ?? null;
    return lines[0] ?? null;
  } catch {
    return null;
  }
}

/**
 * The MCP server entry for all editors.
 *
 * Prefers the globally-installed `gitnexus` binary (starts in ~1 s) over
 * `npx -y gitnexus@<version>` (cold-cache install of native deps can take
 * >60 s, exceeding Claude Code's 30 s MCP connection timeout). The fallback
 * version is read from gitnexus/package.json#version at module load so the
 * persisted user config matches the installed package.
 *
 * Falls back to npx when the binary isn't on PATH — e.g. first-time
 * users who ran `npx gitnexus analyze` but haven't done `npm i -g`.
 */
function getMcpEntry() {
  const bin = resolveGitnexusBin();

  if (bin) {
    return { command: bin, args: ['mcp'] };
  }

  // Fallback: npx (works without a global install, but slow cold-start)
  if (process.platform === 'win32') {
    return {
      command: 'cmd',
      args: ['/c', 'npx', '-y', MCP_PINNED_REF, 'mcp'],
    };
  }
  return {
    command: 'npx',
    args: ['-y', MCP_PINNED_REF, 'mcp'],
  };
}

/**
 * OpenCode uses a different MCP format: { type: "local", command: [...] }
 * where command is a flat array (command + args combined).
 */
function getOpenCodeMcpEntry() {
  const bin = resolveGitnexusBin();

  if (bin) {
    return { type: 'local', command: [bin, 'mcp'] };
  }

  if (process.platform === 'win32') {
    return { type: 'local', command: ['cmd', '/c', 'npx', '-y', MCP_PINNED_REF, 'mcp'] };
  }
  return { type: 'local', command: ['npx', '-y', MCP_PINNED_REF, 'mcp'] };
}

/**
 * Merge a key/value pair into a JSONC config file, preserving comments and formatting.
 * If the file is genuinely corrupt (not valid JSONC), leaves it untouched.
 */
async function mergeJsoncFile(
  filePath: string,
  keyPath: string[],
  value: unknown,
  options?: { preserveHttpEntry?: boolean },
): Promise<boolean | 'preserved-http'> {
  const resolveValue = () => (typeof value === 'function' ? value() : value);

  let raw: string;
  let bom = '';
  try {
    ({ bom, text: raw } = splitBom(await fs.readFile(filePath, 'utf-8')));
  } catch (err) {
    // Only an absent file means "start fresh". Any other read failure (EACCES,
    // EIO, cloud-placeholder faults) must not be treated as empty — the write
    // below would replace the user's existing config with a gitnexus-only
    // document and report success. Rethrow into the per-editor catch instead.
    if (!isEnoent(err)) throw err;
    raw = '';
  }

  if (raw.trim().length === 0) {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const formattingOptions = { tabSize: 2, insertSpaces: true };
    const edits = modify('{}', keyPath, resolveValue(), { formattingOptions });
    const result = applyEdits('{}', edits);
    await fs.writeFile(filePath, bom + result, 'utf-8');
    return true;
  }

  const parseErrors: ParseError[] = [];
  const tree = parseTree(raw, parseErrors);

  if (tree && tree.type === 'object' && parseErrors.length === 0) {
    const existingNode = options?.preserveHttpEntry ? findNodeAtLocation(tree, keyPath) : undefined;
    const existingEntry = existingNode === undefined ? undefined : getNodeValue(existingNode);
    if (
      existingEntry !== null &&
      typeof existingEntry === 'object' &&
      typeof (existingEntry as Record<string, unknown>).url === 'string'
    ) {
      return 'preserved-http';
    }
    const formattingOptions = detectIndentation(raw);
    const edits = modify(raw, keyPath, resolveValue(), { formattingOptions });
    const result = applyEdits(raw, edits);
    await fs.writeFile(filePath, bom + result, 'utf-8');
    return true;
  }

  return false;
}

/**
 * Check if a directory exists
 */
async function dirExists(dirPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(dirPath);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Detection probe: is there a non-empty regular file at this path?
 * Swallows ALL errors (like dirExists) — detection gates run outside the
 * per-editor try blocks, so a rethrowing probe would abort setup for every
 * remaining editor. Size > 0 keeps detection aligned with the config-chain
 * resolver: an empty config file is not evidence of an install, and treating
 * it as one would route the write to a fresh file whose mkdir manufactures
 * the editor's directory.
 */
async function isNonEmptyFile(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

/**
 * Detection probe: does any file in the target's MCP config chain look like an
 * install trace? Always walks [file, ...legacyFiles] so an editor gaining
 * legacyFiles later is automatically covered (CodeBuddy and Qoder share this —
 * a per-editor copy is how the root-config-only detection gap crept in, see
 * PR #2368 review I4).
 */
async function anyChainConfigFile(target: {
  file: string;
  legacyFiles?: string[];
}): Promise<boolean> {
  const hits = await Promise.all([target.file, ...(target.legacyFiles ?? [])].map(isNonEmptyFile));
  return hits.includes(true);
}

// ─── Editor-specific setup ─────────────────────────────────────────

async function setupCursor(result: SetupResult): Promise<void> {
  const cursorDir = path.join(os.homedir(), '.cursor');
  if (!(await dirExists(cursorDir))) {
    result.skipped.push('Cursor (not installed)');
    return;
  }

  const { file: mcpPath, keyPath } = mcpTarget('cursor');
  try {
    const ok = await mergeJsoncFile(mcpPath, keyPath, getMcpEntry, {
      preserveHttpEntry: true,
    });
    if (ok === 'preserved-http') {
      result.configured.push('Cursor (existing HTTP MCP entry kept)');
    } else if (ok) {
      result.configured.push('Cursor');
    } else {
      result.errors.push('Cursor: mcp.json is corrupt — skipping to preserve existing content');
    }
  } catch (err: any) {
    result.errors.push(`Cursor: ${err.message}`);
  }
}

async function setupClaudeCode(result: SetupResult): Promise<void> {
  // Gate on the config root Claude Code actually reads ($CLAUDE_CONFIG_DIR or ~/.claude).
  if (!(await dirExists(claudeConfigPaths().dir))) {
    result.skipped.push('Claude Code (not installed)');
    return;
  }

  // Claude Code stores MCP config in ~/.claude.json ($CLAUDE_CONFIG_DIR/.claude.json when set)
  const { file: mcpPath, keyPath } = mcpTarget('claude');
  try {
    const ok = await mergeJsoncFile(mcpPath, keyPath, getMcpEntry, {
      preserveHttpEntry: true,
    });
    if (ok === 'preserved-http') {
      result.configured.push('Claude Code (existing HTTP MCP entry kept)');
    } else if (ok) {
      result.configured.push('Claude Code');
    } else {
      result.errors.push(
        'Claude Code: .claude.json is corrupt — skipping to preserve existing content',
      );
    }
  } catch (err: any) {
    result.errors.push(`Claude Code: ${err.message}`);
  }
}

/**
 * Install GitNexus skills to ~/.claude/skills/ (or $CLAUDE_CONFIG_DIR/skills/) for Claude Code.
 */
async function installClaudeCodeSkills(result: SetupResult): Promise<void> {
  if (!(await dirExists(claudeConfigPaths().dir))) return;

  const skillsDir = skillTarget('claude').dir;
  try {
    const installed = await installSkillsTo(skillsDir);
    if (installed.length > 0) {
      result.configured.push(`Claude Code skills (${installed.length} skills → ${skillsDir})`);
    }
  } catch (err: any) {
    result.errors.push(`Claude Code skills: ${err.message}`);
  }
}

/**
 * Check whether an event array already contains a gitnexus-hook entry.
 */
function hasGitnexusHook(
  hooksObj: any,
  eventName: string,
  commandFragment = 'gitnexus-hook',
): boolean {
  const entries = hooksObj?.[eventName];
  if (!Array.isArray(entries)) return false;
  return entries.some(
    (h: any) =>
      Array.isArray(h.hooks) &&
      h.hooks.some(
        (hh: any) => typeof hh.command === 'string' && hh.command.includes(commandFragment),
      ),
  );
}

/**
 * Merge hook entries into a JSONC settings file, preserving comments and formatting.
 * Uses chained modify()+applyEdits() calls to append to arrays without a full
 * JSON.stringify roundtrip that would strip comments.
 */
async function mergeHooksJsonc(
  filePath: string,
  entries: Array<{ eventName: string; value: unknown }>,
): Promise<boolean> {
  let raw: string;
  let bom = '';
  try {
    ({ bom, text: raw } = splitBom(await fs.readFile(filePath, 'utf-8')));
  } catch (err) {
    // Same contract as mergeJsoncFile: an unreadable (non-ENOENT) settings
    // file must not be rewritten as hooks-only — that would destroy every
    // user setting in it. Rethrow into the hook installer's catch.
    if (!isEnoent(err)) throw err;
    raw = '';
  }

  if (raw.trim().length === 0) {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const hooks: any = {};
    for (const { eventName, value } of entries) {
      hooks[eventName] = [value];
    }
    const formattingOptions = { tabSize: 2, insertSpaces: true };
    const edits = modify('{}', ['hooks'], hooks, { formattingOptions });
    await fs.writeFile(filePath, bom + applyEdits('{}', edits), 'utf-8');
    return true;
  }

  const parseErrors: ParseError[] = [];
  const tree = parseTree(raw, parseErrors);

  if (!tree || tree.type !== 'object' || parseErrors.length > 0) {
    return false;
  }

  const formattingOptions = detectIndentation(raw);
  let current = raw;

  for (const { eventName, value } of entries) {
    // Re-parse after each edit to get a fresh insertion index.
    const currentTree = parseTree(current, []);
    const hooksNode = currentTree?.children?.find(
      (c) => c.type === 'property' && c.children?.[0]?.value === 'hooks',
    );
    const eventNode = hooksNode?.children?.[1]?.children?.find(
      (c: any) => c.type === 'property' && c.children?.[0]?.value === eventName,
    );

    let insertIndex: number;
    if (eventNode?.children?.[1] && Array.isArray(eventNode.children[1].children)) {
      insertIndex = eventNode.children[1].children.length;
    } else {
      insertIndex = 0;
    }

    const edits = modify(current, ['hooks', eventName, insertIndex], value, {
      formattingOptions,
    });
    current = applyEdits(current, edits);
  }

  await fs.writeFile(filePath, bom + current, 'utf-8');
  return true;
}

const HOOK_HELPERS = [
  'hook-lock.cjs',
  'hook-db-lock-probe.cjs',
  'win-rm-list-json.ps1',
  'resolve-analyze-cmd.cjs',
  'registry-query.cjs',
  'git-mutation-command.cjs',
  'search-command-pattern.cjs',
] as const;

// Only names copied by the former Claude/Codex installer belong to this
// cleanup list. Future Antigravity helpers must not expand its deletion scope.
const LEGACY_CLAUDE_HOOK_HELPERS = [
  'hook-lock.cjs',
  'hook-db-lock-probe.cjs',
  'win-rm-list-json.ps1',
  'resolve-analyze-cmd.cjs',
  'registry-query.cjs',
] as const;

// win-rm-list-json.ps1 is best-effort: it is read (not require()'d) by
// hook-db-lock-probe.cjs only on Windows, and that probe fails open when the
// script is absent. Every other helper is top-level require()'d by the adapters,
// so its absence crashes the installed hook — those are the ones a failed copy
// must gate hook registration on (see copyHookHelpers' return value).
const BEST_EFFORT_HOOK_HELPERS = new Set<string>(['win-rm-list-json.ps1']);

/**
 * Copy the shared hook helpers from `srcDir` into `destDir`. The adapters
 * top-level `require()` the `.cjs` helpers, so a missing required helper makes
 * the installed hook crash with MODULE_NOT_FOUND. A failed copy is recorded as a
 * setup error, and the names of any failed REQUIRED helpers are returned so the
 * caller can fail closed (skip hook registration) instead of registering a hook
 * that crashes at runtime. `win-rm-list-json.ps1` is best-effort — its absence is
 * recorded but does not gate registration. Antigravity copies this list from
 * hooks/claude/. Claude-schema hooks load the package entrypoint directly.
 */
export async function copyHookHelpers(
  srcDir: string,
  destDir: string,
  label: string,
  result: SetupResult,
): Promise<string[]> {
  const failedRequired: string[] = [];
  for (const helper of HOOK_HELPERS) {
    try {
      await fs.copyFile(path.join(srcDir, helper), path.join(destDir, helper));
    } catch {
      result.errors.push(`${label}: failed to copy ${helper} — hook may crash at runtime`);
      if (!BEST_EFFORT_HOOK_HELPERS.has(helper)) failedRequired.push(helper);
    }
  }
  return failedRequired;
}

/**
 * Install GitNexus hooks for editors that use Claude Code's hooks schema.
 *
 * Claude Code registers hooks in ~/.claude/settings.json (under $CLAUDE_CONFIG_DIR when
 * set); Codex uses a
 * dedicated ~/.codex/hooks.json with the identical {hooks: {Event: [...]}}
 * JSON shape, stdin payload, and hookSpecificOutput response contract
 * (https://developers.openai.com/codex/hooks), so both runtimes share this
 * installer and the same bundled adapter script. Merges hook config without
 * overwriting existing hooks, preserving comments and formatting.
 */
async function installClaudeSchemaHooks(
  result: SetupResult,
  id: 'claude' | 'codex',
): Promise<void> {
  const hookCfg = hookTarget(id);
  const settingsPath = hookCfg.settingsFile;
  const label = `${hookCfg.label} hooks`;

  // Gate on the editor's own config dir (~/.claude, ~/.codex) existing.
  if (!(await dirExists(path.dirname(settingsPath)))) return;

  // Source hooks bundled within the gitnexus package (hooks/claude/)
  const pluginHooksPath = path.join(__dirname, '..', '..', 'hooks', 'claude');

  // Keep a stable launcher path in editor settings, but execute the package's
  // entrypoint in place. The launcher can reacquire a pinned package if setup
  // ran from an npm execution cache that has since been cleared.
  const destHooksDir = hookCfg.scriptDir;

  try {
    await fs.mkdir(destHooksDir, { recursive: true });

    const src = path.join(pluginHooksPath, 'gitnexus-hook.cjs');
    const dest = path.join(destHooksDir, 'gitnexus-hook.cjs');
    try {
      await fs.access(src);
      const launcher = await fs.readFile(
        path.join(__dirname, '..', '..', 'dist', 'cli', 'claude-hook-launcher.cjs'),
        'utf-8',
      );
      // Publish complete files with same-directory temp+rename. Config goes
      // first: existing launchers accept it, and legacy adapters ignore it.
      // A failed launcher write therefore leaves the old installation usable.
      await writeFileAtomic(
        path.join(destHooksDir, 'gitnexus-hook.json'),
        JSON.stringify({
          version: packageVersion(),
          cliPath: path.resolve(__dirname, '..', '..', 'dist', 'cli', 'index.js'),
        }) + '\n',
      );
      await writeFileAtomic(dest, launcher);
    } catch {
      result.errors.push(
        `${label}: package entrypoint or launcher unavailable — skipping hook registration`,
      );
      return;
    }

    // Remove artifacts owned by the former copy-based installer. The launcher
    // above already uses the package; unrelated files in the directory survive.
    for (const helper of LEGACY_CLAUDE_HOOK_HELPERS) {
      await fs.rm(path.join(destHooksDir, helper), { force: true });
    }

    const hookPath = path.join(destHooksDir, 'gitnexus-hook.cjs').replace(/\\/g, '/');
    const hookCmd = formatHookCommand(hookPath);

    // Check which hook events need entries (idempotent: skip if already registered)
    let rawHooksConfig = '';
    let bom = '';
    const hookParseErrors: ParseError[] = [];
    const parsed = await (async () => {
      try {
        ({ bom, text: rawHooksConfig } = splitBom(await fs.readFile(settingsPath, 'utf-8')));
        return parseJsonc(rawHooksConfig, hookParseErrors);
      } catch {
        return null;
      }
    })();

    if (rawHooksConfig.trim() && hookParseErrors.length > 0) {
      result.errors.push(
        `${label}: ${path.basename(settingsPath)} is corrupt — skipping to preserve existing content`,
      );
      return;
    }

    // A customized 10s budget is indistinguishable from our former default.
    // Migrate both and report that explicitly; other budgets stay untouched.
    let migrationNote = '';
    if (hookParseErrors.length === 0) {
      let upgraded = rawHooksConfig;
      for (const event of ['PreToolUse', 'PostToolUse']) {
        const entries = parsed?.hooks?.[event];
        if (!Array.isArray(entries)) continue;
        entries.forEach((entry, i) => {
          if (!Array.isArray(entry?.hooks)) return;
          entry.hooks.forEach((hook: { command?: unknown; timeout?: unknown }, j: number) => {
            if (
              typeof hook?.command === 'string' &&
              hook.command.includes(hookCfg.needle) &&
              hook.timeout === 10
            ) {
              upgraded = applyEdits(
                upgraded,
                modify(upgraded, ['hooks', event, i, 'hooks', j, 'timeout'], 150, {
                  formattingOptions: detectIndentation(rawHooksConfig),
                }),
              );
            }
          });
        });
      }
      if (upgraded !== rawHooksConfig) {
        await writeFileAtomic(settingsPath, bom + upgraded);
        migrationNote = ' — migrated timeout 10s → 150s (including customized 10s values)';
      }
    }

    const hookEntries: Array<{ eventName: string; value: unknown }> = [];

    // NOTE: SessionStart hooks are broken on Windows (Claude Code bug #23576),
    // and Codex reads AGENTS.md natively. Session context is delivered via
    // CLAUDE.md / AGENTS.md / skills instead.

    if (!hasGitnexusHook(parsed?.hooks, 'PreToolUse', hookCfg.needle)) {
      hookEntries.push({
        eventName: 'PreToolUse',
        value: {
          matcher: 'Grep|Glob|Bash',
          hooks: [
            {
              type: 'command',
              command: hookCmd,
              timeout: 150,
              statusMessage: 'Enriching with GitNexus graph context...',
            },
          ],
        },
      });
    }
    if (!hasGitnexusHook(parsed?.hooks, 'PostToolUse', hookCfg.needle)) {
      hookEntries.push({
        eventName: 'PostToolUse',
        value: {
          matcher: 'Bash',
          hooks: [
            {
              type: 'command',
              command: hookCmd,
              timeout: 150,
              statusMessage: 'Checking GitNexus index freshness...',
            },
          ],
        },
      });
    }

    if (hookEntries.length === 0) {
      result.configured.push(`${label} (already configured)${migrationNote}`);
      return;
    }

    const ok = await mergeHooksJsonc(settingsPath, hookEntries);
    if (ok) {
      result.configured.push(`${label} (PreToolUse, PostToolUse)${migrationNote}`);
    } else {
      result.errors.push(
        `${label}: ${path.basename(settingsPath)} is corrupt — skipping to preserve existing content`,
      );
    }
  } catch (err: any) {
    result.errors.push(`${label}: ${err.message}`);
  }
}

// ─── Antigravity (Google) ──────────────────────────────────────────
//
// Antigravity stores its MCP config under ~/.gemini/antigravity/mcp_config.json
// and inherits Gemini CLI's hooks contract
// (https://geminicli.com/docs/hooks/reference/), which lives at
// ~/.gemini/settings.json under the canonical `hooks.<EventName>` array layout.
//
// We register a single AfterTool entry matching Gemini's built-in search/shell
// tools (search_file_content|glob|run_shell_command). BeforeTool is not used:
// the Gemini contract provides no documented context-injection channel for it,
// so augmentation runs in AfterTool where `hookSpecificOutput.additionalContext`
// is appended to the tool result the agent reads. See the antigravity hook
// adapter for the stdin/stdout contract details.

async function setupAntigravity(result: SetupResult): Promise<void> {
  const antigravityDir = path.join(os.homedir(), '.gemini', 'antigravity');
  if (!(await dirExists(antigravityDir))) {
    result.skipped.push('Antigravity (not installed)');
    return;
  }

  const { file: mcpPath, keyPath } = mcpTarget('antigravity');
  try {
    const ok = await mergeJsoncFile(mcpPath, keyPath, getMcpEntry());
    if (ok) {
      result.configured.push('Antigravity');
    } else {
      result.errors.push(
        'Antigravity: mcp_config.json is corrupt — skipping to preserve existing content',
      );
    }
  } catch (err: any) {
    result.errors.push(`Antigravity: ${err.message}`);
  }
}

/**
 * Install GitNexus skills to ~/.gemini/antigravity/skills/ (global scope,
 * per https://codelabs.developers.google.com/getting-started-with-antigravity-skills).
 * Each skill is laid out as {skillName}/SKILL.md just like the other editors.
 */
async function installAntigravitySkills(result: SetupResult): Promise<void> {
  const antigravityDir = path.join(os.homedir(), '.gemini', 'antigravity');
  if (!(await dirExists(antigravityDir))) return;

  const skillsDir = skillTarget('antigravity').dir;
  try {
    const installed = await installSkillsTo(skillsDir);
    if (installed.length > 0) {
      result.configured.push(
        `Antigravity skills (${installed.length} skills → ~/.gemini/antigravity/skills/)`,
      );
    }
  } catch (err: any) {
    result.errors.push(`Antigravity skills: ${err.message}`);
  }
}

/**
 * Install the Antigravity/Gemini-CLI hook adapter to
 * ~/.gemini/config/hooks/gitnexus/ and register an AfterTool entry in
 * ~/.gemini/settings.json under `hooks.AfterTool`.
 *
 * Why AfterTool (and not BeforeTool): the Gemini hooks reference
 * (https://geminicli.com/docs/hooks/reference/) does not provide a context-
 * injection channel for BeforeTool. AfterTool's
 * `hookSpecificOutput.additionalContext` is the only documented way to
 * append text the agent will read.
 */
async function installAntigravityHooks(result: SetupResult): Promise<void> {
  const antigravityDir = path.join(os.homedir(), '.gemini', 'antigravity');
  if (!(await dirExists(antigravityDir))) return;

  const antigravityHook = hookTarget('antigravity');
  const settingsPath = antigravityHook.settingsFile;
  const destHooksDir = antigravityHook.scriptDir;

  // The antigravity adapter shares its lock/probe helpers with the claude
  // adapter — same DB, same concurrency rules — so we reuse those CJS files
  // from gitnexus/hooks/claude/ rather than duplicating them.
  const pluginAntigravityDir = path.join(__dirname, '..', '..', 'hooks', 'antigravity');
  const pluginClaudeDir = path.join(__dirname, '..', '..', 'hooks', 'claude');

  try {
    await fs.mkdir(destHooksDir, { recursive: true });

    // Shared helpers (copied from hooks/claude/). win-rm-list-json.ps1 is
    // required by hook-db-lock-probe.cjs on Windows — without it, the MCP
    // server ownership probe silently fails open and the hook may contend
    // with the MCP server on the LadybugDB.
    //
    // They go in before the adapter. The adapter requires them when it loads,
    // and on an upgrade the hook entry of the previous setup already runs
    // whatever adapter is on disk: a new adapter next to an old set of helpers
    // would fail on every tool call.
    const failedRequired = await copyHookHelpers(
      pluginClaudeDir,
      destHooksDir,
      'Antigravity hooks',
      result,
    );
    if (failedRequired.length > 0) {
      result.errors.push(
        `Antigravity hooks: required helper(s) ${failedRequired.join(', ')} failed to copy — skipping hook registration`,
      );
      return;
    }

    // Adapter script: rewrite the dist path baked into the file so it resolves
    // to the installed gitnexus CLI rather than the cwd-relative dev path.
    const adapterSrc = path.join(pluginAntigravityDir, 'gitnexus-antigravity-hook.cjs');
    const adapterDest = path.join(destHooksDir, 'gitnexus-antigravity-hook.cjs');
    try {
      let content = await fs.readFile(adapterSrc, 'utf-8');
      const resolvedCli = path.join(__dirname, '..', 'cli', 'index.js');
      const normalizedCli = path.resolve(resolvedCli).replace(/\\/g, '/');
      const jsonCli = JSON.stringify(normalizedCli);
      if (!content.includes(CLI_PATH_SOURCE_LITERAL)) {
        result.errors.push(
          'Antigravity hooks: gitnexus-antigravity-hook.cjs no longer contains the cliPath literal to patch — the installed hook may fail to resolve the CLI. Update CLI_PATH_SOURCE_LITERAL in setup.ts.',
        );
      }
      content = content.replace(CLI_PATH_SOURCE_LITERAL, `let cliPath = ${jsonCli};`);
      await fs.writeFile(adapterDest, content, 'utf-8');
    } catch {
      // Adapter not found in source — skip
    }

    // Bail out if the adapter was not written — registering the hook entry
    // without the script would crash on every tool invocation (top-level
    // require() of sibling helpers fails with MODULE_NOT_FOUND).
    try {
      await fs.access(adapterDest);
    } catch {
      result.errors.push(
        'Antigravity hooks: adapter script was not installed — skipping hook registration',
      );
      return;
    }

    const hookPath = path.join(destHooksDir, 'gitnexus-antigravity-hook.cjs').replace(/\\/g, '/');
    const hookCmd = formatHookCommand(hookPath);

    const parsed = await (async () => {
      try {
        const r = await fs.readFile(settingsPath, 'utf-8');
        return parseJsonc(splitBom(r).text);
      } catch {
        return null;
      }
    })();

    const hookEntries: Array<{ eventName: string; value: unknown }> = [];

    if (!hasGitnexusHook(parsed?.hooks, 'AfterTool', antigravityHook.needle)) {
      // Matcher follows the Gemini CLI built-in tool naming (snake_case).
      // search_file_content / glob cover content + filename search; run_shell_command
      // catches rg/grep invocations and the git commit family for stale-index hints.
      hookEntries.push({
        eventName: 'AfterTool',
        value: {
          matcher: 'search_file_content|glob|run_shell_command',
          hooks: [
            {
              type: 'command',
              command: hookCmd,
              name: 'gitnexus',
              // ms — Gemini CLI uses milliseconds (default 60000); Claude Code
              // uses seconds. 10000 ms = 10 s.
              timeout: 10000,
              description: 'GitNexus graph context + stale-index hints',
            },
          ],
        },
      });
    }

    if (hookEntries.length === 0) {
      result.configured.push('Antigravity hooks (already configured)');
      return;
    }

    const ok = await mergeHooksJsonc(settingsPath, hookEntries);
    if (ok) {
      result.configured.push('Antigravity hooks (AfterTool)');
    } else {
      result.errors.push(
        'Antigravity hooks: settings.json is corrupt — skipping to preserve existing content',
      );
    }
  } catch (err: any) {
    result.errors.push(`Antigravity hooks: ${err.message}`);
  }
}

async function setupOpenCode(result: SetupResult): Promise<void> {
  const opencodeDir = path.join(os.homedir(), '.config', 'opencode');
  if (!(await dirExists(opencodeDir))) {
    result.skipped.push('OpenCode (not installed)');
    return;
  }

  const target = mcpTarget('opencode');
  try {
    const configPath = await resolveMcpConfigFile(target);
    const ok = await mergeJsoncFile(configPath, target.keyPath, getOpenCodeMcpEntry());
    if (ok) {
      result.configured.push('OpenCode');
    } else {
      result.errors.push(
        `OpenCode: ${path.basename(configPath)} is corrupt — skipping to preserve existing content`,
      );
    }
  } catch (err: any) {
    result.errors.push(`OpenCode: ${err.message}`);
  }
}

/**
 * Resolve which config file in a target's [file, ...legacyFiles] priority
 * chain setup should write into: the first that exists, else the recommended
 * `file`. CodeBuddy reads only the first existing file in its chain, so
 * creating the recommended file above a populated deprecated one would shadow
 * the user's existing MCP servers.
 */
async function resolveMcpConfigFile(target: {
  file: string;
  legacyFiles?: string[];
}): Promise<string> {
  for (const candidate of [target.file, ...(target.legacyFiles ?? [])]) {
    try {
      const stat = await fs.stat(candidate);
      // Non-empty regular files only: a 0-byte recommended file must not
      // shadow a populated deprecated one (mergeJsoncFile treats empty as a
      // fresh document anyway), and directories are never config candidates.
      if (stat.isFile() && stat.size > 0) return candidate;
    } catch (err) {
      // ENOENT = candidate absent — try the next one. Anything else (EACCES
      // on the file or a parent) is surfaced: silently skipping could route
      // the write to a lower-priority file the editor never reads.
      if (!isEnoent(err)) throw err;
    }
  }
  return target.file;
}

async function setupCodeBuddy(result: SetupResult): Promise<void> {
  const codebuddyDir = path.join(os.homedir(), '.codebuddy');
  const target = mcpTarget('codebuddy');
  // Installed = the config dir exists OR any registered MCP config file does.
  // A user whose only trace is a root-level config (e.g. a legacy
  // ~/.codebuddy.json) still gets configured — uninstall already handles that
  // shape, so setup skipping it was an asymmetry (PR #2368 review I4).
  if (!(await dirExists(codebuddyDir)) && !(await anyChainConfigFile(target))) {
    result.skipped.push('CodeBuddy (not installed)');
    return;
  }

  try {
    const configFile = await resolveMcpConfigFile(target);
    const ok = await mergeJsoncFile(configFile, target.keyPath, getMcpEntry());
    if (ok) {
      result.configured.push('CodeBuddy');
    } else {
      result.errors.push(
        `CodeBuddy: ${path.basename(configFile)} is corrupt — skipping to preserve existing content`,
      );
    }
  } catch (err) {
    result.errors.push(`CodeBuddy: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function setupQoder(result: SetupResult): Promise<void> {
  const qoderDir = path.join(os.homedir(), '.qoder');
  const target = mcpTarget('qoder');
  const { file: mcpPath, keyPath } = target;
  // Same chain-aware detection as CodeBuddy: ~/.qoder.json alone counts.
  if (!(await dirExists(qoderDir)) && !(await anyChainConfigFile(target))) {
    result.skipped.push('Qoder (not installed)');
    return;
  }

  try {
    const ok = await mergeJsoncFile(mcpPath, keyPath, getMcpEntry());
    if (ok) {
      result.configured.push('Qoder');
    } else {
      result.errors.push('Qoder: .qoder.json is corrupt — skipping to preserve existing content');
    }
  } catch (err) {
    result.errors.push(`Qoder: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Install global CodeBuddy skills to ~/.codebuddy/skills/
 * (https://www.codebuddy.ai/docs/cli/skills — same SKILL.md layout as Claude Code).
 */
async function installCodeBuddySkills(result: SetupResult): Promise<void> {
  const codebuddyDir = path.join(os.homedir(), '.codebuddy');
  if (!(await dirExists(codebuddyDir))) return;

  const skillsDir = skillTarget('codebuddy').dir;
  try {
    const installed = await installSkillsTo(skillsDir);
    if (installed.length > 0) {
      result.configured.push(
        `CodeBuddy skills (${installed.length} skills → ~/.codebuddy/skills/)`,
      );
    }
  } catch (err) {
    result.errors.push(`CodeBuddy skills: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Install global Qoder skills to ~/.qoder/skills/
 * (https://docs.qoder.com/extensions/skills — same SKILL.md layout as Claude Code).
 */
async function installQoderSkills(result: SetupResult): Promise<void> {
  const qoderDir = path.join(os.homedir(), '.qoder');
  if (!(await dirExists(qoderDir))) return;

  const skillsDir = skillTarget('qoder').dir;
  try {
    const installed = await installSkillsTo(skillsDir);
    if (installed.length > 0) {
      result.configured.push(`Qoder skills (${installed.length} skills → ~/.qoder/skills/)`);
    }
  } catch (err) {
    result.errors.push(`Qoder skills: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Configure the GitNexus MCP server for Factory Droid.
 *
 * Factory stores user-scope MCP config in ~/.factory/mcp.json using the same
 * `{ mcpServers: { <name>: {...} } }` JSONC shape as Cursor/Claude
 * (https://docs.factory.ai/cli/configuration/mcp), so we reuse mergeJsoncFile
 * rather than shelling out to `droid mcp add` — that keeps setup working even
 * when the `droid` binary isn't on PATH.
 */
async function setupDroid(result: SetupResult): Promise<void> {
  const factoryDir = path.join(os.homedir(), '.factory');
  if (!(await dirExists(factoryDir))) {
    result.skipped.push('Factory Droid (not installed)');
    return;
  }

  const { file: mcpPath, keyPath } = mcpTarget('droid');
  try {
    const ok = await mergeJsoncFile(mcpPath, keyPath, getMcpEntry());
    if (ok) {
      result.configured.push('Factory Droid');
    } else {
      result.errors.push(
        'Factory Droid: mcp.json is corrupt — skipping to preserve existing content',
      );
    }
  } catch (err: any) {
    result.errors.push(`Factory Droid: ${err.message}`);
  }
}

/**
 * Install global Factory Droid skills to ~/.factory/skills/{name}/SKILL.md
 * (https://docs.factory.ai/cli/configuration/skills — same SKILL.md layout as
 * Claude Code).
 */
async function installDroidSkills(result: SetupResult): Promise<void> {
  const factoryDir = path.join(os.homedir(), '.factory');
  if (!(await dirExists(factoryDir))) return;

  const skillsDir = skillTarget('droid').dir;
  try {
    const installed = await installSkillsTo(skillsDir);
    if (installed.length > 0) {
      result.configured.push(
        `Factory Droid skills (${installed.length} skills → ~/.factory/skills/)`,
      );
    }
  } catch (err: any) {
    result.errors.push(`Factory Droid skills: ${err.message}`);
  }
}

/**
 * Configure the GitNexus MCP server for AtomCode in $ATOMCODE_HOME/mcp.json
 * (default ~/.atomcode/mcp.json, https://atomcode.atomgit.com/docs/en/mcp.html).
 * AtomCode does not read ~/.claude.json, so the Claude Code entry does not
 * cover it.
 */
async function setupAtomCode(result: SetupResult): Promise<void> {
  const { file, keyPath } = mcpTarget('atomcode');
  if (!(await dirExists(path.dirname(file)))) {
    result.skipped.push('AtomCode (not installed)');
    return;
  }

  try {
    if (await mergeJsoncFile(file, keyPath, getMcpEntry())) {
      result.configured.push('AtomCode');
    } else {
      result.errors.push('AtomCode: mcp.json is corrupt — skipping to preserve existing content');
    }
  } catch (err) {
    result.errors.push(`AtomCode: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Install global AtomCode skills to $ATOMCODE_HOME/skills/{name}/SKILL.md
 * (https://atomcode.atomgit.com/docs/en/skills.html).
 */
async function installAtomCodeSkills(result: SetupResult): Promise<void> {
  const skillsDir = skillTarget('atomcode').dir;
  if (!(await dirExists(path.dirname(skillsDir)))) return;

  try {
    const installed = await installSkillsTo(skillsDir);
    if (installed.length > 0) {
      result.configured.push(`AtomCode skills (${installed.length} skills → ${skillsDir})`);
    }
  } catch (err) {
    result.errors.push(`AtomCode skills: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Build a TOML section for Codex MCP config (~/.codex/config.toml).
 */
function getCodexMcpTomlSection(entry: ReturnType<typeof getMcpEntry>): string {
  const command = JSON.stringify(entry.command);
  const args = `[${entry.args.map((arg) => JSON.stringify(arg)).join(', ')}]`;
  return `[${getEditorTargets().codex.tomlSection}]\ncommand = ${command}\nargs = ${args}\n`;
}

// A stored shell command and Node can interpret a parent segment on opposite sides
// of a symlink. Keep that command untouched and show an unambiguous replacement.
function hasAmbiguousWslLauncherDirectory(command: string): boolean {
  if (!runningUnderWsl() || !path.isAbsolute(command) || !command.split(path.sep).includes('..')) {
    return false;
  }
  const directory = path.dirname(command);
  try {
    return (
      fsSync.realpathSync.native(directory) !== fsSync.realpathSync.native(path.resolve(directory))
    );
  } catch {
    return true;
  }
}

function wslCodexLauncherKind(command: string): 'windows' | 'compatible' | 'missing' | undefined {
  if (!runningUnderWsl() || !command.trim()) return;
  if (path.posix.isAbsolute(command)) {
    if (isWindowsNativeLauncher(command)) return 'windows';
    return isExecutableFile(command) ? 'compatible' : 'missing';
  }
  if (path.win32.isAbsolute(command)) return 'windows';
  // Codex owns the working directory for a relative path with a slash.
  if (command.includes('/')) return;
  const first = wslPathExecutables(command).next();
  if (first.done) return 'missing';
  return isWindowsNativeLauncher(first.value) ? 'windows' : 'compatible';
}

function validateExistingCodexMcpServer(
  server: Record<string, unknown>,
  expectedCommand: string,
  setLauncher: string,
): void {
  const command = typeof server.command === 'string' ? server.command : '';
  if (!command.trim() && !hasCodexHttpUrl(server)) {
    throw new Error(`The existing gitnexus MCP entry has no command or URL. ${setLauncher}`);
  }
  if (hasAmbiguousWslLauncherDirectory(command)) {
    throw new Error(
      `The existing stdio command contains '..' and cannot be verified unambiguously. Shell and Node path resolution can launch different installations. ${setLauncher}`,
    );
  }
  const kind = wslCodexLauncherKind(command);
  if (kind === 'missing') {
    throw new Error('The saved stdio command is missing or is not executable. ' + setLauncher);
  }
  if (command !== expectedCommand && kind === 'windows') {
    throw new Error(
      `The existing stdio configuration uses a Windows-native GitNexus launcher. ${setLauncher}`,
    );
  }
}

/**
 * Append GitNexus MCP server config to Codex's config.toml if missing.
 */
async function upsertCodexConfigToml(
  configPath: string,
  entry: ReturnType<typeof getMcpEntry>,
): Promise<boolean> {
  let existing = '';
  try {
    existing = await fs.readFile(configPath, 'utf-8');
  } catch (err) {
    // TOML variant of the mergeJsoncFile contract: treating a non-ENOENT read
    // failure as an empty config would rewrite config.toml with only the
    // gitnexus section. Rethrow into setupCodex's catch.
    if (!isEnoent(err)) throw err;
    existing = '';
  }

  const server = codexMcpServer(existing);
  const setLauncher = `Set command to ${JSON.stringify(entry.command)} and args to ${JSON.stringify(entry.args)} in ${configPath}.`;
  if (server) {
    validateExistingCodexMcpServer(server, entry.command, setLauncher);
    return false;
  }

  const section = getCodexMcpTomlSection(entry);
  const nextContent = existing.trim().length > 0 ? `${existing.trimEnd()}\n\n${section}` : section;

  // TOML forbids extending an inline mcp_servers table with a new section.
  try {
    parseToml(nextContent);
  } catch {
    throw new Error(
      `Could not append the gitnexus MCP entry to this TOML configuration. ${setLauncher}`,
    );
  }

  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(configPath, `${nextContent.trimEnd()}\n`, 'utf-8');
  return true;
}

function codexMcpServer(raw: string): Record<string, unknown> | undefined {
  const servers = parseToml(raw).mcp_servers;
  if (!servers || typeof servers !== 'object') return;
  const entry = (servers as Record<string, unknown>).gitnexus;
  if (entry && typeof entry === 'object') return entry as Record<string, unknown>;
}

function hasCodexHttpUrl(server: Record<string, unknown> | undefined): boolean {
  return typeof server?.url === 'string' && server.url.trim().length > 0;
}

async function existingCodexMcpStatus(configPath: string): Promise<string | undefined> {
  let raw: string;
  try {
    raw = await fs.readFile(configPath, 'utf-8');
  } catch (err) {
    if (isEnoent(err)) return;
    throw err;
  }
  const server = codexMcpServer(raw);
  if (!server) return;
  if (hasCodexHttpUrl(server)) return 'Codex (existing HTTP MCP entry kept)';
  // A pinned WSL launcher can belong to an installation outside the current PATH.
  const command = server.command;
  if (
    typeof command === 'string' &&
    !hasAmbiguousWslLauncherDirectory(command) &&
    wslCodexLauncherKind(command) === 'compatible'
  ) {
    return 'Codex (existing MCP entry kept)';
  }
}

function getCodexErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return `Codex: ${err.message}`;
  }

  if (typeof err === 'string') {
    return `Codex: ${err}`;
  }

  return 'Codex: unexpected error';
}

async function setupCodex(result: SetupResult): Promise<void> {
  const configPath = getEditorTargets().codex.configFile;
  const codexDir = path.dirname(configPath);
  if (!process.env.CODEX_HOME && !(await dirExists(codexDir))) {
    result.skipped.push('Codex (not installed)');
    return;
  }

  try {
    const existing = await existingCodexMcpStatus(configPath);
    if (existing) {
      result.configured.push(existing);
      return;
    }
  } catch (err) {
    result.errors.push(
      err instanceof TomlError
        ? `Codex: invalid config.toml (line ${err.line}, column ${err.column}); MCP entry unchanged`
        : getCodexErrorMessage(err),
    );
    return;
  }

  // Resolve the launcher before attempting the Codex CLI fallback.
  // An incompatible local installation is not a missing Codex executable.
  let entry: ReturnType<typeof getMcpEntry>;
  try {
    entry = getMcpEntry();
  } catch (err) {
    result.errors.push(getCodexErrorMessage(err));
    return;
  }

  try {
    const codexArgs = ['mcp', 'add', 'gitnexus', '--', entry.command, ...entry.args];
    if (process.platform === 'win32') {
      // `codex` is a `.cmd` shim, so Windows needs a shell (CVE-2024-27980). With
      // shell:true Node only joins an args array with spaces, so a gitnexus.cmd
      // under a spaced path (`C:\Program Files\nodejs\`, `C:\Users\Jane Doe\`)
      // reached codex as two arguments and registered a server that cannot
      // start. Quote each argument into one command line instead.
      await execFileAsync(composeWin32Command('codex', codexArgs), [], {
        shell: true,
        windowsHide: true,
      });
    } else {
      await execFileAsync('codex', codexArgs, { shell: false, windowsHide: true });
    }
    result.configured.push('Codex');
    return;
  } catch {
    // Fallback for environments where `codex` binary isn't on PATH.
  }

  try {
    const changed = await upsertCodexConfigToml(configPath, entry);
    result.configured.push(
      changed ? 'Codex (MCP added to active config.toml)' : 'Codex (existing MCP entry kept)',
    );
  } catch (err) {
    result.errors.push(getCodexErrorMessage(err));
  }
}

// ─── Skill Installation ───────────────────────────────────────────

export const RENAMED_SKILL_DIRS: Readonly<Record<string, readonly string[]>> = {
  'gitnexus-review': ['gitnexus-pr-review'],
};

/**
 * Every legacy directory name superseded by a shipped rename. These no longer
 * exist in the bundled skills/ source, but a pre-rename install left them
 * behind in every editor target. Setup only warns about them (it cannot prove
 * it owns the contents); uninstall's ownership-by-name contract removes them.
 */
export const LEGACY_SKILL_DIR_NAMES: readonly string[] = Object.values(RENAMED_SKILL_DIRS).flat();

/**
 * Install GitNexus skills to a target directory.
 * Each skill is installed as {targetDir}/gitnexus-{skillName}/SKILL.md
 * following the Agent Skills standard (Cursor, Claude Code, and Codex).
 *
 * Supports two source layouts:
 *   - Flat file:  skills/{name}.md           → copied as SKILL.md
 *   - Directory:  skills/{name}/SKILL.md     → copied recursively (includes references/, etc.)
 */
async function installSkillsTo(targetDir: string): Promise<string[]> {
  const installed: string[] = [];
  // GITNEXUS_TEST_SKILLS_ROOT lets tests stage a fixture skills tree without
  // depending on __dirname resolution under Vitest.
  const skillsRoot =
    process.env.GITNEXUS_TEST_SKILLS_ROOT ?? path.join(__dirname, '..', '..', 'skills');

  // Was glob('*.md') + glob('*/SKILL.md'); replaced with fs.readdir because
  // glob v13's cwd handling did not match the fixture path on Windows runners
  // (absolute temp paths containing the 8.3 short-name `RUNNER~1` returned
  // zero matches). fs.readdir has no such path quirks.
  let flatFiles: string[] = [];
  let dirSkillFiles: string[] = [];
  try {
    const entries = await fs.readdir(skillsRoot, { withFileTypes: true });
    flatFiles = entries.filter((e) => e.isFile() && e.name.endsWith('.md')).map((e) => e.name);
    const subdirSkillFiles = await Promise.all(
      entries
        .filter((e) => e.isDirectory())
        .map(async (e) => {
          try {
            await fs.access(path.join(skillsRoot, e.name, 'SKILL.md'));
            return path.join(e.name, 'SKILL.md');
          } catch {
            return null;
          }
        }),
    );
    dirSkillFiles = subdirSkillFiles.filter((p): p is string => p !== null);
  } catch {
    return [];
  }

  const skillSources = new Map<string, { isDirectory: boolean }>();

  for (const relPath of dirSkillFiles) {
    skillSources.set(path.dirname(relPath), { isDirectory: true });
  }
  for (const relPath of flatFiles) {
    const skillName = path.basename(relPath, '.md');
    if (!skillSources.has(skillName)) {
      skillSources.set(skillName, { isDirectory: false });
    }
  }

  for (const [skillName, source] of skillSources) {
    const skillDir = path.join(targetDir, skillName);

    try {
      const sourceSkillPath = source.isDirectory
        ? path.join(skillsRoot, skillName, 'SKILL.md')
        : path.join(skillsRoot, `${skillName}.md`);
      const destinationSkillPath = path.join(skillDir, 'SKILL.md');
      const [sourceSkillContent, destinationSkillContent] = await Promise.all([
        fs.readFile(sourceSkillPath, 'utf-8'),
        fs.readFile(destinationSkillPath, 'utf-8').catch((err) => {
          if (!isEnoent(err)) throw err;
          return null;
        }),
      ]);

      const preserved =
        destinationSkillContent !== null && destinationSkillContent !== sourceSkillContent;
      if (preserved && !source.isDirectory) {
        console.log(
          `[gitnexus] preserved customized skill ${destinationSkillPath}; ` +
            'delete the file and rerun setup to refresh it.',
        );
      } else if (source.isDirectory) {
        await copyDirRecursive(path.join(skillsRoot, skillName), skillDir);
      } else if (!preserved) {
        await fs.mkdir(skillDir, { recursive: true });
        await fs.writeFile(destinationSkillPath, sourceSkillContent, 'utf-8');
      }

      // A directory superseded by a shipped rename is warned about, never
      // deleted: the installer cannot prove it owns the contents (users
      // customize installed skills or hand-write their own under these
      // names), so an upgrade must not destroy data.
      for (const oldName of RENAMED_SKILL_DIRS[skillName] ?? []) {
        const legacyDir = path.join(targetDir, oldName);
        if (await dirExists(legacyDir)) {
          console.log(
            `[gitnexus] skill "${oldName}" was renamed to "${skillName}"; ` +
              `left ${legacyDir} in place — delete it manually if you have not customized it.`,
          );
        }
      }
      if (!preserved) installed.push(skillName);
    } catch {
      // Source skill not found — skip
    }
  }

  return installed;
}

/**
 * Recursively copy a directory tree.
 */
async function copyDirRecursive(src: string, dest: string): Promise<void> {
  await fs.mkdir(dest, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      await copyDirRecursive(srcPath, destPath);
      continue;
    }
    const [srcBuf, destBuf] = await Promise.all([
      fs.readFile(srcPath),
      fs.readFile(destPath).catch((err) => {
        if (!isEnoent(err)) throw err;
        return null;
      }),
    ]);
    if (destBuf !== null && !destBuf.equals(srcBuf)) {
      console.log(
        `[gitnexus] preserved customized skill ${destPath}; ` +
          'delete the file and rerun setup to refresh it.',
      );
      continue;
    }
    await fs.writeFile(destPath, srcBuf);
  }
}

/**
 * Install global Cursor skills to ~/.cursor/skills/gitnexus/
 */
async function installCursorSkills(result: SetupResult): Promise<void> {
  const cursorDir = path.join(os.homedir(), '.cursor');
  if (!(await dirExists(cursorDir))) return;

  const skillsDir = skillTarget('cursor').dir;
  try {
    const installed = await installSkillsTo(skillsDir);
    if (installed.length > 0) {
      result.configured.push(`Cursor skills (${installed.length} skills → ~/.cursor/skills/)`);
    }
  } catch (err: any) {
    result.errors.push(`Cursor skills: ${err.message}`);
  }
}

/**
 * Install global OpenCode skills to ~/.config/opencode/skills/gitnexus/
 */
async function installOpenCodeSkills(result: SetupResult): Promise<void> {
  const opencodeDir = path.join(os.homedir(), '.config', 'opencode');
  if (!(await dirExists(opencodeDir))) return;

  const skillsDir = skillTarget('opencode').dir;
  try {
    const installed = await installSkillsTo(skillsDir);
    if (installed.length > 0) {
      result.configured.push(
        `OpenCode skills (${installed.length} skills → ~/.config/opencode/skills/)`,
      );
    }
  } catch (err: any) {
    result.errors.push(`OpenCode skills: ${err.message}`);
  }
}

/**
 * Install the global OpenCode hooks plugin to ~/.config/opencode/plugins/gitnexus.js.
 *
 * Unlike the Claude/Codex/Antigravity adapters (registered as command hooks in
 * a settings file), OpenCode auto-loads plugin files from its plugins
 * directory — dropping the file in IS the registration, no config edit
 * needed (https://opencode.ai/docs/plugins/). The plugin implements
 * `tool.execute.after`: graph-context augmentation after grep/glob/bash
 * searches plus a stale-index hint after git mutations.
 */
async function installOpenCodePlugin(result: SetupResult): Promise<void> {
  const opencodeDir = path.join(os.homedir(), '.config', 'opencode');
  if (!(await dirExists(opencodeDir))) return;

  const dest = pluginFileTarget('opencode').file;
  const src = path.join(__dirname, '..', '..', 'hooks', 'opencode', 'gitnexus-plugin.js');
  try {
    await fs.mkdir(path.dirname(dest), { recursive: true });
    let content = await fs.readFile(src, 'utf-8');
    const resolvedCli = path.join(__dirname, '..', 'cli', 'index.js');
    const normalizedCli = path.resolve(resolvedCli).replace(/\\/g, '/');
    const jsonCli = JSON.stringify(normalizedCli);
    if (
      !content.includes(OPENCODE_CLI_PATH_SOURCE_LITERAL) ||
      !content.includes(OPENCODE_RUNTIME_PATH_SOURCE_LITERAL)
    ) {
      result.errors.push(
        'OpenCode hooks: gitnexus-plugin.js no longer contains the CLI/runtime path literals to patch — skipping plugin install. Update the OPENCODE_*_SOURCE_LITERAL constants in setup.ts.',
      );
      return;
    }
    content = content
      .replace(OPENCODE_CLI_PATH_SOURCE_LITERAL, () => `let cliPath = ${jsonCli};`)
      .replace(
        OPENCODE_RUNTIME_PATH_SOURCE_LITERAL,
        () => `let runtimePath = ${JSON.stringify(process.execPath)};`,
      );
    // Sanity: the installed copy must export the plugin initializer OpenCode calls.
    if (!content.includes('GitNexusPlugin')) {
      result.errors.push(
        'OpenCode hooks: gitnexus-plugin.js no longer exports GitNexusPlugin — skipping plugin install',
      );
      return;
    }
    await fs.writeFile(dest, content, 'utf-8');
    result.configured.push('OpenCode hooks (plugin → ~/.config/opencode/plugins/gitnexus.js)');
  } catch (err: any) {
    result.errors.push(`OpenCode hooks: ${err.message}`);
  }
}

/**
 * Install global Codex skills to ~/.agents/skills/gitnexus/
 */
async function installCodexSkills(result: SetupResult): Promise<void> {
  const codexDir = path.dirname(getEditorTargets().codex.configFile);
  if (!(await dirExists(codexDir))) return;

  const skillsDir = skillTarget('codex').dir;
  try {
    const installed = await installSkillsTo(skillsDir);
    if (installed.length > 0) {
      result.configured.push(`Codex skills (${installed.length} skills → ~/.agents/skills/)`);
    }
  } catch (err: any) {
    result.errors.push(`Codex skills: ${err.message}`);
  }
}

// ─── Main command ──────────────────────────────────────────────────

export const setupCommand = async (options?: { codingAgent?: string[] | string }) => {
  const explicitSelection = options?.codingAgent != null;
  const selected = selectedCodingAgents(options?.codingAgent);
  if (!selected) return;

  console.log('');
  console.log('  GitNexus Setup');
  console.log('  ==============');
  console.log('');

  // Ensure global directory exists
  const globalDir = getGlobalDir();
  await fs.mkdir(globalDir, { recursive: true });

  const result: SetupResult = {
    configured: [],
    skipped: [],
    errors: [],
  };

  // Detect and configure each editor's MCP
  if (selected.has('cursor')) await setupCursor(result);
  if (selected.has('claude')) await setupClaudeCode(result);
  if (selected.has('antigravity')) await setupAntigravity(result);
  if (selected.has('opencode')) await setupOpenCode(result);
  if (selected.has('codebuddy')) await setupCodeBuddy(result);
  if (selected.has('qoder')) await setupQoder(result);
  if (selected.has('codex')) await setupCodex(result);
  if (selected.has('droid')) await setupDroid(result);
  if (selected.has('atomcode')) await setupAtomCode(result);

  // Capture MCP configuration results before installing skills and hooks.
  const mcpConfigured = [...result.configured];
  const mcpConfigurationFailed = mcpConfigured.length === 0 && result.errors.length > 0;

  // Install global skills for platforms that support them
  if (selected.has('claude')) {
    await installClaudeCodeSkills(result);
    await installClaudeSchemaHooks(result, 'claude');
  }
  if (selected.has('antigravity')) {
    await installAntigravitySkills(result);
    await installAntigravityHooks(result);
  }
  if (selected.has('cursor')) await installCursorSkills(result);
  if (selected.has('opencode')) {
    await installOpenCodeSkills(result);
    await installOpenCodePlugin(result);
  }
  if (selected.has('codebuddy')) await installCodeBuddySkills(result);
  if (selected.has('qoder')) await installQoderSkills(result);
  if (selected.has('codex')) {
    await installCodexSkills(result);
    await installClaudeSchemaHooks(result, 'codex');
  }
  // MCP + skills only. Factory hooks (Execute matcher, PostToolUse) ship in the
  // standalone gitnexus-factory-plugin instead of the setup path — add a droid
  // hook target + adapter here if setup-installed hooks are wanted.
  if (selected.has('droid')) await installDroidSkills(result);
  if (selected.has('atomcode')) await installAtomCodeSkills(result);

  // Print results
  if (result.configured.length > 0) {
    console.log('  Configured:');
    for (const name of result.configured) {
      console.log(`    + ${name}`);
    }
  }

  if (result.skipped.length > 0) {
    console.log('');
    console.log('  Skipped:');
    for (const name of result.skipped) {
      console.log(`    - ${name}`);
    }
  }

  if (result.errors.length > 0) {
    console.log('');
    console.log('  Errors:');
    for (const err of result.errors) {
      console.log(`    ! ${err}`);
    }
  }

  console.log('');
  console.log('  Summary:');
  console.log(`    MCP configured for: ${mcpConfigured.join(', ') || 'none'}`);
  console.log(
    `    Skills installed to: ${result.configured.filter((c) => c.includes('skills')).length > 0 ? result.configured.filter((c) => c.includes('skills')).join(', ') : 'none'}`,
  );
  const configurationSucceeded = result.configured.length > 0;
  if (explicitSelection && (!configurationSucceeded || mcpConfigurationFailed)) {
    process.stderr.write('None of the explicitly selected coding agents were configured.\n');
    process.exitCode = 1;
  }
  console.log('');
  if (mcpConfigured.length > 0) {
    console.log('  Next steps:');
    console.log('    1. cd into any git repo');
    console.log('    2. Run: gitnexus analyze');
    console.log('    3. Open the repo in your editor — MCP is ready!');
  }
  console.log('');
};
