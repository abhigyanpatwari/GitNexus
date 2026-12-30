import type { FtsProfile } from '../../storage/repo-meta.js';

export interface FTSIndexDefinition {
  readonly table: string;
  readonly indexName: string;
  readonly properties: readonly string[];
}

// Shared by both index creation (`createSearchFTSIndexes`) and querying
// (`searchFTSFromLbug` / `verifySearchFTSIndexes`) — the single source of truth
// for which tables/columns are full-text searchable. Adding `description` here
// makes doc comments (Javadoc/KDoc/JSDoc/Doxygen/godoc/RDoc) keyword-searchable
// once they are populated by `descriptionExtractor` (#2270/#2286, issue #2299).
//
// IMPORTANT: every property must be a real column on its table (see
// `core/lbug/schema.ts`). `File` and `Route` have no `description` column
// (`File` stays name+content; `Route` is name-only). All other entries
// below carry a `description` column.
//
// Symbol tables beyond the original 5 still mirror `EMBEDDABLE_LABELS`
// (embeddings/types.ts): indexing the same set keeps a symbol's doc comment
// both keyword- and semantically-searchable. Route is the exception: it is
// keyword-only (`NAME_ONLY_PROPERTIES`) and is not in EMBEDDABLE_LABELS, so
// it is not semantically searchable.
// `nameTerms` holds the camelCase words of `name` (#549); empty for names with
// no case boundary, so it adds no weight to a name the tokenizer already splits.
const FTS_PROPERTIES = ['name', 'nameTerms', 'content', 'description'] as const;
const NAME_ONLY_PROPERTIES = ['name'] as const;
const NAME_PROPERTIES = ['name', 'nameTerms'] as const;

export const FTS_INDEXES: readonly FTSIndexDefinition[] = [
  // File has no `description` column — keep it name+content only.
  { table: 'File', indexName: 'file_fts', properties: ['name', 'content'] },
  // Original 5 (minus File) gain `description`.
  { table: 'Function', indexName: 'function_fts', properties: FTS_PROPERTIES },
  { table: 'Class', indexName: 'class_fts', properties: FTS_PROPERTIES },
  { table: 'Protocol', indexName: 'protocol_fts', properties: FTS_PROPERTIES },
  { table: 'Category', indexName: 'category_fts', properties: FTS_PROPERTIES },
  { table: 'Method', indexName: 'method_fts', properties: FTS_PROPERTIES },
  { table: 'Interface', indexName: 'interface_fts', properties: FTS_PROPERTIES },
  // Remaining EMBEDDABLE_LABELS symbol tables — all CODE_ELEMENT_BASE-shaped
  // (or a superset), so all carry name + content + description columns.
  { table: 'Constructor', indexName: 'constructor_fts', properties: FTS_PROPERTIES },
  { table: 'Struct', indexName: 'struct_fts', properties: FTS_PROPERTIES },
  { table: 'Enum', indexName: 'enum_fts', properties: FTS_PROPERTIES },
  { table: 'Trait', indexName: 'trait_fts', properties: FTS_PROPERTIES },
  { table: 'Impl', indexName: 'impl_fts', properties: FTS_PROPERTIES },
  { table: 'Macro', indexName: 'macro_fts', properties: FTS_PROPERTIES },
  { table: 'Namespace', indexName: 'namespace_fts', properties: FTS_PROPERTIES },
  { table: 'TypeAlias', indexName: 'type_alias_fts', properties: FTS_PROPERTIES },
  { table: 'Typedef', indexName: 'typedef_fts', properties: FTS_PROPERTIES },
  { table: 'Const', indexName: 'const_fts', properties: FTS_PROPERTIES },
  { table: 'Property', indexName: 'property_fts', properties: FTS_PROPERTIES },
  { table: 'Record', indexName: 'record_fts', properties: FTS_PROPERTIES },
  { table: 'Union', indexName: 'union_fts', properties: FTS_PROPERTIES },
  { table: 'Static', indexName: 'static_fts', properties: FTS_PROPERTIES },
  { table: 'Variable', indexName: 'variable_fts', properties: FTS_PROPERTIES },
  // Route URLs (e.g. "/trpc/admin.setSettings") are keyword-
  // searchable so agents can find a procedure from its URL without first
  // resolving the URL → handlerSymbolId → Function node. Route has no
  // `description`/`content` column (see ROUTE_SCHEMA), so this is name-only.
  { table: 'Route', indexName: 'route_fts', properties: NAME_ONLY_PROPERTIES },
];

/** Return the FTS definitions compatible with one persisted content profile. */
export const getFtsIndexes = (profile: FtsProfile = 'full'): readonly FTSIndexDefinition[] => {
  if (profile === 'full') return FTS_INDEXES;
  if (profile === 'symbol-no-file-content') {
    return FTS_INDEXES.map((index) =>
      index.table === 'File' ? { ...index, properties: NAME_ONLY_PROPERTIES } : index,
    );
  }
  return FTS_INDEXES.map((index) => ({
    ...index,
    properties: index.properties.includes('nameTerms') ? NAME_PROPERTIES : NAME_ONLY_PROPERTIES,
  }));
};
