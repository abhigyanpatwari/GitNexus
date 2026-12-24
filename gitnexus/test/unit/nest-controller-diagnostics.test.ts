import { describe, expect, it, vi } from 'vitest';
import Parser from 'tree-sitter';
import TypeScript from 'tree-sitter-typescript';
import JavaScript from 'tree-sitter-javascript';
import { logger } from '../../src/core/logger.js';
import { extractNestRoutes } from '../../src/core/ingestion/languages/typescript/nest.js';

vi.mock('../../src/core/ingestion/utils/env.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/core/ingestion/utils/env.js')>()),
  isDev: true,
}));
vi.mock('../../src/core/logger.js', () => ({ logger: { info: vi.fn() } }));

describe.each([
  ['TypeScript', TypeScript.typescript],
  ['JavaScript', JavaScript],
] as const)('%s controller diagnostics', (_, grammar) => {
  it.each([
    ['[]', [], 0],
    ['{ path: [] }', [], 0],
    ['/* disabled */ []', [], 0],
    ['[/* no mounts */]', [], 0],
    ['{ path: [/* no mounts */] }', [], 0],
    ['/* root */', [null], 0],
    ["[/* mount */ 'live']", ['live'], 0],
    ["['first', 'second']", ['first', 'second'], 0],
    ["{ path: ['first', 'second'] }", ['first', 'second'], 0],
    ["['first', DYNAMIC_PATH]", [], 1],
    ['/* computed */ DYNAMIC_PATH', [], 1],
  ] as const)('reads the mount in @Controller(%s)', (argument, prefixes, warnings) => {
    const parser = new Parser();
    parser.setLanguage(grammar);
    vi.mocked(logger.info).mockClear();
    const tree = parser.parse(`@Controller(${argument}) class C { @Get() get() {} }`);
    expect(extractNestRoutes(tree, 'src/controller.ts').map((route) => route.prefix)).toEqual(
      prefixes,
    );
    expect(logger.info).toHaveBeenCalledTimes(warnings);
  });
});
