import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compilerPath, compilerVersion } from './toolchain.mjs';

test('returns version output intact for provider-specific formatting', () => {
  const version = compilerVersion(process.execPath);
  assert.equal(version.trimEnd(), process.version);
  assert.ok(version.endsWith('\n'));
});

function install(t, ...names) {
  const root = mkdtempSync(join(tmpdir(), 'conformance-driver-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  for (const name of names) {
    writeFileSync(join(bin, name), '', { mode: 0o755 });
  }
  return { root, bin };
}

test('uses the installed TypeScript compiler independently of system SDKs', () => {
  const cli = compilerPath('tsc', {});
  assert.equal(
    cli,
    fileURLToPath(new URL('bin/tsc', import.meta.resolve('typescript/package.json'))),
  );
  assert.ok(existsSync(cli));
  assert.throws(() => compilerPath('java', { JAVA_HOME: 'relative' }), /absolute JDK 21/);
  assert.throws(() => compilerPath('java', {}), /absolute JDK 21/);
});

test('uses only the JDK selected by JAVA_HOME', (t) => {
  const name = process.platform === 'win32' ? 'java.exe' : 'java';
  const { root, bin } = install(t, name);
  assert.equal(compilerPath('java', { JAVA_HOME: root }), join(bin, name));
  assert.throws(() => compilerPath('java', { JAVA_HOME: bin, PATH: bin }), /Invalid/);
});

test('selects Kotlin and Dart independently from an external toolchain directory', (t) => {
  for (const [driver, windows] of [
    ['kotlinc', 'kotlinc.bat'],
    ['dart', 'dart.exe'],
  ]) {
    const name = process.platform === 'win32' ? windows : driver;
    const { bin } = install(t, name);
    assert.equal(compilerPath(driver, { PATH: bin }), join(bin, name));
    assert.throws(() => compilerPath(driver, { PATH: '.' }), /No executable/);
  }
});

for (const [runtime, binary, variable, alternative] of [
  ['ruby', 'ruby', 'RUBY_BIN', 'ruby-custom'],
  ['r', 'Rscript', 'RSCRIPT_BIN', 'Rscript-custom'],
  ['php', 'php', 'PHP_BIN', 'php8.3'],
  ['python', 'python3', 'PYTHON_BIN', 'python3.13'],
  ['go', 'go', 'GO', 'go1.23'],
  ['rustc', 'rustc', 'RUSTC_BIN', 'rustc-nightly'],
  ['cargo', 'cargo', 'CARGO', 'cargo-custom'],
]) {
  test(`selects ${binary} or an external ${variable} by name or absolute path`, (t) => {
    const suffix = process.platform === 'win32' ? '.exe' : '';
    const { bin } = install(t, binary + suffix, alternative + suffix);
    const selected = join(bin, alternative + suffix);
    for (const value of [undefined, '', '  ']) {
      assert.equal(
        compilerPath(runtime, { PATH: bin, [variable]: value }),
        join(bin, binary + suffix),
      );
    }
    assert.equal(compilerPath(runtime, { PATH: bin, [variable]: alternative }), selected);
    assert.equal(compilerPath(runtime, { [variable]: selected }), selected);
    assert.throws(() => compilerPath(runtime, { PATH: '' }), /No executable/);
    assert.throws(() => compilerPath(runtime, { PATH: bin, [variable]: './' + binary }), /Invalid/);
    assert.throws(
      () => compilerPath(runtime, { PATH: bin, [variable]: 'missing' }),
      /No executable/,
    );
  });
}

test('keeps explicit SDK paths distinct from command-name overrides', (t) => {
  const suffix = process.platform === 'win32' ? '.exe' : '';
  for (const [tool, variable] of [
    ['dotnet', 'GITNEXUS_CONFORMANCE_DOTNET'],
    ['swiftc', 'GITNEXUS_CONFORMANCE_SWIFTC'],
  ]) {
    const name = tool + suffix;
    const { bin } = install(t, name, 'other' + suffix);
    const executable = join(bin, name);
    assert.equal(compilerPath(tool, { PATH: bin }), executable);
    assert.equal(compilerPath(tool, { [variable]: executable }), executable);
    for (const invalid of ['', name, join(bin, 'other' + suffix)]) {
      assert.throws(() => compilerPath(tool, { PATH: bin, [variable]: invalid }), /Invalid/);
    }
  }
});

test('fails closed for unknown drivers even when a matching file exists', (t) => {
  const { bin } = install(t, 'unknown', 'constructor', 'toString');
  for (const name of ['unknown', 'constructor', 'toString', '__proto__']) {
    assert.throws(() => compilerPath(name, { PATH: bin }), /Unsupported/);
  }
});

test(
  'preserves the executable name and rejects checkout-local or unsafe PATH entries',
  { skip: process.platform === 'win32' },
  (t) => {
    const { root, bin } = install(t, 'driver');
    const driver = join(bin, 'driver');
    const local = join(root, 'node_modules', '.bin');
    const unsafe = join(root, 'shared');
    for (const dir of [local, unsafe, bin]) {
      mkdirSync(dir, { recursive: true });
      symlinkSync(driver, join(dir, 'swiftc'));
    }
    chmodSync(unsafe, 0o777);
    const skipped = ['', '.', 'bin', local, unsafe].join(delimiter);
    const search = skipped + delimiter + bin;
    const executable = join(bin, 'swiftc');
    assert.throws(() => compilerPath('swiftc', { PATH: skipped }), /No executable/);
    assert.equal(compilerPath('swiftc', { PATH: search }), executable);
    assert.throws(() => compilerPath('../swiftc', { PATH: search }), /Unsupported/);

    // The hosted runner stores the actual driver under a writable /usr/share.
    chmodSync(driver, 0o777);
    assert.throws(() => compilerPath('swiftc', { PATH: search }), /No executable/);
    assert.equal(compilerPath('swiftc', { GITNEXUS_CONFORMANCE_SWIFTC: executable }), executable);
    for (const invalid of ['swiftc', driver, join(local, 'swiftc'), join(root, 'swiftc')]) {
      assert.throws(
        () => compilerPath('swiftc', { GITNEXUS_CONFORMANCE_SWIFTC: invalid, PATH: bin }),
        /Invalid/,
      );
    }
    const packageDriver = join(local, 'dotnet');
    writeFileSync(packageDriver, '', { mode: 0o755 });
    const link = join(bin, 'dotnet');
    symlinkSync(packageDriver, link);
    assert.throws(() => compilerPath('dotnet', { GITNEXUS_CONFORMANCE_DOTNET: link }), /Invalid/);
    assert.throws(() => compilerPath('dotnet', { PATH: search }), /No executable/);
  },
);
