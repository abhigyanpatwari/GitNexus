/**
 * Phase: templateLinks
 *
 * Links template files to the files they reference (layouts, partials,
 * components), for every provider that defines a `templateLinker`. Templates
 * are read as text and never enter a provider's parse paths (see #1790); the
 * provider decides what each one references, this phase adds the edges.
 *
 * @deps    structure
 * @reads   scannedFiles, allPathSet (from structure phase)
 * @writes  graph (IMPORTS edges from templates to the files they reference)
 */

import type { PipelinePhase, PipelineContext, PhaseResult } from './types.js';
import { getPhaseOutput } from './types.js';
import { readFileContents } from '../filesystem-walker.js';
import type { StructureOutput } from './structure.js';
import type { TemplateLinker } from '../language-provider.js';
import { providers } from '../languages/index.js';
import type { KnowledgeGraph } from '../../graph/types.js';
import { generateId } from '../../../lib/utils.js';
import { isDev } from '../utils/env.js';

import { logger } from '../../logger.js';

export interface TemplateLinksOutput {
  /** Number of links created from templates to the files they reference. */
  links: number;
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

export const templateLinksPhase: PipelinePhase<TemplateLinksOutput> = {
  name: 'templateLinks',
  deps: ['structure'],

  async execute(
    ctx: PipelineContext,
    deps: ReadonlyMap<string, PhaseResult<unknown>>,
  ): Promise<TemplateLinksOutput> {
    const { scannedFiles, allPathSet } = getPhaseOutput<StructureOutput>(deps, 'structure');
    // One read for every linker's templates, so no provider waits on another's I/O.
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
    return { links };
  },
};
