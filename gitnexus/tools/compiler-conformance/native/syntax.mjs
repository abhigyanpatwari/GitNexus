import { getTreeSitterBufferSize } from '../../../dist/core/ingestion/constants.js';
import { getProviderForFile } from '../../../dist/core/ingestion/languages/index.js';
import { parseSourceSafe } from '../../../dist/core/tree-sitter/safe-parse.js';
import { compareCodeUnits } from '../compare.mjs';

/** The parser's concrete named labels measure syntax discovery only. */
export function syntaxInventory(parser) {
  const labels = parser
    .getLanguage()
    .nodeTypeInfo.filter((node) => node.named && !node.subtypes)
    .map((node) => node.type);
  if (!labels.length) throw new Error('Missing named grammar labels');
  const unseen = [...new Set(labels)].sort(compareCodeUnits);
  return { total: unseen.length, observed: 0, examples: {}, unseen };
}

/** Keep a single original UTF-16 [start, end) span per kind, never a tree.
 * descendantsOfType also returns unnamed tokens, e.g. the keyword in class C {}. */
export function recordSyntax(inventory, root, origin, prefix = 0) {
  const { examples, unseen } = inventory;
  if (!unseen.length) return;
  const before = inventory.observed;
  for (const node of root.descendantsOfType(unseen)) {
    if (!node.isNamed || node.startIndex < prefix || Object.hasOwn(examples, node.type)) continue;
    examples[node.type] = {
      ...origin,
      start: node.startIndex - prefix,
      end: node.endIndex - prefix,
    };
    inventory.observed++;
  }
  if (before !== inventory.observed)
    inventory.unseen = unseen.filter((name) => !Object.hasOwn(examples, name));
}

/** Report recovery in original source coordinates even with an injected strict directive. */
export function observeProgram(
  parser,
  text,
  file,
  prefixLines = 0,
  onProgram = null,
  provider = getProviderForFile(file),
) {
  const options = { bufferSize: getTreeSitterBufferSize(text) };
  const tree = parseSourceSafe(parser, text, undefined, options, file);
  const root = tree.rootNode;
  const issues = [];
  if (root.hasError) {
    const pending = [root];
    while (pending.length) {
      const node = pending.pop();
      if (node.isMissing || node.isError) {
        const { startPosition: start, endPosition: end } = node;
        issues.push({
          type: node.type,
          missing: node.isMissing,
          line: start.row + 1 - prefixLines,
          column: start.column,
          endLine: end.row + 1 - prefixLines,
          endColumn: end.column,
        });
      } else if (node.hasError) {
        const children = node.children;
        for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]);
      }
    }
  }
  if (!provider) throw new Error('Missing provider for ' + file);
  const inspected = provider.recoverParseTree?.(tree, text) ?? tree;
  const reparsed = inspected !== tree;
  const providerRecovery = inspected.rootNode.hasError || inspected.rootNode.type !== 'program';
  if (!providerRecovery) onProgram?.(inspected.rootNode, reparsed);
  return {
    root: root.type,
    recovery: root.hasError,
    issues,
    reparsed,
    providerRecovery,
  };
}
