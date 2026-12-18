import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const checkout = fileURLToPath(new URL('../../../', import.meta.url));
const nativeDrivers = new Set(['clang', 'clang++', 'g++', 'dotnet', 'swiftc', 'kotlinc', 'dart']);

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
  if (name === 'ruby') return configuredDriver(env.RUBY_BIN?.trim() || 'ruby');
  if (name === 'r') return configuredDriver(env.RSCRIPT_BIN?.trim() || 'Rscript');
  if (name === 'php') return configuredDriver(env.PHP_BIN?.trim() || 'php');
  if (name === 'python') return configuredDriver(env.PYTHON_BIN?.trim() || 'python3');
  if (name === 'go') return configuredDriver(env.GO?.trim() || 'go');
  if (name === 'rustc') return configuredDriver(env.RUSTC_BIN?.trim() || 'rustc');
  if (name === 'cargo') return configuredDriver(env.CARGO?.trim() || 'cargo');
  if (name === 'kotlinc' && process.platform === 'win32') return { binary: 'kotlinc.bat' };
  const binary = binaryName(name);
  if (name === 'java') {
    if (!isAbsolute(env.JAVA_HOME ?? ''))
      throw new Error('Set JAVA_HOME to an absolute JDK 21 path');
    return { binary, executable: join(env.JAVA_HOME, 'bin', binary) };
  }
  if (!nativeDrivers.has(name)) throw new Error('Unsupported compiler ' + name);
  if (name === 'dotnet') return { binary, executable: env.GITNEXUS_CONFORMANCE_DOTNET };
  if (name === 'swiftc') return { binary, executable: env.GITNEXUS_CONFORMANCE_SWIFTC };
  return { binary };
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
