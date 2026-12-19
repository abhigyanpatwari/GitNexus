/**
 * Build configuration read by TS/JS/Vue module resolution. The names come from
 * the readers themselves: every tsconfig or jsconfig variant
 * (`findTsconfigFiles`), `package.json` and the workspace declarations, and the
 * Vite configs whose `build.lib.entry` picks a package's source entry
 * (`workspace-packages.ts`). A config reached through `extends`, or through a
 * project reference, can have any name: `jsResolutionConfigFilesRead` lists the
 * files the loader actually followed.
 */
import { loadTsconfigIndex, tsconfigResolutionSettings, type TsconfigIndex } from './tsconfig.js';
import {
  loadNodeWorkspacePackages,
  type NodeWorkspacePackages,
  VITE_CONFIG_FILES,
  WORKSPACE_DECLARATION_FILES,
} from './workspace-packages.js';

const TS_CONFIG = /^(ts|js)config(\..+)?\.json$/;
const CONFIG_FILE_NAMES: ReadonlySet<string> = new Set([
  'package.json',
  ...WORKSPACE_DECLARATION_FILES,
  ...VITE_CONFIG_FILES,
]);

export function isJsResolutionConfigFile(filePath: string): boolean {
  const name = filePath.slice(Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\')) + 1);
  return TS_CONFIG.test(name) || CONFIG_FILE_NAMES.has(name);
}

/** Repo-relative files the tsconfig loader read or tried, whatever they are called. */
export async function jsResolutionConfigFilesRead(repoPath: string): Promise<readonly string[]> {
  return (await loadTsconfigIndex(repoPath))?.configFiles ?? [];
}

interface JsResolutionInputs {
  readonly tsconfigs: TsconfigIndex | null;
  readonly nodeWorkspacePackages: NodeWorkspacePackages | null;
}

/** Source entries include choices made by Vite configuration files.
 * Preserve entry precedence and the package's resolved subpath tables. */
function* jsSettings({ tsconfigs, nodeWorkspacePackages }: JsResolutionInputs) {
  if (tsconfigs) yield tsconfigResolutionSettings(tsconfigs);
  for (const [name, pkg] of nodeWorkspacePackages?.byName ?? []) {
    yield [name, pkg.dir, pkg.entries, [...pkg.subpathExports], [...pkg.subpathImports]];
  }
}

export async function readJsResolutionInputs(repoPath: string, loaded?: unknown) {
  const config =
    loaded === undefined
      ? {
          tsconfigs: await loadTsconfigIndex(repoPath),
          nodeWorkspacePackages: await loadNodeWorkspacePackages(repoPath, { fresh: true }),
        }
      : (loaded as JsResolutionInputs);
  return { configFiles: config.tsconfigs?.configFiles ?? [], settings: jsSettings(config) };
}
