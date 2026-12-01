import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { readFileContents } from '../../src/core/ingestion/filesystem-walker.js';

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

describe('readFileContents decoding', () => {
  const cases: Array<{ name: string; bytes: Buffer; expected: string }> = [
    {
      name: 'keeps valid UTF-8 Japanese text unchanged',
      bytes: Buffer.from('void 日本語() {}', 'utf8'),
      expected: 'void 日本語() {}',
    },
    {
      name: 'decodes Shift-JIS bytes instead of producing mojibake',
      // "void " + Shift-JIS 日本語 (93 FA 96 7B 8C EA) + "() {}"
      bytes: Buffer.concat([
        Buffer.from('void '),
        Buffer.from([0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea]),
        Buffer.from('() {}'),
      ]),
      expected: 'void 日本語() {}',
    },
    {
      name: 'decodes Shift-JIS hiragana whose bytes partly form 2-byte UTF-8 sequences',
      // "// " + Shift-JIS てつづき (82 C4 82 C2 82 C3 82 AB) + "\n"
      bytes: Buffer.concat([
        Buffer.from('// '),
        Buffer.from([0x82, 0xc4, 0x82, 0xc2, 0x82, 0xc3, 0x82, 0xab]),
        Buffer.from('\n'),
      ]),
      expected: '// てつづき\n',
    },
    {
      name: 'decodes Shift-JIS のまま whose bytes form implausible 2-byte UTF-8',
      // "/* " + Shift-JIS のまま (82 CC 82 DC 82 DC) + " */"
      bytes: Buffer.concat([
        Buffer.from('/* '),
        Buffer.from([0x82, 0xcc, 0x82, 0xdc, 0x82, 0xdc]),
        Buffer.from(' */'),
      ]),
      expected: '/* のまま */',
    },
    {
      name: 'decodes Shift-JIS なにぬねの that mostly forms 2-byte UTF-8 sequences',
      // "// " + Shift-JIS なにぬねの (82 C8 82 C9 82 CA 82 CB 82 CC) + "\n"
      bytes: Buffer.concat([
        Buffer.from('// '),
        Buffer.from([0x82, 0xc8, 0x82, 0xc9, 0x82, 0xca, 0x82, 0xcb, 0x82, 0xcc]),
        Buffer.from('\n'),
      ]),
      expected: '// なにぬねの\n',
    },
    {
      name: 'decodes Shift-JIS half-width katakana',
      // "// " + Shift-JIS ﾃｽﾄ (C3 BD C4) + "\n"; C3 BD is also UTF-8 ý
      bytes: Buffer.concat([
        Buffer.from('// '),
        Buffer.from([0xc3, 0xbd, 0xc4]),
        Buffer.from('\n'),
      ]),
      expected: '// ﾃｽﾄ\n',
    },
    {
      name: 'keeps a leading UTF-8 BOM',
      bytes: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('int x;')]),
      expected: '\uFEFFint x;',
    },
    {
      name: 'falls back to lossy UTF-8 when bytes are neither UTF-8 nor Shift-JIS',
      bytes: Buffer.concat([Buffer.from('int x; // '), Buffer.from([0xff])]),
      expected: 'int x; // \uFFFD',
    },
    {
      name: 'keeps UTF-8 text in a mostly UTF-8 file with one stray byte',
      // 0x93 is a cp1252 quote; this whole byte stream also decodes as valid Shift-JIS
      bytes: Buffer.concat([Buffer.from('/* 日本語x'), Buffer.from([0x93]), Buffer.from('x */')]),
      expected: '/* 日本語x\uFFFDx */',
    },
    {
      name: 'does not count a literal U+FFFD as a decoding error',
      bytes: Buffer.concat([Buffer.from('/* あ\uFFFDx'), Buffer.from([0x93]), Buffer.from('x */')]),
      expected: '/* あ\uFFFDx\uFFFDx */',
    },
    {
      name: 'keeps lossy UTF-8 for Latin text with one stray byte',
      // "// größe " + stray 0x93 + "x"; the whole stream is also valid Shift-JIS
      bytes: Buffer.concat([Buffer.from('// größe '), Buffer.from([0x93]), Buffer.from('x')]),
      expected: '// größe \uFFFDx',
    },
    {
      name: 'keeps lossy UTF-8 for a 4-byte character with one stray byte',
      // "// 🌈 " (F0 9F 8C 88) + stray 0x93 + "x"; the whole stream is also valid Shift-JIS
      bytes: Buffer.concat([Buffer.from('// 🌈 '), Buffer.from([0x93]), Buffer.from('x')]),
      expected: '// 🌈 \uFFFDx',
    },
    {
      name: 'keeps plain ASCII unchanged',
      bytes: Buffer.from('int main() { return 0; }'),
      expected: 'int main() { return 0; }',
    },
  ];

  it.each(cases)('$name', async ({ bytes, expected }) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-decode-'));
    temporaryRoots.push(root);
    await fs.writeFile(path.join(root, 'a.cpp'), bytes);
    const contents = await readFileContents(root, ['a.cpp']);
    expect(contents.get('a.cpp')).toBe(expected);
  });
});
