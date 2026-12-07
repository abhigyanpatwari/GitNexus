/**
 * Build configuration read by TS/JS/Vue module resolution: every tsconfig or
 * jsconfig variant (`findTsconfigFiles`), package manifests and pnpm workspace
 * lists (`workspace-packages.ts`).
 */
const TS_CONFIG = /^(ts|js)config(\..+)?\.json$/;

export function isJsResolutionConfigFile(filePath: string): boolean {
  const name = filePath.slice(Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\')) + 1);
  return TS_CONFIG.test(name) || name === 'package.json' || name === 'pnpm-workspace.yaml';
}
