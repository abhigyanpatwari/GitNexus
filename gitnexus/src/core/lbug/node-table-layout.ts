import type { NodeTableName } from 'gitnexus-shared';

/**
 * One ordered column list per node table, shared by the DDL (schema.ts), the
 * CSV header and row (csv-generator.ts) and the COPY column list
 * (lbug-adapter.ts), so the three cannot drift apart (#2664).
 */
export type CsvColumnEncoding =
  | 'node-id'
  | 'string'
  | 'number'
  | 'boolean'
  | 'content'
  | 'description'
  | 'name-terms';

export interface NodeTableColumnSpec {
  name: string;
  ddlType: string;
  csvEncoding: CsvColumnEncoding;
}

export interface NodeTableLayout {
  table: NodeTableName;
  columns: readonly NodeTableColumnSpec[];
  quoteTableName?: boolean;
}

const column = (
  name: string,
  ddlType: string,
  csvEncoding: CsvColumnEncoding = 'string',
): NodeTableColumnSpec => ({ name, ddlType, csvEncoding });

const CODE_ELEMENT_BASE = [
  column('id', 'STRING', 'node-id'),
  column('name', 'STRING'),
  column('filePath', 'STRING'),
  column('startLine', 'INT64', 'number'),
  column('endLine', 'INT64', 'number'),
  column('isExported', 'BOOLEAN', 'boolean'),
  column('content', 'STRING', 'content'),
  column('description', 'STRING', 'description'),
  // FTS-only: camelCase words of `name`, derived at CSV emission (#549).
  column('nameTerms', 'STRING', 'name-terms'),
] as const;

// Same base as code elements minus isExported (multi-language tables have none).
const MULTI_LANGUAGE_BASE = CODE_ELEMENT_BASE.filter(({ name }) => name !== 'isExported');

export const CODE_ELEMENT_COLUMNS = CODE_ELEMENT_BASE.map(({ name }) => name);
export const MULTI_LANG_BASE_COLUMNS = MULTI_LANGUAGE_BASE.map(({ name }) => name);

const multiLanguageLayout = (
  table: NodeTableName,
  extra: readonly NodeTableColumnSpec[] = [],
): NodeTableLayout => ({
  table,
  quoteTableName: true,
  columns: [...MULTI_LANGUAGE_BASE, ...extra],
});

export const NODE_TABLE_LAYOUTS = {
  Function: {
    table: 'Function',
    columns: [...CODE_ELEMENT_BASE, column('convexEndpointFactory', 'STRING')],
  },
  Struct: multiLanguageLayout('Struct'),
  Enum: multiLanguageLayout('Enum'),
  Const: multiLanguageLayout('Const', [column('convexEndpointFactory', 'STRING')]),
  Module: multiLanguageLayout('Module'),
} as const satisfies Partial<Record<NodeTableName, NodeTableLayout>>;

export type LayoutTableName = keyof typeof NODE_TABLE_LAYOUTS;

export const hasNodeTableLayout = (table: string): table is LayoutTableName =>
  Object.hasOwn(NODE_TABLE_LAYOUTS, table);

export const getNodeTableColumnNames = (table: NodeTableName): readonly string[] | undefined =>
  hasNodeTableLayout(table) ? NODE_TABLE_LAYOUTS[table].columns.map(({ name }) => name) : undefined;

export const getNodeTableCsvHeader = (table: LayoutTableName): string =>
  NODE_TABLE_LAYOUTS[table].columns.map(({ name }) => name).join(',');

export const buildNodeTableSchema = (table: LayoutTableName): string => {
  const layout: NodeTableLayout = NODE_TABLE_LAYOUTS[table];
  const tableName = layout.quoteTableName ? `\`${layout.table}\`` : layout.table;
  const columns = layout.columns.map(({ name, ddlType }) => `  ${name} ${ddlType},`).join('\n');
  return `\nCREATE NODE TABLE ${tableName} (\n${columns}\n  PRIMARY KEY (id)\n)`;
};
