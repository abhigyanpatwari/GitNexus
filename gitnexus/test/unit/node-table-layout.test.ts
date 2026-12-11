import { describe, expect, it } from 'vitest';
import type { GraphNode } from 'gitnexus-shared';
import {
  CONST_SCHEMA,
  ENUM_SCHEMA,
  FUNCTION_SCHEMA,
  MODULE_SCHEMA,
  STRUCT_SCHEMA,
} from '../../src/core/lbug/schema.js';
import {
  getNodeTableCsvHeader,
  NODE_TABLE_LAYOUTS,
  type LayoutTableName,
} from '../../src/core/lbug/node-table-layout.js';
import { buildLayoutNodeRow } from '../../src/core/lbug/csv-generator.js';
import { getCopyQuery } from '../../src/core/lbug/lbug-adapter.js';

const schemas: Record<LayoutTableName, string> = {
  Function: FUNCTION_SCHEMA,
  Struct: STRUCT_SCHEMA,
  Enum: ENUM_SCHEMA,
  Const: CONST_SCHEMA,
  Module: MODULE_SCHEMA,
};

const ddlColumns = (ddl: string): string[] =>
  ddl
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.endsWith(',') && !line.startsWith('PRIMARY KEY'))
    .map((line) => line.split(/\s+/, 1)[0]);

const copyColumns = (query: string): string[] => {
  const match = /^COPY\s+`?\w+`?\(([^)]+)\)/.exec(query);
  if (!match) throw new Error(`Could not parse COPY query: ${query}`);
  return match[1].split(',').map((value) => value.trim());
};

const csvCellCount = (row: string): number => {
  let cells = 1;
  let quoted = false;
  for (let index = 0; index < row.length; index++) {
    if (row[index] === '"') {
      if (quoted && row[index + 1] === '"') index++;
      else quoted = !quoted;
    } else if (row[index] === ',' && !quoted) {
      cells++;
    }
  }
  return cells;
};

describe('shared node-table persistence layouts (#2664)', () => {
  it.each(Object.keys(NODE_TABLE_LAYOUTS) as LayoutTableName[])(
    '%s keeps DDL, CSV header, row encoding and COPY order aligned',
    (table) => {
      const columns = NODE_TABLE_LAYOUTS[table].columns.map(({ name }) => name);
      const node = {
        id: `${table}:fixture`,
        label: table,
        properties: { name: 'a,b', filePath: 'src/fixture.ts', startLine: 1, endLine: 2 },
      } as GraphNode;

      expect(ddlColumns(schemas[table])).toEqual(columns);
      expect(getNodeTableCsvHeader(table).split(',')).toEqual(columns);
      expect(csvCellCount(buildLayoutNodeRow(table, node, 'x "y", z'))).toBe(columns.length);
      expect(copyColumns(getCopyQuery(table, '/tmp/fixture.csv'))).toEqual(columns);
    },
  );

  it('rejects an unknown CSV column encoding instead of emitting an empty cell', () => {
    const column = NODE_TABLE_LAYOUTS.Function.columns[0] as { csvEncoding: string };
    const original = column.csvEncoding;
    const node = { id: 'Function:f', label: 'Function', properties: {} } as GraphNode;
    try {
      column.csvEncoding = 'future-encoding';
      expect(() => buildLayoutNodeRow('Function', node, '')).toThrow(
        'Unsupported CSV column encoding: future-encoding',
      );
    } finally {
      column.csvEncoding = original;
    }
  });
});
