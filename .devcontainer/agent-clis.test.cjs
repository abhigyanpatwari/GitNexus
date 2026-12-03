'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { CLIS, installAgentClis, manualCommand } = require('./agent-clis.cjs');

const HOME = '/home/fake';
const launcherOf = (name) => `${HOME}/.local/bin/${name}`;

/**
 * A fake `run`: `have` lists the launchers that already work, `fail` maps a CLI's
 * stage (download | installer | version) to the failure. A successful installer
 * makes its launcher work, as the real one does.
 */
function world({ have = [], fail = {} } = {}) {
  const installed = new Set(have);
  const calls = [];
  let downloaded; // the installer script run next is the one fetched last
  const stageOf = (command, args) => {
    if (command === 'curl')
      return ['download', (downloaded = CLIS.find((cli) => cli.url === args.at(-1)))];
    if (command === 'bash' || command === 'sh') return ['installer', downloaded];
    return ['version', CLIS.find((cli) => launcherOf(cli.launcher) === command)];
  };
  const run = (command, args, options = {}) => {
    calls.push({ command, args, env: options.env });
    const [stage, cli] = stageOf(command, args);
    if (stage === 'version') {
      const ok = installed.has(cli.launcher) && fail[cli.launcher] !== 'version';
      return { ok, output: ok ? `${cli.launcher} 1.0.0\n` : 'not found' };
    }
    if (fail[cli.launcher] === stage) return { ok: false, output: `${stage} boom\n` };
    if (stage === 'installer') installed.add(cli.launcher);
    return { ok: true, output: '' };
  };
  const logs = [];
  const result = installAgentClis({ home: HOME, run, log: (line) => logs.push(line) });
  return { result, calls, logs, downloads: calls.filter((call) => call.command === 'curl') };
}

test('downloads nothing when all three CLIs already run', () => {
  const w = world({ have: ['claude', 'codex', 'cursor-agent'] });
  assert.deepEqual(w.result, []);
  assert.equal(w.downloads.length, 0);
  assert.equal(w.logs.filter((line) => /already installed/.test(line)).length, 3);
});

test('installs only the CLI that is missing', () => {
  const w = world({ have: ['claude', 'cursor-agent'] });
  assert.deepEqual(w.result, []);
  assert.deepEqual(
    w.downloads.map((call) => call.args.at(-1)),
    ['https://chatgpt.com/codex/install.sh'],
  );
  assert.ok(w.logs.some((line) => /Codex installed: codex 1\.0\.0/.test(line)));
});

for (const stage of ['download', 'installer', 'version']) {
  test(`a ${stage} failure warns with the manual command and the other CLIs are still installed`, () => {
    const w = world({ fail: { claude: stage } });
    assert.deepEqual(w.result, ['Claude Code']);
    const warning = w.logs.find((line) => /WARNING: could not install Claude Code/.test(line));
    assert.ok(warning, w.logs.join('\n'));
    assert.ok(warning.includes(manualCommand(CLIS[0])), warning);
    assert.match(
      warning,
      new RegExp(`${stage === 'version' ? '--version' : stage} failed`),
      warning,
    );
    assert.match(warning, /curl .* https:\/\/claude\.ai\/install\.sh \| bash/);
    for (const name of ['Codex', 'Cursor']) {
      assert.ok(
        w.logs.some((line) => new RegExp(`${name} installed`).test(line)),
        `${name} was not attempted after the failure`,
      );
    }
  });
}

test('a run that throws is a warning too, and the rest are still attempted', () => {
  const logs = [];
  const run = (command) => {
    if (command === launcherOf('claude')) throw new Error('spawn exploded');
    return {
      ok: command !== launcherOf('codex') && command !== launcherOf('cursor-agent'),
      output: '',
    };
  };
  const failed = installAgentClis({ home: HOME, run, log: (line) => logs.push(line) });
  assert.deepEqual(failed, ['Claude Code', 'Codex', 'Cursor']);
  assert.ok(logs.some((line) => /Claude Code.*spawn exploded/.test(line)));
});

test('installers are downloaded over HTTPS only and Codex runs non-interactively', () => {
  const w = world();
  assert.equal(w.downloads.length, 3);
  for (const call of w.downloads) {
    const flags = call.args.join(' ');
    assert.match(flags, /--proto =https --proto-redir =https/);
    assert.match(flags, /-fsSL --retry 3/);
    assert.match(flags, /--max-time 120/);
    assert.match(call.args.at(-1), /^https:\/\//);
  }
  const installers = w.calls.filter((call) => call.command === 'bash' || call.command === 'sh');
  assert.deepEqual(
    installers.map((call) => call.command),
    ['bash', 'sh', 'bash'],
  );
  assert.equal(installers[1].env.CODEX_NON_INTERACTIVE, '1');
  assert.equal(installers[0].env, undefined);
  assert.match(manualCommand(CLIS[1]), /\| CODEX_NON_INTERACTIVE=1 sh$/);
});
