/**
 * Cost of reading URL bases as a file grows: one base serves every request of
 * its file, so its initializer is read once however many requests go through it.
 */
import { describe, expect, it, vi } from 'vitest';
import Parser from 'tree-sitter';
import TypeScript from 'tree-sitter-typescript';
import { createFetchWrapperContext } from '../../src/core/ingestion/languages/typescript/fetch-wrapper.js';
import * as urlBase from '../../src/core/ingestion/languages/typescript/fetch-url-base.js';
import { extractParsedFile } from '../../src/core/ingestion/scope-extractor-bridge.js';
import { typescriptProvider } from '../../src/core/ingestion/languages/typescript.js';

vi.mock(
  '../../src/core/ingestion/languages/typescript/fetch-url-base.js',
  async (importOriginal) => {
    const actual = await importOriginal<typeof urlBase>();
    return { ...actual, readUrlBasePath: vi.fn(actual.readUrlBasePath) };
  },
);

const parser = new Parser();
parser.setLanguage(TypeScript.typescript);

function contextOf(source: string) {
  const tree = parser.parse(source);
  const parsedFile = extractParsedFile(
    typescriptProvider,
    source,
    'client.ts',
    undefined,
    parser.parse(source),
  )!;
  return { tree, context: createFetchWrapperContext(tree, parsedFile, 0) };
}

describe('reading URL bases as a file grows', () => {
  it.each([{ requests: 10 }, { requests: 100 }, { requests: 1000 }])(
    'reads each base once across $requests requests',
    ({ requests }) => {
      const lines = [
        `const ROOT = process.env.API_URL || '/api';`,
        'export const API = `${ROOT}/v1`;',
        `const OTHER = '/other';`,
      ];
      for (let i = 0; i < requests; i++)
        lines.push(`const load${i} = () => fetch(\`\${${i % 2 ? 'API' : 'OTHER'}}/items/${i}\`);`);
      const { tree, context } = contextOf(lines.join('\n'));
      const read = vi.mocked(urlBase.readUrlBasePath);
      read.mockClear();

      const calls = context.calls();
      expect(calls).toHaveLength(requests);
      expect(calls.every((call) => call.urlBase?.kind === 'path')).toBe(true);
      // The direct fetch sites ask again, one request URL at a time.
      for (const template of tree.rootNode.descendantsOfType('template_string'))
        if (template.parent?.type === 'arguments') context.urlBase(template);
      expect(context.urlConstants()).toEqual([
        { filePath: 'client.ts', exportedNames: ['API'], path: '/api/v1' },
      ]);
      // `API` and `OTHER`: `ROOT` is read while reading `API`, not on its own.
      expect(read).toHaveBeenCalledTimes(2);
    },
  );

  it.each([{ exported: 10 }, { exported: 100 }, { exported: 1000 }])(
    'reads each of $exported exports once to list the bases',
    ({ exported }) => {
      const lines = [`export const API = '/api';`];
      for (let i = 0; i < exported; i++) lines.push(`export const value${i} = () => ${i};`);
      const { context } = contextOf(lines.join('\n'));
      const read = vi.mocked(urlBase.readUrlBasePath);
      read.mockClear();

      expect(context.urlConstants()).toHaveLength(1);
      expect(context.urlConstants()).toHaveLength(1);
      expect(read).toHaveBeenCalledTimes(exported + 1);
    },
  );

  it.each([{ forwards: 100 }, { forwards: 1000 }, { forwards: 4000 }])(
    'finds the `export` statement of each of $forwards forwards by bisection',
    ({ forwards }) => {
      const lines = Array.from(
        { length: forwards },
        (_, index) => `export { value${index} } from './module${index}';`,
      );
      const { tree, context: ctx } = contextOf(lines.join('\n'));
      // Count the positions read while the records are built: a scan of every
      // statement for every forward reads `forwards` of them each time.
      let prototype = Object.getPrototypeOf(tree.rootNode);
      while (!Object.getOwnPropertyDescriptor(prototype, 'startPosition'))
        prototype = Object.getPrototypeOf(prototype);
      const descriptor = Object.getOwnPropertyDescriptor(prototype, 'startPosition')!;
      let reads = 0;
      Object.defineProperty(prototype, 'startPosition', {
        ...descriptor,
        get(this: Parser.SyntaxNode) {
          reads++;
          return descriptor.get!.call(this);
        },
      });
      try {
        expect(ctx.reexports()).toHaveLength(forwards);
      } finally {
        Object.defineProperty(prototype, 'startPosition', descriptor);
      }
      expect(reads).toBeGreaterThan(0);
      expect(reads).toBeLessThanOrEqual(forwards * (Math.ceil(Math.log2(forwards)) + 2));
    },
  );
});

it('collects repeated aliases without copying the entire bucket for each declaration', () => {
  const source = [
    "const API = externalOrigin + '/api';",
    'function send() { return fetch(`${API}/users`); }',
    ...Array.from({ length: 200 }, (_, i) => `function unit${i}() { const signal = reading; }`),
  ].join('\n');
  const { context } = contextOf(source);
  let visited = 0;
  const iterator = Array.prototype[Symbol.iterator];
  Array.prototype[Symbol.iterator] = function () {
    if (this[0] === 'reading') visited += this.length;
    return iterator.call(this);
  };
  try {
    expect(context.calls()).toHaveLength(1);
  } finally {
    Array.prototype[Symbol.iterator] = iterator;
  }
  expect(visited).toBeLessThanOrEqual(200);
});
