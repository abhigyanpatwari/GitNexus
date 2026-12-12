import { posix } from 'node:path';
import { SWIFT_MANIFEST_RE } from './target-grouping.js';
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

/** The nearest manifest owns a SwiftPM target. An absent manifest leaves
 * package access between different modules undecided. */
export function swiftPackageDirectory(
  filePath: string,
  roots: ReadonlySet<string>,
): string | undefined {
  let directory = posix.dirname(filePath.replaceAll('\\', '/'));
  while (true) {
    if (roots.has(directory)) return directory;
    const parent = posix.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}
