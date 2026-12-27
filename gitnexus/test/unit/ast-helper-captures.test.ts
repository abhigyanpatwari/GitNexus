import { expect, it } from 'vitest';
import Parser from 'tree-sitter';
import JavaScript from 'tree-sitter-javascript';
import { nodeToCapture, syntheticCapture } from '../../src/core/ingestion/utils/ast-helpers.js';

it.each(['source', 'synthetic'])('reads each native endpoint once for a %s capture', (kind) => {
  const parser = new Parser();
  parser.setLanguage(JavaScript);
  const expression = "send('😀',\r\n\tvalue)";
  const tree = parser.parse('/*😀*/ ' + expression + ';');
  const call = tree.rootNode.descendantsOfType('call_expression')[0];
  const reads = { startPosition: 0, endPosition: 0 };
  const node = new Proxy(call, {
    get(target, key) {
      if (key === 'startPosition' || key === 'endPosition') reads[key]++;
      return Reflect.get(target, key, target);
    },
  });
  const result =
    kind === 'source'
      ? nodeToCapture('@reference.call.free', node)
      : syntheticCapture('@reference.call.free', node, 'marker');
  expect(result).toEqual({
    name: '@reference.call.free',
    text: kind === 'source' ? expression : 'marker',
    range: { startLine: 1, startCol: 7, endLine: 2, endCol: 7 },
  });
  expect(reads).toEqual({ startPosition: 1, endPosition: 1 });
});
