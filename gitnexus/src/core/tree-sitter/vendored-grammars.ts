import { createRequire } from 'node:module';
import path from 'node:path';
import type Parser from 'tree-sitter';
import { VENDOR_ROOT } from '../vendor-root.js';

const _require = createRequire(import.meta.url);

// Package imports resolve identically from src, dist, and the deeper bundled
// parse worker. Keep each native binding lazy, including optional grammars.
const loaders = new Map<string, () => Parser.Language>([
  ['tree-sitter-c', () => _require('#vendor/tree-sitter-c')],
  ['tree-sitter-dart', () => _require('#vendor/tree-sitter-dart')],
  ['tree-sitter-proto', () => _require('#vendor/tree-sitter-proto')],
  ['tree-sitter-swift', () => _require('#vendor/tree-sitter-swift')],
  ['tree-sitter-kotlin', () => _require('#vendor/tree-sitter-kotlin')],
  ['tree-sitter-objc', () => _require('#vendor/tree-sitter-objc')],
  ['tree-sitter-zig', () => _require('#vendor/tree-sitter-zig')],
]);

export const VENDORED_GRAMMAR_PACKAGES: ReadonlySet<string> = new Set(loaders.keys());

/** Absolute directory of a vendored grammar package under `vendor/`. */
export const vendoredGrammarDir = (packageName: string): string =>
  path.join(VENDOR_ROOT, packageName);

/** Return the same lazy loader to the parser registry and direct consumers. */
export function vendoredGrammarSource(packageName: string) {
  const load = loaders.get(packageName);
  if (!load) {
    throw new Error(
      `'${packageName}' is not a vendored grammar (expected one of: ${[...VENDORED_GRAMMAR_PACKAGES].join(', ')}).`,
    );
  }
  return { packageName, load };
}

/**
 * Load a vendored tree-sitter grammar from its binding under `vendor/`.
 *
 * GitNexus vendors seven grammars (c/dart/proto/swift/kotlin/objc/zig) inside its own
 * package under `vendor/`, each shipping committed per-platform prebuilds. They
 * are deliberately NOT npm dependencies and must NEVER be copied into
 * `node_modules`: an undeclared package under `node_modules` is "extraneous" to
 * every subsequent `npm`/`npx` arborist reify, which prunes or relocates it.
 * That is the root cause of #2111 / #1728 — on Windows the relocation throws
 * `EPERM: operation not permitted, symlink` (errno -4048) during the npx-cache
 * reify Antigravity triggers when it launches the MCP server, and on every OS
 * the second run silently deletes the materialized grammars.
 *
 * The package import points at the grammar's own `bindings/node` entry,
 * which calls `node-gyp-build(<grammarDir>)` and loads
 * `vendor/<name>/prebuilds/<platform>-<arch>/…` directly — no build, no write,
 * no `node_modules` copy. (`node-gyp-build` itself IS an npm dependency and
 * resolves normally from the grammar directory.)
 */
export const requireVendoredGrammar = (packageName: string): Parser.Language =>
  vendoredGrammarSource(packageName).load();
