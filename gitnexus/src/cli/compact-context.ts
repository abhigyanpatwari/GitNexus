import type { EpistemicCauses } from '../mcp/local/local-backend.js';
import { t } from './i18n/index.js';

interface RelatedSymbol {
  uid?: string;
  name: string;
  filePath: string;
  kind: string;
  declaredType?: string;
}

interface ContextPreview {
  symbol: RelatedSymbol & { uid: string; startLine?: number; endLine?: number };
  incoming: Record<string, RelatedSymbol[]>;
  outgoing: Record<string, RelatedSymbol[]>;
  typed_properties?: RelatedSymbol[];
  processes: { id: string; name: string; step_index: number; step_count: number }[];
  routes?: { url: string; method?: string }[];
  is_entry_point?: boolean;
  epistemic?: string;
  boundaries?: string[];
  causes?: EpistemicCauses;
  unresolved?: string;
  anchorLanguages?: readonly string[];
  warning?: string;
  partial?: boolean;
  truncated?: boolean;
  truncated_sections?: string[];
  staleness?: { status: string; branch?: string; lastCommit?: string; hint?: string };
  graph_integrity?: { status: string };
}

/** Bound each relation independently so a long list of calls cannot hide other types. */
export function formatCompactContext(result: ContextPreview, limit: number): string {
  const group = <T, U>(entries: T[], project: (entry: T) => U) => ({
    items: entries.slice(0, limit).map(project),
    omitted: Math.max(0, entries.length - limit),
  });
  const related = ({ uid, name, kind, filePath, declaredType }: RelatedSymbol) => ({
    uid,
    name,
    kind,
    filePath,
    declaredType,
  });
  const relations = (buckets: Record<string, RelatedSymbol[]>) =>
    Object.fromEntries(
      Object.entries(buckets).map(([key, entries]) => [key, group(entries, related)]),
    );
  const { uid, name, kind, filePath, startLine, endLine } = result.symbol;
  return JSON.stringify({
    status: 'found',
    symbol: { uid, name, kind, filePath, startLine, endLine },
    incoming: relations(result.incoming),
    outgoing: relations(result.outgoing),
    typed_properties: group(result.typed_properties ?? [], related),
    is_entry_point: result.is_entry_point,
    routes: group(result.routes ?? [], ({ url, method }) => ({ url, method })),
    processes: group(result.processes, ({ id, name, step_index, step_count }) => ({
      id,
      name,
      step_index,
      step_count,
    })),
    epistemic: result.epistemic,
    boundaries: result.boundaries,
    causes: result.causes,
    unresolved: result.unresolved,
    anchorLanguages: result.anchorLanguages,
    graph_integrity:
      result.graph_integrity?.status === 'verified' ? undefined : result.graph_integrity,
    staleness: result.staleness,
    warning: result.warning,
    partial: result.partial,
    truncated: result.truncated,
    truncated_sections: result.truncated_sections,
    hint: result.truncated ? undefined : t('tool.context.full'),
  });
}
