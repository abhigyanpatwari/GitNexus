/**
 * Per-workspace config for C# scope-resolution import targeting.
 *
 * Loaded once per analyze pass via `csharpScopeResolver.loadResolutionConfig`
 * and threaded into `resolveCsharpImportTarget`. The pure gate predicates live
 * in `./namespace-gate.ts`.
 */

import {
  scanCSharpProject,
  csharpScanToEvidence,
  type CSharpProjectConfig,
  type CSharpNamespaceEvidence,
  type SourceUsingEvidence,
} from './project-scan.js';
import {
  loadRazorViewComponentConfig,
  type RazorViewComponentConfig,
} from './razor-view-components.js';
import {
  loadCsharpConstructorProjects,
  type CsharpConstructorProjects,
} from './constructor-projects.js';
import { keyedSettings } from '../resolution-settings.js';
import { compareCodeUnits } from '../../../../lib/utils.js';

export interface CsharpResolutionConfig {
  /** Physical source files seen by the scan, including files omitted by the index. */
  readonly sources?: ReadonlyMap<string, SourceUsingEvidence>;
  readonly csharpConfigs: readonly CSharpProjectConfig[];
  /** In-repo declared-namespace evidence gating suffix-fallback resolution (#1881). */
  readonly namespaces?: CSharpNamespaceEvidence;
  /** Razor views scanned for ASP.NET ViewComponent invocation conventions. */
  readonly razorViewComponents?: RazorViewComponentConfig;
  /** Source-project ownership and statically known assembly reference aliases. */
  readonly constructorProjects?: CsharpConstructorProjects;
}

export function* csharpResolutionSettings(config: CsharpResolutionConfig) {
  const { namespaces, constructorProjects } = config;
  yield [namespaces?.truncated, constructorProjects?.opaque];
  yield* config.csharpConfigs;
  yield* keyedSettings('source', config.sources);
  yield* keyedSettings('view', config.razorViewComponents?.views);
  for (const name of [...(namespaces?.declaredNamespaces ?? [])].sort(compareCodeUnits))
    yield ['declared', name];
  for (const name of [...(namespaces?.rootNamespaces ?? [])].sort(compareCodeUnits))
    yield ['root', name];
  yield* constructorProjects?.resolutionSettings?.() ?? [];
}

export async function loadCsharpResolutionConfig(
  repoRoot: string,
): Promise<CsharpResolutionConfig> {
  const [scan, razorViewComponents] = await Promise.all([
    scanCSharpProject(repoRoot),
    loadRazorViewComponentConfig(repoRoot),
  ]);
  return {
    csharpConfigs: scan.configs,
    namespaces: csharpScanToEvidence(scan),
    sources: scan.sources,
    razorViewComponents,
    constructorProjects: await loadCsharpConstructorProjects(
      repoRoot,
      scan.configs,
      scan.projectScanTruncated,
      scan.sources,
      scan.omittedProjects,
      scan.truncated,
    ),
  };
}
