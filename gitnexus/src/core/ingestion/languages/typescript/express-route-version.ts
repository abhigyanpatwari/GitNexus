import type { NodeWorkspacePackages } from './workspace-packages.js';

const MAJOR_FOUR = /^[~^]?4(?:\.(?:\d+|x|\*)){0,2}$/i;

export function declaresExpressFour(manifest: Record<string, unknown>): boolean {
  const versions: unknown[] = [];
  for (const section of [
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
  ]) {
    const deps = manifest[section];
    if (deps && typeof deps === 'object' && 'express' in deps) versions.push(deps.express);
  }
  return versions.length > 0 && versions.every((v) => typeof v === 'string' && MAJOR_FOUR.test(v));
}

/** The package of the factory import owns the router, including when a client re-exports it. */
export function importsExpressFour(file: string, resolutionConfig: unknown): boolean {
  const config = resolutionConfig as { nodeWorkspacePackages?: NodeWorkspacePackages } | undefined;
  const packages = config?.nodeWorkspacePackages;
  if (!packages?.expressFourDirs) return false;
  let dir = file;
  for (;;) {
    const slash = dir.lastIndexOf('/');
    dir = slash < 0 ? '' : dir.slice(0, slash);
    if (!dir || packages.packageModules?.has(dir)) return packages.expressFourDirs.has(dir);
  }
}
