/**
 * Per-file Lua capture side-channel (worker -> main thread & rename).
 *
 * Strictly JSON-plain and `structuredClone`-safe (`assertCloneable`), with ZERO
 * `nodeId` keys (`parsedfile-store.ts:126-137`).
 */

import type { ParsedFile, Range } from 'gitnexus-shared';

export interface LuaFileSideChannel {
  readonly kind: 'lua';
  readonly moduleReturn:
    | { readonly kind: 'table'; readonly tableName: string }
    | {
        readonly kind: 'literal';
        readonly entries: readonly { readonly key: string; readonly targetPos: string }[];
      }
    | { readonly kind: 'callable'; readonly targetPos: string }
    | { readonly kind: 'none' };
  readonly detachedOwners: readonly {
    readonly defPos: string;
    readonly ownerQualifiedName: string;
    readonly simpleName: string;
  }[];
  readonly chainedProducers: readonly {
    readonly outerKey: string;
    readonly producerName: string;
    readonly producerRange: Range;
  }[];
}

const pendingWorkerSideChannel = new Map<string, LuaFileSideChannel>();
const mainThreadSideChannel = new Map<string, LuaFileSideChannel>();

export function recordLuaCaptureSideChannel(filePath: string, channel: LuaFileSideChannel): void {
  pendingWorkerSideChannel.set(filePath, channel);
}

export function collectLuaCaptureSideChannel(filePath: string): LuaFileSideChannel | undefined {
  const sc = pendingWorkerSideChannel.get(filePath);
  if (sc !== undefined) pendingWorkerSideChannel.delete(filePath);
  return sc;
}

export function applyLuaCaptureSideChannel(parsed: ParsedFile): void {
  const sc = parsed.captureSideChannel as LuaFileSideChannel | undefined;
  if (sc?.kind === 'lua') {
    mainThreadSideChannel.set(parsed.filePath, sc);
  } else {
    mainThreadSideChannel.delete(parsed.filePath);
  }
}

export function getLuaSideChannel(filePath: string): LuaFileSideChannel | undefined {
  return mainThreadSideChannel.get(filePath);
}

export function clearLuaSideChannelState(): void {
  pendingWorkerSideChannel.clear();
  mainThreadSideChannel.clear();
}
