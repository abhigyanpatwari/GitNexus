/**
 * NestJS routes inherited from a base class in ANOTHER file.
 *
 * `nest-decorator-routes.test.ts` pins what one file yields on its own. This
 * suite pins the join: per-file facts from `extractNestInheritanceFacts`,
 * resolved together by `resolveNestInheritedRoutes`.
 *
 * Where a case describes code NestJS can run, the expectation was checked
 * against a running NestJS 12.5.0 application: the listed URLs answer and the
 * absent ones return 404. The remaining cases — an import nothing resolves, two
 * candidates for one name, files that extend each other, a class the grammar
 * does not parse — pin what the join does with input it cannot prove.
 */
import { describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import Parser from 'tree-sitter';
import TypeScript from 'tree-sitter-typescript';
import JavaScript from 'tree-sitter-javascript';
import {
  javascriptProvider,
  typescriptProvider,
} from '../../src/core/ingestion/languages/typescript.js';
import { extractParsedFile } from '../../src/core/ingestion/scope-extractor-bridge.js';
import * as tsImports from '../../src/core/ingestion/languages/typescript/import-decomposer.js';
import {
  extractNestInheritanceFacts,
  extractNestRoutes,
} from '../../src/core/ingestion/languages/typescript/nest.js';
import { resolveNestInheritedRoutes } from '../../src/core/ingestion/route-extractors/nest-inherited-routes.js';
import { normalizeExtractedRoutePath } from '../../src/core/ingestion/route-extractors/route-path.js';

type Sources = Record<string, string>;

const tsParser = new Parser();
tsParser.setLanguage(TypeScript.typescript);
const jsParser = new Parser();
jsParser.setLanguage(JavaScript);

function parse(filePath: string, source: string) {
  const isJs = filePath.endsWith('.js');
  const tree = (isJs ? jsParser : tsParser).parse(source);
  const parsed = extractParsedFile(
    isJs ? javascriptProvider : typescriptProvider,
    source,
    filePath,
    undefined,
    tree,
  );
  if (!parsed) throw new Error(`no parsed file for ${filePath}`);
  return { tree, parsedImports: parsed.parsedImports };
}

function factsOf(filePath: string, source: string) {
  const { tree, parsedImports } = parse(filePath, source);
  return extractNestInheritanceFacts(tree, filePath, parsedImports);
}

/** Relative specifiers only, as a file, a `.ts`/`.js` file or a directory index. */
const resolverFor =
  (sources: Sources) =>
  (fromFile: string, specifier: string): string[] => {
    if (!specifier.startsWith('.')) return [];
    const base = path.posix.join(path.posix.dirname(fromFile), specifier);
    return Object.keys(sources).filter((file) =>
      [base, `${base}.ts`, `${base}.js`, `${base}/index.ts`].includes(file),
    );
  };

function inherited(sources: Sources, resolveImportTargets = resolverFor(sources)) {
  const files = Object.entries(sources).flatMap(([filePath, source]) => {
    const facts = factsOf(filePath, source);
    return facts ? [{ filePath, facts }] : [];
  });
  return resolveNestInheritedRoutes(files, resolveImportTargets);
}

const format = (routes: ReturnType<typeof inherited>) =>
  routes.map(
    (route) =>
      `${route.httpMethod} ${normalizeExtractedRoutePath(route.routePath, route.prefix ?? null)}`,
  );

/** The routes of other files that each controller inherits. */
const inheritedUrls = (sources: Sources) => format(inherited(sources));

/** What the graph ends up with: each file's own routes, then the inherited ones. */
const allUrls = (sources: Sources) => [
  ...Object.entries(sources).flatMap(([filePath, source]) =>
    format(extractNestRoutes(parse(filePath, source).tree, filePath)),
  ),
  ...inheritedUrls(sources),
];

const CRUD = `
  import { Get, Post } from '@nestjs/common';

  export abstract class Crud<T> {
    @Get()
    findAll(): T[] { return []; }

    @Get(':id')
    findOne() {}

    @Post()
    create() {}
  }
`;

/** A controller with an empty body that extends `heritage`, after `imports`. */
const controller = (imports: string, heritage: string, body = '') => `
  import { Controller, Get, Post } from '@nestjs/common';
  ${imports}

  @Controller('x')
  export class XController extends ${heritage} {
    ${body}
  }
`;

describe('NestJS routes inherited across files', () => {
  it.each([
    ['js', 'items'],
    ['ts', '/items'],
  ])('resolves imported Nest decorator aliases at their use in .%s', (ext, prefix) => {
    const files = {
      [`base.${ext}`]: `
        import { Get as Read } from '@nestjs/common';
        export class Base { @Read() root() {} @Read('base') inherited() {} }
      `,
      [`child.${ext}`]: `
        import { Controller as Api, Post as Write } from '@nestjs/common';
        import { Get as OtherGet, Custom as All } from './other';
        import { Base } from './base';
        @Api({ path: '${prefix}' }) class Items extends Base {
          @Write('own') own() {}
          @OtherGet('other') other() {}
          @All('foreign') foreign() {}
        }
        function factory(Write) {
          @Api('nested') class Nested {
            @Write('hidden') hidden() {}
          }
        }
        function shadowed(Api) {
          @Api('hidden') class Hidden { @Write('hidden') hidden() {} }
        }
      `,
    };
    expect(allUrls(files).sort()).toEqual(['GET /items', 'GET /items/base', 'POST /items/own']);
    expect(inherited(files).map((route) => [route.decoratorName, route.handlerName])).toEqual([
      ['Get', 'root'],
      ['Get', 'inherited'],
    ]);
  });

  it('ignores erased Nest decorator aliases', () => {
    expect(
      allUrls({
        'routes.ts': `
        import type { Controller as ErasedController } from '@nestjs/common';
        import { Controller as Api, type Get as ErasedGet, Get as Read } from '@nestjs/common';
        @ErasedController('erased') class Hidden { @Read('hidden') hidden() {} }
        @Api('items') class Items { @ErasedGet('hidden') hidden() {} @Read('ok') ok() {} }
      `,
      }),
    ).toEqual(['GET /items/ok']);
  });

  it('uses the imported verb when a Nest decorator alias spells another canonical verb', () => {
    expect(
      allUrls({
        'routes.ts': `
        import { Controller, Get as Post, type Delete as Put } from '@nestjs/common';
        @Controller('items') class Items { @Post('live') live() {} @Put('erased') erased() {} }
      `,
      }),
    ).toEqual(['GET /items/live']);
  });

  it.each(['js', 'ts'])('checks the origin of unaliased decorator imports in .%s', (ext) => {
    const files = {
      [`foreign.${ext}`]: `
        import { Controller, Get } from 'another-framework';
        @Controller('foreign') class Foreign { @Get() wrong() {} }
      `,
      [`foreign-controller.${ext}`]: `
        import { Controller } from 'another-framework';
        import { Get } from '@nestjs/common';
        @Controller('foreign') class Foreign { @Get() wrong() {} }
      `,
      [`base.${ext}`]: `
        import { Get } from 'another-framework';
        export class Base { @Get() wrong() {} }
      `,
      [`items.${ext}`]: `
        import { Controller, Get } from '@nestjs/common';
        import { Base } from './base';
        @Controller('items') class Items extends Base { @Get('live') live() {} }
        function factory(Get) {
          @Controller('nested') class Nested { @Get() wrong() {} }
        }
      `,
      [`legacy.${ext}`]: `@Controller('legacy') class Legacy { @Get() live() {} }`,
    };
    expect(allUrls(files).sort()).toEqual(['GET /items/live', 'GET /legacy']);
  });

  it.each([
    ['documentation', '/** @returns an ordinary value. */'],
    ['unrelated escapes and names', String.raw`function Get() { return /\d+/.test('42'); }`],
  ])('skips import decomposition for scoped packages with %s', (_, extraSource) => {
    const imports = Array.from({ length: 128 }, (_, i) => `import { Value${i} } from '@acme/ui';`);
    const tree = tsParser.parse([...imports, extraSource].join('\n'));
    const splits = vi.spyOn(tsImports, 'splitImportStatement');
    try {
      expect(extractNestRoutes(tree, 'ui.ts')).toEqual([]);
      expect(extractNestInheritanceFacts(tree, 'ui.ts', [])).toBeUndefined();
      expect(splits).not.toHaveBeenCalled();
    } finally {
      splits.mockRestore();
    }
  });

  it.each(['js', 'ts'])('recognizes escaped import and decorator names in .%s', (ext) => {
    const source = String.raw`import { \u0043ontroller as A\u0070i, \u0047et as Read } from '\x40nestjs/common';
      @A\u0070i('items') class Items { @Read() root() {} }
      @Api('plain') class Plain { @R\u0065ad() root() {} }
      function scoped(Ap\u0069) {
        @Api('shadowed') class Shadowed { @Read() wrong() {} }
      }
      function scopedVerb(R\u0065ad) {
        @Api('nested') class Nested { @Read() wrong() {} }
      }`;
    const foreign = String.raw`import { C\u006fntroller } from 'other-framework';
      import { Get } from '@nestjs/common';
      @Controller('foreign') class Foreign { @Get() wrong() {} }`;
    expect(allUrls({ [`items.${ext}`]: source, [`foreign.${ext}`]: foreign }).sort()).toEqual([
      'GET /items',
      'GET /plain',
    ]);
  });

  it('rejects canonical decorator names whose imports are erased', () => {
    expect(
      allUrls({
        'controller.ts': `
          import type { Controller } from '@nestjs/common';
          import { Get } from '@nestjs/common';
          @Controller('erased') class Hidden { @Get() wrong() {} }
        `,
        'method.ts': `
          import { Controller, type Get, Post } from '@nestjs/common';
          @Controller('items') class Items { @Get() wrong() {} @Post() live() {} }
        `,
      }),
    ).toEqual(['POST /items']);
  });

  it.each(['js', 'ts'])('preserves already decoded literal %s prototype keys', (ext) => {
    const source = String.raw`export class Base {
      @Get('quoted') "'read'"() {}
      @Get('backslash') "\\u0061"() {}
      @Get('plain') read() {}
    }`;
    const routes = inherited({
      [`base.${ext}`]: source,
      [`child.${ext}`]: controller("import { Base } from './base';", 'Base', 'read() {} a() {}'),
    });
    expect(routes.map((route) => [route.routePath, route.handlerName])).toEqual([
      ['backslash', String.raw`\u0061`],
      ['quoted', "'read'"],
    ]);
  });

  it.each(['js', 'ts'])('uses the outermost Nest request mapping on a %s method', (ext) => {
    const imports = `
      import { Controller, Get as Read, Post } from '@nestjs/common';
      import { Get as Foreign } from './other';
    `;
    const base = `export class Base {
      @Foreign('ignored') @Read(['live', 'alias']) @Post('stale') read() {}
      @Post() @Read('hidden') root() {}
      @Read(computedPath) @Post('fallback') computed() {}
      @Read([]) @Post('empty-fallback') empty() {}
    }`;
    const child = "@Controller('x') class Child extends Base {}";
    const expected = ['GET /x/alias', 'GET /x/live', 'POST /x'];
    const file = 'base.' + ext;
    for (const source of [imports + "@Controller('x') " + base, imports + base + child]) {
      expect(allUrls({ [file]: source }).sort()).toEqual(expected);
    }
    const routes = inherited({
      [file]: imports + base,
      ['child.' + ext]: controller("import { Base } from './base';", 'Base'),
    });
    expect(format(routes).sort()).toEqual(expected);
    expect(routes.every((route) => route.handlerFilePath === file)).toBe(true);
    expect(routes.map((route) => route.handlerName).sort()).toEqual(['read', 'read', 'root']);
  });

  it.each(['js', 'ts'])('uses the final prototype method for duplicate %s declarations', (ext) => {
    const base = [
      'export class Base {',
      "  @Get('stale') action() {}",
      "  @Get('keep') keep() {}",
      "  @Post(['live', 'also-live']) 'action'() {}",
      "  @Get('hidden') hidden() {}",
      '  get hidden() { return 1; }',
      "  @Get('instance') separate() {}",
      '  static separate() {}',
      '}',
    ].join('\n');
    const file = 'base.' + ext;
    const sources = {
      [file]: base,
      ['controller.' + ext]: controller("import { Base } from './base';", 'Base'),
    };
    const routes = inherited(sources);
    expect(format(routes)).toEqual([
      'POST /x/also-live',
      'GET /x/instance',
      'GET /x/keep',
      'POST /x/live',
    ]);
    const aliases = routes.filter((route) => route.httpMethod === 'POST');
    expect(aliases.map((route) => [route.handlerFilePath, route.handlerRange?.startLine])).toEqual([
      [file, 4],
      [file, 4],
    ]);
    expect(aliases.map((route) => route.handlerName)).toEqual(['action', 'action']);
    const overridden = {
      ...sources,
      ['controller.' + ext]: controller(
        "import { Base } from './base';",
        'Base',
        'ac\\u0074ion() {}',
      ),
    };
    expect(inheritedUrls(overridden)).toEqual(['GET /x/instance', 'GET /x/keep']);
    const direct = "@Controller('x') " + base;
    const sameFile = base + "\n@Controller('x') class Child extends Base {}";
    const expected = ['POST /x/live', 'POST /x/also-live', 'GET /x/keep', 'GET /x/instance'];
    for (const source of [direct, sameFile]) {
      expect(format(extractNestRoutes(parse(file, source).tree, file))).toEqual(expected);
    }
  });

  it.each(['js', 'ts'])(
    'attaches inherited route metadata to the last %s implementation',
    (ext) => {
      const file = 'base.' + ext;
      const routes = inherited({
        [file]: [
          'export class Base {',
          "  @Get('carried') list() { return 'old'; }",
          "  list() { return 'new'; }",
          '}',
        ].join('\n'),
        ['controller.' + ext]: controller("import { Base } from './base';", 'Base'),
      });
      expect(format(routes)).toEqual(['GET /x/carried']);
      expect(routes[0]?.handlerRange?.startLine).toBe(3);
    },
  );

  it.each([
    { fallbackCount: 2, maskWinner: false },
    { fallbackCount: 64, maskWinner: false },
    { fallbackCount: 64, maskWinner: true },
  ])(
    'skips shared shadowed declarations with $fallbackCount alternatives, maskWinner=$maskWinner',
    ({ fallbackCount, maskWinner }) => {
      const size = 64;
      const indices = Array.from({ length: size }, (_, i) => i);
      const fallbackMethods = Array.from(
        { length: fallbackCount },
        (_, i) => `@Get('x') fallback${i}() {}`,
      ).join(' ');
      // Exercise both unique exporting classes and many mounts on one class.
      const mounts = indices.map((i) => (fallbackCount === 2 ? 'M' + i : 'Final'));
      const wrappers =
        fallbackCount === 2 ? mounts.map((name) => `export class ${name} extends Final {}`) : [];
      const base = factsOf(
        'base.ts',
        [
          `class Base { ${fallbackMethods} @Get('a') other() {} }`,
          ...indices.map(
            (i) =>
              `class Layer${i} extends ${i === 0 ? 'Base' : 'Layer' + (i - 1)} { @Get('x') replace() {} }`,
          ),
          `export class Final extends Layer${size - 1} { replace() {} }`,
          ...wrappers,
        ].join('\n'),
      );
      const mounted = factsOf(
        'controllers.ts',
        [
          `import { ${[...new Set(mounts)].join(', ')} } from './base';`,
          ...mounts.map((baseName, i) => {
            const extra =
              fallbackCount > 2 ? 'fallback' + (2 + (i % (fallbackCount - 2))) : 'local' + i;
            const overrides = (maskWinner ? 'fallback0() {} ' : '') + extra + '() {}';
            return `@Controller('c${i}') class C${i} extends ${baseName} { ${overrides} }`;
          }),
        ].join('\n'),
      );

      let handlerReads = 0;
      const classes = base.classes.map((cls) => ({
        ...cls,
        routes: cls.routes.map((route) => ({
          ...route,
          get handlerName() {
            handlerReads++;
            return route.handlerName;
          },
        })),
      }));
      const routes = resolveNestInheritedRoutes(
        [
          { filePath: 'base.ts', facts: { ...base, classes } },
          { filePath: 'controllers.ts', facts: mounted },
        ],
        () => ['base.ts'],
      );

      expect(routes.map((route) => [route.prefix, route.handlerName])).toEqual(
        indices.flatMap((i) => [
          [`c${i}`, 'other'],
          [`c${i}`, maskWinner ? 'fallback1' : 'fallback0'],
        ]),
      );
      expect(handlerReads).toBeLessThanOrEqual(16 * size);
    },
  );

  it.each(['ts', 'js'])(
    'indexes independently imported expression bases once per .%s file',
    (ext) => {
      for (const size of [8, 32, 128]) {
        const names = Array.from({ length: size }, (_, i) => `Base${i}`);
        const basePath = `bases.${ext}`;
        const controllerPath = `controllers.${ext}`;
        const base = factsOf(
          basePath,
          names.map((name) => `export const ${name} = class { @Get() get() {} };`).join('\n'),
        );
        const mounts = factsOf(
          controllerPath,
          names
            .map(
              (name, i) =>
                `import { ${name} } from './bases'; @Controller('r${i}') export class C${i} extends ${name} {}`,
            )
            .join('\n'),
        );
        let reads = 0;
        const classes = new Proxy(base.classes, {
          get(target, key, receiver) {
            if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
            return Reflect.get(target, key, receiver);
          },
        });
        const routes = resolveNestInheritedRoutes(
          [
            { filePath: basePath, facts: { ...base, classes } },
            { filePath: controllerPath, facts: mounts },
          ],
          () => [basePath],
        );
        expect(new Set(routes.map((route) => route.prefix)).size).toBe(size);
        expect(reads).toBe(size);
      }
    },
  );

  it.each(['ts', 'js'])('keeps a local const controller private unless exported in .%s', (ext) => {
    const sources = {
      [`base.${ext}`]: "export class Base { @Get('base') parent() {} }",
      [`local.${ext}`]:
        "import { Base } from './base';\nconst Built = @Controller('local') class Inner extends Base { @Get('own') own() {} };\nexport { Built as Public };",
    };
    const routesFor = (name: string) =>
      inherited({
        ...sources,
        [`consumer.${ext}`]: controller(`import { ${name} } from './local';`, name),
      });
    expect(format(routesFor('Public'))).toEqual(['GET /x/base', 'GET /x/own', 'GET /local/base']);
    for (const name of ['Built', 'Inner'])
      expect(format(routesFor(name))).toEqual(['GET /local/base']);
  });

  it('mounts the routes of an imported base class under the controller prefix', () => {
    const routes = inherited({
      'crud.ts': CRUD,
      'users.controller.ts': `
        import { Controller, Get } from '@nestjs/common';
        import { Crud } from './crud';

        @Controller('users')
        export class UsersController extends Crud<User> {
          @Get('me')
          me() {}
        }
      `,
      'orgs.controller.ts': `
        import { Controller } from '@nestjs/common';
        import { Crud } from './crud';

        @Controller('orgs')
        export class OrgsController extends Crud<Org> {}
      `,
    });

    expect(format(routes)).toEqual([
      'GET /orgs',
      'POST /orgs',
      'GET /orgs/:id',
      'GET /users',
      'POST /users',
      'GET /users/:id',
    ]);
  });

  it.each(['ts', 'js'])('inherits a routed exported const class expression in .%s', (extension) => {
    const baseFile = `base.${extension}`;
    const sources = {
      [baseFile]: "export const Base = class { @Get('ping') ping() {} };",
      [`controller.${extension}`]: controller("import { Base } from './base';", 'Base'),
    };
    const routes = inherited(sources);
    expect(format(routes)).toEqual(['GET /x/ping']);
    expect(routes[0]).toMatchObject({ handlerFilePath: baseFile, handlerName: 'ping' });
    expect(allUrls(sources)).toEqual(['GET /x/ping']);
  });

  it.each(['ts', 'js'])('indexes a file of exported expression bases once in .%s', (extension) => {
    const indices = Array.from({ length: 32 }, (_, i) => i);
    const source = indices
      .map(
        (i) => `import {Parent${i} as P${i}} from './parent';
      export const Base${i} = class extends P${i} { ${i === 2 ? "@Get('ping') ping() {}" : ''} };`,
      )
      .join('\n');
    const file = `bases.${extension}`;
    const { tree, parsedImports } = parse(file, source);
    let reads = 0;
    const imports = new Proxy(parsedImports, {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
        return Reflect.get(target, key, receiver);
      },
    });
    const facts = extractNestInheritanceFacts(tree, file, imports);
    expect(facts?.classes.map((cls) => cls.base)).toEqual(
      indices.map((i) => ({ source: './parent', name: `Parent${i}` })),
    );
    expect(facts?.classes.flatMap((cls) => cls.routes)).toHaveLength(1);
    expect(reads).toBeLessThanOrEqual(3 * imports.length);
  });

  it.each(['ts', 'js'])(
    'shares a local exported expression base between controllers in .%s',
    (extension) => {
      const indices = Array.from({ length: 32 }, (_, i) => i);
      const file = `controllers.${extension}`;
      const base = `export const Base = class { @Get('ping') ping() {}
      ${indices.map((i) => `helper${i}() {}`).join(' ')} };`;
      const source = [
        base,
        ...indices.map(
          (i) =>
            `@Controller('c${i}') export class C${i} extends Base { ${i === 0 ? 'ping() {}' : ''} }`,
        ),
      ].join('\n');
      const { tree } = parse(file, source);
      const body = tree.rootNode.descendantsOfType('class_body')[0];
      const reads = vi.spyOn(body, 'namedChildren', 'get');
      try {
        expect(format(extractNestRoutes(tree, file))).toEqual(
          indices.slice(1).map((i) => `GET /c${i}/ping`),
        );
        expect(reads.mock.calls.length).toBeLessThan(10);
      } finally {
        reads.mockRestore();
      }
    },
  );

  it('keeps an inherited route in the controller file and says where its handler is declared', () => {
    // The controller's rows are the ones an incremental write replaces when
    // the controller or its base class changes, so the route is its own. The
    // handler is the base method: `handlerFilePath` sends the name lookup to
    // the file that declares it, where the controller's file has no such name,
    // and `handlerRange` is what that method covers there, lines counted from 1
    // and columns from 0.
    const routes = inherited({
      'crud.ts': CRUD,
      'x.controller.ts': controller("import { Crud } from './crud';", 'Crud<User>'),
    });

    expect(routes).toEqual([
      {
        filePath: 'x.controller.ts',
        routePath: '/',
        httpMethod: 'GET',
        decoratorName: 'Get',
        lineNumber: 6,
        prefix: 'x',
        handlerName: 'findAll',
        handlerFilePath: 'crud.ts',
        handlerRange: { startLine: 6, startCol: 4, endLine: 6, endCol: 33 },
      },
      {
        filePath: 'x.controller.ts',
        routePath: '/',
        httpMethod: 'POST',
        decoratorName: 'Post',
        lineNumber: 6,
        prefix: 'x',
        handlerName: 'create',
        handlerFilePath: 'crud.ts',
        handlerRange: { startLine: 12, startCol: 4, endLine: 12, endCol: 15 },
      },
      {
        filePath: 'x.controller.ts',
        routePath: ':id',
        httpMethod: 'GET',
        decoratorName: 'Get',
        lineNumber: 6,
        prefix: 'x',
        handlerName: 'findOne',
        handlerFilePath: 'crud.ts',
        handlerRange: { startLine: 9, startCol: 4, endLine: 9, endCol: 16 },
      },
    ]);
  });

  it.each([
    {
      label: 'two classes of a file',
      bases: `
        import { Get } from '@nestjs/common';

        export class Alpha {
          @Get('ping')
          ping() {}
        }

        export class Beta {
          @Get('ping')
          ping() {}
        }
      `,
      alpha: 'bases.ts 6:10-6:19 ping',
      beta: 'bases.ts 11:10-11:19 ping',
    },
    {
      label: 'two classes on one line',
      bases: `import { Get } from '@nestjs/common';
export class Alpha { @Get('ping') ping() {} } export class Beta { @Get('ping') ping() {} }`,
      alpha: 'bases.ts 2:34-2:43 ping',
      beta: 'bases.ts 2:79-2:88 ping',
    },
  ])('names the range of the handler when $label declare it', ({ bases, alpha, beta }) => {
    // The file and the name fit two methods. The range is the method's own:
    // it starts below the decorator, and no two methods share one.
    const handlerOf = (base: string) =>
      inherited({
        'bases.ts': bases,
        'x.controller.ts': controller(`import { ${base} } from './bases';`, base),
      }).map(({ handlerFilePath, handlerRange: at, handlerName }) =>
        at === undefined
          ? 'no range'
          : `${handlerFilePath} ${at.startLine}:${at.startCol}-${at.endLine}:${at.endCol} ${handlerName}`,
      );

    expect(handlerOf('Alpha')).toEqual([alpha]);
    expect(handlerOf('Beta')).toEqual([beta]);
  });

  it('names, for each level of a chain, the file of the class that declares the handler', () => {
    const routes = inherited({
      'level-a.ts': `
        import { Get } from '@nestjs/common';
        export class LevelA { @Get('a') a() {} }
      `,
      'level-b.ts': `
        import { Get } from '@nestjs/common';
        import { LevelA } from './level-a';
        class Local extends LevelA { @Get('local') local() {} }
        export class LevelB extends Local { @Get('b') b() {} }
      `,
      'level-c.controller.ts': `
        import { Controller } from '@nestjs/common';
        import { LevelB } from './level-b';

        @Controller('multi')
        export class LevelCController extends LevelB {}
      `,
    });

    expect(
      routes.map((route) => `${route.routePath} ${route.handlerFilePath}:${route.handlerName}`),
    ).toEqual(['a level-a.ts:a', 'b level-b.ts:b', 'local level-b.ts:local']);
  });

  it('follows the chain through several files, the nearest class first', () => {
    expect(
      allUrls({
        'level-a.ts': `
          import { Get } from '@nestjs/common';
          export class LevelA { @Get('a') a() {} }
        `,
        'level-b.ts': `
          import { Get } from '@nestjs/common';
          import { LevelA } from './level-a';
          export class LevelB extends LevelA { @Get('b') b() {} }
        `,
        'level-c.controller.ts': `
          import { Controller, Get } from '@nestjs/common';
          import { LevelB } from './level-b';

          @Controller('multi')
          export class LevelCController extends LevelB { @Get('c') c() {} }
        `,
      }),
    ).toEqual(['GET /multi/c', 'GET /multi/a', 'GET /multi/b']);
  });

  it.each([
    {
      label: 'a default import',
      base: "export default abstract class Base { @Get('ping') ping() {} }",
      imports: "import Base from './base';",
    },
    {
      label: 'a default import of an anonymous class',
      base: "export default class { @Get('ping') ping() {} }",
      imports: "import Base from './base';",
    },
    {
      label: 'an anonymous default with a block comment after export',
      base: "export /* controller base */ default class { @Get('ping') ping() {} }",
      imports: "import Base from './base';",
    },
    {
      label: 'an aliased import',
      base: "export class Named { @Get('ping') ping() {} }",
      imports: "import { Named as Base } from './base';",
    },
    {
      label: 'a class exported below its declaration',
      base: "class Base { @Get('ping') ping() {} }\nexport { Base };",
      imports: "import { Base } from './base';",
    },
    {
      label: 'a class exported under another name',
      base: "class Hidden { @Get('ping') ping() {} }\nexport { Hidden as Base };",
      imports: "import { Base } from './base';",
    },
    {
      label: 'a class exported as default by name',
      base: "class Hidden { @Get('ping') ping() {} }\nexport default Hidden;",
      imports: "import Base from './base';",
    },
  ])('follows $label', ({ base, imports }) => {
    expect(
      inheritedUrls({
        'base.ts': `import { Get } from '@nestjs/common';\n${base}`,
        'x.controller.ts': controller(imports, 'Base'),
      }),
    ).toEqual(['GET /x/ping']);
  });

  it.each([
    { label: 'export *', barrel: "export * from './base';", name: 'Base' },
    { label: 'a named re-export', barrel: "export { Base } from './base';", name: 'Base' },
    {
      label: 'a renaming re-export',
      barrel: "export { Base as Renamed } from './base';",
      name: 'Renamed',
    },
    {
      label: 'a re-export of the default',
      barrel: "export { default as Base } from './default';",
      name: 'Base',
    },
    {
      label: 'a re-export of an anonymous default',
      barrel: "export { default as Base } from './anonymous';",
      name: 'Base',
    },
    {
      label: 'two barrels in a row',
      barrel: "export * from './inner';",
      name: 'Base',
    },
  ])('follows a barrel that uses $label', ({ barrel, name }) => {
    expect(
      inheritedUrls({
        'shared/base.ts': `
          import { Get } from '@nestjs/common';
          export class Base { @Get('ping') ping() {} }
        `,
        'shared/default.ts': `
          import { Get } from '@nestjs/common';
          export default class Base { @Get('ping') ping() {} }
        `,
        'shared/anonymous.ts': `
          import { Get } from '@nestjs/common';
          export default class { @Get('ping') ping() {} }
        `,
        'shared/inner/index.ts': "export * from '../base';",
        'shared/index.ts': barrel,
        'x.controller.ts': controller(`import { ${name} } from './shared';`, name),
      }),
    ).toEqual(['GET /x/ping']);
  });

  it('continues from a same-file base class into the imported one', () => {
    expect(
      allUrls({
        'root.ts': `
          import { Get } from '@nestjs/common';
          export class Root {
            @Get('root') root() {}
            @Get('hidden') hidden() {}
          }
        `,
        'x.controller.ts': `
          import { Controller, Get } from '@nestjs/common';
          import { Root } from './root';

          class Local extends Root {
            @Get('local') local() {}
            hidden() {}
          }

          @Controller('x')
          export class XController extends Local {
            @Get('own') own() {}
          }
        `,
      }),
    ).toEqual(['GET /x/own', 'GET /x/local', 'GET /x/root']);
  });

  it('passes through a class that declares no route of its own', () => {
    expect(
      inheritedUrls({
        'root.ts': `
          import { Get } from '@nestjs/common';
          export class Root { @Get('root') root() {} }
        `,
        'mid.ts': `
          import { Root } from './root';
          export abstract class Mid<T> extends Root {}
        `,
        'x.controller.ts': controller("import { Mid } from './mid';", 'Mid<User>'),
      }),
    ).toEqual(['GET /x/root']);
  });

  it('mounts inherited routes at the root for a controller without a prefix', () => {
    expect(
      inheritedUrls({
        'base.ts': `
          import { Get } from '@nestjs/common';
          export class Base {
            @Get() index() {}
            @Get('ping') ping() {}
          }
        `,
        'x.controller.ts': controller("import { Base } from './base';", 'Base').replace(
          "@Controller('x')",
          '@Controller()',
        ),
      }),
    ).toEqual(['GET /', 'GET /ping']);
  });

  it('mounts an imported base class under each path of a multi-path controller', () => {
    // `POST /a/make` and `POST /b/make` answer from the base method. `list`,
    // which the controller declares again with its own route, answers from the
    // controller under both paths, so each mount claims it before the join.
    const files = {
      'base.ts': `
        import { Get, Post } from '@nestjs/common';
        export class Base {
          @Get('list') list() {}
          @Post('make') make() {}
        }
      `,
      'x.controller.ts': controller(
        "import { Base } from './base';",
        'Base',
        "@Get('own') own() {} @Get('list') list() {}",
      ).replace("@Controller('x')", "@Controller(['a', 'b'])"),
    };

    expect(factsOf('x.controller.ts', files['x.controller.ts'])?.controllers).toMatchObject([
      { prefix: 'a', claimed: ['GET /a/own', 'GET /a/list'] },
      { prefix: 'b', claimed: ['GET /b/own', 'GET /b/list'] },
    ]);
    expect(inheritedUrls(files)).toEqual(['POST /a/make', 'POST /b/make']);
    expect(inherited(files).map((route) => route.handlerFilePath)).toEqual(['base.ts', 'base.ts']);
  });

  it('does not inherit a base handler declared under a computed key', () => {
    expect(
      inheritedUrls({
        'base.ts': `
          import { Get } from '@nestjs/common';
          export class Base {
            @Get('computed') [HANDLER]() {}
            @Get('named') named() {}
          }
        `,
        'x.controller.ts': controller("import { Base } from './base';", 'Base'),
      }),
    ).toEqual(['GET /x/named']);
  });

  it('reaches a base class the other file keeps to itself', () => {
    expect(
      inheritedUrls({
        'base.ts': `
          import { Get } from '@nestjs/common';
          class Hidden { @Get('deep') deep() {} }
          export class Base extends Hidden { @Get('top') top() {} }
        `,
        'x.controller.ts': controller("import { Base } from './base';", 'Base'),
      }),
    ).toEqual(['GET /x/deep', 'GET /x/top']);
  });

  it('walks through an anonymous default class as through a named one', () => {
    // `export default class extends Local { … }` has no name: the import of
    // `default` is the only way in. From there it hides `hidden`, adds `mid`
    // and passes the chain on, and its handlers are found in its own file.
    const routes = inherited({
      'root.ts': `
        import { Get } from '@nestjs/common';
        export class Root {
          @Get('root') root() {}
          @Get('hidden') hidden() {}
        }
      `,
      'mid.ts': `
        import { Get } from '@nestjs/common';
        import { Root } from './root';
        class Local extends Root { @Get('local') local() {} }
        export default class extends Local {
          @Get('mid') mid() {}
          hidden() {}
        }
      `,
      'x.controller.ts': controller("import Mid from './mid';", 'Mid'),
    });

    expect(
      routes.map((route) => `${route.routePath} ${route.handlerFilePath}:${route.handlerName}`),
    ).toEqual(['local mid.ts:local', 'mid mid.ts:mid', 'root root.ts:root']);
  });

  it('inherits from a base class that is a controller in its own file', () => {
    const sources = {
      'base.controller.ts': `
        import { Controller, Get } from '@nestjs/common';

        @Controller('base')
        export class BaseController { @Get('ping') ping() {} }
      `,
      'x.controller.ts': controller(
        "import { BaseController } from './base.controller';",
        'BaseController',
      ),
    };

    expect(allUrls(sources)).toEqual(['GET /base/ping', 'GET /x/ping']);
  });

  it.each([
    {
      label: 'redeclared by the controller',
      body: 'list() {}',
      expected: ['GET /x/kept'],
    },
    {
      label: 'redeclared with another route',
      body: "@Post('changed') list() {}",
      expected: ['GET /x/kept'],
    },
    {
      label: 'hidden by an accessor',
      body: 'get list() { return () => 1; }',
      expected: ['GET /x/kept'],
    },
    {
      label: 'beside a field of the same name',
      body: 'list = () => 1;',
      expected: ['GET /x/kept', 'GET /x/list'],
    },
    {
      label: 'beside a static method of the same name',
      body: 'static list() {}',
      expected: ['GET /x/kept', 'GET /x/list'],
    },
  ])('applies the prototype rules to a route $label', ({ body, expected }) => {
    expect(
      inheritedUrls({
        'base.ts': `
          import { Get } from '@nestjs/common';
          export class Base {
            @Get('list') list() {}
            @Get('kept') kept() {}
          }
        `,
        'x.controller.ts': controller("import { Base } from './base';", 'Base', body),
      }),
    ).toEqual(expected);
  });

  it('lets a class between the two decide, in whichever file it lives', () => {
    expect(
      inheritedUrls({
        'root.ts': `
          import { Get } from '@nestjs/common';
          export class Root {
            @Get('plain') plain() {}
            @Get('changed') changed() {}
            @Get('kept') kept() {}
          }
        `,
        'mid.ts': `
          import { Get, Post } from '@nestjs/common';
          import { Root } from './root';
          export class Mid extends Root {
            plain() {}
            @Post('moved') changed() {}
            @Get('mid') mid() {}
          }
        `,
        'x.controller.ts': controller("import { Mid } from './mid';", 'Mid'),
      }),
    ).toEqual(['GET /x/kept', 'GET /x/mid', 'POST /x/moved']);
  });

  it('shares selection for distinct overrides after a wide handler is hidden', () => {
    const size = 64;
    const names = Array.from({ length: size }, (_, i) => 'h' + i);
    const paths = names.map((_, i) => 'bulk' + i);
    const sources: Sources = {
      'base.ts': `export class Base {
        @Get(${JSON.stringify(paths)}) bulk() {}
        ${names.map((name) => `@Get('common') ${name}() {}`).join('\n')}
      }`,
    };
    for (const [i, name] of names.entries()) {
      sources['c' + i + '.ts'] = `import { Base } from './base';
        @Controller('c${i}') export class C extends Base { bulk() {} ${name}() {} }`;
    }
    const facts = Object.entries(sources).flatMap(([filePath, source]) => {
      const entry = factsOf(filePath, source);
      return entry ? [{ filePath, facts: entry }] : [];
    });
    const has = Set.prototype.has;
    let handlerProbes = 0;
    let rows: ReturnType<typeof resolveNestInheritedRoutes>;
    try {
      Set.prototype.has = function (key) {
        if (typeof key === 'string' && /^h\d+$/.test(key)) handlerProbes++;
        return has.call(this, key);
      };
      rows = resolveNestInheritedRoutes(facts, resolverFor(sources));
    } finally {
      Set.prototype.has = has;
    }
    expect(rows).toHaveLength(size);
    for (const row of rows) {
      expect(row.routePath).toBe('common');
      expect(row.handlerName).toBe(row.prefix === 'c0' ? 'h1' : 'h0');
    }
    expect(handlerProbes).toBeLessThan(size * 12);
  });

  it('leaves a URL to the handler the controller declares for it', () => {
    // NestJS registers the controller's own handler first, and the first one
    // registered for a verb and URL answers: a request to `/x/same` gets `own`.
    const sources = {
      'base.ts': `
        import { Get } from '@nestjs/common';
        export class Base {
          @Get('same') fromBase() {}
          @Get('other') other() {}
        }
      `,
      'x.controller.ts': controller(
        "import { Base } from './base';",
        'Base',
        "@Get('same') own() {}",
      ),
    };

    expect(inheritedUrls(sources)).toEqual(['GET /x/other']);
    expect(allUrls(sources)).toEqual(['GET /x/same', 'GET /x/other']);
  });

  it('keeps both same-line controllers as candidates for one endpoint in declaration order', () => {
    const controllers = ['Second', 'First'].map(
      (name) => `@Controller('items') export class ${name} extends ${name}Base {}`,
    );
    const sources: Sources = {
      'a.ts': 'export class FirstBase { @Get() firstHandler() {} }',
      'b.ts': 'export class SecondBase { @Get() secondHandler() {} }',
      'controllers.ts': [
        "import { FirstBase } from './a';",
        "import { SecondBase } from './b';",
        [
          ...controllers,
          "@Controller('items') export class SameMount extends SecondBase {}",
          "@Controller('items') export class SameOrigin extends SecondBase { unrelated() {} }",
        ].join(' '),
      ].join('\n'),
    };
    expect(
      inherited(sources).map((row) => [row.lineNumber, row.handlerFilePath, row.handlerName]),
    ).toEqual([
      [3, 'b.ts', 'secondHandler'],
      [3, 'a.ts', 'firstHandler'],
    ]);
  });

  it('emits the route once for each controller file that mounts the base class', () => {
    const routes = inherited({
      'base.ts': `
        import { Get } from '@nestjs/common';
        export class Base { @Get('ping') ping() {} }
      `,
      'first.controller.ts': controller("import { Base } from './base';", 'Base'),
      'second.controller.ts': controller("import { Base } from './base';", 'Base'),
    });

    expect(routes.map((route) => route.filePath)).toEqual([
      'first.controller.ts',
      'second.controller.ts',
    ]);
    expect(format(routes)).toEqual(['GET /x/ping', 'GET /x/ping']);
  });

  it('stops above a class whose method names cannot all be read', () => {
    expect(
      inheritedUrls({
        'root.ts': `
          import { Get } from '@nestjs/common';
          export class Root { @Get('root') root() {} }
        `,
        'mid.ts': `
          import { Get } from '@nestjs/common';
          import { Root } from './root';
          export class Mid extends Root {
            @Get('mid') mid() {}
            [HANDLER]() {}
          }
        `,
        'x.controller.ts': controller("import { Mid } from './mid';", 'Mid'),
      }),
    ).toEqual(['GET /x/mid']);
  });

  it.each([
    {
      label: 'a namespace import',
      imports: "import * as bases from './base';",
      heritage: 'bases.Base',
    },
    {
      label: 'a type-only import',
      imports: "import type { Base } from './base';",
      heritage: 'Base',
    },
    {
      label: 'a package outside the repository',
      imports: "import { Base } from '@acme/base';",
      heritage: 'Base',
    },
    {
      label: 'a file that does not export the name',
      imports: "import { Missing } from './base';",
      heritage: 'Missing',
    },
    {
      label: 'a mixin call',
      imports: "import { Base } from './base';",
      heritage: 'Mixin(Base)',
    },
    {
      label: 'two imports of one name',
      imports: "import { Base } from './base';\nimport { Base } from './other';",
      heritage: 'Base',
    },
  ])('inherits nothing through $label', ({ imports, heritage }) => {
    expect(
      inheritedUrls({
        'base.ts': `
          import { Get } from '@nestjs/common';
          export class Base { @Get('ping') ping() {} }
        `,
        'other.ts': `
          import { Get } from '@nestjs/common';
          export class Base { @Get('pong') pong() {} }
        `,
        'x.controller.ts': controller(imports, heritage),
      }),
    ).toEqual([]);
  });

  it('inherits nothing when the import resolves to two files', () => {
    const sources = {
      'base.ts': `
        import { Get } from '@nestjs/common';
        export class Base { @Get('ping') ping() {} }
      `,
      'x.controller.ts': controller("import { Base } from './base';", 'Base'),
    };

    expect(format(inherited(sources, () => ['base.ts', 'x.controller.ts']))).toEqual([]);
  });

  it.each([
    ['export class Base {}', []],
    ['export const Base = class {};', []],
    ['export const { Base } = { Base: class {} };', []],
    ['const { Hidden } = { Hidden: class {} }; export { Hidden as Base };', []],
    ['const Hidden = class {}; export { Hidden as Base };', []],
    ["export * as Base from './other';", []],
    ['export interface Base {}', ['GET /x/ping']],
    ['export declare const Base: unknown;', ['GET /x/ping']],
    ['export enum Other { Base }', ['GET /x/ping']],
    [
      "class Hidden { @Get('hidden') hidden() {} }; export type { Hidden as Base };",
      ['GET /x/ping'],
    ],
    [
      "class Hidden { @Get('hidden') hidden() {} }; export { type Hidden as Base };",
      ['GET /x/ping'],
    ],
    ["export type { Base } from './other';", ['GET /x/ping']],
    ["export { type Base } from './other';", ['GET /x/ping']],
  ] as const)('uses the runtime export over a star export for %s', (declaration, expected) => {
    expect(
      inheritedUrls({
        'routed.ts':
          "import { Get } from '@nestjs/common';\nexport class Base { @Get('ping') ping() {} }",
        'other.ts': 'export interface Base {}',
        'index.ts': `export * from './routed';\n${declaration}`,
        'x.controller.ts': controller("import { Base } from './index';", 'Base'),
      }),
    ).toEqual(expected);
  });

  it.each(['js', 'ts'])(
    'a local export of an imported %s binding takes precedence over a star',
    (ext) => {
      const fromBarrel = (source: string) =>
        inheritedUrls({
          [`up.${ext}`]: "export class Base { @Get('star') star() {} }",
          [`values.${ext}`]:
            "export const value = 1; export default class Selected { @Get('selected') selected() {} }",
          [`barrel.${ext}`]: `${source}\nexport * from './up';`,
          [`controller.${ext}`]: controller("import { Base } from './barrel';", 'Base'),
        });

      expect(fromBarrel("import { value } from './values'; export { value as Base };")).toEqual([]);
      expect(fromBarrel("import Selected from './values'; export { Selected as Base };")).toEqual([
        'GET /x/selected',
      ]);
      expect(fromBarrel("import * as values from './values'; export { values as Base };")).toEqual(
        [],
      );
      expect(fromBarrel("import { value as Base } from './values';")).toEqual(['GET /x/star']);
      if (ext === 'ts') {
        expect(
          fromBarrel("import type Selected from './values'; export type { Selected as Base };"),
        ).toEqual(['GET /x/star']);
      }
    },
  );

  it('inherits nothing when two star exports provide the name', () => {
    expect(
      inheritedUrls({
        'one.ts': `
          import { Get } from '@nestjs/common';
          export class Base { @Get('one') one() {} }
        `,
        'two.ts': `
          import { Get } from '@nestjs/common';
          export class Base { @Get('two') two() {} }
        `,
        'index.ts': "export * from './one';\nexport * from './two';",
        'x.controller.ts': controller("import { Base } from './index';", 'Base'),
      }),
    ).toEqual([]);
  });

  it('does not take `default` from a star export', () => {
    expect(
      inheritedUrls({
        'base.ts': `
          import { Get } from '@nestjs/common';
          export default class Base { @Get('ping') ping() {} }
        `,
        'index.ts': "export * from './base';",
        'x.controller.ts': controller("import Base from './index';", 'Base'),
      }),
    ).toEqual([]);
  });

  it('inherits nothing from an anonymous class declared abstract', () => {
    // NestJS serves `GET /x/ping` here. tree-sitter-typescript has no rule for
    // an abstract class without a name and puts an error node where the class
    // would be, so there is nothing to read. The named form is followed above.
    expect(
      inheritedUrls({
        'base.ts': `
          import { Get } from '@nestjs/common';
          export default abstract class { @Get('ping') ping() {} }
        `,
        'x.controller.ts': controller("import Base from './base';", 'Base'),
      }),
    ).toEqual([]);
  });

  it('leaves no controller open when its prefix cannot be read', () => {
    expect(
      factsOf(
        'x.controller.ts',
        `
          import { Controller } from '@nestjs/common';
          import { Base } from './base';

          @Controller(ROUTES.X)
          export class XController extends Base {}
        `,
      )?.controllers,
    ).toEqual([]);
  });

  it('finishes on files whose classes extend each other', () => {
    expect(
      inheritedUrls({
        'a.ts': `
          import { Get } from '@nestjs/common';
          import { B } from './b';
          export class A extends B { @Get('a') a() {} }
        `,
        'b.ts': `
          import { Get } from '@nestjs/common';
          import { A } from './a';
          export class B extends A { @Get('b') b() {} }
        `,
        'x.controller.ts': controller("import { A } from './a';", 'A'),
      }),
    ).toEqual(['GET /x/a', 'GET /x/b']);
  });

  it('finishes on barrels that re-export each other', () => {
    expect(
      inheritedUrls({
        'one/index.ts': "export * from '../two';",
        'two/index.ts': "export * from '../one';",
        'x.controller.ts': controller("import { Base } from './one';", 'Base'),
      }),
    ).toEqual([]);
  });

  it('reads the same shapes under the JavaScript grammar', () => {
    expect(
      inheritedUrls({
        'base.js': `
          import { Get } from '@nestjs/common';
          export class Base {
            @Get('ping')
            ping() {}
          }
        `,
        'x.controller.js': `
          import { Controller } from '@nestjs/common';
          import { Base } from './base';

          @Controller('x')
          export class XController extends Base {}
        `,
      }),
    ).toEqual(['GET /x/ping']);
  });

  it('reads an anonymous default class under the JavaScript grammar', () => {
    expect(
      inheritedUrls({
        'base.js': `
          import { Get } from '@nestjs/common';
          export default class {
            @Get('ping')
            ping() {}
          }
        `,
        'x.controller.js': `
          import { Controller } from '@nestjs/common';
          import Base from './base';

          @Controller('x')
          export class XController extends Base {}
        `,
      }),
    ).toEqual(['GET /x/ping']);
  });

  it.each([
    {
      label: 'a named class',
      base: "export class Base { @Get('ping') ping() {} @Get('hidden') hidden() {} }",
      imports: "import { Base } from './base';",
    },
    {
      label: 'a class without a name either',
      base: "export default class { @Get('ping') ping() {} @Get('hidden') hidden() {} }",
      imports: "import Base from './base';",
    },
  ])('gives a controller without a name the routes of $label', ({ base, imports }) => {
    // `@Controller('x') export default class extends Base { … }` is a class
    // without a name. NestJS serves its own route and the inherited one, and
    // not the handler it redeclares without a decorator.
    const withBase = (controller: string): Sources => ({
      'base.ts': `import { Get } from '@nestjs/common';\n${base}`,
      'x.controller.ts': `import { Controller, Get } from '@nestjs/common';\n${imports}\n${controller}`,
    });
    const body = "extends Base { @Get('own') own() {} hidden() {} }";

    expect(allUrls(withBase(`@Controller('x')\nexport default class ${body}`))).toEqual([
      'GET /x/own',
      'GET /x/ping',
    ]);
    expect(allUrls(withBase(`export default @Controller('x') class ${body}`))).toEqual([
      'GET /x/own',
      'GET /x/ping',
    ]);
  });

  it('reads a controller without a name under the JavaScript grammar', () => {
    expect(
      allUrls({
        'base.js':
          "import { Get } from '@nestjs/common';\nexport class Base { @Get('ping') ping() {} }",
        'x.controller.js':
          "import { Controller } from '@nestjs/common';\nimport { Base } from './base';\n@Controller('x')\nexport default class extends Base {}",
      }),
    ).toEqual(['GET /x/ping']);
  });

  it('does not depend on the order the files are read in', () => {
    const sources: Sources = {
      'crud.ts': CRUD,
      'shared/index.ts': "export * from '../crud';",
      'users.controller.ts': controller("import { Crud } from './shared';", 'Crud'),
      'orgs.controller.ts': controller("import { Crud } from './crud';", 'Crud').replace(
        "@Controller('x')",
        "@Controller('orgs')",
      ),
    };
    const reversed = Object.fromEntries(Object.entries(sources).reverse());

    expect(inherited(reversed)).toEqual(inherited(sources));
    expect(inheritedUrls(sources)).toHaveLength(6);
  });

  describe('facts', () => {
    it('are plain data, so they survive the worker and cache boundary', () => {
      const facts = factsOf(
        'x.controller.ts',
        `
          import { Controller, Get } from '@nestjs/common';
          import { Base } from './base';
          export * from './other';

          class Local extends Base { @Get('local') local() {} }

          @Controller('x')
          export class XController extends Local { @Get('own') own() {} }
        `,
      );

      expect(JSON.parse(JSON.stringify(facts))).toEqual(facts);
      expect(facts).toEqual({
        classes: [
          {
            name: 'Local',
            exportedAs: [],
            base: { source: './base', name: 'Base' },
            names: ['local'],
            routes: [
              {
                handlerName: 'local',
                handlerRange: { startLine: 6, startCol: 51, endLine: 6, endCol: 61 },
                httpMethod: 'GET',
                decoratorName: 'Get',
                routePath: 'local',
              },
            ],
          },
          {
            name: 'XController',
            exportedAs: ['XController'],
            base: { local: 'Local' },
            names: ['own'],
            routes: [
              {
                handlerName: 'own',
                handlerRange: { startLine: 9, startCol: 63, endLine: 9, endCol: 71 },
                httpMethod: 'GET',
                decoratorName: 'Get',
                routePath: 'own',
              },
            ],
          },
        ],
        controllers: [
          {
            prefix: 'x',
            lineNumber: 9,
            redeclared: ['own', 'local'],
            claimed: ['GET /x/own', 'GET /x/local'],
            base: { source: './base', name: 'Base' },
          },
        ],
        reexports: [],
        starExports: ['./other'],
        explicitValueExports: ['XController'],
      });
    });

    it('record an anonymous default class under its export, without a name', () => {
      expect(
        factsOf(
          'base.ts',
          `
            import { Get } from '@nestjs/common';
            import { Root } from './root';
            export default class extends Root { @Get('ping') ping() {} }
          `,
        ),
      ).toEqual({
        classes: [
          {
            exportedAs: ['default'],
            base: { source: './root', name: 'Root' },
            names: ['ping'],
            routes: [
              {
                handlerName: 'ping',
                handlerRange: { startLine: 4, startCol: 61, endLine: 4, endCol: 70 },
                httpMethod: 'GET',
                decoratorName: 'Get',
                routePath: 'ping',
              },
            ],
          },
        ],
        controllers: [],
        reexports: [],
        starExports: [],
      });
    });

    it('record a controller without a name, open at its imported base', () => {
      expect(
        factsOf(
          'x.controller.ts',
          `
            import { Controller, Get } from '@nestjs/common';
            import { Base } from './base';
            @Controller('x')
            export default class extends Base { @Get('own') own() {} }
          `,
        ),
      ).toEqual({
        classes: [
          {
            exportedAs: ['default'],
            base: { source: './base', name: 'Base' },
            names: ['own'],
            routes: [
              {
                handlerName: 'own',
                handlerRange: { startLine: 5, startCol: 60, endLine: 5, endCol: 68 },
                httpMethod: 'GET',
                decoratorName: 'Get',
                routePath: 'own',
              },
            ],
          },
        ],
        controllers: [
          {
            prefix: 'x',
            lineNumber: 5,
            redeclared: ['own'],
            claimed: ['GET /x/own'],
            base: { source: './base', name: 'Base' },
          },
        ],
        reexports: [],
        starExports: [],
      });
    });

    it.each([
      ['export const answer = 42;', 'answer'],
      ['export class Plain { run() {} }', 'Plain'],
      ['export class Failure extends Error { code() {} }', 'Failure'],
      ['export default class extends Error { code() {} }', 'default'],
    ])(
      'records the explicit runtime value in %s even without an inheritable class',
      (source, name) => {
        expect(factsOf('plain.ts', source)).toEqual({
          classes: [],
          controllers: [],
          reexports: [],
          starExports: [],
          explicitValueExports: [name],
        });
      },
    );

    it.each([
      { label: 'an exported class', keyword: 'export class' },
      { label: 'a class that is not exported', keyword: 'class' },
    ])('give $label the line of its name', ({ keyword }) => {
      // The decorator is part of the class node only when nothing exports it.
      const source = [
        "import { Controller } from '@nestjs/common';",
        "import { Base } from './base';",
        "@Controller('x')",
        `${keyword} XController extends Base {}`,
      ].join('\n');
      const { tree, parsedImports } = parse('x.ts', source);

      const lineOf = (lineOffset?: number) =>
        extractNestInheritanceFacts(tree, 'x.ts', parsedImports, lineOffset)?.controllers.map(
          (controller) => controller.lineNumber,
        );

      expect(lineOf()).toEqual([4]);
      // An embedded script block starts further down its file.
      expect(lineOf(20)).toEqual([24]);
    });

    it('count the lines of a handler range from the top of the file', () => {
      const source = [
        "import { Get } from '@nestjs/common';",
        'export class Base {',
        "  @Get('ping')",
        '  ping() {',
        '    return 1;',
        '  }',
        '}',
      ].join('\n');
      const { tree, parsedImports } = parse('base.ts', source);

      const rangesOf = (lineOffset?: number) =>
        extractNestInheritanceFacts(tree, 'base.ts', parsedImports, lineOffset)?.classes.flatMap(
          (cls) => cls.routes.map((route) => route.handlerRange),
        );

      expect(rangesOf()).toEqual([{ startLine: 4, startCol: 2, endLine: 6, endCol: 3 }]);
      // Further down for an embedded script block; the columns do not move.
      expect(rangesOf(20)).toEqual([{ startLine: 24, startCol: 2, endLine: 26, endCol: 3 }]);
    });

    it('record a barrel that declares no class', () => {
      expect(factsOf('index.ts', "export * from './a';\nexport { B as C } from './b';")).toEqual({
        classes: [],
        controllers: [],
        reexports: [{ name: 'C', source: './b', imported: 'B' }],
        starExports: ['./a'],
      });
    });
  });
});

describe('shared Nest inheritance lookups', () => {
  it.each(['unrelated', 'inherited'])(
    'shares work for same-line mounts with distinct %s overrides',
    (kind) => {
      const size = 64;
      const names = Array.from({ length: size }, (_, i) => `handler${i}`);
      const base = factsOf(
        'base.ts',
        `export class Base { ${names.map((name) => `@Get('${name}') ${name}() {}`).join(' ')} }`,
      );
      const mounts = factsOf(
        'controllers.ts',
        `import { Base } from './base'; ${names.map((name, i) => `@Controller('same') class C${i} extends Base { ${kind === 'inherited' ? name : 'local' + i}() {} }`).join(' ')}`,
      );
      expect(mounts.controllers).toHaveLength(size);
      let pathReads = 0;
      const classes = base.classes.map((cls) => ({
        ...cls,
        routes: cls.routes.map((route) => ({
          ...route,
          get routePath() {
            pathReads++;
            return route.routePath;
          },
        })),
      }));
      let checks = 0;
      const has = Set.prototype.has;
      let rows: ReturnType<typeof resolveNestInheritedRoutes>;
      try {
        Set.prototype.has = function (value) {
          checks++;
          return has.call(this, value);
        };
        rows = resolveNestInheritedRoutes(
          [
            { filePath: 'base.ts', facts: { ...base, classes } },
            { filePath: 'controllers.ts', facts: mounts },
          ],
          () => ['base.ts'],
        );
      } finally {
        Set.prototype.has = has;
      }
      expect(new Set(rows.map((row) => row.handlerName))).toEqual(new Set(names));
      expect(rows).toHaveLength(size);
      expect(pathReads + checks).toBeLessThan(24 * size);
    },
  );

  it.each([false, true])(
    'keeps ordered fallback origins at a shared site (reversed: %s)',
    (reverse) => {
      const mounts = [
        'class A extends Base { first() {} }',
        'class B extends Other {}',
        'class C extends Base {}',
        'class D extends Base { first() {} second() {} }',
        'class E extends Base { first() {} unrelated() {} }',
        'class F extends Other { other() {} }',
      ];
      if (reverse) mounts.reverse();
      const rows = inherited({
        'base.ts': `class Parent { @Get('x') root() {} }
        export class Base extends Parent { @Get('x') first() {} @Get('x') second() {} }
        export class Other extends Parent { @Get('x') other() {} }`,
        'controllers.ts': `import { Base, Other } from './base'; ${mounts.map((mount) => `@Controller('same') ${mount}`).join(' ')}`,
      });
      expect(rows.map((row) => row.handlerName)).toEqual(
        reverse ? ['root', 'second', 'first', 'other'] : ['second', 'other', 'first', 'root'],
      );
    },
  );

  it.each([false, true])(
    'shares fallback probes across dense override sets (one exception per controller: %s)',
    (exception) => {
      const size = 64;
      const half = size / 2;
      const names = Array.from({ length: size }, (_, i) => 'h' + i);
      const paths = Array.from({ length: size }, (_, i) => 'p' + i);
      let nameReads = 0;
      const facts = names.flatMap((name, i) =>
        paths.flatMap((routePath, j) =>
          (i + j) % 3 === 2
            ? []
            : [
                {
                  get handlerName() {
                    nameReads++;
                    return name;
                  },
                  httpMethod: 'GET',
                  decoratorName: 'Get',
                  handlerRange: { startLine: i + 1, startCol: 0, endLine: i + 1, endCol: 1 },
                  routePath,
                },
              ],
        ),
      );
      const controllers = names.map((_, i) => ({
        base: { source: 'base', name: 'Base' },
        prefix: 'c' + i,
        lineNumber: i + 1,
        redeclared: [
          ...names.slice(0, half).filter((_, h) => !exception || h !== i % half),
          names[half + (i % half)],
        ],
        claimed: ['GET /c' + i + '/' + paths[i]],
      }));
      const files = [
        {
          filePath: 'base',
          facts: {
            classes: [{ name: 'Base', exportedAs: ['Base'], names, routes: facts }],
            controllers: [],
            reexports: [],
            starExports: [],
          },
        },
        { filePath: 'mounts', facts: { classes: [], controllers, reexports: [], starExports: [] } },
      ];
      let membershipChecks = 0;
      const has = Set.prototype.has;
      let selected: ReturnType<typeof resolveNestInheritedRoutes>;
      try {
        Set.prototype.has = function (value) {
          membershipChecks++;
          return has.call(this, value);
        };
        selected = resolveNestInheritedRoutes(files, (_from, source) => [source]);
      } finally {
        Set.prototype.has = has;
      }
      const sortedPaths = paths
        .map((path, j) => ({ path, j }))
        .sort((a, b) => a.path.localeCompare(b.path));
      const expected = controllers.flatMap((controller, i) => {
        const masked = new Set(controller.redeclared);
        return sortedPaths
          .filter(({ j }) => j !== i)
          .map(({ path, j }) => [
            i + 1,
            path,
            names.find((name, h) => !masked.has(name) && (h + j) % 3 !== 2),
          ]);
      });
      expect(selected.map((row) => [row.lineNumber, row.routePath, row.handlerName])).toEqual(
        expected,
      );
      const overrides = controllers.reduce((n, controller) => n + controller.redeclared.length, 0);
      expect(nameReads + membershipChecks).toBeLessThan(
        6 * (facts.length + overrides + selected.length),
      );
    },
  );

  it.each([true, false])(
    'compares star exports by binding identity (default expression: %s)',
    (snapshot) => {
      const leaf = factsOf('leaf.ts', CRUD);
      const cls = {
        ...leaf.classes[0],
        exportedAs: ['Crud', 'default'],
        ...(snapshot ? { defaultExpression: true as const } : {}),
      };
      const modules = [
        { filePath: 'leaf.ts', facts: { ...leaf, classes: [cls] } },
        {
          filePath: 'original.ts',
          facts: factsOf('original.ts', "export { Crud as Base } from './leaf'"),
        },
        {
          filePath: 'copy.ts',
          facts: factsOf('copy.ts', "export { default as Base } from './leaf'"),
        },
        {
          filePath: 'index.ts',
          facts: factsOf('index.ts', "export * from './original'; export * from './copy'"),
        },
        {
          filePath: 'x.ts',
          facts: factsOf('x.ts', controller("import { Base } from './index';", 'Base')),
        },
      ];
      const resolve = (_file: string, spec: string) => [spec.slice(2) + '.ts'];
      expect(resolveNestInheritedRoutes(modules, resolve)).toHaveLength(snapshot ? 0 : 3);
      // A snapshot is still a usable class value when reached directly.
      modules[4] = {
        filePath: 'x.ts',
        facts: factsOf('x.ts', controller("import { Base } from './copy';", 'Base')),
      };
      expect(resolveNestInheritedRoutes(modules, resolve)).toHaveLength(3);
    },
  );

  it('retains declaration order for distinct route strings that compare equally', () => {
    const routes = inherited({
      'base.ts': `import {Get} from '@nestjs/common';
        export class Base { @Get('é') first() {} @Get('é') second() {} }`,
      'app.ts': controller("import { Base } from './base';", 'Base'),
    });
    expect(routes.map((route) => route.handlerName)).toEqual(['first', 'second']);
  });

  it('reads each declaration once across controllers mounting progressively deeper bases', () => {
    const count = 128;
    let nameReads = 0;
    let routeReads = 0;
    const classes = Array.from({ length: count }, (_, i) => ({
      get name() {
        nameReads++;
        return 'L' + i;
      },
      exportedAs: ['L' + i],
      base: i ? { local: 'L' + (i - 1) } : undefined,
      names: ['ping'],
      get routes() {
        routeReads++;
        return [
          {
            handlerName: 'ping',
            httpMethod: 'GET',
            routePath: 'v' + i,
            decoratorName: 'Get',
            handlerRange: { startLine: i + 1, startCol: 0, endLine: i + 1, endCol: 4 },
          },
        ];
      },
    }));
    const controllers = classes.map((_, i) => ({
      lineNumber: i + 1,
      prefix: 'c' + i,
      base: { source: 'base', name: 'L' + i },
      claimed: [],
      redeclared: [],
    }));
    const routes = resolveNestInheritedRoutes(
      [
        { filePath: 'base', facts: { classes, controllers: [], reexports: [], starExports: [] } },
        {
          filePath: 'controllers',
          facts: { controllers, classes: [], reexports: [], starExports: [] },
        },
      ],
      (_f, s) => [s],
    );
    expect(routes.map((x) => x.routePath)).toEqual(classes.map((_, i) => 'v' + i));
    expect(nameReads + routeReads).toBeLessThanOrEqual(8 * count);
  });

  it('solves shared star diamonds and cycles with one reachable export', () => {
    const leaf = factsOf('base.ts', CRUD);
    const files = [{ filePath: 'base.ts', facts: leaf }];
    const count = 64;
    let targetReads = 0;
    for (let i = 0; i < count; i++) {
      const previous = i === 0 ? 'base.ts' : 'b' + (i - 1);
      for (const side of ['l', 'r'])
        files.push({
          filePath: side + i,
          facts: {
            classes: [],
            controllers: [],
            reexports: [],
            starExports: [previous, 'b' + i],
          },
        });
      files.push({
        filePath: 'b' + i,
        facts: { classes: [], reexports: [], starExports: ['l' + i, 'r' + i], controllers: [] },
      });
      files.push({
        filePath: 'c' + i,
        facts: {
          classes: [],
          reexports: [],
          starExports: [],
          controllers: [
            {
              lineNumber: 1,
              prefix: 'x',
              base: { source: 'b' + i, name: 'Crud' },
              redeclared: [],
              claimed: [],
            },
          ],
        },
      });
    }
    const routes = resolveNestInheritedRoutes(files, (_f, s) => {
      targetReads++;
      return [s];
    });
    expect(routes).toHaveLength(count * 3);
    expect(targetReads).toBeLessThanOrEqual(7 * count);
  });
});
