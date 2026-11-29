import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/**
 * Absolute path to the published `vendor/` tree (`<pkg>/vendor`).
 *
 * This module compiles to `<pkg>/dist/core/vendor-root.js` and runs from
 * `<pkg>/src/core/` under tsx — both sit two directories below the package
 * root. When esbuild bundles this module into `dist/core/ingestion/workers/
 * parse-worker.bundled.js` the same source executes four directories below the
 * package root instead, so a fixed `../..` hop count cannot serve both layouts.
 * Probe both candidate depths and pick the one that actually contains the
 * vendored tree; fall back to the unbundled layout so a missing tree surfaces
 * as the same require error it always was.
 */
const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const unbundled = path.resolve(moduleDir, '..', '..', 'vendor');
const bundled = path.resolve(moduleDir, '..', '..', '..', '..', 'vendor');
export const VENDOR_ROOT = existsSync(bundled) && !existsSync(unbundled) ? bundled : unbundled;
