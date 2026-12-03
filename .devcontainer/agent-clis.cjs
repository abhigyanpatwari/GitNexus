'use strict';
// Installs the Claude Code, Codex and Cursor CLIs when the container starts
// (post-create.sh), not when the image is built, so the image never depends on
// those vendors' releases. Every failure is a warning that names the command to
// run by hand; nothing here can fail container creation, and one CLI failing
// does not stop the next.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const CURL = ['--proto', '=https', '--proto-redir', '=https', '-fsSL', '--retry', '3'];

// Each installer is fetched over HTTPS only and run the way the image build ran it.
const CLIS = [
  { name: 'Claude Code', launcher: 'claude', url: 'https://claude.ai/install.sh', shell: 'bash' },
  {
    name: 'Codex',
    launcher: 'codex',
    url: 'https://chatgpt.com/codex/install.sh',
    shell: 'sh',
    env: { CODEX_NON_INTERACTIVE: '1' },
  },
  { name: 'Cursor', launcher: 'cursor-agent', url: 'https://cursor.com/install', shell: 'bash' },
];

/** The command to run by hand when the automatic install did not work. */
function manualCommand(cli) {
  const env = Object.entries(cli.env ?? {}).map(([key, value]) => `${key}=${value} `);
  return `curl ${CURL.join(' ')} --max-time 120 ${cli.url} | ${env.join('')}${cli.shell}`;
}

function run(command, args, { env = {}, timeout = 300_000 } = {}) {
  // stdin is closed on purpose: an installer that prompts must fail, not hang.
  // The environment is inherited, so a CA bundle set in the container (CURL_CA_BUNDLE,
  // SSL_CERT_FILE, NODE_EXTRA_CA_CERTS) reaches curl and the installers.
  const ran = spawnSync(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
    timeout,
  });
  return { ok: ran.status === 0, output: `${ran.stdout ?? ''}${ran.stderr ?? ''}` };
}

const lastLine = (text) => text.trim().split('\n').at(-1) || 'no output';

function installOne(cli, { launcher, run, log }) {
  if (run(launcher, ['--version'], { timeout: 20_000 }).ok)
    return log(`${cli.name} already installed`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-agent-cli-'));
  try {
    const script = path.join(dir, 'install.sh');
    const fetched = run('curl', [...CURL, '--max-time', '120', '-o', script, cli.url]);
    if (!fetched.ok) throw new Error(`download failed: ${lastLine(fetched.output)}`);
    const installed = run(cli.shell, [script], { env: cli.env });
    if (!installed.ok) throw new Error(`installer failed: ${lastLine(installed.output)}`);
    const version = run(launcher, ['--version'], { timeout: 20_000 });
    if (!version.ok) throw new Error(`${launcher} --version failed: ${lastLine(version.output)}`);
    log(`${cli.name} installed: ${lastLine(version.output)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Installs each missing CLI; resolves the names it could not install. Never throws. */
function installAgentClis({ home = os.homedir(), run: runner = run, log = console.log } = {}) {
  const failed = [];
  for (const cli of CLIS) {
    const say = (message) => log(`[agent-clis] ${message}`);
    try {
      installOne(cli, {
        launcher: path.join(home, '.local', 'bin', cli.launcher),
        run: runner,
        log: say,
      });
    } catch (error) {
      failed.push(cli.name);
      say(
        `WARNING: could not install ${cli.name} (${error instanceof Error ? error.message : String(error)}). ` +
          `The container works without it; install it later with: ${manualCommand(cli)}`,
      );
    }
  }
  return failed;
}

module.exports = { CLIS, installAgentClis, manualCommand };

// Always exits 0: post-create must not fail because a vendor is unreachable.
if (require.main === module) installAgentClis();
