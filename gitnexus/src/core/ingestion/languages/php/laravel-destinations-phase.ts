/**
 * Per-analysis Laravel queue/event destination evidence under Composer-admitted
 * application roots.
 */
import { readSafeBounded } from '../../../group/extractors/fs-utils.js';
import {
  emitLaravelDestinationSitesOnGraph,
  normalizeLaravelAppRoot,
  type LaravelDestinationSite,
  type LaravelDestinationsOutput,
} from '../../frameworks/laravel/destinations.js';
import type { ParseOutput } from '../../pipeline-phases/parse.js';
import type { ScopeResolutionOutput } from '../../scope-resolution/pipeline/phase.js';
import type { PipelineContext, PipelinePhase, PhaseResult } from '../../pipeline-phases/types.js';
import { getPhaseOutput } from '../../pipeline-phases/types.js';
import { applicationRootResolver } from './application-root.js';
import {
  collectComposerRoots,
  discoverAdmittedLaravelApps,
  normalizeLaravelFqn,
  phpFileInAppRoot,
  type AdmittedLaravelApp,
} from './laravel-app-roots.js';
import {
  extractLaravelDestinationFacts,
  linkLaravelJobHandlers,
  type LaravelAppExtractionContext,
  type LaravelClassBaseEdge,
  type LaravelDestinationCapture,
  type LaravelJobHandlerCapture,
  type LaravelListenerHandleCapture,
} from './laravel-destinations.js';
import { asciiLowerCase } from './qualified-function.js';
import { getPhpParser } from './query.js';
import { ParseTimeoutError, parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { logger } from '../../../logger.js';
import { readQueueConfigForApp, type LaravelQueueAppConfig } from './laravel-queue-config.js';

const MAX_PHP_BYTES = 2 * 1024 * 1024;

export type { LaravelDestinationsOutput };

function emptyQueueConfig(): LaravelQueueAppConfig {
  return { defaultConnection: null, driversByConnection: new Map() };
}

function propagateInheritedJobClasses(
  declaredJobs: Set<string>,
  bases: readonly LaravelClassBaseEdge[],
): void {
  let changed = true;
  while (changed) {
    changed = false;
    for (const edge of bases) {
      if (declaredJobs.has(edge.baseFqn) && !declaredJobs.has(edge.childFqn)) {
        declaredJobs.add(edge.childFqn);
        changed = true;
      }
    }
  }
}

function resolveInheritedHandle(
  normalizedRoot: string,
  classKey: string,
  handleByClassFqn: ReadonlyMap<string, LaravelListenerHandleCapture>,
  baseByChild: ReadonlyMap<string, string>,
): LaravelListenerHandleCapture | undefined {
  const direct = handleByClassFqn.get(`${normalizedRoot}\0${classKey}`);
  if (direct !== undefined) return direct;
  const visited = new Set<string>([classKey]);
  let cursor = baseByChild.get(classKey);
  while (cursor !== undefined && !visited.has(cursor)) {
    visited.add(cursor);
    const ancestorHandle = handleByClassFqn.get(`${normalizedRoot}\0${cursor}`);
    if (ancestorHandle !== undefined) return ancestorHandle;
    cursor = baseByChild.get(cursor);
  }
  return undefined;
}

export const laravelDestinationsPhase: PipelinePhase<LaravelDestinationsOutput> = {
  name: 'laravelDestinations',
  deps: ['parse', 'scopeResolution'],

  async execute(
    ctx: PipelineContext,
    deps: ReadonlyMap<string, PhaseResult<unknown>>,
  ): Promise<LaravelDestinationsOutput> {
    getPhaseOutput<ScopeResolutionOutput>(deps, 'scopeResolution');
    const { allPaths } = getPhaseOutput<ParseOutput>(deps, 'parse');
    const admitted = await discoverAdmittedLaravelApps(ctx.repoPath, allPaths);
    if (admitted.size === 0) return { sites: [] };

    const roots = [...admitted.keys()];
    const composerRoots = collectComposerRoots(allPaths);
    const resolveComposerRoot = applicationRootResolver((dir) => composerRoots.has(dir));
    const queueByRoot = new Map<string, LaravelQueueAppConfig>();
    const declaredJobsByRoot = new Map<string, Set<string>>();
    const classDisplayFqnByRoot = new Map<string, Map<string, string>>();
    const classBasesByRoot = new Map<string, LaravelClassBaseEdge[]>();
    const declaredFunctionsByRoot = new Map<string, Set<string>>();
    for (const root of roots) {
      const normalizedRoot = normalizeLaravelAppRoot(root);
      const cfg = await readQueueConfigForApp(ctx.repoPath, root);
      queueByRoot.set(root, cfg ?? emptyQueueConfig());
      declaredJobsByRoot.set(normalizedRoot, new Set());
      classDisplayFqnByRoot.set(normalizedRoot, new Map());
      classBasesByRoot.set(normalizedRoot, []);
      declaredFunctionsByRoot.set(normalizedRoot, new Set());
    }

    const parser = getPhpParser();
    const rawSites: LaravelDestinationCapture[] = [];
    const jobHandlers: LaravelJobHandlerCapture[] = [];
    const listenerHandles: LaravelListenerHandleCapture[] = [];

    for (const filePath of allPaths) {
      if (!filePath.endsWith('.php')) continue;
      const normalizedFile = filePath.replaceAll('\\', '/');
      const appRoot = resolveComposerRoot(normalizedFile);
      if (
        appRoot === null ||
        !admitted.has(appRoot) ||
        !phpFileInAppRoot(normalizedFile, appRoot)
      ) {
        continue;
      }
      const app: AdmittedLaravelApp | undefined = admitted.get(appRoot);
      if (app === undefined) continue;

      const source = await readSafeBounded(ctx.repoPath, filePath, MAX_PHP_BYTES);
      if (source === null) continue;
      const php = source.trimStart().startsWith('<?') ? source : `<?php\n${source}`;
      let tree;
      try {
        tree = parseSourceSafe(parser, php, undefined, undefined, filePath);
      } catch (error) {
        if (!(error instanceof ParseTimeoutError)) throw error;
        logger.warn({ file: filePath }, 'PHP parse timed out; skipping Laravel destination scan');
        continue;
      }

      const normalizedRoot = normalizeLaravelAppRoot(appRoot);
      const extractionCtx: LaravelAppExtractionContext = {
        appRoot: normalizedRoot,
        queueConfig: queueByRoot.get(appRoot) ?? emptyQueueConfig(),
        registeredProviders: app.registeredProviders,
      };
      const extraction = extractLaravelDestinationFacts(tree.rootNode, filePath, extractionCtx);
      rawSites.push(...extraction.sites);
      jobHandlers.push(...extraction.jobHandlers);
      listenerHandles.push(...extraction.listenerHandles);

      const rootJobs = declaredJobsByRoot.get(normalizedRoot);
      if (rootJobs !== undefined) {
        for (const jobFqn of extraction.declaredJobFqns) rootJobs.add(jobFqn);
      }
      const rootDisplayFqns = classDisplayFqnByRoot.get(normalizedRoot);
      if (rootDisplayFqns !== undefined) {
        for (const cls of extraction.declaredClasses) {
          rootDisplayFqns.set(cls.lowerFqn, cls.classFqn);
        }
      }
      classBasesByRoot.get(normalizedRoot)?.push(...extraction.classBases);
      const rootFns = declaredFunctionsByRoot.get(normalizedRoot);
      if (rootFns !== undefined) {
        for (const fnFqn of extraction.declaredFunctions) rootFns.add(fnFqn);
      }
    }

    for (const [normalizedRoot, rootJobs] of declaredJobsByRoot) {
      propagateInheritedJobClasses(rootJobs, classBasesByRoot.get(normalizedRoot) ?? []);
    }

    const handleByListenerFqn = new Map<string, LaravelListenerHandleCapture>();
    for (const cap of listenerHandles) {
      const key = `${normalizeLaravelAppRoot(cap.appRoot)}\0${normalizeLaravelFqn(cap.classFqn)}`;
      handleByListenerFqn.set(key, cap);
    }

    const baseByChildByRoot = new Map<string, Map<string, string>>();
    for (const [normalizedRoot, edges] of classBasesByRoot) {
      const baseByChild = new Map<string, string>();
      for (const edge of edges) baseByChild.set(edge.childFqn, edge.baseFqn);
      baseByChildByRoot.set(normalizedRoot, baseByChild);
    }

    const jobHandlerKeys = new Set(
      jobHandlers.map(
        (h) => `${normalizeLaravelAppRoot(h.appRoot)}\0${normalizeLaravelFqn(h.jobFqn)}`,
      ),
    );
    for (const [normalizedRoot, rootJobs] of declaredJobsByRoot) {
      const baseByChild = baseByChildByRoot.get(normalizedRoot) ?? new Map<string, string>();
      const displayFqns = classDisplayFqnByRoot.get(normalizedRoot);
      for (const jobKey of rootJobs) {
        const fullKey = `${normalizedRoot}\0${jobKey}`;
        if (jobHandlerKeys.has(fullKey)) continue;

        const resolvedHandle = resolveInheritedHandle(
          normalizedRoot,
          jobKey,
          handleByListenerFqn,
          baseByChild,
        );
        if (resolvedHandle === undefined) continue;
        jobHandlerKeys.add(fullKey);
        const jobFqn = displayFqns?.get(jobKey) ?? jobKey;
        jobHandlers.push({
          appRoot: normalizedRoot,
          jobFqn,
          filePath: resolvedHandle.filePath,
          ownerScopeId: `${resolvedHandle.filePath}:${jobFqn}:handle`,
          ownerRange: resolvedHandle.ownerRange,
        });
      }
    }

    const unshadowedSites = rawSites.filter((site) => {
      if (site.shadowedBy === undefined) return true;
      const rootFns = declaredFunctionsByRoot.get(normalizeLaravelAppRoot(site.appRoot ?? ''));
      if (rootFns === undefined) return true;
      return !site.shadowedBy.some((candidate) => rootFns.has(asciiLowerCase(candidate)));
    });

    const patchedSites = unshadowedSites.map((site) => {
      if (!site.edgeReason.startsWith('laravel-event:listen:')) return site;
      const listener = site.edgeReason.slice('laravel-event:listen:'.length);
      const normalizedRoot = normalizeLaravelAppRoot(site.appRoot ?? '');
      const baseByChild = baseByChildByRoot.get(normalizedRoot) ?? new Map<string, string>();
      const handle = resolveInheritedHandle(
        normalizedRoot,
        normalizeLaravelFqn(listener),
        handleByListenerFqn,
        baseByChild,
      );
      return handle === undefined
        ? site
        : { ...site, filePath: handle.filePath, ownerRange: handle.ownerRange };
    });

    const linked = linkLaravelJobHandlers(patchedSites, jobHandlers, declaredJobsByRoot);
    const sites: LaravelDestinationSite[] = linked.map(
      ({ appRoot: _appRoot, connection: _connection, shadowedBy: _shadowedBy, ...site }) => ({
        ...site,
        resolutionVia: site.resolutionVia ?? 'laravel-static',
      }),
    );
    emitLaravelDestinationSitesOnGraph(ctx, sites);
    return { sites };
  },
};
