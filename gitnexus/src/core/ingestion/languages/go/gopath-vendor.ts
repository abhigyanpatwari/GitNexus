import fs from 'node:fs/promises';
import path from 'node:path';
import { chunk, compareCodeUnits, inSeries } from '../../../../lib/utils.js';
import { goPackageDir } from './package-clause.js';

const BARE_DIRECTORY = /^(?:src\/)?([^/]+)$/;
const VENDOR_DIRECTORY = /(?:^|\/)vendor\/([^/]+)$/;
const PARENT_SEGMENT = /(?:^|\/)\.\.(?:\/|$)/;
const VENDOR_BATCH = 32;

function sourcePackageDirs(files: readonly string[]): {
  importers: Set<string>;
  packages: Set<string>;
} {
  const importers = new Set<string>();
  const packages = new Set<string>();
  for (const file of files) {
    if (!file.endsWith('.go') || path.win32.isAbsolute(file)) continue;
    const dir = goPackageDir(file);
    if (PARENT_SEGMENT.test(dir)) continue;
    importers.add(dir);
    if (!file.endsWith('_test.go')) packages.add(dir);
  }
  return { importers, packages };
}

/** Include each source ancestor outside modules once. */
function goPathDirectories(sources: ReadonlySet<string>, excluded: Set<string>): Set<string> {
  const accepted = new Set<string>();
  for (const source of sources) {
    const branch: string[] = [];
    let dir = source;
    while (!accepted.has(dir) && !excluded.has(dir)) {
      branch.push(dir);
      if (!dir) break;
      dir = goPackageDir(dir);
    }
    const group = excluded.has(dir) ? excluded : accepted;
    for (const ancestor of branch) group.add(ancestor);
  }
  return accepted;
}

function barePackageNames(sources: ReadonlySet<string>, dirs: ReadonlySet<string>): Set<string> {
  const names = new Set<string>();
  for (const dir of sources) {
    if (!dirs.has(dir)) continue;
    const bare = BARE_DIRECTORY.exec(dir)?.[1] ?? VENDOR_DIRECTORY.exec(dir)?.[1];
    if (bare) names.add(bare);
  }
  return names;
}

async function hasGoFile(dir: string): Promise<boolean> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  return entries.some((entry) => !entry.isDirectory() && entry.name.endsWith('.go'));
}

async function omittedPackages(
  root: string,
  dir: string,
  names: ReadonlySet<string>,
  sources: ReadonlySet<string>,
): Promise<string[]> {
  const vendor = dir ? `${dir}/vendor` : 'vendor';
  const absolute = path.join(root, vendor);
  try {
    const stat = await fs.lstat(absolute);
    if (stat.isSymbolicLink()) return [vendor];
    if (!stat.isDirectory()) return [];
    const [realRoot, realVendor] = await Promise.all([fs.realpath(root), fs.realpath(absolute)]);
    const relative = path.relative(realRoot, realVendor);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
      return [vendor];
    const packages: string[] = [];
    const entries = await fs.readdir(absolute, { withFileTypes: true });
    await inSeries(entries, async (entry) => {
      const candidate = `${vendor}/${entry.name}`;
      if (!names.has(entry.name) || sources.has(candidate)) return;
      if (
        entry.isSymbolicLink() ||
        (entry.isDirectory() && (await hasGoFile(path.join(absolute, entry.name))))
      ) {
        packages.push(candidate);
      }
    });
    return packages;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? [] : [vendor];
  }
}

/** A nearer, unindexed vendor package blocks a root namesake. Read only
 * directory entries for names which could otherwise resolve in the file set. */
export async function captureGoPathVendors(
  root: string,
  files: readonly string[],
  modules: readonly string[],
): Promise<readonly string[]> {
  const excluded = new Set(modules);
  if (excluded.has('')) return [];
  const { importers, packages } = sourcePackageDirs(files);
  const dirs = goPathDirectories(importers, excluded);
  const names = barePackageNames(packages, dirs);
  if (names.size === 0) return [];
  const omitted: string[] = [];
  await inSeries(chunk([...dirs], VENDOR_BATCH), async (batch) => {
    const groups = await Promise.all(
      batch.map((dir) => omittedPackages(root, dir, names, packages)),
    );
    for (const group of groups) {
      for (const name of group) omitted.push(name);
    }
  });
  return omitted.sort(compareCodeUnits);
}
