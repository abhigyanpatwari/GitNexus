/**
 * Lua import and type-binding interpreters for `scope-extractor.ts`.
 */

import type { CaptureMatch, ParsedImport, ParsedTypeBinding } from 'gitnexus-shared';

export function interpretLuaImport(match: CaptureMatch): ParsedImport | null {
  const targetRaw = match['@import.source']?.text;
  if (!targetRaw) return null;
  const isGlobal = match['@_global']?.text === 'true';

  if (match['@_kind']?.text === 'side-effect') {
    return { kind: 'side-effect', targetRaw };
  }

  if (match['@_kind']?.text === 'member') {
    const localName = match['@import.name']?.text;
    const importedName = match['@_member']?.text;
    if (!localName || !importedName) return null;
    return {
      kind: 'alias',
      localName,
      importedName,
      alias: localName,
      targetRaw,
      ...(isGlobal ? { global: true } : {}),
    };
  }

  const localName = match['@import.name']?.text;
  if (!localName) return null;
  return {
    kind: 'namespace',
    localName,
    importedName: '#default',
    targetRaw,
    ...(isGlobal ? { global: true } : {}),
  };
}

export function interpretLuaTypeBinding(match: CaptureMatch): ParsedTypeBinding | null {
  const boundName = match['@type-binding.name']?.text;
  const rawTypeName = match['@type-binding.type']?.text;
  if (!boundName || !rawTypeName) return null;
  if (match['@type-binding.self'] !== undefined) {
    return { boundName, rawTypeName, source: 'self' };
  }
  if (match['@type-binding.return'] !== undefined) {
    return { boundName, rawTypeName, source: 'return-annotation' };
  }
  return { boundName, rawTypeName, source: 'annotation' };
}
