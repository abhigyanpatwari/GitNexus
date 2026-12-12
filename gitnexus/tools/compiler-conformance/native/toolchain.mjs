import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const checkout = fileURLToPath(new URL('../../../../', import.meta.url));
const compilers = new Set(['clang', 'clang++', 'g++', 'dotnet', 'swiftc']);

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

// npm prepends checkout-local executables to PATH. Skip those and resolve
// the absolute path, before changing to a fixture or temporary directory.
export function compilerPath(name, { executable, search = process.env.PATH ?? '' } = {}) {
  if (!compilers.has(name)) throw new Error('Unsupported compiler ' + name);
  const binary = process.platform === 'win32' ? name + '.exe' : name;
  if (executable !== undefined) {
    // GitHub's Ubuntu images install SDKs with world-writable permissions.
    // Only an explicit, external driver may opt out of the PATH mode checks.
    const candidate = normalize(executable);
    if (!isAbsolute(candidate) || basename(candidate) !== binary || !usableDriver(candidate, 0)) {
      throw new Error('Invalid external executable for ' + name);
    }
    return candidate;
  }
  for (const directory of search.split(delimiter)) {
    if (!isAbsolute(directory)) continue;
    const candidate = join(directory, binary);
    // clang++ and swiftc select their driver mode from the invoked name.
    if (usableDriver(candidate, writableByOthers)) return candidate;
  }
  throw new Error('No executable ' + name + ' in an external toolchain directory on PATH');
}
