import { fileURLToPath } from 'node:url';
import path from 'node:path';

/** Source and compiled vendor-root modules sit two directories below the package root.
 * In the bundled worker, import.meta.url points to dist/core/ingestion/workers/parse-worker.bundled.js.
 */
const moduleFile = fileURLToPath(import.meta.url);
const relativeRoot =
  path.basename(moduleFile) === 'parse-worker.bundled.js' ? '../../../..' : '../..';

export const VENDOR_ROOT = path.resolve(path.dirname(moduleFile), relativeRoot, 'vendor');
