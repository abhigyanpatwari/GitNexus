/** Injective app+table identity (JSON v1; rejects graph-invalid characters). */

import { hasInvalidGraphNodeIdChar } from '../../../graph/node-identity.js';

const KEY_VERSION = 1;

export function assertOrmKeyComponent(label: string, value: string): void {
  if (hasInvalidGraphNodeIdChar(value)) {
    throw new Error(`${label} must not contain graph-invalid characters`);
  }
}

/** Normalized composer app key: `''` is repository root (not `.`). */
export function normalizeComposerAppKey(appKey: string): string {
  return appKey === '.' ? '' : appKey;
}

export function composerRootsCacheKey(roots: readonly string[]): string {
  return JSON.stringify([...roots].sort());
}

type FramedOrmTarget = { v: typeof KEY_VERSION; a: string; t: string };

export function ormTargetKeyForTable(appKey: string, table: string): string {
  const app = normalizeComposerAppKey(appKey);
  assertOrmKeyComponent('appKey', app);
  assertOrmKeyComponent('table', table);
  const payload: FramedOrmTarget = { v: KEY_VERSION, a: app, t: table };
  return JSON.stringify(payload);
}

export function parseOrmTargetKey(key: string): { app: string; table: string } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(key);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const rec = parsed as Partial<FramedOrmTarget>;
  if (rec.v !== KEY_VERSION) return null;
  if (typeof rec.a !== 'string' || typeof rec.t !== 'string') return null;
  if (hasInvalidGraphNodeIdChar(rec.a) || hasInvalidGraphNodeIdChar(rec.t)) return null;
  return { app: rec.a, table: rec.t };
}

/** Graph CodeElement id suffix (legacy Prisma rows omit framing). */
export function ormGraphIdentitySuffix(ormTargetKey: string): string {
  return `eloquent:${ormTargetKey}`;
}
