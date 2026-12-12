import { describe, expect, it } from 'vitest';
import type { ParsedFile, ParsedImport, SymbolDefinition } from 'gitnexus-shared';
import { resolveRustImportTarget } from '../../../../src/core/ingestion/languages/rust/import-target.js';

import {
  RustInlineImports,
  type RustInlineLookup,
} from '../../../../src/core/ingestion/languages/rust/inline-imports.js';

function inlineImports(items: RustInlineLookup['items']): RustInlineImports {
  return new RustInlineImports({
    items,
    targets: (at, source) => [{ file: at.file, module: source.targetRaw }],
    visible: () => true,
    namespaces: () => ['value'],
    restrictionKey: (_file, visibility) => visibility,
  });
}

function file(
  name: string,
  imports: ParsedImport[] = [],
  defs: SymbolDefinition[] = [],
): ParsedFile {
  const filePath = `src/${name}.rs`;
  const moduleScope = `scope:${filePath}`;
  return {
    filePath,
    moduleScope,
    parsedImports: imports,
    localDefs: defs,
    scopes: [
      {
        id: moduleScope,
        kind: 'Module',
        parent: null,
        ownedDefs: [],
        bindings: new Map(defs.map((def) => [def.qualifiedName, [{ origin: 'local', def }]])),
      },
    ],
  } as unknown as ParsedFile;
}

const glob = (module: string): ParsedImport => ({
  kind: 'wildcard',
  targetRaw: `crate::${module}`,
  restrictedVisibility: 'crate',
  reexportsName: false,
});
const named = (module: string, name: string): ParsedImport => ({
  kind: 'named',
  targetRaw: `crate::${module}::${name}`,
  localName: name,
  importedName: name,
});

describe('Rust import resolver operation counts', () => {
  it('looks up each ordinary import without rereading every declaration in its module', () => {
    const count = 128;
    let reads = 0;
    const defs = Array.from(
      { length: count },
      (_, i) =>
        ({
          qualifiedName: `f${i}`,
          filePath: 'src/hot.rs',
          type: 'Function',
          get nodeId() {
            reads++;
            return `Function:src/hot.rs:f${i}`;
          },
        }) as SymbolDefinition,
    );
    const root = {
      ...file('lib'),
      captureSideChannel: {
        moduleDeclarations: ['hot', 'reader'].map((name) => ({ name, owner: '', inline: false })),
      },
    };
    const files = [root, file('reader'), file('hot', [], defs)];
    const paths = new Set(files.map((file) => file.filePath));
    const lookup = (i: number) => {
      const imp = named('hot', `f${i}`);
      return resolveRustImportTarget(imp.targetRaw, 'src/reader.rs', paths, undefined, {
        parsedFiles: files,
        parsedImport: imp,
      });
    };
    expect(lookup(0)).toEqual('src/hot.rs');
    expect(lookup(count)).toBeNull();
    reads = 0;
    for (let i = 0; i < count; i++) expect(lookup(i)).toEqual('src/hot.rs');
    expect(reads).toBeLessThanOrEqual(4 * count);
  });

  it('resolves a named import through a restricted-glob diamond without revisiting its leaves', () => {
    const depth = 11;
    const root = file('lib');
    const files = [
      root,
      file('reader'),
      file(
        'tip',
        [],
        [
          {
            type: 'Function',
            nodeId: 'tip:answer',
            filePath: 'src/tip.rs',
            qualifiedName: 'answer',
          } as SymbolDefinition,
        ],
      ),
    ];
    const terminalReads = new Map<string, number>();
    const terminal = (side: string): ParsedImport => ({
      ...glob('tip'),
      get targetRaw() {
        terminalReads.set(side, (terminalReads.get(side) ?? 0) + 1);
        return 'crate::tip';
      },
    });
    for (let i = 0; i < depth; i++) {
      for (const side of ['a', 'b'])
        files.push(
          file(
            `${side}${i}`,
            i + 1 === depth ? [terminal(side)] : [glob(`a${i + 1}`), glob(`b${i + 1}`)],
          ),
        );
    }
    files[0] = {
      ...root,
      captureSideChannel: {
        moduleDeclarations: files.slice(1).map((child) => ({
          name: child.filePath.slice(4, -3),
          owner: '',
          inline: false,
        })),
      },
    };
    const paths = new Set(files.map((file) => file.filePath));
    const imp = named('a0', 'answer');
    const target = resolveRustImportTarget(imp.targetRaw, 'src/reader.rs', paths, undefined, {
      parsedFiles: files,
      parsedImport: imp,
    });
    // Each terminal import is read to split its path and check its root.
    expect([...terminalReads.keys()].sort()).toEqual(['a', 'b']);
    for (const reads of terminalReads.values()) expect(reads).toBeLessThanOrEqual(2);
    expect(target).toEqual('src/a0.rs');
  });

  it('visits a long chain of inline modules once and reuses the result', () => {
    const depth = 4200;
    const def = { nodeId: 'Function:src/source.rs:answer', type: 'Function' } as SymbolDefinition;
    let visits = 0;
    const lookup = inlineImports(({ module }) => {
      visits++;
      const level = Number(module);
      if (level === depth)
        return { own: new Map([['answer', [def]]]), named: new Map(), globs: [] };
      return {
        own: new Map(),
        named: new Map(),
        globs: [{ kind: 'wildcard', targetRaw: String(level + 1) }],
      };
    });
    const start = { file: 'src/lib.rs', module: '0' };
    expect(lookup.named(start, 'answer')).toEqual([{ def }]);
    expect(lookup.named(start, 'answer')).toEqual([{ def }]);
    expect(visits).toBe(depth + 1);
  });

  it('resolves a wide inline diamond with one visit for every module', () => {
    const width = 4200;
    const def = { nodeId: 'Function:src/source.rs:answer', type: 'Function' } as SymbolDefinition;
    let visits = 0;
    const lookup = inlineImports(({ module }) => {
      visits++;
      if (module === 'source')
        return { own: new Map([['answer', [def]]]), named: new Map(), globs: [] };
      const targets =
        module === 'root' ? Array.from({ length: width }, (_, i) => `m${i}`) : ['source'];
      return {
        own: new Map(),
        named: new Map(),
        globs: targets.map((targetRaw) => ({ kind: 'wildcard', targetRaw })),
      };
    });
    expect(lookup.named({ file: 'src/lib.rs', module: 'root' }, 'answer')).toEqual([{ def }]);
    expect(visits).toBe(width + 2);
  });

  it('keeps each distinct admitted path to the same declaration', () => {
    const count = 300;
    const def = { nodeId: 'Function:src/source.rs:answer', type: 'Function' } as SymbolDefinition;
    const lookup = inlineImports(({ module }) => {
      if (module === 'source')
        return { own: new Map([['answer', [def]]]), named: new Map(), globs: [] };
      const globs: ParsedImport[] =
        module === 'root'
          ? Array.from({ length: count }, (_, i) => ({ kind: 'wildcard', targetRaw: `m${i}` }))
          : [{ kind: 'wildcard', targetRaw: 'source', restrictedVisibility: module }];
      return { own: new Map(), named: new Map(), globs };
    });
    const result = lookup.named({ file: 'src/lib.rs', module: 'root' }, 'answer');
    expect(result.map((item) => item.def.nodeId)).toEqual(Array(count).fill(def.nodeId));
    expect(
      new Set(result.flatMap((item) => item.restrictions?.map((rule) => rule.visibility) ?? []))
        .size,
    ).toBe(count);
  });

  it('keeps a wide glob as one statement targeting its named module', () => {
    const count = 128;
    const leaves = Array.from({ length: count }, (_, i) => `leaf${i}`);
    const statement = glob('barrel');
    const files = [
      file('lib'),
      file('barrel', leaves.map(glob)),
      file('reader', [statement]),
      ...leaves.map((leaf) => file(leaf)),
    ];
    const paths = new Set(files.map((file) => file.filePath));
    expect(
      resolveRustImportTarget(statement.targetRaw, 'src/reader.rs', paths, undefined, {
        parsedFiles: files,
        parsedImport: statement,
      }),
    ).toEqual('src/barrel.rs');
  });
});
