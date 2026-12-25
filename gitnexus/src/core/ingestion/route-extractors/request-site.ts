import type Parser from 'tree-sitter';

/** The same projection for client captures and possible server registrations. */
export function requestLocations(
  mapRow: (row: number) => number,
  columnOffsets?: ReadonlyMap<number, number>,
) {
  return {
    mapRow,
    // Site strings use one-based source lines and zero-based columns.
    site: ({ row, column }: Parser.Point) =>
      `${mapRow(row) + 1}:${column + (columnOffsets?.get(row) ?? 0)}`,
  };
}

export type RequestLocations = ReturnType<typeof requestLocations>;

export function registrationSiteKey(filePath: string, site: string): string {
  return `${filePath}:${site}`;
}
