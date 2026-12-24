/**
 * Literal `config/queue.php` facts (pure parse, no module-global cache).
 */
import { readSafeBounded } from '../../../group/extractors/fs-utils.js';
import { getPhpParser } from './query.js';
import { ParseTimeoutError, parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { logger } from '../../../logger.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { decodeSafePhpString, findTopLevelReturnArray } from './laravel-app-roots.js';

const MAX_CONFIG_BYTES = 512 * 1024;
export const QUEUE_CONFIG_REL = 'config/queue.php';

export interface LaravelQueueAppConfig {
  readonly defaultConnection: string | null;
  /** Connection name → literal `driver` value when provably static. */
  readonly driversByConnection: ReadonlyMap<string, string | null>;
}

function connectionBlockDriver(connectionValue: SyntaxNode | null): string | null {
  if (connectionValue?.type !== 'array_creation_expression') return null;
  let driver: string | null = null;
  for (const el of connectionValue.namedChildren) {
    if (el === null || el.type !== 'array_element_initializer') continue;
    const keyNode = el.childForFieldName('key') ?? el.firstNamedChild;
    if (decodeSafePhpString(keyNode) !== 'driver') continue;
    const valueNode =
      el.childForFieldName('value') ?? el.namedChildren.find((c) => c !== null && c !== keyNode);
    driver = decodeSafePhpString(valueNode ?? null);
  }
  return driver;
}

export function parseQueueConfigSource(
  source: string,
  filePath = QUEUE_CONFIG_REL,
): LaravelQueueAppConfig {
  const php = source.trimStart().startsWith('<?') ? source : `<?php\n${source}`;
  let tree;
  try {
    tree = parseSourceSafe(getPhpParser(), php, undefined, undefined, filePath);
  } catch (error) {
    if (!(error instanceof ParseTimeoutError)) throw error;
    logger.warn({ file: filePath }, 'PHP parse timed out; skipping Laravel queue config');
    return { defaultConnection: null, driversByConnection: new Map() };
  }
  const rootArray = findTopLevelReturnArray(tree.rootNode);
  const driversByConnection = new Map<string, string | null>();
  if (rootArray === null) {
    return { defaultConnection: null, driversByConnection };
  }
  let defaultConnection: string | null = null;
  for (const el of rootArray.namedChildren) {
    if (el === null || el.type !== 'array_element_initializer') continue;
    const keyNode = el.childForFieldName('key') ?? el.firstNamedChild;
    const keyLit = decodeSafePhpString(keyNode);
    if (keyLit === null) continue;
    const valueNode =
      el.childForFieldName('value') ?? el.namedChildren.find((c) => c !== null && c !== keyNode);
    if (keyLit === 'default') {
      defaultConnection = decodeSafePhpString(valueNode ?? null);
    } else if (keyLit === 'connections') {
      driversByConnection.clear();
      if (valueNode?.type === 'array_creation_expression') {
        for (const connEl of valueNode.namedChildren) {
          if (connEl === null || connEl.type !== 'array_element_initializer') continue;
          const connKeyNode = connEl.childForFieldName('key') ?? connEl.firstNamedChild;
          const connName = decodeSafePhpString(connKeyNode);
          if (connName === null) continue;
          const connValue =
            connEl.childForFieldName('value') ??
            connEl.namedChildren.find((c) => c !== null && c !== connKeyNode);
          driversByConnection.set(connName, connectionBlockDriver(connValue ?? null));
        }
      }
    }
  }
  return { defaultConnection, driversByConnection };
}

export async function readQueueConfigForApp(
  repoPath: string,
  appRoot: string,
): Promise<LaravelQueueAppConfig | null> {
  const rel = appRoot === '' ? QUEUE_CONFIG_REL : `${appRoot}/${QUEUE_CONFIG_REL}`;
  const source = await readSafeBounded(repoPath, rel, MAX_CONFIG_BYTES);
  if (source === null) return null;
  return parseQueueConfigSource(source, rel);
}

const PROVEN_ASYNC_DRIVERS = new Set(['database', 'beanstalkd', 'sqs', 'redis']);

export function connectionIsProvenAsync(
  connection: string,
  config: LaravelQueueAppConfig,
): boolean {
  const driver = config.driversByConnection.get(connection);
  if (driver === undefined || driver === null) return false;
  return PROVEN_ASYNC_DRIVERS.has(driver.toLowerCase());
}
