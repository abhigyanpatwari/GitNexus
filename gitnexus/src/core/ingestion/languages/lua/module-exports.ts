/**
 * Lua module export table builder (`ScopeResolver.moduleExports`).
 *
 * Translates Lua's `return` statement recorded in `LuaFileSideChannel.moduleReturn`:
 *  - `return M` -> owned Method/Property/nested Class members of `M` + `'#default' => Class M`
 *  - `return { New = New, ... }` -> named entries only
 *  - `return fn` -> `[['#default', fnDef]]`
 *  - no return -> empty map (zero leaked nested locals)
 */

import type { ParsedFile, SymbolDefinition } from 'gitnexus-shared';
import { rangePosKey } from './ast-utils.js';
import { getLuaSideChannel } from './side-channel.js';

function simpleNameOf(def: SymbolDefinition): string {
  const qn = def.qualifiedName ?? '';
  const dot = qn.lastIndexOf('.');
  return dot >= 0 ? qn.slice(dot + 1) : qn;
}

export function luaModuleExports(parsed: ParsedFile): ReadonlyMap<string, SymbolDefinition> {
  const sc =
    (parsed.captureSideChannel as ReturnType<typeof getLuaSideChannel>) ??
    getLuaSideChannel(parsed.filePath);
  const exports = new Map<string, SymbolDefinition>();
  if (!sc || sc.moduleReturn.kind === 'none') return exports;

  if (sc.moduleReturn.kind === 'table') {
    const tableName = sc.moduleReturn.tableName;
    const classDef = parsed.localDefs.find(
      (d) => d.type === 'Class' && d.qualifiedName === tableName,
    );
    if (!classDef) return exports;
    exports.set('#default', classDef);
    const prefix = `${classDef.qualifiedName ?? tableName}.`;
    for (const def of parsed.localDefs) {
      if (def.ownerId === classDef.nodeId) {
        const memberName = simpleNameOf(def);
        if (memberName && !exports.has(memberName)) exports.set(memberName, def);
      } else if (
        def.type === 'Class' &&
        def.qualifiedName !== undefined &&
        def.qualifiedName.startsWith(prefix) &&
        !def.qualifiedName.slice(prefix.length).includes('.')
      ) {
        const nestedName = def.qualifiedName.slice(prefix.length);
        if (!exports.has(nestedName)) exports.set(nestedName, def);
      }
    }
    return exports;
  }

  const defByPos = new Map<string, SymbolDefinition>();
  for (const def of parsed.localDefs) {
    if (def.declarationRange) {
      defByPos.set(rangePosKey(def.declarationRange), def);
    }
  }

  if (sc.moduleReturn.kind === 'literal') {
    for (const entry of sc.moduleReturn.entries) {
      const def = defByPos.get(entry.targetPos);
      if (def && !exports.has(entry.key)) {
        exports.set(entry.key, def);
      }
    }
    return exports;
  }

  if (sc.moduleReturn.kind === 'callable') {
    const def = defByPos.get(sc.moduleReturn.targetPos);
    if (def) exports.set('#default', def);
    return exports;
  }

  return exports;
}
