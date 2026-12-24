/** Injective app+table identity (JSON v1, no NUL; graph-id safe — no C0 controls). */

const KEY_VERSION = 1;

export function assertOrmKeyComponent(label: string, value: string): void {
  if (value.includes('\0')) {
    throw new Error(`${label} must not contain NUL bytes`);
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
  if (rec.a.includes('\0') || rec.t.includes('\0')) return null;
  return { app: rec.a, table: rec.t };
}

/** Graph CodeElement id suffix (legacy Prisma rows omit framing). */
export function ormGraphIdentitySuffix(ormTargetKey: string): string {
  return `eloquent:${ormTargetKey}`;
}
