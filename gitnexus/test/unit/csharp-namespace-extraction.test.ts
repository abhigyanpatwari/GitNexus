import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { extractCsharpStructureViaScanner } from '../../src/core/ingestion/languages/csharp/namespace-siblings.js';

// Scanner fallback used on the worker path, where native tree-sitter Trees
// can't cross MessageChannels so `treeCache` is empty. It must reproduce
// the AST walk's `namespaces` / `usingStaticPaths` for the common
// line-anchored declaration forms (see namespace-siblings.ts).
describe('extractCsharpStructureViaScanner', () => {
  it('extracts a file-scoped namespace declaration', () => {
    const src = `namespace App.Models;\n\npublic class User {}`;
    expect(extractCsharpStructureViaScanner(src).namespaces).toEqual(['App.Models']);
  });

  it('extracts a block namespace declaration', () => {
    const src = `namespace App.Services\n{\n  public class Svc {}\n}`;
    expect(extractCsharpStructureViaScanner(src).namespaces).toEqual(['App.Services']);
  });

  it('extracts multiple namespaces in source order', () => {
    const src = `namespace A.One\n{\n}\nnamespace A.Two\n{\n}`;
    expect(extractCsharpStructureViaScanner(src).namespaces).toEqual(['A.One', 'A.Two']);
  });

  it('returns empty namespaces for a global (no-namespace) file', () => {
    const src = `public class Global {}\n`;
    expect(extractCsharpStructureViaScanner(src).namespaces).toEqual([]);
  });

  it('captures a plain `using static` path', () => {
    const src = `using static System.Math;\nnamespace App;`;
    const out = extractCsharpStructureViaScanner(src);
    expect(out.usingStaticPaths).toEqual(['System.Math']);
    expect(out.namespaces).toEqual(['App']);
  });

  it('captures a `global using static` path', () => {
    const src = `global using static App.Utils.Logger;\n`;
    expect(extractCsharpStructureViaScanner(src).usingStaticPaths).toEqual(['App.Utils.Logger']);
  });

  it('captures the RHS path of an aliased `using static`', () => {
    const src = `using static M = App.Utils.MathUtils;\n`;
    expect(extractCsharpStructureViaScanner(src).usingStaticPaths).toEqual(['App.Utils.MathUtils']);
  });

  it('does not treat a plain `using` directive as using-static', () => {
    const src = `using System.Collections.Generic;\nusing App.Models;\n`;
    expect(extractCsharpStructureViaScanner(src).usingStaticPaths).toEqual([]);
  });

  it('does not treat a `using var`/`using (...)` statement as using-static', () => {
    const src = `using var stream = File.Open(p);\nusing (var x = Get()) { }\n`;
    expect(extractCsharpStructureViaScanner(src).usingStaticPaths).toEqual([]);
  });

  it('ignores a `// namespace X` line comment', () => {
    const src = `// namespace Fake.Comment;\nnamespace App.Real;`;
    expect(extractCsharpStructureViaScanner(src).namespaces).toEqual(['App.Real']);
  });

  it('handles indentation before declarations', () => {
    const src = `\t\tnamespace App.Indented;\n`;
    expect(extractCsharpStructureViaScanner(src).namespaces).toEqual(['App.Indented']);
  });

  it('handles an empty file', () => {
    const out = extractCsharpStructureViaScanner('');
    expect(out.namespaces).toEqual([]);
    expect(out.usingStaticPaths).toEqual([]);
  });

  // Cross-line comment/string state: a keyword at the start of a line inside
  // a block comment or multi-line string must NOT be read as a declaration
  // (the worker path would otherwise mis-bucket the file vs the AST).
  it('skips a `namespace` line inside a block comment', () => {
    const src = `/*\nnamespace Fake.InComment;\n*/\nnamespace App.Real;`;
    expect(extractCsharpStructureViaScanner(src).namespaces).toEqual(['App.Real']);
  });

  it('skips a `using static` line inside a block comment', () => {
    const src = `/*\nusing static Fake.Helpers;\n*/\nusing static App.Real.Helpers;`;
    expect(extractCsharpStructureViaScanner(src).usingStaticPaths).toEqual(['App.Real.Helpers']);
  });

  it('skips a `namespace` line inside a raw string literal', () => {
    const src = `var sql = """\nnamespace Fake.InRaw;\n""";\nnamespace App.Real;`;
    expect(extractCsharpStructureViaScanner(src).namespaces).toEqual(['App.Real']);
  });

  it('skips a `namespace` line inside a verbatim string literal', () => {
    const src = `var s = @"\nnamespace Fake.InVerbatim;\n";\nnamespace App.Real;`;
    expect(extractCsharpStructureViaScanner(src).namespaces).toEqual(['App.Real']);
  });

  it('still reads a real declaration after a closed same-line block comment', () => {
    const src = `/* header */ class C {}\nnamespace App.Real;`;
    expect(extractCsharpStructureViaScanner(src).namespaces).toEqual(['App.Real']);
  });

  // --- Unicode / @-verbatim identifiers (Codex F3): these must be CAPTURED, not
  // truncated/dropped, so the #1881 gate doesn't over-block legitimate imports.
  it('captures a Unicode namespace identifier', () => {
    const out = extractCsharpStructureViaScanner('namespace Café.Modèles;');
    expect(out.namespaces).toEqual(['Café.Modèles']);
    expect(out.incomplete).toBeFalsy();
  });

  it('captures a non-Latin (Greek) namespace identifier', () => {
    expect(extractCsharpStructureViaScanner('namespace Ωμέγα.Models;').namespaces).toEqual([
      'Ωμέγα.Models',
    ]);
  });

  it('strips a leading @ from a verbatim namespace identifier to match the AST', () => {
    expect(extractCsharpStructureViaScanner('namespace @namespace.Models;').namespaces).toEqual([
      'namespace.Models',
    ]);
  });

  it('strips a mid-path @ from a verbatim namespace segment', () => {
    expect(extractCsharpStructureViaScanner('namespace App.@class.Models;').namespaces).toEqual([
      'App.class.Models',
    ]);
  });

  // --- Forms the line scanner cannot capture must flag `incomplete` so the
  // caller fails the #1881 gate OPEN (Codex F3) instead of dropping the namespace.
  it('flags `incomplete` for a namespace declaration split across lines', () => {
    const out = extractCsharpStructureViaScanner('namespace\n  App.Models;');
    expect(out.namespaces).toEqual([]);
    expect(out.incomplete).toBe(true);
  });

  it('flags `incomplete` for a namespace keyword not at line start', () => {
    const out = extractCsharpStructureViaScanner('class C {} namespace App.Models;');
    expect(out.incomplete).toBe(true);
  });

  it('flags `incomplete` for an attributed same-line namespace', () => {
    const out = extractCsharpStructureViaScanner('[Obsolete] namespace App.Legacy;');
    expect(out.incomplete).toBe(true);
  });

  // --- Guards: ordinary / handled forms must NEVER set `incomplete`, or one
  // exotic line would wrongly disable the gate repo-wide.
  it('does NOT flag `incomplete` for ordinary handled forms', () => {
    for (const src of [
      'namespace App.Models;',
      'namespace App.Services\n{\n}',
      'namespace A.One {}\nnamespace A.Two {}',
      'using static System.Math;\nnamespace App;',
      'global using static App.Utils.Logger;',
      'using static M = App.Utils.MathUtils;',
      'using System.Collections.Generic;\nusing App.Models;',
      '\t\tnamespace App.Indented;',
      'public class Global {}',
      '',
    ]) {
      expect(extractCsharpStructureViaScanner(src).incomplete).toBeFalsy();
    }
  });

  it('does NOT flag `incomplete` for a `// namespace` line comment or a namespace mentioned after `//`', () => {
    expect(
      extractCsharpStructureViaScanner('// namespace Fake.Comment;\nnamespace App.Real;')
        .incomplete,
    ).toBeFalsy();
    expect(
      extractCsharpStructureViaScanner('public class C {} // namespace Foo').incomplete,
    ).toBeFalsy();
  });

  it('does NOT flag `incomplete` for an identifier that merely starts with "namespace"', () => {
    // `namespaceManager` is an ordinary identifier, not the keyword.
    expect(
      extractCsharpStructureViaScanner('var namespaceManager = Get();').incomplete,
    ).toBeFalsy();
  });
});

it('keeps namespace and static imports after quoted expressions in interpolated strings', () => {
  const source = readFileSync(
    new URL('../fixtures/csharp-extension-invocation/review-scanner/Program.cs', import.meta.url),
    'utf8',
  );
  expect(extractCsharpStructureViaScanner(source)).toEqual({
    namespaces: ['Before', 'Extensions', 'After'],
    usingStaticPaths: ['Extensions.Tools'],
  });
});

// `global using` feeds the workspace evidence the name-fallback visibility
// veto reads: a namespace imported globally is visible in every file.
describe('extractCsharpStructureViaScanner: global using', () => {
  it('captures `global using` namespaces (incl. global::) but not aliases', () => {
    const src = [
      'global using Vendor.Proto;',
      'global using global::Other.Lib;',
      'global using Alias = Third.Party;',
      'using Local.Only;',
    ].join('\n');
    const structure = extractCsharpStructureViaScanner(src);
    // `global using Alias = Third.Party;` names only `Alias`, not `Third.Party`.
    expect(structure.globalUsingNamespaces).toEqual(['Vendor.Proto', 'Other.Lib']);
    expect(structure.incomplete).toBeFalsy();
  });

  it('records `global using static` as a global static path, not a namespace', () => {
    const structure = extractCsharpStructureViaScanner(
      'global using static System.Math;\nusing static Local.Only;',
    );
    expect(structure.usingStaticPaths).toEqual(['System.Math', 'Local.Only']);
    expect(structure.globalUsingStaticPaths).toEqual(['System.Math']);
    expect(structure.globalUsingNamespaces).toBeUndefined();
  });

  it('ignores `global using` inside a block comment', () => {
    const src = '/*\nglobal using Hidden.Ns;\n*/\npublic class A {}';
    expect(extractCsharpStructureViaScanner(src).globalUsingNamespaces).toBeUndefined();
  });

  it('flags a `global using` it cannot parse as incomplete', () => {
    expect(extractCsharpStructureViaScanner('global using\n  Split.Ns;').incomplete).toBe(true);
  });
});

it('retains global imports across a verbatim interpolation with a quoted expression', () => {
  const source = readFileSync(
    new URL(
      '../fixtures/csharp-extension-invocation/review-global-scanner/Program.cs',
      import.meta.url,
    ),
    'utf8',
  );
  expect(extractCsharpStructureViaScanner(source)).toEqual({
    namespaces: ['Models', 'Imports', 'Quoted', 'Hidden', 'After'],
    usingStaticPaths: ['Imports.Real'],
    globalUsingNamespaces: ['Models'],
    globalUsingStaticPaths: ['Imports.Real'],
  });
});

it('keeps namespace and static imports after raw interpolated strings with quoted holes', () => {
  const source = readFileSync(
    new URL(
      '../fixtures/csharp-extension-invocation/review-raw-scanner/Program.cs',
      import.meta.url,
    ),
    'utf8',
  );
  expect(extractCsharpStructureViaScanner(source)).toEqual({
    namespaces: ['Before', 'Extensions', 'After'],
    usingStaticPaths: ['Extensions.Tools'],
  });
});

// Expected values were produced by the regular-expression scanner this replaced and
// then compared on 200,000 random token sequences: the namespace after each input is
// found only when the scanner has left every literal, comment and hole it opened.
describe('extractCsharpStructureViaScanner literal boundaries', () => {
  const unterminated = [] as string[];
  const reached = ['Tail'];
  it.each([
    ['three-quote raw', 'var a = """\nnamespace Inside;\n""";', reached],
    [
      'four-quote raw holds three quotes',
      'var a = """"\nnamespace Inside;\n""" still inside\n"""";',
      reached,
    ],
    ['five-quote raw holds four quotes', 'var a = """""\n"""" namespace Inside;\n""""";', reached],
    ['interpolated raw', 'var a = $"""\n{x} namespace Inside;\n""";', reached],
    [
      'double-dollar raw keeps single braces',
      'var a = $$"""\n{x} namespace Inside;\n{{y}}\n""";',
      reached,
    ],
    ['double-dollar hole with quotes', 'var a = $$"""{{F("""/*""")}}""";', reached],
    ['single-dollar raw hole with comment opener', 'var a = $"""{F("/*")}""";', reached],
    ['unterminated raw', 'var a = """\nnamespace Inside;', unterminated],
    ['unterminated interpolated raw', 'var a = $$"""\n{{x\nnamespace Inside;', unterminated],
    ['regular interpolated hole', 'var a = $"{F("/*")}";', reached],
    ['verbatim interpolated hole', 'var a = $@"{F("/*")}\nnamespace Inside;\n";', reached],
    ['verbatim then interpolated', 'var a = @$"{F("/*")} {{\nnamespace Inside;\n}}";', reached],
    ['dollar run without quote', 'var a = $$$$$$$$$$ + 1;', reached],
    ['dollar run before verbatim', 'var a = $$@"\nnamespace Inside;\n";', reached],
    ['empty interpolated string', 'var a = $"" + $$"" + "";', reached],
    ['char quote', "var a = '\"' + '\\'';", reached],
    ['line and block comments', 'var a = 1; // " /*\n/* namespace Inside; */', reached],
    ['lone at and slash', 'var a = x @ y / z / * w;', reached],
  ])('%s', (_name, source, namespaces) => {
    expect(extractCsharpStructureViaScanner(source + '\nnamespace Tail;\n').namespaces).toEqual(
      namespaces,
    );
  });

  it('reads a long run of dollar signs in linear time', () => {
    const source = '$'.repeat(200_000) + '\nnamespace Tail;\n';
    const started = performance.now();
    expect(extractCsharpStructureViaScanner(source).namespaces).toEqual(['Tail']);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
