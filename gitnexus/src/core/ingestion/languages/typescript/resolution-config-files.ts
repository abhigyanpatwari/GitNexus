/**
 * Build configuration read by TS/JS/Vue module resolution: every tsconfig or
 * jsconfig variant (`findTsconfigFiles`), package manifests and the workspace
 * declarations `workspace-packages.ts` reads (pnpm in both spellings, lerna).
 */
const TS_CONFIG = /^(ts|js)config(\..+)?\.json$/;
const WORKSPACE_FILES = new Set([
  'package.json',
  'pnpm-workspace.yaml',
  'pnpm-workspace.yml',
  'lerna.json',
]);

export function isJsResolutionConfigFile(filePath: string): boolean {
  const name = filePath.slice(Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\')) + 1);
  return TS_CONFIG.test(name) || WORKSPACE_FILES.has(name);
}
