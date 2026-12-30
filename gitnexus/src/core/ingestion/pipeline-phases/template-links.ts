/**
 * Phase: templateLinks
 *
 * Links template files to the files they reference (layouts, partials,
 * components), for every provider that defines a `templateLinker`. Templates
 * are read as text and never enter a provider's parse paths (see #1790); the
 * provider decides what each one references, this phase adds the edges.
 *
 * Also links code to the templates it renders by name, from the render call
 * sites the parse phase recorded: the provider resolves each call, this phase
 * sources the edge at the callable holding it.
 *
 * @deps    structure, parse
 * @reads   scannedFiles, allPathSet (structure); allViewRenderCalls (parse)
 * @writes  graph (IMPORTS edges from templates to the files they reference, and from code to the templates it renders)
 */

import type { PipelinePhase, PipelineContext, PhaseResult } from './types.js';
import { getPhaseOutput } from './types.js';
import { readFileContents } from '../filesystem-walker.js';
import type { StructureOutput } from './structure.js';
import type { TemplateLinker } from '../language-provider.js';
import { getProvider, providers } from '../languages/index.js';
import { EnclosingCallableIndex } from '../enclosing-callable.js';
import type { ExtractedViewRenderCall } from '../workers/parse-worker.js';
import type { ParseOutput } from './parse.js';
import type { KnowledgeGraph } from '../../graph/types.js';
import { generateId } from '../../../lib/utils.js';
import { isDev } from '../utils/env.js';

import { logger } from '../../logger.js';

export interface TemplateLinksOutput {
  /** Number of links created from templates to the files they reference. */
  links: number;
  /** Number of code-to-template links created. */
  renderLinks: number;
}

/**
 * One IMPORTS edge per (template, referenced file) that both have File nodes.
 * Exported for unit tests.
 */
export const linkTemplates = (
  graph: KnowledgeGraph,
  linker: TemplateLinker,
  files: readonly { path: string; content: string }[],
  allPathSet: ReadonlySet<string>,
): number => {
  let links = 0;
  for (const file of files) {
    if (!linker.isTemplate(file.path)) continue;
    const sourceId = generateId('File', file.path);
    if (!graph.getNode(sourceId)) continue;
    for (const targetPath of new Set(linker.references(file.path, file.content, allPathSet))) {
      const targetId = generateId('File', targetPath);
      if (targetPath === file.path || !graph.getNode(targetId)) continue;
      graph.addRelationship({
        id: generateId('IMPORTS', `${sourceId}->${targetId}`),
        type: 'IMPORTS',
        sourceId,
        targetId,
        // Below 1.0: framework configuration can add lookup paths a static scan does not read.
        confidence: 0.9,
        reason: linker.reason,
      });
      links++;
    }
  }
  return links;
};

/**
 * One IMPORTS edge per (renderer, template) for the calls the provider
 * resolves. The renderer is the callable that holds the call, under the same
 * attribution as FETCHES edges (the parser's enclosing callable, else the
 * innermost span), so `impact` on a template reaches the rendering method and
 * only the routes that method handles. A call outside any callable is
 * attributed to its file. Exported for unit tests.
 */
export const linkViewRenders = (
  graph: KnowledgeGraph,
  renders: NonNullable<TemplateLinker['renders']>,
  calls: readonly ExtractedViewRenderCall[],
  allPathSet: ReadonlySet<string>,
): number => {
  if (calls.length === 0) return 0;
  const targets = renders.resolve(calls, graph, allPathSet);
  if (!targets.size) return 0;
  const files = new Set<string>();
  for (const call of targets.keys()) files.add(call.filePath);
  const callables = new EnclosingCallableIndex(graph, files);
  const seen = new Set<string>();
  for (const [call, targetPath] of targets) {
    const targetId = generateId('File', targetPath);
    const sourceId = callables.of(call) ?? generateId('File', call.filePath);
    if (!graph.getNode(sourceId) || !graph.getNode(targetId)) continue;
    const id = generateId('IMPORTS', `${sourceId}->${targetId}`);
    if (seen.has(id)) continue;
    seen.add(id);
    graph.addRelationship({
      id,
      type: 'IMPORTS',
      sourceId,
      targetId,
      // Below 1.0, as for template links: configuration can add lookup paths.
      confidence: 0.9,
      reason: renders.reason,
    });
  }
  return seen.size;
};

/** Render call sites grouped by the language of the calling file. */
const callsByLanguage = (calls: readonly ExtractedViewRenderCall[]) => {
  const groups = new Map<ExtractedViewRenderCall['language'], ExtractedViewRenderCall[]>();
  for (const call of calls) {
    const group = groups.get(call.language);
    if (group) group.push(call);
    else groups.set(call.language, [call]);
  }
  return groups;
};

export const templateLinksPhase: PipelinePhase<TemplateLinksOutput> = {
  name: 'templateLinks',
  deps: ['structure', 'parse'],

  async execute(
    ctx: PipelineContext,
    deps: ReadonlyMap<string, PhaseResult<unknown>>,
  ): Promise<TemplateLinksOutput> {
    const { scannedFiles, allPathSet } = getPhaseOutput<StructureOutput>(deps, 'structure');
    const linkers = Object.values(providers).flatMap((p) =>
      p.templateLinker ? [p.templateLinker] : [],
    );
    const templates = linkers.map((linker) => ({
      linker,
      paths: scannedFiles.map((f) => f.path).filter((p) => linker.isTemplate(p)),
    }));
    const wanted = [...new Set(templates.flatMap((t) => t.paths))];
    const contents =
      wanted.length > 0 ? await readFileContents(ctx.repoPath, wanted) : new Map<string, string>();
    let links = 0;
    for (const { linker, paths } of templates) {
      const files = paths.flatMap((path) => {
        const content = contents.get(path);
        return content === undefined ? [] : [{ path, content }];
      });
      if (files.length === 0) continue;
      const added = linkTemplates(ctx.graph, linker, files, allPathSet);
      if (isDev) logger.info(`  Templates: ${added} links from ${files.length} templates`);
      links += added;
    }

    const { allViewRenderCalls } = getPhaseOutput<ParseOutput>(deps, 'parse');
    let renderLinks = 0;
    for (const [language, calls] of callsByLanguage(allViewRenderCalls)) {
      const renders = getProvider(language).templateLinker?.renders;
      if (renders) renderLinks += linkViewRenders(ctx.graph, renders, calls, allPathSet);
    }
    if (isDev && renderLinks > 0) logger.info(`  Templates: ${renderLinks} render links`);
    return { links, renderLinks };
  },
};
