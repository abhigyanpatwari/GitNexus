import { execFileSync } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const checkout = fileURLToPath(new URL('../../../', import.meta.url));

const nativeDrivers = new Map([
  ['ruby', { commandEnv: 'RUBY_BIN' }],
  ['r', { commandEnv: 'RSCRIPT_BIN', binary: 'Rscript' }],
  ['php', { commandEnv: 'PHP_BIN' }],
  ['python', { commandEnv: 'PYTHON_BIN', binary: 'python3' }],
  ['go', { commandEnv: 'GO' }],
  ['rustc', { commandEnv: 'RUSTC_BIN' }],
  ['cargo', { commandEnv: 'CARGO' }],
  ['dotnet', { pathEnv: 'GITNEXUS_CONFORMANCE_DOTNET' }],
  ['swiftc', { pathEnv: 'GITNEXUS_CONFORMANCE_SWIFTC' }],
  ['kotlinc', { windows: 'kotlinc.bat' }],
  ['clang', {}],
  ['clang++', {}],
  ['g++', {}],
  ['dart', {}],
]);

// Windows reports synthetic POSIX permission bits independent of the ACL.
const writableByOthers = process.platform === 'win32' ? 0 : 0o002;

function externalTool(file, forbiddenMode) {
  const directory = dirname(file);
  return (
    !file.startsWith(checkout) &&
    !directory.split(sep).includes('node_modules') &&
    (statSync(directory).mode & forbiddenMode) === 0
  );
}

function usableDriver(candidate, forbiddenMode) {
  try {
    const file = statSync(candidate);
    if (!file.isFile() || (file.mode & forbiddenMode) !== 0) return false;
    if (
      !externalTool(candidate, forbiddenMode) ||
      !externalTool(realpathSync(candidate), forbiddenMode)
    )
      return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function binaryName(name) {
  return process.platform === 'win32' && !name.toLowerCase().endsWith('.exe')
    ? name + '.exe'
    : name;
}

function configuredDriver(name) {
  if (basename(name) === name) return { binary: binaryName(name) };
  return { binary: basename(name), executable: name };
}

function driver(name, env) {
  if (name === 'java') {
    if (!isAbsolute(env.JAVA_HOME ?? ''))
      throw new Error('Set JAVA_HOME to an absolute JDK 21 path');
    const binary = binaryName(name);
    return { binary, executable: join(env.JAVA_HOME, 'bin', binary) };
  }
  const spec = nativeDrivers.get(name);
  if (!spec) throw new Error('Unsupported compiler ' + name);
  if (spec.commandEnv) return configuredDriver(env[spec.commandEnv]?.trim() || spec.binary || name);
  const binary = process.platform === 'win32' && spec.windows ? spec.windows : binaryName(name);
  return { binary, executable: spec.pathEnv ? env[spec.pathEnv] : undefined };
}

export function compilerVersion(executable) {
  return execFileSync(executable, ['--version'], { encoding: 'utf8' });
}

// Resolve only the requested tool. Each CI matrix job installs its own SDK.
// npm prepends the checkout's bin directories to PATH, so find system drivers
// before changing to a fixture directory. Keep symlink names for clang++ and swiftc.
export function compilerPath(name, env = process.env) {
  // The TypeScript CLI must match the compiler API imported by the reporter.
  if (name === 'tsc') {
    return fileURLToPath(new URL('bin/tsc', import.meta.resolve('typescript/package.json')));
  }
  const { binary, executable } = driver(name, env);
  if (executable !== undefined) {
    // GitHub's Ubuntu images install SDKs with world-writable permissions.
    // Only an explicit, external driver may opt out of the PATH mode checks.
    const candidate = normalize(executable);
    if (!isAbsolute(candidate) || basename(candidate) !== binary || !usableDriver(candidate, 0)) {
      throw new Error('Invalid external executable for ' + name);
    }
    return candidate;
  }
  for (const directory of (env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(directory)) continue;
    const candidate = join(directory, binary);
    if (usableDriver(candidate, writableByOthers)) return candidate;
  }
  throw new Error('No executable ' + binary + ' in an external toolchain directory on PATH');
}
