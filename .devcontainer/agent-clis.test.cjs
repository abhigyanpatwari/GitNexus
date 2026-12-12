'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { CLIS, installAgentClis, manualCommand } = require('./agent-clis.cjs');

const HOME = '/home/fake';
const launcherOf = (name) => path.join(HOME, '.local', 'bin', name);

test(
  'doctor distinguishes a missing launcher from a broken one and keeps checking',
  {
    skip: process.platform === 'win32' && 'uses executable shell scripts in a private PATH',
  },
  (t) => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-doctor-'));
    t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
    fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\nexit 7\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'cursor-agent'), '#!/bin/sh\necho v1.2.3\n', { mode: 0o755 });
    const output = execFileSync(process.execPath, [path.join(__dirname, 'doctor.cjs'), bin], {
      env: { ...process.env, PATH: bin },
      encoding: 'utf8',
    });
    assert.match(output, /Claude Code: launcher not found.*agent-clis\.cjs/);
    assert.match(output, /Codex: codex --version failed \(exit 7\)/);
    assert.doesNotMatch(output, /Codex: .*install/);
    assert.match(output, /Cursor: v1\.2\.3/);
  },
);

/**
 * A fake `run`: `have` lists the launchers that already work, `fail` maps a CLI's
 * stage (download | installer | version) to the failure. A successful installer
 * makes its launcher work, as the real one does.
 */
function world({ have = [], fail = {}, hostCa = '/nonexistent/host-ca.pem', systemCa } = {}) {
  const installed = new Set(have);
  const calls = [];
  let downloaded; // the installer script run next is the one fetched last
  const stageOf = (command, args) => {
    if (command === 'curl')
      return ['download', (downloaded = CLIS.find((cli) => cli.url === args.at(-1)))];
    if (command === 'bash' || command === 'sh') return ['installer', downloaded];
    return ['version', CLIS.find((cli) => launcherOf(cli.launcher) === command)];
  };
  const bundles = []; // [path, contents] of every bundle a child was given, read while it ran
  const run = (command, args, options = {}) => {
    calls.push({ command, args, env: options.env });
    const bundle = options.env?.CURL_CA_BUNDLE;
    if (bundle) bundles.push([bundle, fs.readFileSync(bundle, 'utf8')]);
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
  const result = installAgentClis({
    home: HOME,
    run,
    log: (line) => logs.push(line),
    hostCa,
    systemCa,
  });
  return {
    result,
    calls,
    logs,
    bundles,
    downloads: calls.filter((call) => call.command === 'curl'),
    installers: calls.filter((call) => call.command === 'bash' || call.command === 'sh'),
  };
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
  assert.equal(installers[0].env.CODEX_NON_INTERACTIVE, undefined);
  assert.match(manualCommand(CLIS[1]), /\| CODEX_NON_INTERACTIVE=1 sh$/);
});

function caFiles(t, hostPem = 'HOST-CA\n') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-agent-clis-ca-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const hostCa = path.join(dir, 'host-ca.pem');
  const systemCa = path.join(dir, 'system.pem');
  fs.writeFileSync(hostCa, hostPem);
  fs.writeFileSync(systemCa, 'SYSTEM-ROOTS\n');
  return { hostCa, systemCa };
}

const TRUST = ['CURL_CA_BUNDLE', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS'];

test('a host CA in the snapshot reaches both the download and the installer', (t) => {
  const ca = caFiles(t);
  const w = world({ ...ca });
  assert.deepEqual(w.result, []);
  for (const call of [...w.downloads, ...w.installers]) {
    assert.equal(call.env.CURL_CA_BUNDLE, call.env.SSL_CERT_FILE);
    assert.equal(call.env.NODE_EXTRA_CA_CERTS, ca.hostCa);
  }
  assert.equal(w.installers[1].env.CODEX_NON_INTERACTIVE, '1');
  assert.equal(w.bundles.length, 6, 'each of the three downloads and installers saw a bundle');
  for (const [, contents] of w.bundles) assert.equal(contents, 'SYSTEM-ROOTS\n\nHOST-CA\n');
  assert.ok(w.logs.some((line) => /trusting the host CA bundle/.test(line)));
});

test('without a usable host CA the children get no trust variables', (t) => {
  const empty = caFiles(t, '');
  for (const ca of [{}, empty]) {
    const w = world({ ...ca });
    assert.deepEqual(w.result, []);
    for (const call of [...w.downloads, ...w.installers])
      for (const key of TRUST) assert.equal(call.env?.[key], undefined, `${key} leaked`);
    assert.equal(
      w.logs.some((line) => /host CA/.test(line)),
      false,
    );
  }
});

test('the temporary bundle is removed after success and after every failure stage', (t) => {
  for (const fail of [{}, { claude: 'download' }, { claude: 'installer' }, { claude: 'version' }]) {
    const w = world({ ...caFiles(t), fail });
    assert.ok(w.bundles.length > 0);
    for (const [bundle] of w.bundles)
      assert.equal(fs.existsSync(bundle), false, `${bundle} left behind (${JSON.stringify(fail)})`);
  }
});

test('an unreadable system bundle warns and cleans up every installer directory', (t) => {
  const ca = caFiles(t);
  fs.rmSync(ca.systemCa);
  const created = t.mock.method(fs, 'mkdtempSync');
  const w = world({ ...ca });
  assert.deepEqual(w.result, ['Claude Code', 'Codex', 'Cursor']);
  assert.equal(w.downloads.length, 0);
  assert.equal(
    w.logs.filter((line) => line.includes('WARNING: could not install')).length,
    CLIS.length,
  );
  assert.equal(created.mock.callCount(), CLIS.length);
  for (const { result: dir } of created.mock.calls) {
    assert.equal(
      fs.existsSync(dir),
      false,
      `${dir} left behind after reading the system CA failed`,
    );
  }
});

test('the warning leads with the retry that applies the CA and keeps the raw vendor command second', () => {
  const w = world({ fail: { codex: 'download' } });
  const warning = w.logs.find((line) => /WARNING: could not install Codex/.test(line));
  const retry = warning.indexOf('node .devcontainer/agent-clis.cjs');
  const raw = warning.indexOf(manualCommand(CLIS[1]));
  assert.ok(retry > 0 && raw > retry, warning);
  assert.match(warning, /CURL_CA_BUNDLE and SSL_CERT_FILE/);
});
