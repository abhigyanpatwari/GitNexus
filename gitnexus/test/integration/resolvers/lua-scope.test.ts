/**
 * Lua scope-resolution integration tests.
 *
 * Validates the cross-file member-call contract: `local X = require("mod")`
 * binds X as a namespace receiver so `X.foo()` resolves to `foo` in the
 * target file via collectNamespaceTargets (Case 1 of receiver-bound-calls).
 *
 * Mirrors `ruby-scope.test.ts` (require_relative) and the cross-file-binding
 * standard: a 2-file fixture indexed via runPipelineFromRepo with CALLS /
 * IMPORTS edge assertions at the graph level, not just registration/ABI.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'path';
import fs from 'node:fs';
import os from 'node:os';
import {
  getRelationships,
  getNodesByLabel,
  getNodesByLabelFull,
  runPipelineFromRepo,
  type PipelineResult,
} from './helpers.js';
import {
  SupportedLanguages,
  type BindingRef,
  type ScopeId,
  type SymbolDefinition,
} from 'gitnexus-shared';
import {
  emitLuaHeritageEdges,
  emitLuaScopeCaptures,
} from '../../../src/core/ingestion/languages/lua/index.js';
import { collectLuaCaptureSideChannel } from '../../../src/core/ingestion/languages/lua/capture-side-channel.js';
import { luaScopeResolver } from '../../../src/core/ingestion/languages/lua/scope-resolver.js';
import { interpretLuaImport } from '../../../src/core/ingestion/languages/lua/interpret.js';
import {
  AMBIGUOUS_POSITION,
  positionKey,
  qualifiedKey,
} from '../../../src/core/ingestion/scope-resolution/graph-bridge/node-lookup.js';
import { createKnowledgeGraph } from '../../../src/core/graph/graph.js';

function writeFixtureRepo(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

describe('Lua scope resolver binding merge', () => {
  it('retains imported bindings when layering them onto existing bindings', () => {
    const local = {
      def: { nodeId: 'local', filePath: 'main.lua', type: 'Variable', qualifiedName: 'local' },
      origin: 'local',
    } satisfies BindingRef;
    const imported = {
      def: { nodeId: 'imported', filePath: 'lib.lua', type: 'Variable', qualifiedName: 'imported' },
      origin: 'import',
    } satisfies BindingRef;

    expect(luaScopeResolver.mergeBindings([local], [imported], 'scope:main' as ScopeId)).toEqual([
      local,
      imported,
    ]);
    expect(luaScopeResolver.language).toBe(SupportedLanguages.Lua);
  });
});

describe('Lua scope resolver import extensions', () => {
  it('prefers the Lua module when another language has the same module stem', () => {
    const files = new Set(['main.lua', 'foo.ts', 'foo.lua']);
    expect(luaScopeResolver.resolveImportTarget('foo', 'main.lua', files)).toBe('foo.lua');
  });

  it('does not bind an extensionless collision ahead of the Lua module', () => {
    const files = new Set(['main.lua', 'foo', 'foo.lua']);
    expect(luaScopeResolver.resolveImportTarget('foo', 'main.lua', files)).toBe('foo.lua');
  });

  it('unwraps quoted, escaped, and long-bracket require sources', () => {
    const sources = [
      '"lib.util"',
      "'lib.util'",
      '[[lib.util]]',
      '[=[lib.util]=]',
      '[[\nlib.util]]',
      '[[\r\nlib.util]]',
      '[=[\nlib.util]=]',
      '"lib\\u{2e}util"',
      '"lib\\x2eutil"',
      '"lib\\046util"',
      '"lib.\\z\n  util"',
    ];
    for (const source of sources) {
      expect(
        interpretLuaImport({
          '@import.source': { text: source },
        } as never),
        source,
      ).toEqual({ kind: 'wildcard', targetRaw: 'lib.util' });
    }
  });

  it('decodes multi-byte UTF-8 hex and decimal byte escapes as UTF-8 instead of Latin-1', () => {
    for (const source of ['"lib.\\195\\169"', '"lib.\\xc3\\xa9"', '"lib.\\u{e9}"']) {
      expect(
        interpretLuaImport({
          '@import.source': { text: source },
        } as never),
        source,
      ).toEqual({ kind: 'wildcard', targetRaw: 'lib.é' });
    }
  });
});

describe('Lua scope resolver arity compatibility', () => {
  it('does not narrow calls by positional arity', () => {
    const def: SymbolDefinition = {
      nodeId: 'fixed',
      filePath: 'x.lua',
      type: 'Function',
      qualifiedName: 'fixed',
      parameterCount: 2,
      requiredParameterCount: 2,
      parameterTypes: [],
    };
    expect(luaScopeResolver.arityCompatibility({ arity: 0 }, def)).toBe('unknown');
    expect(luaScopeResolver.arityCompatibility({ arity: 2 }, def)).toBe('unknown');
    expect(luaScopeResolver.arityCompatibility({ arity: 5 }, def)).toBe('unknown');
  });
});

describe('Lua scope resolver require syntax and positional bindings', () => {
  it('pairs multi-assignment requires by position without cross-binding', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-multi-require-'));
    try {
      const mainSource =
        'local a, b = require("x"), require("y")\nfunction run()\n  a.from_x()\n  b.from_y()\nend\n';
      const captures = emitLuaScopeCaptures(mainSource, 'main.lua').filter(
        (capture) => capture['@import.source'] !== undefined,
      );
      expect(
        captures.map((capture) => [
          capture['@import.localName']?.text,
          capture['@import.source']?.text,
        ]),
      ).toEqual([
        ['a', '"x"'],
        ['b', '"y"'],
      ]);

      writeFixtureRepo(tmpDir, {
        'x.lua': 'local M = {}\nfunction M.from_x() end\nreturn M\n',
        'y.lua': 'local M = {}\nfunction M.from_y() end\nreturn M\n',
        'main.lua': mainSource,
      });
      const result = await runPipelineFromRepo(tmpDir, () => {});
      const imports = getRelationships(result, 'IMPORTS').filter((e) =>
        e.sourceFilePath?.endsWith('main.lua'),
      );
      expect(imports.map((e) => e.targetFilePath).sort()).toEqual(['x.lua', 'y.lua']);
      expect(imports).toHaveLength(2);

      const calls = getRelationships(result, 'CALLS').filter((e) =>
        e.sourceFilePath?.endsWith('main.lua'),
      );
      expect(
        calls.some(
          (e) => e.source === 'run' && e.target === 'from_x' && e.targetFilePath?.endsWith('x.lua'),
        ),
      ).toBe(true);
      expect(
        calls.some(
          (e) => e.source === 'run' && e.target === 'from_y' && e.targetFilePath?.endsWith('y.lua'),
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);

  it('preserves namespace bindings for parenthesized require initializers', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-paren-require-'));
    try {
      writeFixtureRepo(tmpDir, {
        'util.lua': `local M = {}
function M.answer()
  return 42
end
return M
`,
        'main.lua': `local util = (require("util"))
function run()
  return util.answer()
end
`,
      });
      const result = await runPipelineFromRepo(tmpDir, () => {});
      expect(
        getRelationships(result, 'CALLS').some(
          (edge) =>
            edge.source === 'run' &&
            edge.target === 'answer' &&
            edge.targetFilePath?.endsWith('util.lua'),
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);

  it('does not bind namespace calls or aliases to unexported local functions', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-unexported-member-'));
    try {
      writeFixtureRepo(tmpDir, {
        'util.lua': `local M = {}
local function hidden()
  return 0
end
function M.public_fn()
  return 1
end
return M
`,
        'main.lua': `local util = require("util")
local leaked = util.hidden
function run()
  util.hidden()
  leaked()
  util.public_fn()
end
`,
      });
      const result = await runPipelineFromRepo(tmpDir, () => {});
      const calls = getRelationships(result, 'CALLS').filter((edge) =>
        edge.sourceFilePath?.endsWith('main.lua'),
      );
      expect(
        calls.some((edge) => edge.target === 'hidden' && edge.targetFilePath?.endsWith('util.lua')),
      ).toBe(false);
      expect(
        calls.some(
          (edge) => edge.target === 'public_fn' && edge.targetFilePath?.endsWith('util.lua'),
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);

  it('strips long-bracket delimiters from middleclass class names', () => {
    const captures = emitLuaScopeCaptures(
      'local Foo = class([[Foo]])\nlocal Bar = class([==[Bar]==], Foo)\nreturn Bar\n',
      'long-bracket.lua',
    );
    const classNames = captures
      .filter((match) => match['@declaration.class'] !== undefined)
      .map((match) => match['@declaration.name']?.text);
    expect(classNames).toEqual(expect.arrayContaining(['Foo', 'Bar']));
    expect(classNames.some((name) => name?.includes('['))).toBe(false);
    expect(collectLuaCaptureSideChannel('long-bracket.lua')?.extendsPairs).toEqual([
      { child: 'Bar', parent: 'Foo' },
    ]);
  });

  it('resolves namespace calls to methods of a returned middleclass class', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-returned-class-member-'));
    try {
      writeFixtureRepo(tmpDir, {
        'dog.lua': `local Dog = class("Dog")
function Dog.create()
  return 1
end
return Dog
`,
        'main.lua': `local Dog = require("dog")
function run()
  return Dog.create()
end
`,
      });
      const result = await runPipelineFromRepo(tmpDir, () => {});
      expect(
        getRelationships(result, 'CALLS').some(
          (edge) =>
            edge.source === 'run' &&
            edge.target === 'create' &&
            edge.targetFilePath?.endsWith('dog.lua'),
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);

  it('keeps unpaired RHS requires as wildcard imports', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-extra-require-'));
    try {
      writeFixtureRepo(tmpDir, {
        'x.lua': 'return {}\n',
        'y.lua': 'return {}\n',
        'main.lua': 'local x = require("x"), require("y")\n',
      });
      const captures = emitLuaScopeCaptures(
        'local x = require("x"), require("y")\n',
        'main.lua',
      ).filter((capture) => capture['@import.source'] !== undefined);
      expect(captures.map((capture) => capture['@import.source']?.text).sort()).toEqual([
        '"x"',
        '"y"',
      ]);
      expect(
        captures.find((capture) => capture['@import.source']?.text === '"y"')?.[
          '@import.localName'
        ],
      ).toBeUndefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);

  it('recognizes parenthesis-free short and long-bracket requires', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-require-forms-'));
    try {
      writeFixtureRepo(tmpDir, {
        'short.lua': 'return {}\n',
        'long.lua': 'return {}\n',
        'main.lua': 'local short = require "short"\nrequire [[long]]\n',
      });
      const result = await runPipelineFromRepo(tmpDir, () => {});
      const imports = getRelationships(result, 'IMPORTS').filter((e) =>
        e.sourceFilePath?.endsWith('main.lua'),
      );
      expect(imports.map((e) => e.targetFilePath).sort()).toEqual(['long.lua', 'short.lua']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);

  it('finds requires nested in local initializers without duplicating direct bindings', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-nested-require-'));
    try {
      writeFixtureRepo(tmpDir, {
        'direct.lua': 'return {}\n',
        'function.lua': 'return {}\n',
        'wrapped.lua': 'return {}\n',
        'main.lua': `local direct = require("direct")
local loader = function() require("function") end
local value = wrap(require("wrapped"))
`,
      });
      const result = await runPipelineFromRepo(tmpDir, () => {});
      const imports = getRelationships(result, 'IMPORTS').filter((e) =>
        e.sourceFilePath?.endsWith('main.lua'),
      );
      expect(imports.map((e) => e.targetFilePath).sort()).toEqual([
        'direct.lua',
        'function.lua',
        'wrapped.lua',
      ]);
      expect(imports).toHaveLength(3);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);
});

describe('Lua module export visibility', () => {
  it('exports local functions only when the module return value exposes them', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-exports-'));
    try {
      writeFixtureRepo(tmpDir, {
        'module.lua': `local function exposed() end
local function hidden() end
function global() end
return { exposed = exposed }
`,
      });
      const result = await runPipelineFromRepo(tmpDir, () => {});
      const functions = getNodesByLabelFull(result, 'Function').filter((node) =>
        node.properties.filePath?.endsWith('module.lua'),
      );
      expect(functions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'exposed',
            properties: expect.objectContaining({ isExported: true }),
          }),
          expect.objectContaining({
            name: 'hidden',
            properties: expect.objectContaining({ isExported: false }),
          }),
          expect.objectContaining({
            name: 'global',
            properties: expect.objectContaining({ isExported: true }),
          }),
        ]),
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);

  it('recognizes parenthesized module returns and keeps unreturned local classes private', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-paren-exports-'));
    try {
      writeFixtureRepo(tmpDir, {
        'direct.lua': `local function exposed() end
return (exposed)
`,
        'table.lua': `local function exposed() end
local PublicClass = class("PublicClass")
local PrivateClass = class("PrivateClass")
return { exposed = (exposed), PublicClass = (PublicClass) }
`,
      });
      const result = await runPipelineFromRepo(tmpDir, () => {});
      const directFns = getNodesByLabelFull(result, 'Function').filter((node) =>
        node.properties.filePath?.endsWith('direct.lua'),
      );
      expect(directFns).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'exposed',
            properties: expect.objectContaining({ isExported: true }),
          }),
        ]),
      );
      const tableFns = getNodesByLabelFull(result, 'Function').filter((node) =>
        node.properties.filePath?.endsWith('table.lua'),
      );
      expect(tableFns).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'exposed',
            properties: expect.objectContaining({ isExported: true }),
          }),
        ]),
      );
      const tableClasses = getNodesByLabelFull(result, 'Class').filter((node) =>
        node.properties.filePath?.endsWith('table.lua'),
      );
      expect(tableClasses).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'PublicClass',
            properties: expect.objectContaining({ isExported: true }),
          }),
          expect.objectContaining({
            name: 'PrivateClass',
            properties: expect.objectContaining({ isExported: false }),
          }),
        ]),
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);
});

describe('Lua local callable declarations', () => {
  it('declares local aliases and closure bindings for callable-flow resolution', () => {
    const captures = emitLuaScopeCaptures(
      `function target() end
function entry()
  local alias = target
  local value, callback = 1, function() end
  callback()
end
`,
      'main.lua',
    );
    expect(
      captures.some(
        (match) =>
          match['@declaration.variable']?.text === 'local alias = target' &&
          match['@declaration.name']?.text === 'alias',
      ),
    ).toBe(true);
    expect(
      captures.some(
        (match) =>
          match['@declaration.function']?.text === 'local value, callback = 1, function() end' &&
          match['@declaration.name']?.text === 'callback',
      ),
    ).toBe(true);
    expect(
      captures.some(
        (match) =>
          match['@declaration.function']?.text === 'local value, callback = 1, function() end' &&
          match['@declaration.name']?.text === 'value',
      ),
    ).toBe(false);
    expect(
      captures.some(
        (match) =>
          match['@callable-flow.seed']?.text === 'local alias = target' &&
          match['@callable-flow.destination']?.text === 'alias',
      ),
    ).toBe(true);
    expect(
      captures.filter((match) => match['@scope.function']?.text === 'function() end'),
    ).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// require("lib.util") + member call util.answer() across files
// ---------------------------------------------------------------------------

describe('Lua scope: require + cross-file member call', () => {
  let result: PipelineResult;
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-imports-'));
    writeFixtureRepo(tmpDir, {
      'lib/util.lua': `local M = {}
function M.answer()
  return 42
end
return M
`,
      'main.lua': `local util = require("lib.util")
local function run()
  return util.answer()
end
run()
`,
    });
    result = await runPipelineFromRepo(tmpDir, () => {});
  }, 60000);

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('emits IMPORTS edge from main.lua to lib/util.lua', () => {
    const imports = getRelationships(result, 'IMPORTS');
    const utilImports = imports.filter(
      (e) => e.sourceFilePath?.includes('main.lua') && e.targetFilePath?.includes('util.lua'),
    );
    expect(utilImports).toHaveLength(1);
  });

  it('resolves run -> util.answer() as CALLS edge to util.lua', () => {
    const calls = getRelationships(result, 'CALLS');
    const answerCall = calls.find(
      (c) => c.target === 'answer' && c.source === 'run' && c.targetFilePath?.includes('util.lua'),
    );
    expect(answerCall).toBeDefined();
  });

  it('detects answer as a Method node and run as a Function node', () => {
    expect(getNodesByLabel(result, 'Method')).toContain('answer');
    expect(getNodesByLabel(result, 'Function')).toContain('run');
  });

  it('resolves a local alias of a statically known callable value', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-callable-alias-'));
    try {
      writeFixtureRepo(tmpDir, {
        'lib/util.lua': `local M = {}
function M.answer()
  return 42
end
return M
`,
        'main.lua': `local util = require("lib.util")
local answer = util.answer
answer()
`,
      });
      const result = await runPipelineFromRepo(tmpDir, () => {});
      expect(
        getRelationships(result, 'CALLS').some(
          (edge) => edge.sourceFilePath?.endsWith('main.lua') && edge.target === 'answer',
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);
});

describe('Lua scope: bare require import', () => {
  it('emits one IMPORTS edge for an unbound side-effect require', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-bare-import-'));
    try {
      writeFixtureRepo(tmpDir, {
        'lib/util.lua': 'return {}\n',
        'main.lua': 'require("lib.util")\n',
      });
      const result = await runPipelineFromRepo(tmpDir, () => {});
      const imports = getRelationships(result, 'IMPORTS').filter(
        (e) => e.sourceFilePath?.includes('main.lua') && e.targetFilePath?.includes('util.lua'),
      );
      expect(imports).toHaveLength(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);

  it('resolves a long-bracket require source in the graph', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-long-require-'));
    try {
      writeFixtureRepo(tmpDir, {
        'lib/util.lua': 'return {}\n',
        'main.lua': 'require([[lib.util]])\n',
      });
      const result = await runPipelineFromRepo(tmpDir, () => {});
      const imports = getRelationships(result, 'IMPORTS').filter(
        (e) => e.sourceFilePath?.includes('main.lua') && e.targetFilePath?.includes('util.lua'),
      );
      expect(imports).toHaveLength(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);

  it('leaves computed module names unresolved', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-dynamic-require-'));
    try {
      writeFixtureRepo(tmpDir, {
        'lib/util.lua': 'return {}\n',
        'lib.lua': 'return {}\n',
        'main.lua': 'local name = "lib.util"\nrequire(name)\nrequire("lib." .. "util")\n',
      });
      const result = await runPipelineFromRepo(tmpDir, () => {});
      expect(getRelationships(result, 'IMPORTS')).toEqual([]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);
});

// ---------------------------------------------------------------------------
// middleclass: class("Name", Parent) → EXTENDS + HAS_METHOD across files
// ---------------------------------------------------------------------------

describe('Lua scope: middleclass EXTENDS + HAS_METHOD', () => {
  let result: PipelineResult;
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-heritage-'));
    writeFixtureRepo(tmpDir, {
      'base.lua': `local class = require("lib.class")
local Animal = class("Animal")
function Animal:speak()
  return "..."
end
return Animal
`,
      'dog.lua': `local class = require("lib.class")
local Animal = require("base")
local Dog = class("Dog", Animal)
function Dog:bark()
  return "woof"
end
return Dog
`,
    });
    result = await runPipelineFromRepo(tmpDir, () => {});
  }, 60000);

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('emits EXTENDS from Dog to Animal across files', () => {
    const extends_ = getRelationships(result, 'EXTENDS');
    const dogExtendsAnimal = extends_.find((e) => e.source === 'Dog' && e.target === 'Animal');
    expect(dogExtendsAnimal).toBeDefined();
  });

  it('emits HAS_METHOD from each class to its methods', () => {
    const hasMethod = getRelationships(result, 'HAS_METHOD');
    expect(hasMethod.find((e) => e.source === 'Animal' && e.target === 'speak')).toBeDefined();
    expect(hasMethod.find((e) => e.source === 'Dog' && e.target === 'bark')).toBeDefined();
  });

  it('detects Dog and Animal as Class nodes', () => {
    const classes = getNodesByLabel(result, 'Class');
    expect(classes).toContain('Dog');
    expect(classes).toContain('Animal');
  });
});

// ---------------------------------------------------------------------------
// middleclass heritage: duplicate class names must follow imports or decline
// ---------------------------------------------------------------------------

describe('Lua scope: middleclass heritage name collisions', () => {
  it('resolves an imported duplicate parent to the imported file', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-heritage-collision-'));
    try {
      writeFixtureRepo(tmpDir, {
        'lib/a.lua': `local class = require("lib.class")
local Animal = class("Animal")
return Animal
`,
        'lib/b.lua': `local class = require("lib.class")
local Animal = class("Animal")
return Animal
`,
        'dog.lua': `local class = require("lib.class")
local Animal = require("lib.a")
local Dog = class("Dog", Animal)
return Dog
`,
      });

      const result = await runPipelineFromRepo(tmpDir, () => {});
      const dogExtendsAnimal = getRelationships(result, 'EXTENDS').find(
        (edge) => edge.source === 'Dog' && edge.target === 'Animal',
      );
      expect(dogExtendsAnimal).toBeDefined();
      expect(dogExtendsAnimal?.targetFilePath?.replaceAll('\\', '/')).toContain('lib/a.lua');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);

  it('resolves an aliased imported parent to the returned class', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-heritage-alias-'));
    try {
      writeFixtureRepo(tmpDir, {
        'base.lua': `local Animal = class("Animal")
return Animal
`,
        'dog.lua': `local Base = require("base")
local Dog = class("Dog", Base)
return Dog
`,
      });

      const result = await runPipelineFromRepo(tmpDir, () => {});
      const edge = getRelationships(result, 'EXTENDS').find(
        (candidate) => candidate.source === 'Dog' && candidate.target === 'Animal',
      );
      expect(edge).toBeDefined();
      expect(edge?.targetFilePath).toContain('base.lua');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);

  it('resolves an aliased parent when the imported module defines multiple classes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-heritage-multi-class-'));
    try {
      writeFixtureRepo(tmpDir, {
        'base.lua': `local Animal = class("Animal")
local Cat = class("Cat")
return Animal
`,
        'dog.lua': `local Base = require("base")
local Dog = class("Dog", Base)
return Dog
`,
      });

      const result = await runPipelineFromRepo(tmpDir, () => {});
      const edge = getRelationships(result, 'EXTENDS').find(
        (candidate) => candidate.source === 'Dog' && candidate.target === 'Animal',
      );
      expect(edge).toBeDefined();
      expect(edge?.targetFilePath).toContain('base.lua');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);

  it('does not guess when duplicate parents are not disambiguated by imports', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-heritage-ambiguous-'));
    try {
      writeFixtureRepo(tmpDir, {
        'lib/a.lua': `local class = require("lib.class")
local Animal = class("Animal")
return Animal
`,
        'lib/b.lua': `local class = require("lib.class")
local Animal = class("Animal")
return Animal
`,
        'dog.lua': `local class = require("lib.class")
local Dog = class("Dog", Animal)
return Dog
`,
      });

      const result = await runPipelineFromRepo(tmpDir, () => {});
      expect(
        getRelationships(result, 'EXTENDS').some(
          (edge) => edge.source === 'Dog' && edge.target === 'Animal',
        ),
      ).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);
});

describe('Lua scope: middleclass method ownership boundaries', () => {
  it('captures assignment-form methods when the owner is a known class', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-assignment-method-'));
    try {
      writeFixtureRepo(tmpDir, {
        'dog.lua': `local Dog = class("Dog")
Dog.bark = function(self)
  return "woof"
end
return Dog
`,
      });

      const result = await runPipelineFromRepo(tmpDir, () => {});
      expect(
        getRelationships(result, 'HAS_METHOD').some(
          (edge) => edge.source === 'Dog' && edge.target === 'bark',
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);

  it('pairs assignment-form methods by position', async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'lua-scope-assignment-method-positional-'),
    );
    try {
      writeFixtureRepo(tmpDir, {
        'dog.lua': `local Dog = class("Dog")
local ignored
ignored, Dog.run = nil, function(self)
  return "run"
end
return Dog
`,
      });

      const result = await runPipelineFromRepo(tmpDir, () => {});
      expect(
        getRelationships(result, 'HAS_METHOD').some(
          (edge) => edge.source === 'Dog' && edge.target === 'run',
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);

  it('does not cross-pair multi-assignment class or method declarations', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-multi-class-positional-'));
    try {
      writeFixtureRepo(tmpDir, {
        'main.lua': `local ordinary, Foo = 1, class("Foo")
local plain, Bar = 2, middleclass("Bar")
Foo.other, Foo.run = nil, function(self)
  return "run"
end
return { Foo = Foo, Bar = Bar }
`,
      });
      const result = await runPipelineFromRepo(tmpDir, () => {});
      const classes = getNodesByLabel(result, 'Class');
      expect(classes).toContain('Foo');
      expect(classes).toContain('Bar');
      expect(classes).not.toContain('ordinary');
      expect(classes).not.toContain('plain');
      const hasMethod = getRelationships(result, 'HAS_METHOD');
      expect(hasMethod.some((edge) => edge.source === 'Foo' && edge.target === 'run')).toBe(true);
      expect(hasMethod.some((edge) => edge.source === 'Foo' && edge.target === 'other')).toBe(
        false,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);

  it('captures static string-key assignment-form methods', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-string-method-'));
    try {
      writeFixtureRepo(tmpDir, {
        'dog.lua': `local Dog = class("Dog")
Dog["bark"] = function(self)
  return "woof"
end
return Dog
`,
      });

      const result = await runPipelineFromRepo(tmpDir, () => {});
      expect(
        getRelationships(result, 'HAS_METHOD').some(
          (edge) => edge.source === 'Dog' && edge.target === 'bark',
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);

  it('recognizes the canonical middleclass constructor name', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-class-alias-'));
    try {
      writeFixtureRepo(tmpDir, {
        'dog.lua': `local Dog = middleclass("Dog")
return Dog
`,
      });

      const result = await runPipelineFromRepo(tmpDir, () => {});
      expect(getNodesByLabel(result, 'Class')).toContain('Dog');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);

  it('does not attach a nested function method to a middleclass owner', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-nested-method-'));
    try {
      writeFixtureRepo(tmpDir, {
        'dog.lua': `local Dog = class("Dog")
local function factory()
  function Dog:helper()
    return true
  end
end
return Dog
`,
      });

      const result = await runPipelineFromRepo(tmpDir, () => {});
      expect(
        getRelationships(result, 'HAS_METHOD').some(
          (edge) => edge.source === 'Dog' && edge.target === 'helper',
        ),
      ).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);
});

describe('Lua scope: explicit table exports', () => {
  it('selects the imported parent from a named table export', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-table-export-'));
    try {
      writeFixtureRepo(tmpDir, {
        'base.lua': `local Animal = class("Animal")
local Cat = class("Cat")
return { Animal = Animal, Cat = Cat }
`,
        'dog.lua': `local Base = require("base")
local Dog = class("Dog", Base.Animal)
return Dog
`,
      });

      const result = await runPipelineFromRepo(tmpDir, () => {});
      const edge = getRelationships(result, 'EXTENDS').find(
        (candidate) => candidate.source === 'Dog' && candidate.target === 'Animal',
      );
      expect(edge).toBeDefined();
      expect(edge?.targetFilePath).toContain('base.lua');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);

  it('selects an imported parent from a static string-key table export', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-string-table-export-'));
    try {
      writeFixtureRepo(tmpDir, {
        'base.lua': `local Animal = class("Animal")
return { ["Animal"] = Animal }
`,
        'dog.lua': `local Base = require("base")
local Dog = class("Dog", Base.Animal)
return Dog
`,
      });

      const result = await runPipelineFromRepo(tmpDir, () => {});
      expect(
        getRelationships(result, 'EXTENDS').some(
          (edge) => edge.source === 'Dog' && edge.target === 'Animal',
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);

  it('does not treat a nested function return as a module export', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-nested-export-'));
    try {
      writeFixtureRepo(tmpDir, {
        'base.lua': `local Animal = class("Animal")
local Cat = class("Cat")
local function make()
  return Animal
end
return { Cat = Cat }
`,
        'dog.lua': `local Base = require("base")
local Dog = class("Dog", Base.Animal)
return Dog
`,
      });
      const result = await runPipelineFromRepo(tmpDir, () => {});
      expect(
        getRelationships(result, 'EXTENDS').some(
          (edge) => edge.source === 'Dog' && edge.target === 'Animal',
        ),
      ).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);

  it('does not fall back to the only class when a dotted export is missing', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-missing-table-export-'));
    try {
      writeFixtureRepo(tmpDir, {
        'base.lua': `local Animal = class("Animal")
return { Cat = Animal }
`,
        'dog.lua': `local Base = require("base")
local Dog = class("Dog", Base.Animal)
return Dog
`,
      });

      const result = await runPipelineFromRepo(tmpDir, () => {});
      expect(
        getRelationships(result, 'EXTENDS').some(
          (edge) => edge.source === 'Dog' && edge.target === 'Animal',
        ),
      ).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);

  it('does not fall back to an unreturned sole class when the module returns an empty table', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-unreturned-class-'));
    try {
      writeFixtureRepo(tmpDir, {
        'base.lua': `local Animal = class("Animal")
return {}
`,
        'dog.lua': `local Base = require("base")
local Dog = class("Dog", Base)
return Dog
`,
      });

      const result = await runPipelineFromRepo(tmpDir, () => {});
      expect(
        getRelationships(result, 'EXTENDS').some(
          (edge) => edge.source === 'Dog' && edge.target === 'Animal',
        ),
      ).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);

  it('skips HAS_METHOD emission when nodeLookup reports AMBIGUOUS_POSITION', () => {
    const graph = createKnowledgeGraph();
    const classId = 'Class:dog.lua:Dog';
    const wagId = 'Method:dog.lua:Dog.wag';
    const nodeLookup = new Map<string, string>([
      [qualifiedKey('dog.lua', 'Class', 'Dog'), classId],
      [positionKey('dog.lua', 'Method', 1, 'bark'), AMBIGUOUS_POSITION],
      [positionKey('dog.lua', 'Method', 2, 'wag'), wagId],
    ]);
    emitLuaHeritageEdges(
      graph,
      [
        {
          filePath: 'dog.lua',
          language: SupportedLanguages.Lua,
          moduleScope: 'scope:dog.lua' as ScopeId,
          scopes: [],
          localDefs: [
            {
              nodeId: 'def:dog.lua:1:Dog',
              filePath: 'dog.lua',
              type: 'Class',
              qualifiedName: 'Dog',
            },
          ],
          parsedImports: [],
          referenceSites: [],
          captureSideChannel: {
            kind: 'lua',
            extendsPairs: [],
            methodOwners: [
              { owner: 'Dog', method: 'bark', defRow: 1, defEndRow: 1 },
              { owner: 'Dog', method: 'wag', defRow: 2, defEndRow: 2 },
            ],
            returnedNames: [],
            returnedValues: [],
            returnedFields: [],
            callableAliases: [],
          },
        } as never,
      ],
      nodeLookup,
    );
    // Class lookup MUST succeed (emitting wag) while AMBIGUOUS_POSITION skips bark.
    expect(graph.relationships).toHaveLength(1);
    expect(graph.relationships[0]).toMatchObject({
      type: 'HAS_METHOD',
      sourceId: classId,
      targetId: wagId,
    });
  });
});

describe('Lua scope: middleclass inherited dispatch', () => {
  it('resolves a call on a child class to an inherited parent method', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-mro-'));
    try {
      writeFixtureRepo(tmpDir, {
        'base.lua': `local Animal = class("Animal")
function Animal:speak()
  return "..."
end
return Animal
`,
        'dog.lua': `local Base = require("base")
local Dog = class("Dog", Base)
Dog.speak()
return Dog
`,
        'main.lua': 'local Dog = require("dog")\n',
      });

      const result = await runPipelineFromRepo(tmpDir, () => {});
      expect(
        getRelationships(result, 'CALLS').some(
          (edge) => edge.sourceFilePath?.endsWith('dog.lua') && edge.target === 'speak',
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);

  it('resolves middleclass __base calls to the immediate parent method', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-base-call-'));
    try {
      writeFixtureRepo(tmpDir, {
        'base.lua': `local Animal = class("Animal")
function Animal:speak()
  return "animal"
end
return Animal
`,
        'dog.lua': `local Base = require("base")
local Dog = class("Dog", Base)
function Dog:speak()
  return Dog.__base.speak(self)
end
Dog.speak()
return Dog
`,
      });
      const result = await runPipelineFromRepo(tmpDir, () => {});
      const calls = getRelationships(result, 'CALLS');
      expect(
        calls.some(
          (edge) =>
            edge.source === 'speak' &&
            edge.sourceFilePath?.endsWith('dog.lua') &&
            edge.target === 'speak' &&
            edge.targetFilePath?.endsWith('base.lua'),
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);

  it('resolves a bounded module-level callable alias chain', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-callable-alias-'));
    try {
      writeFixtureRepo(tmpDir, {
        'util.lua': `function answer()
  return 42
end
return { answer = answer }
`,
        'main.lua': `local util = require("util")
local first = util.answer
local second = first
second()
`,
      });
      const result = await runPipelineFromRepo(tmpDir, () => {});
      const calls = getRelationships(result, 'CALLS');
      expect(
        calls.some(
          (edge) =>
            edge.sourceFilePath?.endsWith('main.lua') &&
            edge.target === 'answer' &&
            edge.targetFilePath?.endsWith('util.lua'),
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);

  it('pairs callable aliases by position in multi-assignment', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-callable-alias-positional-'));
    try {
      writeFixtureRepo(tmpDir, {
        'util.lua': `function answer()
  return 42
end
return { answer = answer }
`,
        'main.lua': `local util = require("util")
local ignored, answer = nil, util.answer
answer()
`,
      });
      const result = await runPipelineFromRepo(tmpDir, () => {});
      expect(
        getRelationships(result, 'CALLS').some(
          (edge) =>
            edge.sourceFilePath?.endsWith('main.lua') &&
            edge.target === 'answer' &&
            edge.targetFilePath?.endsWith('util.lua'),
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);

  it('fails closed for callable alias cycles, dynamic keys, and factory results', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-callable-alias-negative-'));
    try {
      writeFixtureRepo(tmpDir, {
        'util.lua': `function answer()
  return 42
end
return { answer = answer }
`,
        'main.lua': `local util = require("util")
local a = b
local b = a
a()
local key = "answer"
local dynamic = util[key]
dynamic()
local made = factory()
made()
`,
      });
      const result = await runPipelineFromRepo(tmpDir, () => {});
      const calls = getRelationships(result, 'CALLS');
      expect(
        calls.some(
          (edge) =>
            edge.sourceFilePath?.endsWith('main.lua') &&
            edge.target === 'answer' &&
            edge.targetFilePath?.endsWith('util.lua'),
        ),
      ).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);

  it('invalidates overwritten module-level callable aliases without breaking sibling aliases', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-callable-alias-overwrite-'));
    try {
      writeFixtureRepo(tmpDir, {
        'util.lua': `function dropped()
  return 1
end
function kept()
  return 2
end
return { dropped = dropped, kept = kept }
`,
        'main.lua': `local util = require("util")
local stale = util.dropped
stale = nil
stale()
local active = util.kept
active()
`,
      });
      const result = await runPipelineFromRepo(tmpDir, () => {});
      const calls = getRelationships(result, 'CALLS').filter((edge) =>
        edge.sourceFilePath?.endsWith('main.lua'),
      );
      expect(
        calls.some(
          (edge) => edge.target === 'dropped' && edge.targetFilePath?.endsWith('util.lua'),
        ),
      ).toBe(false);
      expect(
        calls.some((edge) => edge.target === 'kept' && edge.targetFilePath?.endsWith('util.lua')),
      ).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);

  it('does not bind shadowed module-level aliases or wrong-owner same-file dotted aliases', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-alias-shadow-owner-'));
    try {
      writeFixtureRepo(tmpDir, {
        'util.lua': `local function answer()
  return 42
end
if true then
  return { ["ans\\x77er"] = answer }
end
`,
        'extra.lua': 'return {}\n',
        'main.lua': `local util = require("util")
require("util", require("extra"))
local fn = util.answer
local A, B = class("A"), class("B")
function A.work() return 1 end; function B.work() return 2 end
local Sub = class("Sub", B)
local C = {}
function C.other() return 3 end
local ok_same = A.work
local bad_owner = C.work
function caller(fn)
  fn()
end
function direct()
  util.answer()
  ok_same()
end
function inherited_same_line()
  Sub:work()
end
function wrong_owner()
  bad_owner()
end
`,
      });
      const result = await runPipelineFromRepo(tmpDir, () => {});
      const calls = getRelationships(result, 'CALLS').filter((edge) =>
        edge.sourceFilePath?.endsWith('main.lua'),
      );
      const imports = getRelationships(result, 'IMPORTS').filter((edge) =>
        edge.sourceFilePath?.endsWith('main.lua'),
      );
      expect(imports.some((edge) => edge.targetFilePath?.endsWith('extra.lua'))).toBe(true);
      expect(
        calls.some(
          (edge) =>
            edge.source === 'caller' &&
            edge.target === 'answer' &&
            edge.targetFilePath?.endsWith('util.lua'),
        ),
      ).toBe(false);
      expect(
        calls.some(
          (edge) =>
            edge.source === 'direct' &&
            edge.target === 'answer' &&
            edge.targetFilePath?.endsWith('util.lua'),
        ),
      ).toBe(true);
      expect(calls.some((edge) => edge.source === 'direct' && edge.target === 'work')).toBe(true);
      expect(
        calls.some((edge) => edge.source === 'inherited_same_line' && edge.target === 'work'),
      ).toBe(true);
      expect(calls.some((edge) => edge.source === 'wrong_owner' && edge.target === 'work')).toBe(
        false,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);

  it('does not synthesize partial classes for constructor aliases or 30log-style calls', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-class-alias-negative-'));
    try {
      writeFixtureRepo(tmpDir, {
        'middleclass.lua': 'return function(name, parent) return {} end\n',
        '30log.lua': 'return function(name, parent) return {} end\n',
        'main.lua': `local mc = require("middleclass")
local log = require("30log")
local Dog = mc("Dog")
local Cat = log("Cat")
`,
      });
      const result = await runPipelineFromRepo(tmpDir, () => {});
      const classes = getNodesByLabel(result, 'Class');
      expect(classes.some((name) => name === 'Dog' || name === 'Cat')).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);

  it('keeps direct middleclass aliases aligned with the local class identity', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-middleclass-alias-'));
    try {
      writeFixtureRepo(tmpDir, {
        'main.lua': 'local Foo = middleclass("Bar")\nreturn Foo\n',
      });
      const result = await runPipelineFromRepo(tmpDir, () => {});
      const classes = getNodesByLabel(result, 'Class');
      expect(classes).toContain('Foo');
      expect(classes).not.toContain('Bar');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);

  it('does not assign nested anonymous method values to a middleclass owner', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-scope-nested-method-owner-'));
    try {
      writeFixtureRepo(tmpDir, {
        'main.lua': `local M = class("M")
function outer()
  M.helper = function()
    return 1
  end
end
return M
`,
      });
      const result = await runPipelineFromRepo(tmpDir, () => {});
      expect(
        getRelationships(result, 'HAS_METHOD').some(
          (edge) => edge.source === 'M' && edge.target === 'helper',
        ),
      ).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60000);
});

// ---------------------------------------------------------------------------
// heritage lifecycle: re-capture with no middleclass must not retain stale
// EXTENDS / HAS_METHOD facts from a prior pass (reanalysis regression)
// ---------------------------------------------------------------------------

describe('Lua scope: heritage lifecycle (no stale facts on reanalysis)', () => {
  // The capture side channel is a module-level map populated by
  // `emitLuaScopeCaptures` (worker) and snapshotted by
  // `collectLuaCaptureSideChannel`. Calling both here in the test process
  // exercises the same module instance, so a re-capture that produces no
  // heritage must drop the prior facts — otherwise reanalysis of a file that
  // lost its middleclass class would emit stale EXTENDS / HAS_METHOD edges.
  const heritageSrc = `local class = require("lib.class")
local Animal = class("Animal")
function Animal:speak() return "..." end
local Dog = class("Dog", Animal)
function Dog:bark() return "woof" end
return Dog
`;
  const noHeritageSrc = `local x = 1
return x
`;

  it('populates facts on a middleclass capture', () => {
    emitLuaScopeCaptures(heritageSrc, 'lifecycle.lua');
    const facts = collectLuaCaptureSideChannel('lifecycle.lua');
    expect(facts).toBeDefined();
    expect(facts?.extendsPairs.length).toBeGreaterThan(0);
    expect(facts?.methodOwners.length).toBeGreaterThan(0);
  });

  it('clears facts on a subsequent no-heritage capture (no stale state)', () => {
    // First capture establishes heritage facts for the file.
    emitLuaScopeCaptures(heritageSrc, 'lifecycle.lua');
    expect(collectLuaCaptureSideChannel('lifecycle.lua')).toBeDefined();
    // Re-capture with no middleclass — the prior facts must be dropped, not
    // retained for collectLuaCaptureSideChannel to snapshot as stale edges.
    emitLuaScopeCaptures(noHeritageSrc, 'lifecycle.lua');
    expect(collectLuaCaptureSideChannel('lifecycle.lua')).toBeUndefined();
  });
});
