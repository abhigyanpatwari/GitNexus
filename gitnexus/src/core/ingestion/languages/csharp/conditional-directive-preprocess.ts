import { getTreeSitterBufferSize } from '../../constants.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { getCsharpParser } from './query.js';

const BRANCH = /^[ \t]*#[ \t]*(?:elif|else)\b/m;
const DIRECTIVE = /^[ \t]*#[ \t]*(if|elif|else|endif)\b.*$/gm;

const FILE_NAMESPACE = 'file_scoped_namespace_declaration';

/** Nodes whose children are whole items, so any number of them can follow each other. */
const ITEM_LISTS = new Set([
  'compilation_unit',
  FILE_NAMESPACE,
  'declaration_list',
  'accessor_list',
  'block',
  'switch_body',
  'switch_section',
]);

/**
 * Keep the code of every `#if` branch in the parse.
 *
 * The grammar reads the first branch and hides the others: everything from
 * `#elif` or `#else` to `#endif` is one `preproc_else` token. Symbols are build
 * inputs that are not known here, so each branch contributes its declarations.
 * Blanking the `#elif` and `#else` lines turns the branches into neighbours, and
 * spaces keep every offset.
 *
 * This is safe only where a branch holds whole items. Branches that split one
 * item, such as two headers for the same class body, would leave an unmatched
 * brace, so they keep the grammar's reading, the first branch. The parse tells
 * the two apart: around whole items, the group's directives are all children of
 * one item list.
 *
 * Pure and idempotent, as `LanguageProvider.preprocessSource` requires.
 *
 * ponytail: one parse for each level of groups nested in an `#else`, and none
 * for a file without one.
 */
export function preprocessCsharpConditionalDirectives(sourceText: string): string {
  let text = sourceText;
  while (BRANCH.test(text)) {
    const next = joinBranches(text);
    if (next === text) break;
    text = next;
  }
  return text;
}

function joinBranches(text: string): string {
  let root: SyntaxNode;
  try {
    root = parseSourceSafe(getCsharpParser(), text, undefined, {
      bufferSize: getTreeSitterBufferSize(text),
    }).rootNode;
  } catch {
    // The caller parses the same text next and reports why it cannot be read.
    return text;
  }
  let joined = '';
  let end = 0;
  for (const token of hiddenBranches(root)) {
    joined += text.slice(end, token.startIndex) + blankBranchLines(token.text);
    end = token.endIndex;
  }
  return joined + text.slice(end);
}

/** The `preproc_else` tokens that hold whole items, in source order. */
function hiddenBranches(root: SyntaxNode): SyntaxNode[] {
  const lists = new Map<number, SyntaxNode>();
  for (const { parent } of root.descendantsOfType('preproc_else')) {
    const list = parent?.type === FILE_NAMESPACE ? parent.parent : parent;
    if (list && ITEM_LISTS.has(list.type)) lists.set(list.id, list);
  }
  return [...lists.values()].flatMap(closedGroups).sort((a, b) => a.startIndex - b.startIndex);
}

/** The `preproc_else` token of every group that opens and closes in one list. */
function closedGroups(list: SyntaxNode): SyntaxNode[] {
  const tokens: SyntaxNode[] = [];
  let groups: (SyntaxNode | undefined)[] = [];
  for (const node of list.namedChildren.flatMap(listItems)) {
    // A group around the namespace header offers other headers, not items.
    if (node.type === FILE_NAMESPACE) groups = [];
    else if (node.type === 'preproc_if') groups.push(undefined);
    else if (node.type === 'preproc_else' && groups.length) groups[groups.length - 1] = node;
    else if (node.type === 'preproc_endif') {
      const token = groups.pop();
      if (token) tokens.push(token);
    }
  }
  return tokens;
}

/** A file-scoped namespace ends at its last declaration, so directives after that
 *  declaration are its siblings although their group began inside it. */
function listItems(child: SyntaxNode): SyntaxNode[] {
  return child.type === FILE_NAMESPACE ? [child, ...child.namedChildren] : [child];
}

/** Blank the lines that separate this group's branches. A nested group keeps its own. */
function blankBranchLines(branches: string): string {
  let nested = 0;
  return branches.replace(DIRECTIVE, (line: string, kind: string) => {
    if (kind === 'if') nested++;
    else if (kind === 'endif') nested--;
    else if (nested === 0) return ' '.repeat(line.length);
    return line;
  });
}
