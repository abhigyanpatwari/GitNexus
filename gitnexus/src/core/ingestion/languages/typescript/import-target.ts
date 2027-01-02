/**
 * Adapter from `(ParsedImport, WorkspaceIndex)` → concrete file path.
 *
 * Delegates to `module-resolution.ts`, which runs the algorithm `tsc` and Node
 * actually run. It used to delegate to the shared `resolveImportPath`, whose
 * final step was `suffixResolve` — a repo-wide search for any file path ending
 * in the specifier. That is what #2953 removed: this path now resolves only
 * against declared inputs (real paths, tsconfig `paths`/`baseUrl`, package
 * manifests) and answers `null` for everything else.
 *
 * The `WorkspaceIndex` is opaque at the shared contract layer; we narrow it to
 * a TypeScript-shaped context carrying `fromFile`, the workspace file set, and
 * the two config indexes the algorithm reads.
 *
 * Returning `null` lets the finalize algorithm mark the edge as
 * `linkStatus: 'unresolved'` — which for an external package is the correct
 * and complete answer.
 */

import type { ParsedImport, WorkspaceIndex } from 'gitnexus-shared';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import type { TsParsedImport } from './interpret.js';
import { nodePackageIsEsm, type NodeWorkspacePackages } from './workspace-packages.js';
import { fixedNodeModuleFormat } from './cjs-export-assignment.js';
import { resolveTsModule } from './module-resolution.js';
import { projectTsconfigFor, sameModuleKind, type TsconfigIndex } from './tsconfig.js';

export interface TsResolveContext {
  readonly fromFile: string;
  /** The workspace file set. */
  readonly allFilePaths: ReadonlySet<string>;
  /** Every tsconfig in the repo; `null` when the repo declares none. */
  readonly tsconfigs?: TsconfigIndex | null;
  /** Every in-repo `package.json`; `null` when the repo declares none. */
  readonly nodeWorkspacePackages?: NodeWorkspacePackages | null;
}

export function makeTsResolveImportTarget(): ScopeResolver['resolveImportTarget'] {
  return (targetRaw, fromFile, allFilePaths, resolutionConfig, context) => {
    const cfg = resolutionConfig as
      | Pick<TsResolveContext, 'tsconfigs' | 'nodeWorkspacePackages'>
      | undefined;
    return resolveTsTarget(
      targetRaw,
      {
        fromFile,
        allFilePaths,
        tsconfigs: cfg?.tsconfigs ?? null,
        nodeWorkspacePackages: cfg?.nodeWorkspacePackages ?? null,
      },
      context?.parsedImport,
    );
  };
}

export function resolveTsImportTarget(
  parsedImport: ParsedImport,
  workspaceIndex: WorkspaceIndex,
): string | null {
  const ctx = narrowTsContext(workspaceIndex);
  if (ctx === null) return null;

  if (!parsedImport.targetRaw) return null;

  return resolveTsTarget(parsedImport.targetRaw, ctx, parsedImport);
}

function usesNodeLoader(ctx: TsResolveContext): boolean {
  const config = projectTsconfigFor(ctx.tsconfigs ?? null, ctx.fromFile, sameModuleKind);
  if (!/^node(?:16|18|20|next)$/.test(config?.module ?? '')) return false;
  const format = fixedNodeModuleFormat(ctx.fromFile);
  return format
    ? format === 'esm'
    : nodePackageIsEsm(ctx.fromFile, ctx.nodeWorkspacePackages ?? null);
}

/**
 * Resolve a raw module-path string to a workspace file path. Operates directly
 * on the source string without requiring a `ParsedImport`, so the
 * `ScopeResolver.resolveImportTarget` adapter doesn't need to construct a fake
 * one to reach the resolver.
 *
 * Returns `null` when `targetRaw` is empty, names an external package, or names
 * something no declared config maps into the repo.
 */
export function resolveTsTarget(
  targetRaw: string,
  ctx: TsResolveContext,
  parsedImport?: TsParsedImport,
): string | null {
  // A synthetic data request records its file dependency separately. Its
  // bindings have no JS declarations, even when the URL names a JS file.
  if (parsedImport?.dataOnly || parsedImport?.kind === 'dynamic-unresolved') return null;
  if (parsedImport?.requiresNodeEsm && !usesNodeLoader(ctx)) return null;
  return resolveTsModule(targetRaw, {
    loader: parsedImport?.kind === 'dynamic-resolved' ? 'import' : parsedImport?.loader,
    fromFile: ctx.fromFile,
    allFilePaths: ctx.allFilePaths,
    tsconfigs: ctx.tsconfigs ?? null,
    workspacePackages: ctx.nodeWorkspacePackages ?? null,
  });
}

function narrowTsContext(workspaceIndex: WorkspaceIndex): TsResolveContext | null {
  const ctx = workspaceIndex as TsResolveContext | undefined;
  if (
    ctx === undefined ||
    typeof (ctx as { fromFile?: unknown }).fromFile !== 'string' ||
    !((ctx as { allFilePaths?: unknown }).allFilePaths instanceof Set)
  ) {
    return null;
  }
  return ctx;
}
