/**
 * Pipeline Phases — barrel export.
 *
 * Exports all phases, the runner, types, and shared utilities
 * for the ingestion pipeline.
 */

// ── Phase exports (in dependency order) ────────────────────────────────────

export { scanPhase, type ScanOutput } from './scan.js';
export { structurePhase, type StructureOutput } from './structure.js';
export { markdownPhase, type MarkdownOutput } from './markdown.js';
export { cobolPhase, type CobolOutput } from './cobol.js';
export { parsePhase, type ParseOutput } from './parse.js';
export { templateLinksPhase, type TemplateLinksOutput } from './template-links.js';
export { routesPhase, type RoutesOutput, type RouteEntry } from './routes.js';
export { toolsPhase, type ToolsOutput, type ToolDef } from './tools.js';
export { ormPhase, type ORMOutput } from './orm.js';
export { crossFilePhase, type CrossFileOutput } from './cross-file.js';
export {
  scopeResolutionPhase,
  type ScopeResolutionOutput,
} from '../scope-resolution/pipeline/phase.js';
export { springConfigPhase, type SpringConfigOutput } from './spring-config.js';
export { symfonyConfigPhase, type SymfonyConfigOutput } from '../languages/index.js';
export { laravelConfigPhase, type LaravelConfigOutput } from '../languages/index.js';
export { springDestinationsPhase, type SpringDestinationsOutput } from './spring-destinations.js';
export {
  springAutoConfigurationPhase,
  type SpringAutoConfigurationOutput,
} from './spring-auto-configuration.js';
export {
  springAopPhase,
  springAopInheritancePhase,
  type SpringAopOutput,
  type SpringAopInheritanceOutput,
} from './spring-aop.js';
export { pruneLocalSymbolsPhase, type PruneLocalSymbolsOutput } from './prune-local-symbols.js';
export { taintSummariesPhase, type TaintSummariesOutput } from './taint-summaries.js';
export { callSummariesPhase, type CallSummariesOutput } from './call-summaries.js';
export { mroPhase, type MROOutput } from './mro.js';
export { diPhase, type DIOutput } from './di.js';
export { communitiesPhase, type CommunitiesOutput } from './communities.js';
export { processesPhase, type ProcessesOutput } from './processes.js';

// ── Infrastructure ─────────────────────────────────────────────────────────

export { runPipeline } from './runner.js';
export type { PipelinePhase, PipelineContext, PhaseResult } from './types.js';
export { getPhaseOutput } from './types.js';
export { PhaseRegistry, type RegisterPhaseOptions } from './registry.js';
