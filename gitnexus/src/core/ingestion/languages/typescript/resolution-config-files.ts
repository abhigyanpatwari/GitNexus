/**
 * Build configuration read by TS/JS/Vue module resolution. The names come from
 * the readers themselves: every tsconfig or jsconfig variant
 * (`findTsconfigFiles`), `package.json` and the workspace declarations, and the
 * Vite configs whose `build.lib.entry` picks a package's source entry
 * (`workspace-packages.ts`). A config reached through `extends`, or through a
 * project reference, can have any name: `jsResolutionConfigFilesRead` lists the
 * files the loader actually followed.
 */
import { SupportedLanguages } from 'gitnexus-shared';
import type { ResolutionInputScan } from '../analyze-config.js';
import { keyedSettings } from '../resolution-settings.js';
import { companionInputFiles } from './declaration-companions.js';
import { loadNuxtAutoImports, type NuxtAutoImportConfig } from './nuxt-auto-imports.js';
import { loadTsconfigIndex, tsconfigResolutionSettings, type TsconfigIndex } from './tsconfig.js';
import {
  loadNodeWorkspacePackages,
  type NodeWorkspacePackages,
  type WorkspacePackageOptions,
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
  // Declaration files can change program globals without an import. Their
  // edits and deletions require the same row-digest check as compiler options.
  return TS_CONFIG.test(name) || CONFIG_FILE_NAMES.has(name) || /\.d\.[cm]?ts$/i.test(name);
}

/** Repo-relative files the tsconfig loader read or tried, whatever they are called. */
export async function jsResolutionConfigFilesRead(repoPath: string): Promise<readonly string[]> {
  return (await loadTsconfigIndex(repoPath))?.configFiles ?? [];
}

/** A scan and a rename can use different package snapshots of the same project. */
export async function loadJsResolutionConfig(repoPath: string, options?: WorkspacePackageOptions) {
  return {
    tsconfigs: await loadTsconfigIndex(repoPath),
    nodeWorkspacePackages: await loadNodeWorkspacePackages(repoPath, options),
  };
}

interface JsResolutionInputs {
  readonly tsconfigs: TsconfigIndex | null;
  readonly nodeWorkspacePackages: NodeWorkspacePackages | null;
  readonly nuxtAutoImports?: NuxtAutoImportConfig | null;
}

/** Source entries include choices made by Vite configuration files.
 * Preserve entry precedence and the package's resolved subpath tables. */
function* jsSettings({ tsconfigs, nodeWorkspacePackages }: JsResolutionInputs) {
  if (tsconfigs) yield tsconfigResolutionSettings(tsconfigs);
  yield* keyedSettings('directory-main', nodeWorkspacePackages?.directoryMains);
  yield* keyedSettings('directory-typings', nodeWorkspacePackages?.directoryTypings);
  yield* keyedSettings('compiler-host', nodeWorkspacePackages?.compilerHosts);
  for (const dir of nodeWorkspacePackages?.opaqueInstallations ?? [])
    yield ['opaque-installation', dir];
  for (const [name, pkg] of nodeWorkspacePackages?.byName ?? []) {
    yield [name, pkg.dir, pkg.declaresExports, pkg.entries, [...pkg.subpathExports]];
    if (pkg.nodeMain) yield ['main', name, pkg.nodeMain];
    if (pkg.typings) yield ['typings', name, pkg.typings];
    if (pkg.typesVersions) yield ['types-versions', name, pkg.typesVersions];
    if (pkg.linkedRoot) yield ['linked-root', name];
    for (const [dir, entry] of pkg.installations ?? [])
      yield ['installed-entry', name, dir, entry.workspace, [...entry.files]];
  }
  for (const [dir, imports] of nodeWorkspacePackages?.packageImports ?? []) {
    yield ['imports', dir, [...imports]];
  }
}

/** Vue scripts also select conditional exports by package format. Only standalone
 * scripts use Express settings, and only TypeScript reads Nuxt namespaces. */
function* scriptSettings(config: JsResolutionInputs, provider: SupportedLanguages) {
  yield* keyedSettings('module', config.nodeWorkspacePackages?.packageModules);
  if (provider === SupportedLanguages.Vue) return;
  yield* keyedSettings('express', config.nodeWorkspacePackages?.expressDirs);
  if (provider !== SupportedLanguages.TypeScript) return;
  yield* keyedSettings('client', config.nuxtAutoImports?.clientByLocalName);
  yield* keyedSettings('server', config.nuxtAutoImports?.serverByLocalName);
}

export async function readJsResolutionInputs(
  repoPath: string,
  loaded?: unknown,
  scan?: ResolutionInputScan,
) {
  const config: JsResolutionInputs =
    loaded === undefined
      ? {
          ...(await loadJsResolutionConfig(repoPath, { fresh: true, filePaths: scan?.files })),
          nuxtAutoImports: scan?.providers.includes(SupportedLanguages.TypeScript)
            ? await loadNuxtAutoImports(repoPath)
            : null,
        }
      : (loaded as JsResolutionInputs);
  return {
    configFiles: companionInputFiles(config.tsconfigs),
    settings: jsSettings(config),
    settingsFor: (id: SupportedLanguages) => scriptSettings(config, id),
  };
}
