/**
 * The global prefix a NestJS application serves its controllers under.
 *
 * `nest-decorator-routes.test.ts` pins what one controller file yields, and
 * `nest-inherited-routes.test.ts` the handlers joined across files. This suite
 * pins the mount: the facts `extractNestInheritanceFacts` records about
 * applications and modules, joined by `resolveNestGlobalPrefixes`.
 *
 * Where a case describes an application NestJS can run, the expected URLs were
 * checked against a running NestJS 12.5.0 application: each listed URL answers
 * and the others return 404. The cases under "keeps the URL it has" are the
 * opposite kind: bootstraps whose prefix the join cannot prove. NestJS serves
 * most of them under a prefix all the same, and a few cannot run at all. They
 * pin that the join then leaves every route where it was rather than choose.
 */
import { describe, expect, it, vi } from 'vitest';
import type Parser from 'tree-sitter';
import { parseNestFixture as parse } from '../helpers/nest-fixture-parser.js';
import {
  extractNestInheritanceFacts,
  extractNestRoutes,
  isNestDecoratorRoute,
} from '../../src/core/ingestion/languages/typescript/nest.js';
import { createLexicalBindings } from '../../src/core/ingestion/route-extractors/lexical-bindings.js';
import { resolveNestGlobalPrefixes } from '../../src/core/ingestion/route-extractors/nest-global-prefix.js';
import {
  NestClassLookup,
  resolveNestInheritedRoutes,
  type NestInheritanceFacts,
} from '../../src/core/ingestion/route-extractors/nest-inherited-routes.js';
import { normalizeExtractedRoutePath } from '../../src/core/ingestion/route-extractors/route-path.js';
import { resolverFor } from '../helpers/relative-import-resolver.js';
import type { ExtractedDecoratorRoute } from '../../src/core/ingestion/workers/parse-worker.js';

type Sources = Record<string, string>;
type NestFile = { filePath: string; facts: NestInheritanceFacts };

function factsOf(filePath: string, source: string) {
  const { tree, parsed } = parse(filePath, source);
  return extractNestInheritanceFacts(
    tree,
    filePath,
    parsed.parsedImports,
    0,
    createLexicalBindings(parsed, 0, tree.rootNode),
  );
}

const url = (route: ExtractedDecoratorRoute) =>
  `${route.httpMethod} ${normalizeExtractedRoutePath(route.routePath, route.prefix ?? null)}`;

/** A project's routes before any mount, and how its applications re-mount one. */
function project(sources: Sources, resolveImportTargets = resolverFor(sources)) {
  const files: NestFile[] = Object.entries(sources).flatMap(([filePath, source]) => {
    const facts = factsOf(filePath, source);
    return facts ? [{ filePath, facts }] : [];
  });
  const lookup = new NestClassLookup(
    new Map(files.map((file) => [file.filePath, file.facts])),
    resolveImportTargets,
  );
  const routes = [
    ...Object.entries(sources).flatMap(([filePath, source]) =>
      extractNestRoutes(parse(filePath, source).tree, filePath),
    ),
    ...resolveNestInheritedRoutes(files, resolveImportTargets, lookup),
  ];
  const remount = resolveNestGlobalPrefixes(
    files,
    lookup,
    resolveImportTargets,
    isNestDecoratorRoute,
  );
  return { routes, remount };
}

/** What the graph ends up with: every file's routes, the inherited ones, then the mounts. */
function mountedRoutes(sources: Sources, resolveImportTargets = resolverFor(sources)) {
  const { routes, remount } = project(sources, resolveImportTargets);
  return remount ? routes.flatMap(remount) : routes;
}

const served = (sources: Sources) => mountedRoutes(sources).map(url).sort();

const CATS = `
  import { Controller, Get, Post } from '@nestjs/common';

  @Controller('cats')
  export class CatsController {
    @Get()
    list() {}

    @Get(':id')
    one() {}

    @Post()
    create() {}
  }
`;
const CATS_RELATIVE = ['GET /cats', 'GET /cats/:id', 'POST /cats'];
const CATS_UNDER_API = ['GET /api/cats', 'GET /api/cats/:id', 'POST /api/cats'];

const APP_MODULE = `
  import { Module } from '@nestjs/common';
  import { CatsController } from './cats.controller';

  @Module({ controllers: [CatsController] })
  export class AppModule {}
`;

/** A bootstrap file whose function body is `body`. */
const bootstrap = (body: string, imports = '') => `
  import { NestFactory } from '@nestjs/core';
  import { AppModule } from './app.module';
  ${imports}

  async function bootstrap() {
    ${body}
  }
  bootstrap();
`;

/** An application that sets its prefix with `call`, in the one shape the join reads. */
const application = (call: string, imports = '') =>
  bootstrap(
    `const app = await NestFactory.create(AppModule);
     ${call}
     await app.listen(3000);`,
    imports,
  );

/** The cats application, started by `main`. */
const cats = (main: string, extra: Sources = {}): Sources => ({
  'main.ts': main,
  'app.module.ts': APP_MODULE,
  'cats.controller.ts': CATS,
  ...extra,
});

describe('NestJS global prefix', () => {
  describe('serves a controller under the prefix of its application', () => {
    it('joins the prefix to the routes of a controller the root module lists', () => {
      expect(served(cats(application(`app.setGlobalPrefix('api');`)))).toEqual(CATS_UNDER_API);
    });

    it.each([
      ['a slash on each side', `app.setGlobalPrefix('/api/');`, 'api'],
      ['a prefix of two segments', `app.setGlobalPrefix('api/v1');`, 'api/v1'],
      ['a template without substitution', 'app.setGlobalPrefix(`api`);', 'api'],
      ['an optional call', `app?.setGlobalPrefix('api');`, 'api'],
      [
        'a call on the cast application',
        `(app as INestApplication).setGlobalPrefix('api');`,
        'api',
      ],
    ])('reads %s', (_label, call, prefix) => {
      expect(served(cats(application(call)))).toEqual(
        CATS_RELATIVE.map((route) => route.replace(' /', ` /${prefix}/`)),
      );
    });

    it.each([
      ['an empty prefix', `''`],
      ['a prefix that is one slash', `'/'`],
    ])('adds nothing for %s', (_label, argument) => {
      expect(served(cats(application(`app.setGlobalPrefix(${argument});`)))).toEqual(CATS_RELATIVE);
    });

    it('reaches a controller through the modules the root module imports', () => {
      expect(
        served({
          'main.ts': application(`app.setGlobalPrefix('api');`),
          'app.module.ts': `
            import { Module } from '@nestjs/common';
            import { CatsModule } from './cats/cats.module';
            import { HealthController } from './health.controller';

            @Module({ imports: [CatsModule], controllers: [HealthController] })
            export class AppModule {}
          `,
          'health.controller.ts': `
            import { Controller, Get } from '@nestjs/common';
            @Controller('health')
            export class HealthController { @Get() check() {} }
          `,
          'cats/cats.module.ts': `
            import { Module } from '@nestjs/common';
            import { CatsController } from './cats.controller';

            @Module({ controllers: [CatsController] })
            export class CatsModule {}
          `,
          'cats/cats.controller.ts': CATS,
        }),
      ).toEqual([...CATS_UNDER_API, 'GET /api/health'].sort());
    });

    it('mounts a controller without a path at the prefix', () => {
      expect(
        served(
          cats(application(`app.setGlobalPrefix('api');`), {
            'cats.controller.ts': `
              import { Controller, Get } from '@nestjs/common';
              @Controller()
              export class CatsController {
                @Get() index() {}
                @Get('ping') ping() {}
              }
            `,
          }),
        ),
      ).toEqual(['GET /api', 'GET /api/ping']);
    });

    it('mounts a controller under the prefix at each of its paths', () => {
      expect(
        served(
          cats(application(`app.setGlobalPrefix('api');`), {
            'crud.ts': `
              import { Get } from '@nestjs/common';
              export class Crud { @Get(':id') one() {} }
            `,
            'cats.controller.ts': `
              import { Controller, Get } from '@nestjs/common';
              import { Crud } from './crud';

              @Controller(['cats', 'kittens'])
              export class CatsController extends Crud { @Get() list() {} }
            `,
          }),
        ),
      ).toEqual(['GET /api/cats', 'GET /api/cats/:id', 'GET /api/kittens', 'GET /api/kittens/:id']);
    });

    it('reads a generic create() call, which the grammar nests under its await', () => {
      const main = bootstrap(
        `const app = await NestFactory.create<NestExpressApplication>(AppModule, new ExpressAdapter(), {
           rawBody: true,
         });
         app.setGlobalPrefix('api');
         await app.listen(3000);`,
        `import { ExpressAdapter, type NestExpressApplication } from '@nestjs/platform-express';`,
      );
      expect(served(cats(main))).toEqual(CATS_UNDER_API);
    });

    it('follows the decorators and the factory through import aliases', () => {
      expect(
        served({
          'main.ts': `
            import { Controller as Ctl, Get, Module as Mod } from '@nestjs/common';
            import { NestFactory as Factory } from '@nestjs/core';

            @Ctl('cats')
            export class CatsController { @Get() list() {} }

            @Mod({ controllers: [CatsController] })
            export class AppModule {}

            async function bootstrap() {
              let app = await Factory.create(AppModule);
              app.setGlobalPrefix('api');
              await app.listen(3000);
            }
            bootstrap();
          `,
        }),
      ).toEqual(['GET /api/cats']);
    });

    it('withholds the bootstrap prefix after handing the app to an external configurator', () => {
      const main = application(
        `app.setGlobalPrefix('api'); configure(app);`,
        `import { configure } from 'prefix-package';`,
      );
      expect(served(cats(main))).toEqual(CATS_RELATIVE);
    });

    it('leaves the application usable by the packages it is handed to', () => {
      const main = application(
        `app.setGlobalPrefix('api');
         app.useWebSocketAdapter(new WsAdapter(app));
         SwaggerModule.setup('docs', app, SwaggerModule.createDocument(app, {}));
         app.useLogger(app.get(Logger));`,
        `import { Logger } from '@nestjs/common';
         import { WsAdapter } from '@nestjs/platform-ws';
         import { SwaggerModule } from '@nestjs/swagger';`,
      );
      expect(served(cats(main))).toEqual(CATS_UNDER_API);
    });

    it('moves the routes a controller inherits from another file with its own', () => {
      expect(
        served(
          cats(application(`app.setGlobalPrefix('api', { exclude: ['dogs'] });`), {
            'app.module.ts': `
              import { Module } from '@nestjs/common';
              import { CatsController, DogsController } from './cats.controller';

              @Module({ controllers: [CatsController, DogsController] })
              export class AppModule {}
            `,
            'crud.ts': `
              import { Get } from '@nestjs/common';
              export class Crud {
                @Get() list() {}
                @Get(':id') one() {}
              }
            `,
            'cats.controller.ts': `
              import { Controller, Get } from '@nestjs/common';
              import { Crud } from './crud';

              @Controller('cats')
              export class CatsController extends Crud { @Get('own') own() {} }

              @Controller('dogs')
              export class DogsController extends Crud {}
            `,
          }),
        ),
      ).toEqual([
        'GET /api/cats',
        'GET /api/cats/:id',
        'GET /api/cats/own',
        'GET /api/dogs/:id',
        'GET /dogs',
      ]);
    });

    it('reads an application written in JavaScript', () => {
      expect(
        served({
          'main.js': `
            import { NestFactory } from '@nestjs/core';
            import { AppModule } from './app.module';

            async function bootstrap() {
              const app = await NestFactory.create(AppModule);
              app.setGlobalPrefix('api');
              await app.listen(3000);
            }
            bootstrap();
          `,
          'app.module.js': `
            import { Module } from '@nestjs/common';
            import { CatsController } from './cats.controller';

            @Module({ controllers: [CatsController] })
            export class AppModule {}
          `,
          'cats.controller.js': `
            import { Controller, Get } from '@nestjs/common';

            @Controller('cats')
            export class CatsController {
              @Get()
              list() {}
            }
          `,
        }),
      ).toEqual(['GET /api/cats']);
    });
  });

  describe('exclude', () => {
    /** One controller per excluded path, and one the prefix applies to. */
    const withExclude = (exclude: string, imports = '') =>
      cats(application(`app.setGlobalPrefix('api', { exclude: ${exclude} });`, imports), {
        'cats.controller.ts': `
          import { All, Controller, Get, Post } from '@nestjs/common';

          @Controller('health')
          export class CatsController {
            @Get() check() {}
            @Get('live') live() {}
            @Get('live/deep') deep() {}
            @Post('live') push() {}
            @All('any') any() {}
          }
        `,
      });
    const under = (...excluded: string[]) =>
      [
        '* /health/any',
        'GET /health',
        'GET /health/live',
        'GET /health/live/deep',
        'POST /health/live',
      ]
        .map((route) => (excluded.includes(route) ? route : route.replace(' /', ' /api/')))
        .sort();

    it.each([
      ['the path as written', `['health']`],
      ['a leading slash', `['/health']`],
      ['a trailing slash', `['health/']`],
      ['another letter case', `['HEALTH']`],
    ])('keeps a route out of the prefix by %s', (_label, exclude) => {
      expect(served(withExclude(exclude))).toEqual(under('GET /health'));
    });

    it('excludes one path for every method, and none of the paths below it', () => {
      expect(served(withExclude(`['health/live']`))).toEqual(
        under('GET /health/live', 'POST /health/live'),
      );
    });

    it('excludes a route at the one path of its controller an entry names', () => {
      expect(
        served(
          cats(application(`app.setGlobalPrefix('api', { exclude: ['kittens'] });`), {
            'cats.controller.ts': `
              import { Controller, Get } from '@nestjs/common';

              @Controller(['cats', 'kittens'])
              export class CatsController {
                @Get() list() {}
                @Get(':id') one() {}
              }
            `,
          }),
        ),
      ).toEqual(['GET /api/cats', 'GET /api/cats/:id', 'GET /api/kittens/:id', 'GET /kittens']);
    });

    it('excludes only the method a { path, method } entry names', () => {
      expect(
        served(
          withExclude(
            `[{ path: 'health/live', method: RequestMethod.POST }]`,
            `import { RequestMethod } from '@nestjs/common';`,
          ),
        ),
      ).toEqual(under('POST /health/live'));
    });

    it('excludes every method for RequestMethod.ALL', () => {
      expect(
        served(
          withExclude(
            `[{ path: 'health/live', method: RequestMethod.ALL }]`,
            `import { RequestMethod } from '@nestjs/common';`,
          ),
        ),
      ).toEqual(under('GET /health/live', 'POST /health/live'));
    });

    it('leaves an @All() route under the prefix when the entry names a method', () => {
      // Nest compares the two RequestMethod values, and ALL is not GET.
      expect(
        served(
          withExclude(
            `[{ path: 'health/any', method: RequestMethod.GET }]`,
            `import { RequestMethod } from '@nestjs/common';`,
          ),
        ),
      ).toEqual(under());
    });

    it('excludes an @All() route by a string entry', () => {
      expect(served(withExclude(`['health/any']`))).toEqual(under('* /health/any'));
    });

    it.each([
      ['a wildcard', `['health/{*rest}']`],
      ['a legacy wildcard', `['health/(.*)']`],
    ])('keeps the routes %s may match where they are', (_label, exclude) => {
      // path-to-regexp decides which of these the pattern matches, and its
      // syntax changed between the versions Nest ships. Every route that starts
      // with the pattern's literal text stays; a route elsewhere takes the prefix.
      const sources = withExclude(exclude);
      sources['app.module.ts'] = `
        import { Module } from '@nestjs/common';
        import { CatsController } from './cats.controller';
        import { DogsController } from './dogs.controller';

        @Module({ controllers: [CatsController, DogsController] })
        export class AppModule {}
      `;
      sources['dogs.controller.ts'] = `
        import { Controller, Get } from '@nestjs/common';
        @Controller('dogs')
        export class DogsController { @Get() list() {} }
      `;
      expect(served(sources)).toEqual([
        '* /health/any',
        'GET /api/dogs',
        'GET /health',
        'GET /health/live',
        'GET /health/live/deep',
        'POST /health/live',
      ]);
    });

    it('excludes exactly one required parameter segment', () => {
      expect(served(withExclude(`['health/:probe']`))).toEqual(
        under('* /health/any', 'GET /health/live', 'POST /health/live'),
      );
    });

    it.each([
      ['a parameter', `[':probe']`],
      ['a slash and a parameter', `['/:probe']`],
    ])('matches one route segment with %s', (_label, exclude) => {
      expect(served(withExclude(exclude))).toEqual(under('GET /health'));
    });

    it('tells a route below an excluded segment from a route beside it', () => {
      // `wild/{*rest}` ends a segment before its wildcard, `glue{*rest}` continues one.
      const controller = (path: string) => `
        @Controller('${path}')
        export class ${path[0].toUpperCase()}${path.slice(1)}Controller { @Get() list() {} }
      `;
      const paths = ['wild', 'wildcard', 'glue', 'glued'];
      const names = paths.map((path) => `${path[0].toUpperCase()}${path.slice(1)}Controller`);
      expect(
        served({
          'main.ts': application(
            `app.setGlobalPrefix('api', { exclude: ['wild/{*rest}', 'glue{*rest}'] });`,
          ),
          'app.module.ts': `
            import { Module } from '@nestjs/common';
            import { ${names.join(', ')} } from './controllers';

            @Module({ controllers: [${names.join(', ')}] })
            export class AppModule {}
          `,
          'controllers.ts': `
            import { Controller, Get } from '@nestjs/common';
            ${paths.map(controller).join('')}
          `,
        }),
      ).toEqual(['GET /api/wildcard', 'GET /glue', 'GET /glued', 'GET /wild']);
    });

    it.each([
      ['a variable in the list', `[HEALTH]`],
      ['a spread list', `[...PROBES]`],
      ['a list held in a variable', `PROBES`],
      ['an entry without a method', `[{ path: 'health' }]`],
      ['an entry with a version', `[{ path: 'health', method: RequestMethod.GET, version: '1' }]`],
      ['a method that is not RequestMethod', `[{ path: 'health', method: Verb.GET }]`],
    ])('reads no prefix at all next to %s', (_label, exclude) => {
      expect(
        served(
          withExclude(
            exclude,
            `import { RequestMethod } from '@nestjs/common';
             const HEALTH = 'health';
             const PROBES = ['health'];
             const Verb = RequestMethod;`,
          ),
        ),
      ).toEqual(under(...under().map(unprefixed)));
    });
  });

  describe('several applications', () => {
    const SHARED = `
      import { Module } from '@nestjs/common';
      import { CatsController } from './cats.controller';

      @Module({ controllers: [CatsController] })
      export class SharedModule {}
    `;
    /** An application whose root module imports the shared one. */
    const sharing = (name: string, prefixCall: string) => `
      import { Module } from '@nestjs/common';
      import { NestFactory } from '@nestjs/core';
      import { SharedModule } from './shared.module';

      @Module({ imports: [SharedModule] })
      export class ${name}Module {}

      async function bootstrap() {
        const app = await NestFactory.create(${name}Module);
        ${prefixCall}
        await app.listen(3000);
      }
      bootstrap();
    `;
    const shared = (mains: Sources): Sources => ({
      ...mains,
      'shared.module.ts': SHARED,
      'cats.controller.ts': `
        import { Controller, Get } from '@nestjs/common';
        @Controller('cats')
        export class CatsController { @Get() list() {} }
      `,
    });

    it('serves a shared controller under the prefix of each application', () => {
      expect(
        served(
          shared({
            'admin.ts': sharing('Admin', `app.setGlobalPrefix('admin');`),
            'public.ts': sharing('Public', `app.setGlobalPrefix('public');`),
          }),
        ),
      ).toEqual(['GET /admin/cats', 'GET /public/cats']);
    });

    it('keeps the URL an application without a prefix serves the controller at', () => {
      expect(
        served(
          shared({
            'admin.ts': sharing('Admin', `app.setGlobalPrefix('admin');`),
            'plain.ts': sharing('Plain', ''),
          }),
        ),
      ).toEqual(['GET /admin/cats', 'GET /cats']);
    });

    it('yields one URL when two applications agree on it', () => {
      expect(
        served(
          shared({
            'main.ts': sharing('Main', `app.setGlobalPrefix('api');`),
            'export-openapi.ts': sharing('Script', `app.setGlobalPrefix('/api/');`),
          }),
        ),
      ).toEqual(['GET /api/cats']);
    });

    it('leaves a controller no root module reaches where it is', () => {
      expect(
        served(
          cats(application(`app.setGlobalPrefix('api');`), {
            'cats.controller.spec.ts': `
              import { Controller, Get } from '@nestjs/common';
              @Controller('fixture')
              export class FixtureController { @Get() list() {} }
            `,
          }),
        ),
      ).toEqual([...CATS_UNDER_API, 'GET /fixture'].sort());
    });

    it('leaves two controllers of one file alone when they share a prefix and not an application', () => {
      // Their routes carry the same file and prefix, so nothing tells them apart.
      expect(
        served(
          cats(application(`app.setGlobalPrefix('api');`), {
            'cats.controller.ts': `
              import { Controller, Get } from '@nestjs/common';

              @Controller('cats')
              export class CatsController { @Get() list() {} }

              @Controller('cats')
              export class StrayController { @Get('stray') stray() {} }
            `,
          }),
        ),
      ).toEqual(['GET /cats', 'GET /cats/stray']);
    });
  });

  describe('module lists', () => {
    /** A root module with these `imports`, over one module per controller. */
    const rooted = (imports: string, extraImports = '') =>
      cats(application(`app.setGlobalPrefix('api');`), {
        'app.module.ts': `
          import { Module, forwardRef } from '@nestjs/common';
          import { RouterModule } from '@nestjs/core';
          import { CatsModule } from './modules';
          ${extraImports}

          @Module({ imports: [${imports}] })
          export class AppModule {}
        `,
        'modules.ts': `
          import { Module } from '@nestjs/common';
          import { CatsController } from './cats.controller';

          @Module({ controllers: [CatsController] })
          export class CatsModule {
            static forRoot() {
              return { module: CatsModule };
            }
          }

          export const EXTRA = [CatsModule];
        `,
      });

    it.each([
      ['a forwardRef', `forwardRef(() => CatsModule)`],
      ['a module beside a dynamic one', `ConfigModule.forRoot(), CatsModule`],
    ])('reads %s', (_label, imports) => {
      expect(served(rooted(imports, `import { ConfigModule } from '@nestjs/config';`))).toEqual(
        CATS_UNDER_API,
      );
    });

    it('reads a module imported through a barrel', () => {
      const sources = rooted(`CatsModule`);
      sources['app.module.ts'] = sources['app.module.ts'].replace(`'./modules'`, `'./barrel'`);
      sources['barrel/index.ts'] = `export * from '../modules';`;
      expect(served(sources)).toEqual(CATS_UNDER_API);
    });

    it.each([
      ['a dynamic module', `CatsModule.forRoot()`],
      ['a spread list', `...EXTRA`],
      ['a conditional', `process.env.CATS ? CatsModule : CatsModule`],
      ['a forwardRef with a block body', `forwardRef(() => { return CatsModule; })`],
    ])('does not look behind %s', (_label, imports) => {
      // The entry hides the classes it stands for; their routes stay where they are.
      expect(served(rooted(imports, `import { EXTRA } from './modules';`))).toEqual(CATS_RELATIVE);
    });

    it('ends on modules that import each other', () => {
      const sources = rooted(`forwardRef(() => CatsModule)`);
      sources['modules.ts'] = `
        import { Module, forwardRef } from '@nestjs/common';
        import { AppModule } from './app.module';
        import { CatsController } from './cats.controller';

        @Module({ imports: [forwardRef(() => AppModule)], controllers: [CatsController] })
        export class CatsModule {}
      `;
      expect(served(sources)).toEqual(CATS_UNDER_API);
    });

    it('keeps every route of an application that registers module paths', () => {
      // RouterModule puts a path between the prefix and the controller's.
      expect(
        served(
          rooted(`CatsModule, RouterModule.register([{ path: 'admin', module: CatsModule }])`),
        ),
      ).toEqual(CATS_RELATIVE);
    });

    it.each([
      ['metadata held in a variable', `@Module(METADATA)`],
      ['a spread in the metadata', `@Module({ ...METADATA, controllers: [CatsController] })`],
      ['a list written twice', `@Module({ controllers: [], controllers: [CatsController] })`],
      ['a shorthand list', `@Module({ controllers })`],
      ['a list held in a variable', `@Module({ controllers: LIST })`],
    ])('lists nothing for %s', (_label, decorator) => {
      expect(
        served(
          cats(application(`app.setGlobalPrefix('api');`), {
            'app.module.ts': `
              import { Module } from '@nestjs/common';
              import { CatsController } from './cats.controller';

              const LIST = [CatsController];
              const controllers = LIST;
              const METADATA = { controllers: LIST };

              ${decorator}
              export class AppModule {}
            `,
          }),
        ),
      ).toEqual(CATS_RELATIVE);
    });

    it.each([
      ['forwardRef', `forwardRef(() => CatsModule)`, CATS_RELATIVE],
      ['RouterModule', `CatsModule, RouterModule.register([])`, CATS_UNDER_API],
    ])('reads a %s that is not the NestJS one as any other call', (_label, imports, expected) => {
      const sources = rooted(imports);
      sources['app.module.ts'] = sources['app.module.ts']
        .replace(`import { Module, forwardRef } from '@nestjs/common';`, '')
        .replace(
          `import { RouterModule } from '@nestjs/core';`,
          `import { Module } from '@nestjs/common';
           import { RouterModule, forwardRef } from './di';`,
        );
      expect(served(sources)).toEqual(expected);
    });

    it('ignores a Module decorator that is not the NestJS one', () => {
      expect(
        served(
          cats(application(`app.setGlobalPrefix('api');`), {
            'app.module.ts': `
              import { Module } from './di';
              import { CatsController } from './cats.controller';

              @Module({ controllers: [CatsController] })
              export class AppModule {}
            `,
          }),
        ),
      ).toEqual(CATS_RELATIVE);
    });
  });

  describe('keeps the URL it has when the prefix is not proven', () => {
    it.each([
      [
        'a second call',
        `const app = await NestFactory.create(AppModule);
         app.setGlobalPrefix('first');
         app.setGlobalPrefix('api');`,
      ],
      [
        'a call under a condition',
        `const app = await NestFactory.create(AppModule);
         if (process.env.PREFIX !== 'off') app.setGlobalPrefix('api');`,
      ],
      [
        'a call in a nested block',
        `const app = await NestFactory.create(AppModule);
         { app.setGlobalPrefix('api'); }`,
      ],
      [
        'a call in a callback',
        `const app = await NestFactory.create(AppModule);
         process.nextTick(() => { app.setGlobalPrefix('api'); });`,
      ],
      [
        'a call chained on the awaited value',
        `const app = (await NestFactory.create(AppModule)).setGlobalPrefix('api');`,
      ],
      [
        'a call chained with another',
        `const app = await NestFactory.create(AppModule);
         app.setGlobalPrefix('api').enableShutdownHooks();`,
      ],
      [
        'a call through a subscript',
        `const app = await NestFactory.create(AppModule);
         app['setGlobalPrefix']('api');`,
      ],
      [
        'the method taken without a call',
        `const app = await NestFactory.create(AppModule);
         app.setGlobalPrefix('api');
         const set = app.setGlobalPrefix;`,
      ],
      [
        'a prefix held in a constant',
        `const app = await NestFactory.create(AppModule);
         app.setGlobalPrefix(PREFIX);`,
      ],
      [
        'a template with a substitution',
        'const app = await NestFactory.create(AppModule);\n app.setGlobalPrefix(`${PREFIX}/v1`);',
      ],
      [
        'a spread argument',
        `const app = await NestFactory.create(AppModule);
         app.setGlobalPrefix(...ARGS);`,
      ],
      [
        'options held in a variable',
        `const app = await NestFactory.create(AppModule);
         app.setGlobalPrefix('api', OPTIONS);`,
      ],
      [
        'an option other than exclude',
        `const app = await NestFactory.create(AppModule);
         app.setGlobalPrefix('api', { exclude: [], strict: true });`,
      ],
      [
        'a promise callback',
        `await NestFactory.create(AppModule).then((app) => { app.setGlobalPrefix('api'); });`,
      ],
      [
        'a binding assigned again',
        `let app = await NestFactory.create(AppModule);
         app.setGlobalPrefix('api');
         app = await NestFactory.create(AppModule);`,
      ],
      [
        'an alias of the application',
        `const app = await NestFactory.create(AppModule);
         app.setGlobalPrefix('api');
         const server = app;`,
      ],
      [
        'an application that is returned',
        `const app = await NestFactory.create(AppModule);
         app.setGlobalPrefix('api');
         return app;`,
      ],
      [
        'an application stored on an object',
        `const app = await NestFactory.create(AppModule);
         app.setGlobalPrefix('api');
         holder.app = app;`,
      ],
      [
        'a helper of the same file',
        `const app = await NestFactory.create(AppModule);
         app.setGlobalPrefix('api');
         configure(app);`,
      ],
      [
        'a helper of the repository',
        `const app = await NestFactory.create(AppModule);
         app.setGlobalPrefix('api');
         setupApp(app);`,
      ],
      [
        'a callee that shadows an import',
        `const app = await NestFactory.create(AppModule);
         app.setGlobalPrefix('api');
         const hand = (SwaggerModule) => SwaggerModule.setup(app);`,
      ],
      [
        'a call whose result is returned',
        `const app = await NestFactory.create(AppModule);
         return app.setGlobalPrefix('api');`,
      ],
      [
        'a helper under a namespace import',
        `const app = await NestFactory.create(AppModule);
         app.setGlobalPrefix('api');
         helpers.setupApp(app);`,
      ],
      [
        'a destructured application',
        `const { app } = { app: await NestFactory.create(AppModule) };
         app.setGlobalPrefix('api');`,
      ],
      [
        'a root module that is a call',
        `const app = await NestFactory.create(AppModule.forRoot());
         app.setGlobalPrefix('api');`,
      ],
    ])('for %s', (_label, body) => {
      const main = bootstrap(
        body,
        `import { SwaggerModule } from '@nestjs/swagger';
         import { setupApp } from './setup-app';
         import * as helpers from './setup-app';
         const PREFIX = 'api';
         const ARGS = ['api'];
         const OPTIONS = {};
         const holder = {};
         const configure = (application) => application.enableCors();`,
      );
      expect(
        served(
          cats(main, { 'setup-app.ts': `export function setupApp(app) { app.enableCors(); }` }),
        ),
      ).toEqual(CATS_RELATIVE);
    });

    it('reads no prefix from a call written above the declaration', () => {
      // `var` hoists the name, not the value: this call throws before any
      // application exists. Hoisting must not tie it to the binding below.
      const main = bootstrap(
        `app.setGlobalPrefix('api');
         var app = await NestFactory.create(AppModule);`,
      );
      expect(served(cats(main))).toEqual(CATS_RELATIVE);
    });

    it('keeps it for an application another function creates', () => {
      // `create()` holds the NestFactory call; nothing ties its result to this binding.
      const main = bootstrap(
        `const app = await create();
         app.setGlobalPrefix('api');`,
        `const create = () => NestFactory.create(AppModule);`,
      );
      expect(served(cats(main))).toEqual(CATS_RELATIVE);
    });

    it.each([
      ['createMicroservice', `NestFactory.createMicroservice(AppModule)`],
      ['createApplicationContext', `NestFactory.createApplicationContext(AppModule)`],
      ['a factory that is not NestFactory', `Factory.create(AppModule)`],
      ['a NestFactory under a namespace import', `core.NestFactory.create(AppModule)`],
    ])('reads no application in %s', (_label, creation) => {
      const main = bootstrap(
        `const app = await ${creation};
         app.setGlobalPrefix('api');`,
        `import * as core from '@nestjs/core';
         import { Factory } from './factory';`,
      );
      expect(served(cats(main))).toEqual(CATS_RELATIVE);
    });

    it('reads no application from a NestFactory that is not the import', () => {
      const main = `
        import { NestFactory } from '@nestjs/core';
        import { AppModule } from './app.module';

        async function bootstrap(NestFactory) {
          const app = await NestFactory.create(AppModule);
          app.setGlobalPrefix('api');
        }
      `;
      expect(served(cats(main))).toEqual(CATS_RELATIVE);
    });

    it('reads no application whose root module is not the module-level class', () => {
      const main = `
        import { NestFactory } from '@nestjs/core';
        import { AppModule } from './app.module';

        async function bootstrap(AppModule) {
          const app = await NestFactory.create(AppModule);
          app.setGlobalPrefix('api');
        }
      `;
      expect(served(cats(main))).toEqual(CATS_RELATIVE);
    });

    it('reads no application from a type-only NestFactory', () => {
      const main = `
        import type { NestFactory } from '@nestjs/core';
        import { AppModule } from './app.module';
        declare const factory: typeof NestFactory;

        async function bootstrap() {
          const app = await NestFactory.create(AppModule);
          app.setGlobalPrefix('api');
        }
      `;
      expect(served(cats(main))).toEqual(CATS_RELATIVE);
    });

    it('ignores a prefix set on another value of the same name', () => {
      const main = bootstrap(
        `const app = await NestFactory.create(AppModule);
         const configure = (app) => { app.setGlobalPrefix('other'); };
         app.setGlobalPrefix('api');
         await app.listen(3000);`,
      );
      expect(served(cats(main))).toEqual(CATS_UNDER_API);
    });

    it('ignores a look-alike object', () => {
      const main = bootstrap(
        `lookalike.setGlobalPrefix('other');
         const app = await NestFactory.create(AppModule);
         app.setGlobalPrefix('api');
         await app.listen(3000);`,
        `const lookalike = { setGlobalPrefix(prefix) { return prefix; } };`,
      );
      expect(served(cats(main))).toEqual(CATS_UNDER_API);
    });
  });

  describe('facts', () => {
    it('are plain data, so they survive the worker and cache boundary', () => {
      const facts = factsOf(
        'main.ts',
        `
          import { Module, RequestMethod } from '@nestjs/common';
          import { NestFactory } from '@nestjs/core';
          import { SwaggerModule } from '@nestjs/swagger';
          import { CatsModule } from './cats.module';
          import { HealthController } from './health.controller';

          @Module({ imports: [CatsModule], controllers: [HealthController] })
          export class AppModule {}

          async function bootstrap() {
            const app = await NestFactory.create(AppModule);
            app.setGlobalPrefix('api', {
              exclude: ['health', { path: 'metrics', method: RequestMethod.GET }],
            });
            SwaggerModule.setup('docs', app, {});
          }
        `,
      );

      expect(JSON.parse(JSON.stringify(facts))).toEqual(facts);
      expect(facts).toEqual({
        classes: [
          {
            name: 'AppModule',
            exportedAs: ['AppModule'],
            names: [],
            routes: [],
            module: {
              controllers: [{ source: './health.controller', name: 'HealthController' }],
              imports: [{ source: './cats.module', name: 'CatsModule' }],
            },
          },
        ],
        controllers: [],
        reexports: [],
        starExports: [],
        applications: [
          {
            root: { local: 'AppModule' },
            globalPrefix: {
              prefix: 'api',
              exclude: [{ path: 'health' }, { path: 'metrics', method: 'GET' }],
            },
            handedTo: ['@nestjs/swagger'],
          },
        ],
      });
    });

    it('record the prefix of a controller and the module paths of a module', () => {
      const facts = factsOf(
        'cats.module.ts',
        `
          import { Controller, Get, Module } from '@nestjs/common';
          import { RouterModule } from '@nestjs/core';

          @Controller('cats')
          export class CatsController { @Get() list() {} }

          @Module({ imports: [RouterModule.register([])], controllers: [CatsController] })
          export class CatsModule {}
        `,
      );
      expect(
        facts?.classes.map(({ name, controllerPrefixes, module }) => ({
          name,
          controllerPrefixes,
          module,
        })),
      ).toEqual([
        { name: 'CatsController', controllerPrefixes: ['cats'], module: undefined },
        {
          name: 'CatsModule',
          controllerPrefixes: undefined,
          module: { controllers: [{ local: 'CatsController' }], imports: [], routed: true },
        },
      ]);
    });

    it.each([
      [
        'every prefix of a controller that declares several',
        `['cats', 'kittens']`,
        ['cats', 'kittens'],
      ],
      ['no prefix for a controller with an empty list of paths', '[]', undefined],
      ['no prefix for a controller with a path it cannot read', `['cats', PATH]`, undefined],
    ])('record %s', (_label, paths, prefixes) => {
      // One prefix per path its routes are emitted under, and none where they are not.
      const facts = factsOf(
        'cats.controller.ts',
        `
          import { Controller, Get } from '@nestjs/common';
          import { Crud } from './crud';
          @Controller(${paths})
          export class CatsController extends Crud { @Get() list() {} }
        `,
      );
      expect(
        facts?.classes.map(({ name, controllerPrefixes }) => [name, controllerPrefixes]),
      ).toEqual([['CatsController', prefixes]]);
    });

    it('record an application without a prefix as an application all the same', () => {
      expect(
        factsOf('main.ts', bootstrap(`const app = await NestFactory.create(AppModule);`)),
      ).toEqual({
        classes: [],
        controllers: [],
        reexports: [],
        starExports: [],
        applications: [{ root: { source: './app.module', name: 'AppModule' } }],
      });
    });

    it('record nothing about applications without lexical bindings', () => {
      const { tree, parsed } = parse('main.ts', application(`app.setGlobalPrefix('api');`));
      expect(extractNestInheritanceFacts(tree, 'main.ts', parsed.parsedImports)).toBeUndefined();
    });

    it('record no module for a class that only carries the name', () => {
      // The cheap gate lets the file in; the import decides.
      expect(
        factsOf(
          'plain.ts',
          `
            import { Module } from './di';
            @Module({ controllers: [] })
            export class PlainModule {}
          `,
        )?.classes,
      ).toEqual([]);
    });
  });

  describe('the join', () => {
    it('answers nothing for a project without an application', () => {
      expect(
        project({ 'app.module.ts': APP_MODULE, 'cats.controller.ts': CATS }).remount,
      ).toBeUndefined();
    });

    it('returns a route it does not move as the same object', () => {
      const { routes, remount } = project(
        cats(application(`app.setGlobalPrefix('api', { exclude: ['cats'] });`)),
      );
      if (!remount) throw new Error('the application re-mounts no route');
      const [excluded] = routes.filter((route) => url(route) === 'GET /cats');
      expect(remount(excluded)).toEqual([excluded]);
      expect(remount(excluded)[0]).toBe(excluded);
    });

    it('returns a route another extractor found in a controller file as it is', () => {
      const { routes, remount } = project(cats(application(`app.setGlobalPrefix('api');`)));
      if (!remount) throw new Error('the application re-mounts no route');
      const [listed] = routes.filter((route) => url(route) === 'GET /cats');
      expect(remount(listed).map(url)).toEqual(['GET /api/cats']);
      // Same file, same prefix, same verb: only its provenance says it is not a NestJS route.
      const foreign: ExtractedDecoratorRoute = { ...listed, source: 'dispatch-guard' };
      expect(remount(foreign)).toEqual([foreign]);
      expect(remount(foreign)[0]).toBe(foreign);
    });

    it('answers nothing when the lists of an application name no controller', () => {
      const sources = cats(application(`app.setGlobalPrefix('api');`), {
        'app.module.ts': `
          import { Module } from '@nestjs/common';
          import { Crud } from './crud';

          @Module({ controllers: [Crud] })
          export class AppModule {}
        `,
        'crud.ts': `
          import { Get } from '@nestjs/common';
          export class Crud { @Get() list() {} }
        `,
      });
      expect(project(sources).remount).toBeUndefined();
    });

    it('records the prefix a moved route had, and none on a route it left in place', () => {
      // The routes phase matches a consumer that holds the mount in its base URL by it.
      const routes = mountedRoutes(
        cats(application(`app.setGlobalPrefix('api', { exclude: ['cats'] });`)),
      );
      expect(routes.map((route) => [url(route), route.prefix, route.unmountedPrefix])).toEqual([
        ['GET /cats', 'cats', undefined],
        ['GET /api/cats/:id', 'api/cats', 'cats'],
        ['POST /cats', 'cats', undefined],
      ]);
    });

    it('resolves each module once, however many applications and branches reach it', () => {
      const count = 96;
      const sources: Sources = {
        'leaf.ts': `
          import { Controller, Get, Module } from '@nestjs/common';
          @Controller('leaf')
          export class LeafController { @Get() list() {} }
          @Module({ controllers: [LeafController] })
          export class LeafModule {}
        `,
      };
      for (let i = 0; i < count; i++) {
        // A chain, and a second branch from every module straight to the leaf.
        const next = i + 1 < count ? `M${i + 1}` : 'LeafModule';
        const from = i + 1 < count ? `./m${i + 1}` : './leaf';
        sources[`m${i}.ts`] = `
          import { Module } from '@nestjs/common';
          import { ${next} } from '${from}';
          import { LeafModule as Leaf } from './leaf';
          @Module({ imports: [${next}, Leaf] })
          export class M${i} {}
        `;
        sources[`main${i}.ts`] = `
          import { NestFactory } from '@nestjs/core';
          import { M0 } from './m0';
          async function bootstrap() {
            const app = await NestFactory.create(M0);
            app.setGlobalPrefix('api');
            await app.listen(3000);
          }
          bootstrap();
        `;
      }
      const resolve = vi.fn(resolverFor(sources));
      expect(mountedRoutes(sources, resolve).map(url)).toEqual(['GET /api/leaf']);
      // One resolution per import specifier of the project: two per module, one per application.
      expect(resolve.mock.calls.length).toBeLessThanOrEqual(3 * count);
    });

    it('walks the modules of a root once for all the applications that share it', () => {
      const count = 64;
      let listReads = 0;
      const modules = Array.from({ length: count }, (_, i) => ({
        name: `M${i}`,
        exportedAs: [],
        names: [],
        routes: [],
        get module() {
          listReads++;
          return { controllers: [], imports: i + 1 < count ? [{ local: `M${i + 1}` }] : [] };
        },
      }));
      const files: NestFile[] = [
        {
          filePath: 'app.ts',
          facts: {
            classes: modules,
            controllers: [],
            reexports: [],
            starExports: [],
            applications: Array.from({ length: count }, () => ({ root: { local: 'M0' } })),
          },
        },
      ];
      const lookup = new NestClassLookup(new Map([['app.ts', files[0].facts]]), () => []);
      expect(
        resolveNestGlobalPrefixes(files, lookup, () => [], isNestDecoratorRoute),
      ).toBeUndefined();
      expect(listReads).toBeLessThanOrEqual(4 * count);
    });

    it('asks one question per route, whatever the number of controllers', () => {
      const count = 256;
      let prefixReads = 0;
      const classes = Array.from({ length: count }, (_, i) => ({
        name: `C${i}`,
        exportedAs: [`C${i}`],
        names: [],
        routes: [],
        get controllerPrefixes() {
          prefixReads++;
          return [`c${i}`];
        },
      }));
      const files: NestFile[] = [
        {
          filePath: 'controllers.ts',
          facts: { classes, controllers: [], reexports: [], starExports: [] },
        },
        {
          filePath: 'main.ts',
          facts: {
            classes: [
              {
                name: 'AppModule',
                exportedAs: [],
                names: [],
                routes: [],
                module: {
                  controllers: classes.map(({ name }) => ({ source: './controllers', name })),
                  imports: [],
                },
              },
            ],
            controllers: [],
            reexports: [],
            starExports: [],
            applications: [
              { root: { local: 'AppModule' }, globalPrefix: { prefix: 'api', exclude: [] } },
            ],
          },
        },
      ];
      const resolve = (_from: string, specifier: string) =>
        specifier === './controllers' ? ['controllers.ts'] : [];
      const lookup = new NestClassLookup(
        new Map(files.map((file) => [file.filePath, file.facts])),
        resolve,
      );
      const remount = resolveNestGlobalPrefixes(files, lookup, resolve, isNestDecoratorRoute);
      if (!remount) throw new Error('the application re-mounts no route');
      const built = prefixReads;
      const routes = classes.map((_, i) => ({
        filePath: 'controllers.ts',
        routePath: '/',
        httpMethod: 'GET',
        decoratorName: 'Get',
        lineNumber: i + 1,
        prefix: `c${i}`,
      }));
      expect(routes.flatMap(remount).map(url)).toEqual(classes.map((_, i) => `GET /api/c${i}`));
      expect(built).toBeLessThanOrEqual(4 * count);
      // Mounting a route reads no controller again.
      expect(prefixReads).toBe(built);
    });
  });
});

/** `GET /health` for `GET /api/health`: the route, wherever it is mounted. */
function unprefixed(route: string) {
  return route.replace(' /api/', ' /');
}

describe('NestJS application startup and ownership', () => {
  it.each([
    ['registration at init', `await app.init(); app.setGlobalPrefix('api');`],
    [
      'registration through escaped identifiers',
      String.raw`await \u0061pp.\u0069nit(); app.setGlobalPrefix('api');`,
    ],
    [
      'an earlier startup and return',
      `if (plain) { await app.listen(0); return; } app.setGlobalPrefix('api');`,
    ],
    [
      'fluent URI versioning',
      `app.setGlobalPrefix('api'); app.useGlobalGuards().enableVersioning({ type: VersioningType.URI, defaultVersion: '2' });`,
    ],
    [
      'an escaped fluent application',
      `app.setGlobalPrefix('api'); const other = app.useGlobalGuards(); other.enableVersioning({ type: VersioningType.URI, defaultVersion: '2' });`,
    ],
    [
      'a locally shadowed exclusion enum',
      `const RequestMethod = { GET: 1 as const }; app.setGlobalPrefix('api', { exclude: [{path: 'cats', method: RequestMethod.GET}] });`,
    ],
    ['a prefix with an interior double slash', `app.setGlobalPrefix('api//internal');`],
  ])('keeps the controller-relative fallback for %s', (_label, body) => {
    const main = application(
      body,
      `import { RequestMethod, VersioningType } from '@nestjs/common';`,
    );
    expect(served(cats(main))).toEqual(CATS_RELATIVE);
  });

  it('mounts a controller reached only through a local const array spread', () => {
    const sources = cats(application(`app.setGlobalPrefix('api');`));
    sources['app.module.ts'] = APP_MODULE.replace(
      '@Module(',
      'const controllers = [CatsController];\n@Module(',
    ).replace('controllers: [CatsController]', 'controllers: [...controllers]');
    expect(served(sources)).toEqual(CATS_UNDER_API);
  });

  it.each([
    ['a local const array spread', 'const list = [CatsController];', '[...list]'],
    ['a computed list', 'function controllers() { return [CatsController]; }', 'controllers()'],
    [
      'mutation through an escaped identifier',
      String.raw`@Controller('first') class First {} const list = [First]; \u006cist.push(CatsController);`,
      '[...list]',
    ],
    [
      'an array populated before registration',
      'const list = []; list.push(CatsController);',
      '[...list]',
    ],
  ])('retains the relative mount of a second application using %s', (_label, setup, list) => {
    const sources = cats(application(`app.setGlobalPrefix('api');`));
    sources['plain.ts'] = `
      import { Module, Controller } from '@nestjs/common';
      import { NestFactory } from '@nestjs/core';
      import { CatsController } from './cats.controller';
      ${setup}
      @Module({ controllers: ${list} }) class Plain {}
      async function start() { const app = await NestFactory.create(Plain); await app.listen(0); }
    `;
    expect(served(sources)).toEqual([...CATS_RELATIVE, ...CATS_UNDER_API].sort());
  });

  it('retains the relative route of a second factory call with an unresolved root', () => {
    const sources = cats(application(`app.setGlobalPrefix('api');`));
    sources['plain.ts'] = `
      import { NestFactory } from '@nestjs/core';
      import { AppModule } from './app.module';
      function root() { return AppModule; }
      async function start() { const app = await NestFactory.create(root()); await app.listen(0); }
    `;
    expect(served(sources)).toEqual([...CATS_RELATIVE, ...CATS_UNDER_API].sort());
  });

  it('scans application references once for multiple bindings in one bootstrap', () => {
    const count = 48;
    const source = bootstrap(
      Array.from(
        { length: count },
        (_, i) =>
          `const app${i} = await NestFactory.create(AppModule); app${i}.setGlobalPrefix('api');`,
      ).join('\n'),
    );
    const { tree, parsed } = parse('main.ts', source);
    const bindings = createLexicalBindings(parsed, 0, tree.rootNode);
    const proto: Parser.SyntaxNode = Object.getPrototypeOf(Object.getPrototypeOf(tree.rootNode));
    const scans = vi.spyOn(proto, 'descendantsOfType');
    try {
      const facts = extractNestInheritanceFacts(tree, 'main.ts', parsed.parsedImports, 0, bindings);
      expect(facts?.applications?.filter((app) => app.globalPrefix?.prefix === 'api')).toHaveLength(
        count,
      );
      const referenceScans = scans.mock.calls.filter(
        ([types]) => Array.isArray(types) && types.includes('shorthand_property_identifier'),
      );
      expect(referenceScans.length).toBeLessThanOrEqual(1);
    } finally {
      scans.mockRestore();
    }
  });
});

/** An application of one module listing `controllers`, set up with `setup`. */
function versioned(setup: string, controllers: string, names: string, extra: Sources = {}) {
  return {
    'main.ts': application(
      setup,
      `import { VersioningType, VERSION_NEUTRAL } from '@nestjs/common';
       const TYPE = VersioningType.URI;
       const OPTIONS = { type: VersioningType.URI };
       const PREFIX = 'v';
       const DEFAULT = '1';`,
    ),
    'app.module.ts': `
      import { Module } from '@nestjs/common';
      import { ${names} } from './controllers';

      @Module({ controllers: [${names}] })
      export class AppModule {}
    `,
    'controllers.ts': controllers,
    ...extra,
  };
}

describe('NestJS URI versioning', () => {
  it('keeps distinct versions of the same path through several imported classes and aliases', () => {
    const sources = versioned(
      'app.enableVersioning({ type: VersioningType.URI });',
      `import { Controller, Get, Version } from '@nestjs/common';
       import { Parent } from './base';
       @Controller(['cats', 'kittens'])
       export class Cats extends Parent {
         @Version([]) @Get('list') disabled() {}
         @Version('3') @Get('item') current() {}
       }`,
      'Cats',
      {
        'base.ts': `import { Get, Version } from '@nestjs/common';
          class Base {
            @Version('1') @Get('list') legacy() {}
            @Version('1') @Get('item') first() {}
          }
          export class Parent extends Base {
            @Version('2') @Get('item') second() {}
          }`,
      },
    );
    expect(
      mountedRoutes(sources)
        .map((r) => [url(r), r.handlerName])
        .sort(),
    ).toEqual([
      ['GET /v1/cats/item', 'first'],
      ['GET /v1/cats/list', 'legacy'],
      ['GET /v1/kittens/item', 'first'],
      ['GET /v1/kittens/list', 'legacy'],
      ['GET /v2/cats/item', 'second'],
      ['GET /v2/kittens/item', 'second'],
      ['GET /v3/cats/item', 'current'],
      ['GET /v3/kittens/item', 'current'],
    ]);
  });

  it('serves no default versions even when a wildcard exclusion cannot be evaluated', () => {
    const sources = versioned(
      `app.enableVersioning({ type: VersioningType.URI, defaultVersion: [] });
       app.setGlobalPrefix('api', { exclude: ['cats/{*rest}'] });`,
      `import { Controller, Get } from '@nestjs/common';
       @Controller(['cats', 'kittens'])
       export class Cats { @Get('x') x() {} }`,
      'Cats',
    );
    expect(served(sources)).toEqual([]);
  });

  // Every expected list below was checked against a running NestJS 12.5.0
  // application: each URL answers, and the URL without the version does not.
  const CATS_AND_DOGS = `
    import { Controller, Get, Version, VERSION_NEUTRAL } from '@nestjs/common';

    @Controller({ path: 'cats', version: '1' })
    export class CatsController {
      @Get('list') list() {}
      @Version('2') @Get('list') listV2() {}
      @Version(['3', '4']) @Get('many') many() {}
      @Version(VERSION_NEUTRAL) @Get('health') health() {}
    }

    @Controller('dogs')
    export class DogsController {
      @Get('list') list() {}
    }
  `;

  it('puts the version of the handler, else of the controller, else the default between prefix and path', () => {
    const sources = versioned(
      `app.setGlobalPrefix('api');
       app.enableVersioning({ type: VersioningType.URI, defaultVersion: '9' });`,
      CATS_AND_DOGS,
      'CatsController, DogsController',
    );
    expect(served(sources)).toEqual([
      'GET /api/cats/health',
      'GET /api/v1/cats/list',
      'GET /api/v2/cats/list',
      'GET /api/v3/cats/many',
      'GET /api/v4/cats/many',
      'GET /api/v9/dogs/list',
    ]);
  });

  it('tells apart two handlers of one path by their versions', () => {
    const routes = mountedRoutes(
      versioned(
        `app.setGlobalPrefix('api');
         app.enableVersioning();`,
        CATS_AND_DOGS,
        'CatsController, DogsController',
      ),
    );
    const handlerOf = (target: string) =>
      routes.filter((route) => url(route) === target).map((route) => route.handlerName);
    expect([handlerOf('GET /api/v1/cats/list'), handlerOf('GET /api/v2/cats/list')]).toEqual([
      ['list'],
      ['listV2'],
    ]);
    // Without a default version, a controller that declares none keeps no segment.
    expect(handlerOf('GET /api/dogs/list')).toEqual(['list']);
  });

  it('versions the routes of an application without a prefix', () => {
    expect(
      served(
        versioned(
          `app.enableVersioning();`,
          `import { Controller, Get } from '@nestjs/common';
           @Controller({ path: 'np', version: '1' })
           export class NpController { @Get('x') x() {} }`,
          'NpController',
        ),
      ),
    ).toEqual(['GET /v1/np/x']);
  });

  it('distinguishes an omitted global prefix from an unreadable one under URI versioning', () => {
    const enable = `app.enableVersioning({ type: VersioningType.URI, defaultVersion: '2' });`;
    const sources = versioned(enable, CATS, 'CatsController');
    expect(factsOf('main.ts', sources['main.ts'])?.applications).toEqual([
      {
        root: { source: './app.module', name: 'AppModule' },
        versioning: { prefix: 'v', defaultVersions: ['2'] },
      },
    ]);
    expect(served(sources)).toEqual(['GET /v2/cats', 'GET /v2/cats/:id', 'POST /v2/cats']);
    const dynamic = versioned(
      `app.setGlobalPrefix(process.env.BASE); ${enable}`,
      CATS,
      'CatsController',
    );
    expect(served(dynamic)).toEqual(CATS_RELATIVE);
  });

  it('reads empty versions as Nest does where they are written', () => {
    expect(
      served(
        versioned(
          `app.setGlobalPrefix('api');
           app.enableVersioning({ type: VersioningType.URI, defaultVersion: '9' });`,
          `import { Controller, Get, Version } from '@nestjs/common';
           @Controller({ path: 'ea', version: [] })
           export class EaController { @Get('x') x() {} @Version('3') @Get('y') y() {} }
           @Controller({ path: 'es', version: '' })
           export class EsController { @Get('x') x() {} }
           @Controller({ path: 'eh', version: '1' })
           export class EhController { @Version('') @Get('x') x() {} @Version([]) @Get('y') y() {} }
           @Controller('ed')
           export class EdController { @Get('x') x() {} }`,
          'EaController, EsController, EhController, EdController',
        ),
      ),
    ).toEqual([
      // An empty string adds no segment on a controller and yields to the controller's
      // version on a handler; an empty list serves nothing.
      'GET /api/es/x',
      'GET /api/v1/eh/x',
      'GET /api/v3/ea/y',
      'GET /api/v9/ed/x',
    ]);
  });

  it.each([
    ['an empty list', 'defaultVersion: []', ['GET /api/v2/dl/y']],
    ['an empty string', "defaultVersion: ''", ['GET /api/dl/x', 'GET /api/v2/dl/y']],
  ])('reads a default version that is %s', (_label, option, expected) => {
    expect(
      served(
        versioned(
          `app.setGlobalPrefix('api');
           app.enableVersioning({ type: VersioningType.URI, ${option} });`,
          `import { Controller, Get, Version } from '@nestjs/common';
           @Controller('dl')
           export class DlController { @Get('x') x() {} @Version('2') @Get('y') y() {} }`,
          'DlController',
        ),
      ),
    ).toEqual(expected);
  });

  it.each([
    [
      'a loop it breaks out of',
      `for (const step of [1, 2]) { if (step > 1) break; if (step < 0) continue; }`,
    ],
    ['a switch it breaks out of', `switch (process.env.MODE) { case 'a': break; default: break; }`],
    ['a labelled statement it leaves', `checks: { if (process.env.SKIP) break checks; }`],
  ])('reads versioning enabled after %s', (_label, jump) => {
    expect(
      served(
        versioned(
          `app.setGlobalPrefix('api');
           ${jump}
           app.enableVersioning();`,
          `import { Controller, Get } from '@nestjs/common';
           @Controller({ path: 'lb', version: '1' })
           export class LbController { @Get('x') x() {} }`,
          'LbController',
        ),
      ),
    ).toEqual(['GET /api/v1/lb/x']);
  });

  it('reads the bootstrap after a guard that returns before the application exists', () => {
    const sources = versioned(
      '',
      `import { Controller, Get } from '@nestjs/common';
       @Controller({ path: 'gr', version: '1' })
       export class GrController { @Get('x') x() {} }`,
      'GrController',
    );
    sources['main.ts'] = bootstrap(
      `if (process.env.NO_SERVER) return;
       const app = await NestFactory.create(AppModule);
       app.setGlobalPrefix('api');
       app.enableVersioning();
       await app.listen(3000);`,
    );
    expect(served(sources)).toEqual(['GET /api/v1/gr/x']);
  });

  it('reads a prefix set after a loop it breaks out of, without versioning', () => {
    expect(
      served(
        versioned(
          `for (const step of [1, 2]) { if (step > 1) break; }
           app.setGlobalPrefix('api');`,
          `import { Controller, Get } from '@nestjs/common';
           @Controller('pl')
           export class PlController { @Get('x') x() {} }`,
          'PlController',
        ),
      ),
    ).toEqual(['GET /api/pl/x']);
  });

  it('reads Version, VERSION_NEUTRAL and VersioningType through a namespace import', () => {
    const sources = versioned(
      '',
      `import { Controller, Get } from '@nestjs/common';
       import * as common from '@nestjs/common';
       @Controller({ path: 'ns', version: common.VERSION_NEUTRAL })
       export class NsController { @common.Version('5') @Get('x') x() {} @Get('y') y() {} }
       @Controller('nd')
       export class NdController { @Get('x') x() {} }`,
      'NsController, NdController',
    );
    sources['main.ts'] = application(
      `app.setGlobalPrefix('api');
       app.enableVersioning({
         type: common.VersioningType.URI,
         defaultVersion: common.VERSION_NEUTRAL,
       });`,
      `import * as common from '@nestjs/common';`,
    );
    expect(served(sources)).toEqual(['GET /api/nd/x', 'GET /api/ns/y', 'GET /api/v5/ns/x']);
  });

  it('keeps Nest versions when unrelated decorators also use the name Version', () => {
    const sources = versioned(
      `app.setGlobalPrefix('api');
       app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });`,
      `import { Controller, Get, Version as ApiVersion } from '@nestjs/common';
       import * as common from '@nestjs/common';
       import * as validation from 'validation-lib';
       const local = { Version: (_mode: string) => () => {} };
       @Controller('dogs')
       export class DogsController {
         @validation.Version('strict') @Get('list') list() {}
       }
       @Controller({ path: 'cats', version: '2' })
       export class CatsController {
         @local.Version('strict') @Get('list') list() {}
         @validation.Version('strict') @common.Version('3') @Get('one') one() {}
         @validation.Version('strict') @ApiVersion('4') @Get('two') two() {}
       }`,
      'DogsController, CatsController',
    );
    expect(served(sources)).toEqual([
      'GET /api/v1/dogs/list',
      'GET /api/v2/cats/list',
      'GET /api/v3/cats/one',
      'GET /api/v4/cats/two',
    ]);
  });

  it.each([
    `const common = require('@nestjs/common');`,
    `import common = require('@nestjs/common');`,
    String.raw`import * as common from '@nestjs/c\u006fmmon';`,
  ])('recognizes a Nest namespace loaded with %s', (load) => {
    const sources = versioned(
      `app.setGlobalPrefix('api'); app.enableVersioning();`,
      `import { Controller, Get } from '@nestjs/common';
       ${load}
       const local = { Version: (_mode: string) => () => {} };
       function unrelated() { const local = require('@nestjs/common'); }
       @Controller({ path: 'cats', version: '2' })
       export class CatsController {
         @local.Version('strict') @Get('list') list() {}
         @common.Version('3') @Get('one') one() {}
         @common.Version(common.VERSION_NEUTRAL) @Get('all') all() {}
       }`,
      'CatsController',
    );
    expect(served(sources)).toEqual([
      'GET /api/cats/all',
      'GET /api/v2/cats/list',
      'GET /api/v3/cats/one',
    ]);
  });

  it('recognizes a required VERSION_NEUTRAL without a handler override', () => {
    const sources = versioned(
      `app.setGlobalPrefix('api');
       app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });`,
      `import { Controller, Get } from '@nestjs/common';
       const common = require('@nestjs/common');
       @Controller({ path: 'cats', version: common.VERSION_NEUTRAL })
       export class CatsController { @Get('all') all() {} }`,
      'CatsController',
    );
    expect(served(sources)).toEqual(['GET /api/cats/all']);
  });

  it('reads versioning enabled before the prefix as after it', () => {
    expect(
      served(
        versioned(
          `app.enableVersioning({ type: VersioningType.URI });
           app.setGlobalPrefix('api');`,
          `import { Controller, Get } from '@nestjs/common';
           @Controller({ path: 'cats', version: '1' })
           export class CatsController { @Get('x') x() {} }`,
          'CatsController',
        ),
      ),
    ).toEqual(['GET /api/v1/cats/x']);
  });

  it.each([
    ['without versioning', ''],
    [
      'under header versioning',
      `app.enableVersioning({ type: VersioningType.HEADER, header: 'X-Api-Version' });`,
    ],
  ])('mounts two controllers of one file and one path %s, whatever their versions', (_l, call) => {
    expect(
      served(
        versioned(
          `app.setGlobalPrefix('api'); ${call}`,
          `import { Controller, Get } from '@nestjs/common';
           @Controller({ path: 'cats', version: '1' })
           export class CatsV1Controller { @Get('x') x() {} }
           @Controller({ path: 'cats', version: '2' })
           export class CatsV2Controller { @Get('y') y() {} }`,
          'CatsV1Controller, CatsV2Controller',
        ),
      ),
    ).toEqual(['GET /api/cats/x', 'GET /api/cats/y']);
  });

  it('reads option keys written with escapes', () => {
    expect(
      served(
        versioned(
          String.raw`app.setGlobalPrefix('api', { \u0065xclude: ['esc/health'] });
           app.enableVersioning({ type: VersioningType.URI, pr\u0065fix: false });`,
          String.raw`import { Controller, Get } from '@nestjs/common';
           @Controller({ \u0070ath: 'esc', \u0076ersion: '2' })
           export class EscController {
             @Get('x') x() {}
             @Get('health') health() {}
           }
           // The path key written twice, once escaped: refused, as any repeated key is.
           @Controller({ path: 'first', \u0070ath: 'second' })
           export class TwiceController { @Get('x') x() {} }`,
          'EscController, TwiceController',
        ),
      ),
    ).toEqual(['GET /2/esc/health', 'GET /api/2/esc/x']);
  });

  it('versions an application that may return after enabling versioning', () => {
    expect(
      served(
        versioned(
          `app.enableVersioning();
           if (process.env.SKIP) return;`,
          `import { Controller, Get } from '@nestjs/common';
           @Controller({ path: 'er', version: '1' })
           export class ErController { @Get('x') x() {} }`,
          'ErController',
        ),
      ),
    ).toEqual(['GET /v1/er/x']);
  });

  it('reads @Version in a JavaScript controller', () => {
    const { 'controllers.ts': _typescript, ...sources } = versioned(
      `app.setGlobalPrefix('api'); app.enableVersioning();`,
      '',
      'JsController',
    );
    sources['controllers.js'] = `
      import { Controller, Get, Version } from '@nestjs/common';
      @Controller({ path: 'js', version: '1' })
      export class JsController {
        @Version('2')
        @Get('x')
        x() {}
        @Get('y')
        y() {}
      }
    `;
    expect(served(sources)).toEqual(['GET /api/v1/js/y', 'GET /api/v2/js/x']);
  });

  it('serves a controller under the versioning of each application', () => {
    const sources = versioned(
      `app.setGlobalPrefix('api');
       app.enableVersioning();`,
      `import { Controller, Get } from '@nestjs/common';
       @Controller({ path: 'cats', version: '1' })
       export class CatsController { @Get('x') x() {} }`,
      'CatsController',
    );
    // A second application of the same module, without versioning.
    sources['worker.ts'] = bootstrap(
      `const app = await NestFactory.create(AppModule);
       app.setGlobalPrefix('api');
       await app.listen(3001);`,
    );
    expect(served(sources)).toEqual(['GET /api/cats/x', 'GET /api/v1/cats/x']);
  });

  it.each([
    ['a prefix of its own', `prefix: 'version-'`, 'GET /api/version-5/cats/x'],
    ['no prefix', 'prefix: false', 'GET /api/5/cats/x'],
  ])('writes the version with %s', (_label, option, expected) => {
    expect(
      served(
        versioned(
          `app.setGlobalPrefix('api');
           app.enableVersioning({ type: VersioningType.URI, ${option} });`,
          `import { Controller, Get } from '@nestjs/common';
           @Controller({ path: 'cats', version: '5' })
           export class CatsController { @Get('x') x() {} }`,
          'CatsController',
        ),
      ),
    ).toEqual([expected]);
  });

  it('keeps the version of an excluded route, without the prefix', () => {
    expect(
      served(
        versioned(
          `app.setGlobalPrefix('api', { exclude: ['cats/health'] });
           app.enableVersioning({ type: VersioningType.URI });`,
          `import { Controller, Get } from '@nestjs/common';
           @Controller({ path: 'cats', version: '1' })
           export class CatsController {
             @Get('health') health() {}
             @Get('other') other() {}
           }`,
          'CatsController',
        ),
      ),
    ).toEqual(['GET /api/v1/cats/other', 'GET /v1/cats/health']);
  });

  it('records the path a client whose base URL holds the mount, version included, writes', () => {
    const routes = mountedRoutes(
      versioned(
        `app.setGlobalPrefix('api', { exclude: ['cats/health'] });
         app.enableVersioning();`,
        `import { Controller, Get } from '@nestjs/common';
         @Controller({ path: 'cats', version: '1' })
         export class CatsController {
           @Get('x') x() {}
           @Get('health') health() {}
         }`,
        'CatsController',
      ),
    );
    expect(routes.map((route) => [url(route), route.prefix, route.unmountedPrefix])).toEqual([
      ['GET /api/v1/cats/x', 'api/v1/cats', 'cats'],
      ['GET /v1/cats/health', 'v1/cats', 'cats'],
    ]);
  });

  it('serves a version list with VERSION_NEUTRAL with and without the segment', () => {
    expect(
      served(
        versioned(
          `app.setGlobalPrefix('api');
           app.enableVersioning({ type: VersioningType.URI, defaultVersion: ['1', VERSION_NEUTRAL] });`,
          `import { Controller, Get, Version, VERSION_NEUTRAL } from '@nestjs/common';
           @Controller('df')
           export class DfController {
             @Get('x') x() {}
             @Version(VERSION_NEUTRAL) @Get('n') n() {}
           }
           @Controller({ path: 'dfn', version: VERSION_NEUTRAL })
           export class DfnController { @Get('x') x() {} }
           @Controller({ path: 'dfa', version: ['8', VERSION_NEUTRAL] })
           export class DfaController { @Get('x') x() {} }`,
          'DfController, DfnController, DfaController',
        ),
      ),
    ).toEqual([
      'GET /api/df/n',
      'GET /api/df/x',
      'GET /api/dfa/x',
      'GET /api/dfn/x',
      'GET /api/v1/df/x',
      'GET /api/v8/dfa/x',
    ]);
  });

  it.each([
    ['header', `{ type: VersioningType.HEADER, header: 'X-Api-Version' }`],
    ['media type', `{ type: VersioningType.MEDIA_TYPE, key: 'v=' }`],
    ['custom', `{ type: VersioningType.CUSTOM, extractor: () => '1' }`],
  ])('keeps the prefix and adds no segment under %s versioning', (_label, options) => {
    expect(
      served(
        versioned(
          `app.setGlobalPrefix('api');
           app.enableVersioning(${options});`,
          `import { Controller, Get } from '@nestjs/common';
           @Controller({ path: 'cats', version: '1' })
           export class CatsController { @Get('x') x() {} }`,
          'CatsController',
        ),
      ),
    ).toEqual(['GET /api/cats/x']);
  });

  it('gives an inherited handler its own version and the controller its version', () => {
    expect(
      served(
        versioned(
          `app.setGlobalPrefix('api');
           app.enableVersioning({ type: VersioningType.URI });`,
          `import { Controller, Get, Version as V } from '@nestjs/common';
           import { BaseCrud } from './base';
           @Controller({ path: 'inh', version: '6' })
           export class InhController extends BaseCrud {
             @V('9') @Get('own') own() {}
           }`,
          'InhController',
          {
            'base.ts': `
              import { Get, Version } from '@nestjs/common';
              export abstract class BaseCrud {
                @Get('base-plain') basePlain() {}
                @Version('7') @Get('base-seven') baseSeven() {}
              }
            `,
          },
        ),
      ),
    ).toEqual(['GET /api/v6/inh/base-plain', 'GET /api/v7/inh/base-seven', 'GET /api/v9/inh/own']);
  });

  it('reads @Version as Nest applies it', () => {
    expect(
      served(
        versioned(
          `app.setGlobalPrefix('api');
           app.enableVersioning();`,
          `import { Controller, Get, Version } from '@nestjs/common';
           @Controller({ path: 'ed', version: '1' })
           export class EdController {
             @Version() @Get('empty') empty() {}
             @Version @Get('bare') bare() {}
             @Version('2') @Version('3') @Get('stacked') stacked() {}
             @Version @Version('2') @Get('mixed') mixed() {}
             @Version('2') @Get('dup') handler() {}
             @Version('3') handler() {}
             @Version('2') @Get('dup2') carried() {}
             carried() {}
             @Version('2') @Get('dup3') cleared() {}
             @Version() cleared() {}
           }
           @Controller('plain')
           export class PlainController { @Version('4') @Get('x') x() {} }`,
          'EdController, PlainController',
        ),
      ),
    ).toEqual([
      // The later declaration of a method sets the version of the one Nest serves
      // (`dup`), keeps the earlier one when it declares none (`dup2`), and clears
      // it with an empty one (`dup3`).
      'GET /api/v1/ed/bare',
      'GET /api/v1/ed/dup3',
      'GET /api/v1/ed/empty',
      'GET /api/v2/ed/dup2',
      'GET /api/v2/ed/mixed',
      'GET /api/v2/ed/stacked',
      'GET /api/v3/ed/dup',
      'GET /api/v4/plain/x',
    ]);
  });

  it('ignores versions when the application does not enable versioning', () => {
    expect(
      served(
        versioned(
          `app.setGlobalPrefix('api');`,
          `import { Controller, Get, Version } from '@nestjs/common';
           @Controller({ path: 'nv', version: '1' })
           export class NvController { @Version('2') @Get('x') x() {} }`,
          'NvController',
        ),
      ),
    ).toEqual(['GET /api/nv/x']);
  });

  describe('keeps the URL it has when a version is not proven', () => {
    const CATS_V1 = `
      import { Controller, Get } from '@nestjs/common';
      @Controller({ path: 'cats', version: '1' })
      export class CatsController { @Get('x') x() {} }
    `;

    it.each([
      ['a type held in a constant', `app.enableVersioning({ type: TYPE });`],
      ['options held in a variable', `app.enableVersioning(OPTIONS);`],
      ['options spread into the object', `app.enableVersioning({ ...OPTIONS });`],
      ['a missing type', `app.enableVersioning({ prefix: 'v' });`],
      ['an unknown kind', `app.enableVersioning({ type: VersioningType.OTHER });`],
      [
        'a prefix held in a constant',
        `app.enableVersioning({ type: VersioningType.URI, prefix: PREFIX });`,
      ],
      ['a second call', `app.enableVersioning(); app.enableVersioning();`],
      ['a call under a condition', `if (process.env.V) app.enableVersioning();`],
      ['a call after startup', `await app.listen(3000); app.enableVersioning();`],
      ['a call after a return', `if (process.env.X) return; app.enableVersioning();`],
      [
        'a call after a throw inside a loop',
        `for (const x of [1]) { if (process.env.X) throw new Error('x'); } app.enableVersioning();`,
      ],
      [
        'a call after a return inside a loop',
        `for (const x of [1]) { if (process.env.X) return; } app.enableVersioning();`,
      ],
      ['a call chained on another', `app.useGlobalPipes().enableVersioning();`],
      // Nest serves `/api//v1/cats/x`.
      [
        'a version prefix that doubles a slash',
        `app.enableVersioning({ type: VersioningType.URI, prefix: '/v' });`,
      ],
    ])('for %s', (_label, call) => {
      expect(
        served(versioned(`app.setGlobalPrefix('api'); ${call}`, CATS_V1, 'CatsController')),
      ).toEqual(['GET /cats/x']);
    });

    it.each([
      [
        'a continue of the loop around it',
        `for (const port of [3000]) {
           const app = await NestFactory.create(AppModule);
           app.setGlobalPrefix('api');
           if (process.env.SKIP) continue;
           app.enableVersioning();
           await app.listen(port);
         }`,
      ],
      [
        'a break out of the label around it',
        `setup: {
           const app = await NestFactory.create(AppModule);
           app.setGlobalPrefix('api');
           inner: { if (process.env.SKIP) break setup; }
           app.enableVersioning();
           await app.listen(3000);
         }`,
      ],
      [
        'a continue inside a switch',
        `for (const port of [3000]) {
           const app = await NestFactory.create(AppModule);
           app.setGlobalPrefix('api');
           switch (process.env.MODE) { case 'skip': continue; }
           app.enableVersioning();
           await app.listen(port);
         }`,
      ],
    ])('for %s, which can skip the call', (_label, body) => {
      const sources = versioned(`app.setGlobalPrefix('api');`, CATS_V1, 'CatsController');
      sources['main.ts'] = bootstrap(body);
      expect(served(sources)).toEqual(['GET /cats/x']);
    });

    it('for a versioning type of another namespace', () => {
      const sources = versioned('', CATS_V1, 'CatsController');
      sources['main.ts'] = application(
        `app.setGlobalPrefix('api');
         app.enableVersioning({ type: other.VersioningType.URI });`,
        `import * as other from './other';`,
      );
      expect(served(sources)).toEqual(['GET /cats/x']);
    });

    it('for a versioning type the file declares itself', () => {
      const sources = versioned(`app.setGlobalPrefix('api');`, CATS_V1, 'CatsController');
      sources['main.ts'] = bootstrap(
        `const VersioningType = { URI: 0 };
         const app = await NestFactory.create(AppModule);
         app.setGlobalPrefix('api');
         app.enableVersioning({ type: VersioningType.URI });
         await app.listen(3000);`,
      );
      expect(served(sources)).toEqual(['GET /cats/x']);
    });

    it('records an ambiguous decorator as an unreadable version before mounting', () => {
      const file = 'cats.controller.ts';
      const { tree } = parse(
        file,
        `import { Controller, Get } from '@nestjs/common';
         import * as other from './other';
         @Controller({ path: 'cats', version: '1' })
         export class CatsController {
           @other.Version('5') @Get('a') a() {}
           @Get('b') b() {}
         }`,
      );
      const [ambiguous, inherited] = extractNestRoutes(tree, file);
      expect(ambiguous).toMatchObject({ handlerName: 'a', nestVersions: false });
      expect(inherited).not.toHaveProperty('nestVersions');
    });

    it.each([
      ['a handler version held in a constant', `@Version(V2) @Get('a') a() {}`, ['GET /cats/a']],
      [
        'an empty string in a version list',
        `@Version(['2', '']) @Get('a') a() {}`,
        ['GET /cats/a'],
      ],
      [
        'one unreadable entry of a version list',
        `@Version(['2', V2]) @Get('a') a() {}`,
        ['GET /cats/a'],
      ],
      [
        'a VERSION_NEUTRAL of another module',
        `@Version(VERSION_NEUTRAL) @Get('a') a() {}`,
        ['GET /cats/a'],
      ],
      // Either may re-export Nest's decorator.
      ['a Version of another module', `@Other('5') @Get('a') a() {}`, ['GET /cats/a']],
      ['a Version of another namespace', `@other.Version('5') @Get('a') a() {}`, ['GET /cats/a']],
    ])('for %s, and only for that route', (_label, handler, kept) => {
      expect(
        served(
          versioned(
            `app.setGlobalPrefix('api'); app.enableVersioning();`,
            `import { Controller, Get, Version } from '@nestjs/common';
             import * as other from './other';
             import { VERSION_NEUTRAL, Version as Other } from './other';
             const V2 = '2';
             @Controller({ path: 'cats', version: '1' })
             export class CatsController {
               ${handler}
               @Get('b') b() {}
             }`,
            'CatsController',
          ),
        ),
      ).toEqual([...kept, 'GET /api/v1/cats/b'].sort());
    });

    it('for a Version the file declares itself, and only for that route', () => {
      expect(
        served(
          versioned(
            `app.setGlobalPrefix('api'); app.enableVersioning();`,
            `import { Controller, Get } from '@nestjs/common';
             function Version(_version: string): MethodDecorator {
               return () => undefined;
             }
             @Controller({ path: 'cats', version: '1' })
             export class CatsController {
               @Version('2') @Get('a') a() {}
               @Get('b') b() {}
             }`,
            'CatsController',
          ),
        ),
      ).toEqual(['GET /api/v1/cats/b', 'GET /cats/a']);
    });

    it('for a decorator imported as Version from another module', () => {
      expect(
        served(
          versioned(
            `app.setGlobalPrefix('api'); app.enableVersioning();`,
            `import { Controller, Get } from '@nestjs/common';
             import { ApiVersion as Version } from './other';
             @Controller({ path: 'cats', version: '1' })
             export class CatsController {
               @Version('2') @Get('a') a() {}
               @Get('b') b() {}
             }`,
            'CatsController',
          ),
        ),
      ).toEqual(['GET /api/v1/cats/b', 'GET /cats/a']);
    });

    it('for a controller version held in a constant, and only for that controller', () => {
      expect(
        served(
          versioned(
            `app.setGlobalPrefix('api'); app.enableVersioning();`,
            `import { Controller, Get, Version } from '@nestjs/common';
             const V1 = '1';
             @Controller({ path: 'cats', version: V1 })
             export class CatsController {
               @Get('x') x() {}
               @Version('2') @Get('y') y() {}
             }
             @Controller({ path: 'dogs', version: '1' })
             export class DogsController { @Get('x') x() {} }`,
            'CatsController, DogsController',
          ),
        ),
      ).toEqual(['GET /api/v1/dogs/x', 'GET /api/v2/cats/y', 'GET /cats/x']);
    });

    it('for a default version held in a constant, and only where it applies', () => {
      expect(
        served(
          versioned(
            `app.setGlobalPrefix('api');
             app.enableVersioning({ type: VersioningType.URI, defaultVersion: DEFAULT });`,
            `import { Controller, Get } from '@nestjs/common';
             @Controller('cats')
             export class CatsController { @Get('x') x() {} }
             @Controller({ path: 'dogs', version: '3' })
             export class DogsController { @Get('x') x() {} }`,
            'CatsController, DogsController',
          ),
        ),
      ).toEqual(['GET /api/v3/dogs/x', 'GET /cats/x']);
    });

    it('for a local VERSION_NEUTRAL that shadows the import inside bootstrap()', () => {
      // versioned() places the setup inside bootstrap() and the import at module scope.
      expect(
        served(
          versioned(
            `const VERSION_NEUTRAL = '7';
             app.setGlobalPrefix('api');
             app.enableVersioning({ type: VersioningType.URI, defaultVersion: VERSION_NEUTRAL });`,
            `import { Controller, Get } from '@nestjs/common';
             @Controller('cats')
             export class CatsController { @Get('x') x() {} }
             @Controller({ path: 'dogs', version: '3' })
             export class DogsController { @Get('x') x() {} }`,
            'CatsController, DogsController',
          ),
        ),
      ).toEqual(['GET /api/v3/dogs/x', 'GET /cats/x']);
    });

    it('for two controllers of one file and one path that declare different versions', () => {
      expect(
        served(
          versioned(
            `app.setGlobalPrefix('api'); app.enableVersioning();`,
            `import { Controller, Get } from '@nestjs/common';
             @Controller({ path: 'cats', version: '1' })
             export class CatsV1Controller { @Get('x') x() {} }
             @Controller({ path: 'cats', version: '2' })
             export class CatsV2Controller { @Get('y') y() {} }`,
            'CatsV1Controller, CatsV2Controller',
          ),
        ),
      ).toEqual(['GET /cats/x', 'GET /cats/y']);
    });
  });
});
