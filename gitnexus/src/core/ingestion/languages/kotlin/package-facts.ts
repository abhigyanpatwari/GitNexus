import type { Range } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import type { JvmFunctionVisibility } from '../jvm/source-visibility.js';
import {
  createJvmPackageFactStore,
  type JvmPackageFact,
  type JvmPackageSyntaxNode,
} from '../jvm/package-facts.js';

const kotlinPackageFacts = createJvmPackageFactStore({
  packageNodeType: 'package_header',
  packageNameNodeTypes: ['identifier'],
});

export const clearKotlinPackageFacts = (): void => kotlinPackageFacts.clear();
export const captureKotlinPackageFact = (filePath: string, root: JvmPackageSyntaxNode): void =>
  kotlinPackageFacts.capture(filePath, root);
export const setKotlinPackageFact = (filePath: string, fact: JvmPackageFact): void =>
  kotlinPackageFacts.set(filePath, fact);
export const getKotlinPackageFact = (filePath: string): JvmPackageFact | undefined =>
  kotlinPackageFacts.get(filePath);

export const declarationPosition = (range: Range): string => `${range.startLine}:${range.startCol}`;

export function declarationVisibility(
  node: SyntaxNode,
): JvmFunctionVisibility | 'private' | 'protected' {
  const modifier = node.namedChildren
    .find((child) => child.type === 'modifiers')
    ?.namedChildren.find((child) => child.type === 'visibility_modifier')?.text;
  if (modifier === 'private' || modifier === 'protected') return modifier;
  return modifier === 'internal' ? 'internal' : 'public';
}
