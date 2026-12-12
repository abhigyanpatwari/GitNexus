import { posix } from 'node:path';
import { SWIFT_MANIFEST_RE, swiftModuleKeysOf, swiftModuleSpecOf } from './target-grouping.js';
import { hasModifier } from '../../field-extractors/configs/helpers.js';
import { swiftMethodConfig } from '../../method-extractors/configs/swift.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';

export function swiftDeclaredAccess(node: SyntaxNode): string {
  return hasModifier(node, 'modifiers', 'package')
    ? 'package'
    : (swiftMethodConfig.extractVisibility?.(node) ?? 'internal');
}

export function swiftPackageRoots(paths: Iterable<string>): ReadonlySet<string> {
  const roots = new Set<string>();
  for (const path of paths) {
    const normalized = path.replaceAll('\\', '/');
    if (SWIFT_MANIFEST_RE.test(normalized)) roots.add(posix.dirname(normalized));
  }
  return roots;
}

/** A manifest alone does not put a file in its package. Module discovery
 * applies SwiftPM target roots, explicit sources and exclusions first. */
export function swiftPackageDirectory(
  filePath: string,
  roots: ReadonlySet<string>,
  config: unknown,
): string | undefined {
  if (!roots.size) return;
  const target = swiftModuleKeysOf(filePath, config)
    .map((key) => swiftModuleSpecOf(key, config)?.dir)
    .find((dir) => dir !== undefined);
  if (target === undefined) return;
  let directory = posix.dirname(filePath.replaceAll('\\', '/'));
  while (true) {
    if (roots.has(directory)) {
      // An outer target cannot confer access to a nested package.
      if (directory === '.' || target === directory || target.startsWith(directory + '/'))
        return directory;
      return;
    }
    const parent = posix.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}
