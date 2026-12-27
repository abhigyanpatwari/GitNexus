import { treeParseContext } from '../../file-parse-context.js';
import { nodePackageIsEsm, type NodeWorkspacePackages } from '../typescript/workspace-packages.js';

// A lexical prefilter avoids tagging a file for ordinary digits inside modern
// numbers or identifiers. Comments and strings can match; AST capture still
// requires an actual legacy numeric property before publishing any evidence.
const possibleLegacyNumber = /(?<![\p{ID_Continue}\p{Join_Control}$.])0\d/u;

/** The nearest package can make an otherwise unmarked file strict. */
export function javascriptParseContext(
  filePath: string,
  source: string,
  config: unknown,
): string | undefined {
  if (!/\.jsx?$/.test(filePath) || !config) return;
  const numeric = possibleLegacyNumber.test(source);
  // A block function needs an enclosing brace. Actual scope and strictness
  // still come from the syntax tree, including for functions inside functions.
  const block = source.indexOf('{');
  const scoped = block >= 0 && source.includes('function', block);
  if (!numeric && !scoped) return;
  const { nodeWorkspacePackages } = config as {
    nodeWorkspacePackages: NodeWorkspacePackages | null;
  };
  if (nodePackageIsEsm(filePath, nodeWorkspacePackages)) return scoped ? 'module' : undefined;
  return numeric ? 'sloppy-script-candidate' : undefined;
}

export function javascriptFileAllowsLegacyNumericKeys(filePath: string, tree: object): boolean {
  return filePath.endsWith('.cjs') || treeParseContext(tree) === 'sloppy-script-candidate';
}
