import { assert, describe, expect, it } from 'vitest';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';
import {
  javascriptProvider,
  typescriptProvider,
} from '../../../../src/core/ingestion/languages/typescript.js';

describe.each([
  { provider: typescriptProvider, extension: 'ts' },
  { provider: javascriptProvider, extension: 'js' },
])('bind overrides in .$extension', ({ provider, extension }) => {
  it.each([
    ["Object.defineProperty(replaced, 'bind', { value: override })", true],
    ["Object.defineProperty(/* target */ replaced, 'bind', { value: override })", true],
    ["Object.defineProperty((replaced), 'bind', { value: override })", true],
    ['Object.defineProperties(replaced, { bind: { value: override } })', true],
    ["Reflect.set(replaced, 'bind', override)", true],
    ['Object.assign(replaced, { bind: override })', true],
    ['Object.assign(Function.prototype, { bind: override })', false],
    ['Function.prototype.bind = override', false, true],
  ] as const)(
    'preserves only justified callable sources after %s',
    (mutation, keepsStable, directWrite: boolean = false) => {
      const text = `function replaced() {}
function stable() {}
const registry = { run: stable };
export function check(override) {
  ${mutation};
  const affected = replaced.bind(undefined);
  const independent = stable.bind(undefined);
  const plain = registry.run;
  affected();
  independent();
  plain();
}`;
      const parsed = extractParsedFile(provider, text, `probe.${extension}`);
      assert.isDefined(parsed);
      const copies = (parsed.callableFlowSites ?? [])
        .flatMap((site) => {
          if (site.kind !== 'copy') return [];
          const { destination, source } = site;
          return [
            {
              into: destination.name,
              from: source.name,
              line: source.atRange.startLine,
              column: source.atRange.startCol,
            },
          ];
        })
        .sort((a, b) => a.line - b.line);
      expect(copies).toEqual([
        { into: 'plain', from: 'stable', line: 3, column: 24 },
        ...(directWrite ? [{ into: 'bind', from: 'override', line: 5, column: 28 }] : []),
        ...(keepsStable ? [{ into: 'independent', from: 'stable', line: 7, column: 22 }] : []),
      ]);
    },
  );
});
