import { afterEach, describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CSHARP_ROOT_NAMESPACE_RE,
  scanCSharpProject,
} from '../../src/core/ingestion/languages/csharp/project-scan.js';

// The scanner trims the capture, so the observable result is `exec(...)?.[1]?.trim()`. The expected
// values below are what the previous, backtracking-prone pattern produced for the same inputs.
const observed = (re: RegExp, text: string) => re.exec(text)?.[1]?.trim();

const cases: [string, string, string | undefined][] = [
  ['plain value', '<RootNamespace>Acme.App</RootNamespace>', 'Acme.App'],
  [
    'value in a project',
    '<Project><PropertyGroup><RootNamespace>A.B</RootNamespace></PropertyGroup></Project>',
    'A.B',
  ],
  ['surrounding spaces', '<RootNamespace>  Acme.App  </RootNamespace>', 'Acme.App'],
  ['surrounding newlines and tabs', '<RootNamespace>\n\t Acme\r\n</RootNamespace>', 'Acme'],
  ['inner whitespace kept', '<RootNamespace> A B </RootNamespace>', 'A B'],
  ['whitespace only', '<RootNamespace>   </RootNamespace>', ''],
  ['single character', '<RootNamespace>X</RootNamespace>', 'X'],
  [
    'first of two tags',
    '<RootNamespace>One</RootNamespace><RootNamespace>Two</RootNamespace>',
    'One',
  ],
  ['empty element', '<RootNamespace></RootNamespace>', undefined],
  ['self-closing', '<RootNamespace />', undefined],
  ['unterminated', '<RootNamespace>Acme.App', undefined],
  ['nested markup in value', '<RootNamespace>A<b/>C</RootNamespace>', undefined],
  ['wrong closing tag', '<RootNamespace>A</Other>', undefined],
  ['case differs', '<rootnamespace>A</rootnamespace>', undefined],
  ['no tag', '<Project />', undefined],
  [
    'second tag valid after an invalid one',
    '<RootNamespace></RootNamespace><RootNamespace>B</RootNamespace>',
    'B',
  ],
];

describe('CSHARP_ROOT_NAMESPACE_RE', () => {
  it.each(cases)('%s', (_name, text, expected) => {
    expect(observed(CSHARP_ROOT_NAMESPACE_RE, text)).toBe(expected);
  });

  it.each([
    ['whitespace run after the opening tag', '<RootNamespace>' + ' '.repeat(50_000)],
    ['whitespace run then a stray tag', '<RootNamespace>' + ' '.repeat(50_000) + '<'],
    ['near-match with a long value', '<RootNamespace>' + 'a'.repeat(50_000) + '</RootNamespac>'],
    ['many opening tags', '<RootNamespace> '.repeat(5_000)],
  ])('rejects %s in linear time', (_name, text) => {
    const started = performance.now();
    expect(CSHARP_ROOT_NAMESPACE_RE.exec(text)).toBeNull();
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('scanCSharpProject with a mixed-case source extension', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });
  const scan = async (files: Record<string, string>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-csharp-scan-'));
    dirs.push(dir);
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
    return scanCSharpProject(dir);
  };

  // A case-insensitive file system compiles `Util.CS`, so its namespaces are unseen: the scan
  // must not report its declared namespaces as complete.
  it.each(['Util.CS', 'Util.Cs', 'App.CSPROJ'])(
    'reports the scan incomplete for %s',
    async (name) => {
      const result = await scan({
        'Program.cs': 'namespace Seen { }',
        [name]: 'namespace Hidden { }',
      });
      expect(result.truncated).toBe(true);
      expect(result.sources).toBeUndefined();
    },
  );

  it('keeps a scan of lowercase extensions complete', async () => {
    const result = await scan({ 'Program.cs': 'namespace Seen { }', 'App.csproj': '<Project />' });
    expect(result.truncated).toBe(false);
    expect(result.omittedProjects).toEqual([]);
  });
});

describe('scanCSharpProject with an omitted project file', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });
  const scan = async (files: Record<string, string>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-csharp-scan-'));
    dirs.push(dir);
    for (const [name, text] of Object.entries(files)) {
      const full = path.join(dir, name);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, text);
    }
    return { dir, result: await scanCSharpProject(dir) };
  };
  const oversized = (body: string) =>
    `<Project Sdk="Microsoft.NET.Sdk">\n<!--${'x'.repeat(4 * 1024 * 1024 + 64)}-->\n${body}\n</Project>\n`;

  it('reports an oversized project file without marking the namespace scan truncated', async () => {
    const { result } = await scan({
      'P1/P1.csproj': oversized('<PropertyGroup><TargetFramework>net11.0</TargetFramework></PropertyGroup>'),
      'P1/Program.cs': 'namespace Seen { }',
    });
    expect(result.configs).toEqual([]);
    expect(result.omittedProjects).toEqual(['P1/P1.csproj']);
    expect(result.projectScanTruncated).toBe(true);
    expect(result.truncated).toBe(false);
    expect(result.declaredNamespaces.has('Seen')).toBe(true);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'reports an unreadable project file without marking the namespace scan truncated',
    async () => {
      const { dir, result: ignored } = await scan({
        'App/App.csproj': '<Project Sdk="Microsoft.NET.Sdk" />',
        'App/Program.cs': 'namespace Seen { }',
      });
      void ignored;
      fs.chmodSync(path.join(dir, 'App/App.csproj'), 0);
      try {
        const result = await scanCSharpProject(dir);
        expect(result.configs).toEqual([]);
        expect(result.omittedProjects).toEqual(['App/App.csproj']);
        expect(result.projectScanTruncated).toBe(true);
        expect(result.truncated).toBe(false);
      } finally {
        fs.chmodSync(path.join(dir, 'App/App.csproj'), 0o644);
      }
    },
  );
});
