import { posix } from 'node:path';
import { hasModifier } from '../../field-extractors/configs/helpers.js';
import { swiftMethodConfig } from '../../method-extractors/configs/swift.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';

export function swiftDeclaredAccess(node: SyntaxNode): string {
  return hasModifier(node, 'modifiers', 'package')
    ? 'package'
    : (swiftMethodConfig.extractVisibility?.(node) ?? 'internal');
}

/** The nearest manifest owns a SwiftPM target. An absent manifest leaves
 * package access between different modules undecided. */
export function swiftPackageDirectory(
  filePath: string,
  files: ReadonlyMap<string, string>,
): string | undefined {
  let directory = posix.dirname(filePath.replaceAll('\\', '/'));
  while (true) {
    if (files.has(posix.join(directory, 'Package.swift'))) return directory;
    const parent = posix.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}
