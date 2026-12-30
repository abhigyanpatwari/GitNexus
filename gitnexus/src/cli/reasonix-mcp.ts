import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const SERVER = 'gitnexus';

type ReasonixMcpAction = { install: () => string[] } | 'preview' | 'remove';
type ReasonixMcpResult = 'unavailable' | 'absent' | 'existing' | 'installed' | 'removed';

/** Build separate Node and script arguments so paths with spaces need no shell quoting. */
export function buildReasonixLauncher(cliDirectory: string): string[] {
  return [
    process.execPath,
    path.resolve(cliDirectory, '..', '..', 'dist', 'cli', 'index.js'),
    'mcp',
  ];
}

/** Use Reasonix's own config editor, with no project config in scope. */
export async function manageReasonixMcp(action: ReasonixMcpAction): Promise<ReasonixMcpResult> {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-reasonix-'));
  try {
    // Reasonix walks up to the nearest .git marker. Stop at the scratch directory
    // even if TMPDIR is inside a repository with its own Reasonix MCP config.
    await fs.mkdir(path.join(cwd, '.git'));
    const reasonixHome = process.env.REASONIX_HOME?.trim();
    const env = {
      ...process.env,
      ...(reasonixHome && { REASONIX_HOME: path.resolve(reasonixHome) }),
      ...(action === 'preview' && { REASONIX_STATE_HOME: cwd, REASONIX_CACHE_HOME: cwd }),
    };
    const run = (args: string[]) =>
      execFileAsync(process.platform === 'win32' ? 'reasonix.exe' : 'reasonix', ['mcp', ...args], {
        cwd,
        env,
        encoding: 'utf8',
        timeout: 60_000,
        windowsHide: true,
      });

    let exists = true;
    try {
      await run(['get', SERVER]);
    } catch (error) {
      const { code, stderr } = error as { code?: string | number; stderr?: string };
      if (code === 'ENOENT') return 'unavailable';
      if (
        code !== 1 ||
        !stderr?.split(/\r?\n/).includes(`no MCP server named "${SERVER}" in config`)
      ) {
        throw new Error(
          'Could not read MCP configuration. Run `reasonix mcp get gitnexus` to diagnose it.',
        );
      }
      exists = false;
    }

    if (action === 'preview') return exists ? 'existing' : 'absent';
    if (action === 'remove') {
      if (!exists) return 'absent';
      await run(['remove', SERVER]);
      return 'removed';
    }
    if (exists) return 'existing';

    // Let Reasonix check for name conflicts and own the configuration write.
    await run(['add', SERVER, '--', ...action.install()]);
    return 'installed';
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
}
