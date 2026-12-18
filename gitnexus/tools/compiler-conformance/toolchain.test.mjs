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
import { compilerPath } from './toolchain.mjs';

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

for (const [runtime, binary, variable] of [
  ['ruby', 'ruby', 'RUBY_BIN'],
  ['r', 'Rscript', 'RSCRIPT_BIN'],
]) {
  test(`uses an external ${binary} and rejects missing or relative overrides`, (t) => {
    const suffix = process.platform === 'win32' ? '.exe' : '';
    const { bin } = install(t, binary + suffix, binary + '-custom' + suffix);
    const custom = join(bin, binary + '-custom' + suffix);
    assert.equal(compilerPath(runtime, { PATH: bin, [variable]: ' ' }), join(bin, binary + suffix));
    assert.equal(compilerPath(runtime, { PATH: bin, [variable]: binary + '-custom' }), custom);
    assert.equal(compilerPath(runtime, { [variable]: custom }), custom);
    assert.throws(() => compilerPath(runtime, { PATH: '' }), /No executable/);
    assert.throws(() => compilerPath(runtime, { PATH: bin, [variable]: './' + binary }), /Invalid/);
  });
}

test('uses an external PHP CLI and rejects missing or relative overrides', (t) => {
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const { bin } = install(t, 'php' + suffix, 'php8.3' + suffix);
  const selected = join(bin, 'php8.3' + suffix);
  assert.equal(compilerPath('php', { PATH: bin, PHP_BIN: ' ' }), join(bin, 'php' + suffix));
  assert.equal(compilerPath('php', { PATH: bin, PHP_BIN: 'php8.3' }), selected);
  assert.equal(compilerPath('php', { PHP_BIN: selected }), selected);
  assert.throws(() => compilerPath('php', { PATH: '' }), /No executable/);
  assert.throws(() => compilerPath('php', { PHP_BIN: './php', PATH: bin }), /Invalid/);
});

test('selects CPython by absolute path or name and treats a blank override as absent', (t) => {
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const { bin } = install(t, 'python3' + suffix, 'python3.13' + suffix);
  for (const value of [undefined, '', '  ']) {
    assert.equal(
      compilerPath('python', { PATH: bin, PYTHON_BIN: value }),
      join(bin, 'python3' + suffix),
    );
  }
  const selected = join(bin, 'python3.13' + suffix);
  assert.equal(compilerPath('python', { PYTHON_BIN: 'python3.13', PATH: bin }), selected);
  assert.equal(compilerPath('python', { PYTHON_BIN: selected }), selected);
});

test('honors the Go binary override and uses the selected PATH when it is blank', (t) => {
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const { bin } = install(t, 'go' + suffix, 'go1.23' + suffix);
  const selected = join(bin, 'go1.23' + suffix);
  assert.equal(compilerPath('go', { PATH: bin, GO: '  ' }), join(bin, 'go' + suffix));
  assert.equal(compilerPath('go', { PATH: bin, GO: 'go1.23' }), selected);
  assert.equal(compilerPath('go', { GO: selected }), selected);
});

test('selects Cargo from the external toolchain and respects CARGO', (t) => {
  const name = process.platform === 'win32' ? 'cargo.exe' : 'cargo';
  const { bin } = install(t, name);
  const cargo = join(bin, name);
  assert.equal(compilerPath('cargo', { PATH: bin }), cargo);
  assert.equal(compilerPath('cargo', { CARGO: cargo }), cargo);
  assert.throws(() => compilerPath('cargo', { CARGO: './cargo', PATH: bin }), /Invalid/);
});

test('selects rustc from PATH or RUSTC_BIN without looking up other drivers', (t) => {
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const { bin } = install(t, 'rustc' + suffix, 'rustc-nightly' + suffix);
  const pinned = join(bin, 'rustc-nightly' + suffix);
  assert.equal(compilerPath('rustc', { PATH: bin, RUSTC_BIN: ' ' }), join(bin, 'rustc' + suffix));
  assert.equal(compilerPath('rustc', { PATH: bin, RUSTC_BIN: 'rustc-nightly' }), pinned);
  assert.equal(compilerPath('rustc', { RUSTC_BIN: pinned }), pinned);
  assert.throws(() => compilerPath('rustc', { PATH: bin, RUSTC_BIN: './rustc' }), /Invalid/);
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
