import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatCompactQuery } from '../../src/cli/compact-query.js';
import { compactQueryIdentifiers } from '../../src/core/search/compact-query.js';

const root = path.resolve('example');
const fixture = {
  process_symbols: [
    { filePath: 'frame.ts', startLine: 1, name: 'FrameReader' },
    { filePath: 'frame.ts', startLine: 19, name: 'flushBuffer' },
    { name: 'missingPath' },
    { filePath: 'writer.ts', startLine: 0 },
  ],
  definitions: [
    { filePath: 'writer.ts', startLine: 9, name: 'Writer' },
    { filePath: 'reader.ts', name: 'read' },
    { filePath: 'other.ts', startLine: 12, name: 'other' },
    { filePath: 'types.ts' },
    { filePath: 'sixth.ts' },
  ],
};

describe('compact query pointers', () => {
  beforeEach(() => {
    vi.stubEnv('GITNEXUS_LANG', 'en');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('can rank a file found only in the lexical results first', () => {
    const result = {
      definitions: [
        { filePath: 'src/carrier.ts', name: 'buildAlert', startLine: 5 },
        { filePath: 'docs/guide.md', name: 'cold chain escalation', startLine: 7 },
      ],
      compactCandidates: {
        filePaths: ['src/carrier.ts', 'config/cold-chain-escalation.json'],
        symbols: [],
        exactSymbols: [],
      },
    };
    expect(formatCompactQuery(result, root, 1, root, 'cold chain escalation')).toBe(
      path.join('config', 'cold-chain-escalation.json'),
    );
  });

  it('counts a path shared by both lexical lists only once and retains merged-only paths', () => {
    const result = {
      compactCandidates: {
        filePaths: ['first.ts', 'shared.ts'],
        mergedFilePaths: ['first.ts', 'shared.ts', 'extra.ts'],
        symbols: [],
        exactSymbols: [],
      },
    };
    expect(formatCompactQuery(result, root, 3, root)).toBe('first.ts\nshared.ts\nextra.ts');
    result.compactCandidates.mergedFilePaths = ['shared.ts', 'extra.ts'];
    expect(formatCompactQuery(result, root, 1, root)).toBe('first.ts');
  });

  it.each([
    ['session.md', 'docs'],
    ['session.md', 'DOCS'],
    ['session.md', 'README.md'],
    ['testing/session.ts', 'tests'],
    ['testing/session.ts', 'Tests'],
    ['testing/session.ts', 'session.test.ts'],
    ['__tests__/session.ts', '__tests__/session.ts'],
    ['__mocks__/session.ts', '__mocks__\\session.ts'],
    ['MyAppUITests/session', 'MyAppUITests/session'],
    ['docs/session.ts', 'docs/session.ts'],
  ])('prefers source to %s unless the query requests %s', (filePath, intent) => {
    const result = {
      compactCandidates: { filePaths: [filePath, 'src/session.ts'], symbols: [], exactSymbols: [] },
    };
    expect(formatCompactQuery(result, root, 1, root, 'session')).toBe(
      path.normalize('src/session.ts'),
    );
    expect(formatCompactQuery(result, root, 1, root, 'session ' + intent)).toBe(
      path.normalize(filePath),
    );
  });

  it.each(['OrderTest.swift', 'OrderTests.cs', 'OrderTest.php', 'OrderSpec.php'])(
    'preserves the case of an explicit test filename such as %s',
    (filePath) => {
      const compactCandidates = {
        filePaths: [filePath],
        symbols: [],
        exactSymbols: [{ filePath: 'worker.ts', name: 'placeOrder', startLine: 0 }],
      };
      const first = (file: string) =>
        formatCompactQuery({ compactCandidates }, root, 1, root, 'placeOrder ' + file);
      expect(first(filePath)).toBe(filePath);
      expect(first(filePath.toLowerCase())).toBe('worker.ts:1 placeOrder');
    },
  );

  it('does not give unlocated rows another symbol vote or multiply repeated symbols', () => {
    const hit = { filePath: 'a.ts', name: 'needle' };
    const result = {
      compactCandidates: {
        filePaths: ['z.ts', 'a.ts'],
        symbols: Array(50).fill(hit),
        exactSymbols: [],
      },
    };
    expect(formatCompactQuery(result, root, 1, root, 'needle')).toBe('z.ts');
    result.compactCandidates.symbols = [
      { ...hit, filePath: 'z.ts', startLine: 0 },
      ...Array(50).fill({ ...hit, startLine: 0 }),
    ];
    expect(formatCompactQuery(result, root, 1, root, 'needle')).toBe('z.ts:1 needle');
  });

  it('merges graph and display coordinates to break a tie between same-name declarations', () => {
    const result = {
      process_symbols: [
        { filePath: 'queue.ts', name: 'flushBuffer', startLine: 4 },
        { filePath: 'queue.ts', name: 'flushBuffer', startLine: 1 },
      ],
      compactCandidates: {
        filePaths: ['queue.ts'],
        symbols: [{ filePath: 'queue.ts', name: 'flushBuffer', startLine: 0 }],
        exactSymbols: [],
      },
    };
    const pointer = () => formatCompactQuery(result, root, 1, root, 'flush buffer');
    expect(pointer()).toBe('queue.ts:1 flushBuffer');
    result.compactCandidates.symbols = [];
    expect(pointer()).toBe('queue.ts:4 flushBuffer');
  });

  it('prefers a valid exact declaration over a semantic chunk for the same node', () => {
    const hit = { id: 'fn', name: 'flushBuffer', filePath: 'queue.ts' };
    const result = {
      definitions: [{ ...hit, startLine: 41 }],
      compactCandidates: {
        filePaths: [],
        symbols: [{ ...hit, startLine: 40 }],
        exactSymbols: [{ ...hit, startLine: 0 }],
      },
    };
    const pointer = () => formatCompactQuery(result, root, 1, root, hit.name);
    expect(pointer()).toBe('queue.ts:1 flushBuffer');
    result.compactCandidates.exactSymbols[0].startLine = -1;
    expect(pointer()).toBe('queue.ts:41 flushBuffer');
  });

  it('ranks the exact whole identifier above a filename that covers the same terms', () => {
    const result = {
      compactCandidates: {
        filePaths: ['resolve_invoice.ts'],
        symbols: [],
        exactSymbols: [{ filePath: 'payments.ts', name: 'resolveInvoice', startLine: 2 }],
      },
    };
    for (const query of ['resolveInvoice', '`resolveInvoice`']) {
      expect(formatCompactQuery(result, root, 1, root, query)).toBe('payments.ts:3 resolveInvoice');
    }
  });

  it('keeps an explicit compound name in a longer query without overriding docs intent', () => {
    const result = {
      compactCandidates: {
        filePaths: ['query.ts', 'resolve_query.md'],
        symbols: [{ filePath: 'query.ts', name: 'query', startLine: 1 }],
        exactSymbols: [{ filePath: 'worker.ts', name: 'resolve_query', startLine: 3 }],
      },
    };
    const first = (text: string) => formatCompactQuery(result, root, 1, root, text);
    expect(first('query handler resolve_query')).toBe('worker.ts:4 resolve_query');
    expect(first('resolve_query docs')).toBe('resolve_query.md');
  });

  it.each([
    ['runTests', 'run_tests'],
    ['generate_docs', 'generate_docs'],
    ['generate.docs', 'generate_docs'],
    ['run-tests', 'run_tests'],
    ['loadReadme', 'load_readme'],
    ['operator()', 'operator'],
    ['operator[]', 'operator'],
    ['~Vector', 'vector'],
    ['%+%', ''],
  ])('recognizes the explicit spelling of %s inside prose', (name, stem) => {
    const compactCandidates = {
      filePaths: [`find_${stem}_implementation.cpp`],
      symbols: [],
      exactSymbols: [{ filePath: 'worker.cpp', name, startLine: 2 }],
    };
    const query = `find ${name} implementation`;
    expect(formatCompactQuery({ compactCandidates }, root, 1, root, query)).toBe(
      'worker.cpp:3 ' + name,
    );
  });

  it('ranks a retrieved declaration even when it exceeds the lookup phrase limit', () => {
    const name = 'operator unsigned long int() const';
    const filename = 'find_operator_unsigned_long_int_const_now.cpp';
    const result = {
      compactCandidates: {
        filePaths: [filename],
        symbols: [{ filePath: 'vector.cpp', name, startLine: 3 }],
        exactSymbols: [],
      },
    };
    const first = (text: string) => formatCompactQuery(result, root, 1, root, text);
    for (const text of [
      `find ${name} now`,
      `find ${name}, now`,
      `find\t${name}\nnow`,
      `find (${name}).`,
      `find "${name}" now`,
      `find ${name}ant then Vector::${name}?`,
    ]) {
      expect(first(text)).toBe('vector.cpp:4 ' + name);
    }
    expect(first(`find my${name} now`)).toBe(filename);
    expect(first(`find ${name}ant now`)).toBe(filename);
    expect(first(`find ${name}_suffix now`)).toBe(filename);
    expect(first(`find ${name} docs`)).toBe(filename);
    expect(first(`find ${name} tests`)).toBe(filename);
  });

  it('prefers a complete declaration over a compound name within it or a matching heading', () => {
    const query = 'operator CustomValue';
    const compactCandidates = {
      filePaths: ['operator_custom_value.md', 'operator_custom_value.cpp'],
      symbols: [],
      exactSymbols: [
        { filePath: 'operator_custom_value.md', name: query, startLine: 0 },
        { filePath: 'operator_custom_value.cpp', name: 'CustomValue', startLine: 1 },
        { filePath: 'vector.cpp', name: query, startLine: 3 },
      ],
    };
    for (const text of [query, 'find ' + query]) {
      expect(formatCompactQuery({ compactCandidates }, root, 1, root, text)).toBe(
        'vector.cpp:4 ' + query,
      );
    }
  });

  it('keeps the identifiers and bare fallbacks ahead of alternate spellings', () => {
    const names = compactQueryIdentifiers('(~Vec), operator==. parse_JSON(input)');
    expect(names.slice(0, 6)).toEqual([
      '~Vec',
      'Vec',
      'operator==',
      'operator',
      'parse_JSON',
      'input',
    ]);
    expect(compactQueryIdentifiers('left==right format=2').slice(0, 3)).toEqual([
      'left',
      'right',
      'format',
    ]);
  });

  it('keeps paired delimiters and punctuation attached to a symbol name', () => {
    const names = compactQueryIdentifiers('operator[] operator() operator!= operator->');
    expect(names.slice(0, 5)).toEqual([
      'operator[]',
      'operator',
      'operator()',
      'operator!=',
      'operator->',
    ]);
  });

  it('keeps both the literal token and the quoted name if punctuation is ambiguous', () => {
    expect(compactQueryIdentifiers('foo-bar,')).toEqual([
      'foo',
      'bar',
      'foo-bar,',
      'foo-bar',
      '`foo-bar`',
    ]);
    expect(compactQueryIdentifiers('%+%,')).toEqual(['%+%,', '%+%', '`%+%`']);
  });

  it.each(['operator +', 'operator new', 'operator new[]', 'operator const char*'])(
    'looks up and ranks the complete spelling of %s',
    (name) => {
      const query = '  ' + name + '  ';
      expect(compactQueryIdentifiers(query)).toContain(name);
      const compactCandidates = {
        filePaths: ['operator_new_const_char.cpp'],
        symbols: [],
        exactSymbols: [{ filePath: 'vector.cpp', name, startLine: 3 }],
      };
      expect(formatCompactQuery({ compactCandidates }, root, 1, root, query)).toBe(
        'vector.cpp:4 ' + name,
      );
    },
  );

  it.each([
    ['Vector operator +', 'operator +'],
    ['Vector operator new overload', 'operator new'],
    ['Vector operator double() const', 'operator double() const'],
    ['find print.foo', 'print.foo'],
    ['find 404 section', '404'],
    ['find operator new from one two three four five six seven eight', 'operator new'],
    ['find operator, now', 'operator,'],
    ['find foo-bar', '`foo-bar`'],
    ['where is %+%, please', '`%+%`'],
    ['find (foo-bar).', '`foo-bar`'],
    ['find operator +, now', 'operator +'],
    ['find %in%', '`%in%`'],
    ['where is %+% used in the API and where is it used in the CLI', '`%+%`'],
    [
      'where is the function that handles all requests for our new internal api Vector operator +',
      'operator +',
    ],
    ['find print.foo(x)', 'print.foo'],
    ['Vector::operator +', 'operator +'],
    ['find `odd name` now', '`odd name`'],
    ['find `foo-bar`', '`foo-bar`'],
    ['find `foo-bar`', 'foo-bar'],
    ['`%+%`', '`%+%`'],
    ['%+%', '`%+%`'],
  ])('keeps the name inside %s', (query, expected) => {
    expect(compactQueryIdentifiers(query)).toContain(expected);
  });

  it('retains every distinct identifier when the query exactly fills the budget', () => {
    const query = 'one two three four five six seven eight nine ten eleven twelve';
    const names = compactQueryIdentifiers(query);
    expect(names.slice(0, 12)).toEqual(query.split(' '));
    expect(names).toContain('two three');
    expect(names).toContain('ten eleven twelve');
  });

  it('keeps longer names at both ends of a query with more pairs than lookup slots', () => {
    const prose = Array.from({ length: 40 }, (_, i) => 'word' + i).join(' ');
    const names = compactQueryIdentifiers(
      'operator const char* ' + prose + ' operator double() const',
    );
    expect(names).toHaveLength(50);
    expect(names).toContain('operator const char*');
    expect(names).toContain('operator double() const');
    expect(names).toContain('word0 word1');
    expect(names).toContain('word38 word39');
  });

  it('keeps distinctive names and both ends of a long query within the lookup budget', () => {
    const names = compactQueryIdentifiers(
      'first where is the function that handles all our flushBuffer requests for an internal api with many other words last',
    );
    expect(names.filter((name) => !name.includes(' '))).toHaveLength(12);
    expect(names.length).toBeLessThanOrEqual(50);
    expect(names).toContain('flushBuffer');
    expect(names).toContain('first');
    expect(names).toContain('last');
  });

  it('bounds and deduplicates raw identifiers without splitting compound names', () => {
    const identifiers = compactQueryIdentifiers(
      `flushBuffer flushBuffer parse_JSON ${'x'.repeat(129)} ${Array.from({ length: 30 }, (_, i) => `name${i}`).join(' ')}`,
    );
    expect(identifiers.slice(0, 3)).toEqual(['flushBuffer', 'parse_JSON', 'name0']);
    expect(identifiers.filter((name) => !name.includes(' '))).toHaveLength(12);
    expect(identifiers).toHaveLength(50);
    expect(new Set(identifiers).size).toBe(identifiers.length);
    expect(identifiers.every((name) => name.length <= 128)).toBe(true);
  });

  it('keeps the first hit in backend order, without double-converting lines', () => {
    expect(formatCompactQuery(fixture, root, 5, root)).toMatchInlineSnapshot(`
      "frame.ts:1 FrameReader
      writer.ts
      reader.ts read
      other.ts:12 other
      types.ts"
    `);
    expect(formatCompactQuery(fixture, root, 2, root)).toBe('frame.ts:1 FrameReader\nwriter.ts');
    expect(formatCompactQuery(fixture, root, 20, root)).toContain('sixth.ts');
  });

  it('localizes partial and empty previews in Simplified Chinese', () => {
    vi.stubEnv('GITNEXUS_LANG', 'zh-CN');
    expect(formatCompactQuery({ partial: true, indexedBranch: 'release' }, root, 5, root)).toBe(
      '索引分支：release\n结果不完整\n未找到文件位置。',
    );
  });

  it('escapes pinned branch and unverified provenance, omitting verified receipts', () => {
    const graph_integrity = { status: 'unverified', note: 'Missing\nreceipt\u2028' };
    expect(
      formatCompactQuery({ ...fixture, indexedBranch: 'r\u2029', graph_integrity }, root, 1, root),
    ).toBe('Indexed branch: r\\u2029\n"Missing\\nreceipt\\u2028"\nframe.ts:1 FrameReader');
    expect(
      formatCompactQuery(
        { ...fixture, graph_integrity: { ...graph_integrity, status: 'verified' } },
        root,
        1,
        root,
      ),
    ).toBe('frame.ts:1 FrameReader');
  });

  it('collects no files at a zero cap even when called directly', () => {
    expect(formatCompactQuery(fixture, root, 0, root)).toBe('No file pointers found.');
  });

  it('distinguishes empty results from an unknown coordinate or missing name', () => {
    expect(formatCompactQuery({}, root, 5, root)).toBe('No file pointers found.');
    expect(formatCompactQuery({ definitions: [{ filePath: 'file.ts' }] }, root, 5, root)).toBe(
      'file.ts',
    );
  });

  it('renders usable paths inside and outside the selected repository', () => {
    const nested = path.join(root, 'nested');
    const outside = root + '-sibling';
    const file = path.join(root, 'frame.ts');
    expect(formatCompactQuery(fixture, root, 1, nested)).toBe(
      path.relative(nested, file) + ':1 FrameReader',
    );
    expect(formatCompactQuery(fixture, root, 1, outside)).toBe(file + ':1 FrameReader');
  });

  it('does not render graph paths outside the selected repository', () => {
    expect(
      formatCompactQuery(
        {
          compactCandidates: {
            filePaths: ['../sibling/worker.ts', '/sibling/worker.ts', 'src/worker.ts'],
            symbols: [],
            exactSymbols: [],
          },
        },
        root,
        1,
        root,
        'sibling worker',
      ),
    ).toBe(path.normalize('src/worker.ts'));
  });

  it('escapes terminal controls and line separators in paths and symbols', () => {
    const text = formatCompactQuery(
      { definitions: [{ filePath: 'a\nb.ts', name: 'x\r\x1b\u0085\u2028\u2029' }] },
      root,
      5,
      root,
    );
    expect(text).toBe('"a\\nb.ts" "x\\r\\u001b\\u0085\\u2028\\u2029"');
  });

  it('retains warning and freshness information even with no hits', () => {
    expect(
      formatCompactQuery(
        {
          partial: true,
          warning: 'Missing FTS',
          staleness: { status: 'behind', hint: 'Reindex' },
        },
        root,
        5,
        root,
      ),
    ).toBe('Partial results\nMissing FTS\nReindex\nNo file pointers found.');
  });
});
