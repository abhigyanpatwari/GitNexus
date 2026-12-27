import type Parser from 'tree-sitter';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { getTreeSitterBufferSize } from '../../constants.js';
import { getCppParser } from './query.js';

function maskComments(line: string) {
  if (!line.includes('/*')) return line;
  const markers = /\/[/*]/g;
  let start = 0;
  let masked = '';
  for (let match = markers.exec(line); match; match = markers.exec(line)) {
    if (match[0] === '//')
      return masked + line.slice(start, match.index) + ' '.repeat(line.length - match.index);
    const end = line.indexOf('*/', markers.lastIndex);
    if (end < 0) break;
    markers.lastIndex = end + 2;
    masked += line.slice(start, match.index) + ' '.repeat(markers.lastIndex - match.index);
    start = markers.lastIndex;
  }
  return masked + line.slice(start);
}

export function macroPragmaArgument(text: string) {
  return /^(push|pop)_macro\s*\(\s*"([^"]+)"\s*\)/.exec(maskComments(text).trimStart());
}

// A block comment can end a preproc_arg early. The grammar can then
// consume the next class as part of a broken function definition.
export function recoverCppMacroPragmas(tree: Parser.Tree, source: string): Parser.Tree {
  if (!source.includes('_macro') || !source.includes('/*') || !tree.rootNode.hasError) return tree;
  const chunks: string[] = [];
  let start = 0;
  for (const directive of tree.rootNode.descendantsOfType('preproc_directive')) {
    if (!/^#\s*pragma$/.test(directive.text)) continue;
    const from = directive.endIndex;
    const newline = source.indexOf('\n', from);
    const end = newline < 0 ? source.length : newline;
    const line = source.slice(from, end);
    if (!line.includes('/*') || !macroPragmaArgument(line)) continue;
    const parsed = directive.parent?.childForFieldName('argument');
    if (parsed && macroPragmaArgument(parsed.text)) continue;
    chunks.push(source.slice(start, from), maskComments(line));
    start = end;
  }
  if (!start) return tree;
  chunks.push(source.slice(start));
  const input = chunks.join('');
  const recovered = parseSourceSafe(getCppParser(), input, undefined, {
    bufferSize: getTreeSitterBufferSize(input),
  });
  recovered.getText = (node) => source.slice(node.startIndex, node.endIndex);
  return recovered;
}
