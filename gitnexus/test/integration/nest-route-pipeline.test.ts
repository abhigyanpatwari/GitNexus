/**
 * End-to-end coverage of NestJS `@Controller` + `@Get`/`@Post`/`@Delete` route
 * ingestion (#3009).
 *
 * The unit suite (`test/unit/nest-decorator-routes.test.ts`) pins what the
 * extractor RETURNS. Nothing there proves the return value becomes anything:
 * the reported symptom was not a wrong `ExtractedDecoratorRoute`, it was
 * `api_impact` — whose documented job is to be run BEFORE modifying a route
 * handler — reporting every live endpoint as non-existent, because the graph
 * held no `Route` nodes at all. That is the tier this file covers: the routes
 * phase performing the prefix/path join, `claim()` in call-processor resolving
 * `handlerName` to a real symbol UID, and `prefix: null` surviving both.
 *
 * The fixture lives at `test/fixtures/nest-route-app/`, mirroring
 * `spring-route-app/` — Spring solves the identical two-decorator shape and
 * `nest.ts` is modelled on it.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { GraphNode, GraphRelationship } from 'gitnexus-shared';
import { runPipelineFromRepo } from '../../src/core/ingestion/pipeline.js';
import type { PipelineResult } from '../../src/types/pipeline.js';

const FIXTURE = path.resolve(__dirname, '..', 'fixtures', 'nest-route-app');

// Compared against POSIX-normalized graph paths (see `routes()`), so these stay
// forward-slashed rather than going through `path.join` — the Windows shard
// would otherwise compare backslashes against the graph's forward slashes.
const CONTROLLER_FILE = 'src/venues/venues.controller.ts';
const HEALTH_FILE = 'src/health/health.controller.ts';
const INVOICES_FILE = 'src/invoices/invoices.controller.ts';
const MEMBERS_FILE = 'src/members/members.controller.ts';
const TAGS_FILE = 'src/tags/tags.controller.ts';
const SESSIONS_FILE = 'src/sessions/sessions.controller.ts';
const CRUD_FILE = 'src/shared/crud.controller.ts';
const EXPORT_BASE_FILE = 'src/shared/export.base.js';

interface RouteView {
  /** `${method} ${url}` — the `routeNodeKey` identity, as a sortable string. */
  readonly identity: string;
  /** The handler the route resolved to, or the literal `'undefined'`. */
  readonly handler: string;
  readonly handlerLabel: string;
  readonly handlerFile: string;
}

/** `Class.method` for each method with a `HANDLES_ROUTE` edge to the route at `url`. */
function handlingMethods(result: PipelineResult, url: string): string[] {
  const relationships: GraphRelationship[] = [];
  result.graph.forEachRelationship((rel) => void relationships.push(rel));
  let routeId: string | undefined;
  result.graph.forEachNode((node) => {
    if (node.label === 'Route' && node.properties.name === url) routeId = node.id;
  });
  return relationships
    .filter((rel) => rel.type === 'HANDLES_ROUTE' && rel.targetId === routeId)
    .map((rel) => result.graph.getNode(rel.sourceId))
    .filter((source) => source?.label === 'Method')
    .map((method) => {
      const owners = relationships
        .filter((rel) => rel.type === 'HAS_METHOD' && rel.targetId === method?.id)
        .map((rel) => String(result.graph.getNode(rel.sourceId)?.properties.name));
      return `${owners.join('|')}.${String(method?.properties.name)}`;
    });
}

describe('NestJS decorator route ingestion pipeline', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(FIXTURE, () => {}, {});
  }, 120_000);

  const nodes = (): readonly GraphNode[] => {
    const out: GraphNode[] = [];
    result.graph.forEachNode((node) => void out.push(node));
    return out;
  };

  const relationships = (): readonly GraphRelationship[] => {
    const out: GraphRelationship[] = [];
    result.graph.forEachRelationship((rel) => void out.push(rel));
    return out;
  };

  const routeNodes = (): readonly GraphNode[] => nodes().filter((node) => node.label === 'Route');

  /**
   * Unresolved fields are stringified rather than branched on, so a route that
   * lost its handler reads as the literal `'undefined'` in the diff instead of
   * quietly skipping an assertion.
   */
  const routes = (): readonly RouteView[] =>
    routeNodes()
      .map((node) => {
        const handler = result.graph.getNode(String(node.properties.handlerSymbolId));
        return {
          identity: `${String(node.properties.method)} ${String(node.properties.name)}`,
          handler: String(handler?.properties.name),
          handlerLabel: String(handler?.label),
          handlerFile: String(handler?.properties.filePath).replaceAll('\\', '/'),
        };
      })
      .sort((a, b) => a.identity.localeCompare(b.identity));

  const identities = (): readonly string[] => routes().map((route) => route.identity);

  it('emits Route nodes at all — the reported symptom was zero', () => {
    // Its own case because every expectation below is satisfiable by an empty
    // graph in the ways that matter least: `not.toContain` passes vacuously on
    // an empty array, and a full-table `toEqual` against `[]` reports a missing
    // element rather than "the extractor never ran".
    expect(routeNodes().length).toBeGreaterThan(0);
  });

  it('mounts a pathless @Get() at the controller prefix WITH its handler attached', () => {
    // The reason `nest.ts` emits '/' instead of '' for a pathless decorator:
    // `claim()` short-circuits on a falsy `routePath`, so '' would still create
    // this Route node and silently drop `handlerSymbolId`. The unit test can
    // only see `routePath === '/'` at the extractor boundary; the guard being
    // load-bearing is observable here and nowhere else.
    expect(routes().find((route) => route.identity === 'GET /venues')).toEqual({
      identity: 'GET /venues',
      handler: 'findAll',
      handlerLabel: 'Method',
      handlerFile: CONTROLLER_FILE,
    });
  });

  it('joins each @Controller prefix with its method paths and resolves every handler', () => {
    // Two invariants, one table, because a projection of this assertion can
    // only fail where this one already does. The join is what the extractor
    // cannot do alone — it ships `prefix` and the routes phase folds it in via
    // `normalizeExtractedRoutePath`, so these read `/venues/search`, not
    // `search`. And `claim()` is first-writer-wins per `(method, url)`, so a
    // mis-keyed route surfaces as a handler donated to the wrong URL rather
    // than as an absence.
    expect(routes()).toEqual([
      // `SessionsController` is written without a name and redeclares nothing,
      // so it inherits the `@Delete` that `MembersController` hides.
      {
        identity: 'DELETE /sessions/:id',
        handler: 'destroy',
        handlerLabel: 'Method',
        handlerFile: CRUD_FILE,
      },
      {
        identity: 'DELETE /venues/:id',
        handler: 'remove',
        handlerLabel: 'Method',
        handlerFile: CONTROLLER_FILE,
      },
      // Inherited by a JavaScript controller from a JavaScript base class.
      {
        identity: 'GET /exports/pending',
        handler: 'pending',
        handlerLabel: 'Method',
        handlerFile: EXPORT_BASE_FILE,
      },
      {
        identity: 'GET /health',
        handler: 'health',
        handlerLabel: 'Method',
        handlerFile: HEALTH_FILE,
      },
      {
        identity: 'GET /invoices',
        handler: 'listInvoices',
        handlerLabel: 'Method',
        handlerFile: INVOICES_FILE,
      },
      {
        identity: 'GET /invoices/history',
        handler: 'history',
        handlerLabel: 'Method',
        handlerFile: INVOICES_FILE,
      },
      // Inherited from `CrudController`, which another file declares: the
      // handler is the base method, in its own file.
      {
        identity: 'GET /members',
        handler: 'findEvery',
        handlerLabel: 'Method',
        handlerFile: CRUD_FILE,
      },
      {
        identity: 'GET /members/:id',
        handler: 'findById',
        handlerLabel: 'Method',
        handlerFile: CRUD_FILE,
      },
      {
        identity: 'GET /members/me',
        handler: 'currentMember',
        handlerLabel: 'Method',
        handlerFile: MEMBERS_FILE,
      },
      {
        identity: 'GET /sessions',
        handler: 'findEvery',
        handlerLabel: 'Method',
        handlerFile: CRUD_FILE,
      },
      {
        identity: 'GET /sessions/:id',
        handler: 'findById',
        handlerLabel: 'Method',
        handlerFile: CRUD_FILE,
      },
      {
        identity: 'GET /sessions/current',
        handler: 'current',
        handlerLabel: 'Method',
        handlerFile: SESSIONS_FILE,
      },
      // Inherited from `ReadOnlyController`, the second class of that file.
      {
        identity: 'GET /tags',
        handler: 'findEvery',
        handlerLabel: 'Method',
        handlerFile: CRUD_FILE,
      },
      {
        identity: 'GET /tags/popular',
        handler: 'popular',
        handlerLabel: 'Method',
        handlerFile: TAGS_FILE,
      },
      {
        identity: 'GET /tags/summary',
        handler: 'summary',
        handlerLabel: 'Method',
        handlerFile: CRUD_FILE,
      },
      {
        identity: 'GET /venues',
        handler: 'findAll',
        handlerLabel: 'Method',
        handlerFile: CONTROLLER_FILE,
      },
      {
        identity: 'GET /venues/search',
        handler: 'search',
        handlerLabel: 'Method',
        handlerFile: CONTROLLER_FILE,
      },
      {
        identity: 'POST /venues',
        handler: 'create',
        handlerLabel: 'Method',
        handlerFile: CONTROLLER_FILE,
      },
    ]);
  });

  it('attaches an inherited route to the method of the base class', () => {
    // `InvoicesController` declares no `history`: the handler lives on
    // `AuditedController`, in the same file. The table above shows the name
    // only, and a route resolved to a same-named method of another class would
    // read the same there.
    const route = routeNodes().find(
      (node) => node.properties.method === 'GET' && node.properties.name === '/invoices/history',
    );
    const handlerId = String(route?.properties.handlerSymbolId);

    expect(
      relationships()
        .filter((rel) => rel.type === 'HAS_METHOD' && rel.targetId === handlerId)
        .map((rel) => String(result.graph.getNode(rel.sourceId)?.properties.name)),
    ).toEqual(['AuditedController']);
  });

  it('keeps a route inherited across files in the controller file, handled by the base method', () => {
    // `MembersController` imports `CrudController` through the `shared` barrel.
    // The routes carry the controller's prefix and belong to its file, the one
    // whose rows are rewritten when the controller or its base class changes.
    // The method that answers is the one `CrudController` declares.
    const inherited = routeNodes().filter((node) =>
      ['/members', '/members/:id'].includes(String(node.properties.name)),
    );

    expect(
      inherited
        .map((node) => ({
          route: String(node.properties.name),
          file: String(node.properties.filePath).replaceAll('\\', '/'),
          handledBy: relationships()
            .filter((rel) => rel.type === 'HANDLES_ROUTE' && rel.targetId === node.id)
            .map((rel) => {
              const source = result.graph.getNode(rel.sourceId);
              const file = String(source?.properties.filePath).replaceAll('\\', '/');
              return `${String(source?.label)} ${file}`;
            })
            .sort(),
        }))
        .sort((a, b) => a.route.localeCompare(b.route)),
    ).toEqual([
      {
        route: '/members',
        file: MEMBERS_FILE,
        handledBy: [`File ${MEMBERS_FILE}`, `Method ${CRUD_FILE}`],
      },
      {
        route: '/members/:id',
        file: MEMBERS_FILE,
        handledBy: [`File ${MEMBERS_FILE}`, `Method ${CRUD_FILE}`],
      },
    ]);
  });

  it('hands a route inherited across files to the method of the class it extends', () => {
    // Each base file declares the handler name twice: `findEvery` on both
    // classes of `crud.controller.ts`, `pending` on a class of `export.base.js`
    // that no controller extends. The name finds two methods; the edge has to
    // start at the one the controller's base class declares.
    expect({
      members: handlingMethods(result, '/members'),
      tags: handlingMethods(result, '/tags'),
      exports: handlingMethods(result, '/exports/pending'),
    }).toEqual({
      members: ['CrudController.findEvery'],
      tags: ['ReadOnlyController.findEvery'],
      exports: ['ExportBase.pending'],
    });
  });

  it('gives a controller written without a name its inherited routes and their handler edges', () => {
    // `@Controller('sessions') export default class extends CrudController`:
    // a class without a name. The routes belong to its file, and each
    // inherited one has an edge from the `CrudController` method that answers.
    const sessions = routeNodes()
      .filter((node) => String(node.properties.name).startsWith('/sessions'))
      .map((node) => ({
        route: `${String(node.properties.method)} ${String(node.properties.name)}`,
        file: String(node.properties.filePath).replaceAll('\\', '/'),
        handledBy: relationships()
          .filter((rel) => rel.type === 'HANDLES_ROUTE' && rel.targetId === node.id)
          .map((rel) => {
            const source = result.graph.getNode(rel.sourceId);
            const file = String(source?.properties.filePath).replaceAll('\\', '/');
            return `${String(source?.label)} ${file} ${String(source?.properties.name)}`;
          })
          .sort(),
      }))
      .sort((a, b) => a.route.localeCompare(b.route));

    const sessionsFile = `File ${SESSIONS_FILE} sessions.controller.ts`;
    expect(sessions).toEqual([
      {
        route: 'DELETE /sessions/:id',
        file: SESSIONS_FILE,
        handledBy: [sessionsFile, `Method ${CRUD_FILE} destroy`],
      },
      {
        route: 'GET /sessions',
        file: SESSIONS_FILE,
        handledBy: [sessionsFile, `Method ${CRUD_FILE} findEvery`],
      },
      {
        route: 'GET /sessions/:id',
        file: SESSIONS_FILE,
        handledBy: [sessionsFile, `Method ${CRUD_FILE} findById`],
      },
      {
        route: 'GET /sessions/current',
        file: SESSIONS_FILE,
        handledBy: [sessionsFile, `Method ${SESSIONS_FILE} current`],
      },
    ]);
    expect(handlingMethods(result, '/sessions')).toEqual(['CrudController.findEvery']);
  });

  it('reads the response shape of an inherited route from the base method', () => {
    // `TagsController` answers `popular` in its own file and inherits
    // `summary` and `findEvery`, whose bodies are in the base file. The route
    // stays in the controller's file either way.
    const tagRoutes = routeNodes()
      .filter((node) => String(node.properties.name).startsWith('/tags'))
      .map((node) => ({
        route: String(node.properties.name),
        file: String(node.properties.filePath).replaceAll('\\', '/'),
        responseKeys: node.properties.responseKeys,
      }))
      .sort((a, b) => a.route.localeCompare(b.route));

    expect(tagRoutes).toEqual([
      { route: '/tags', file: TAGS_FILE, responseKeys: undefined },
      { route: '/tags/popular', file: TAGS_FILE, responseKeys: ['tags', 'days'] },
      { route: '/tags/summary', file: TAGS_FILE, responseKeys: ['items', 'total'] },
    ]);
  });

  it('mounts nothing for a handler redeclared undecorated in another file', () => {
    // `CrudController` declares `@Delete(':id') destroy()`, and
    // `MembersController` redeclares `destroy` without a route decorator.
    expect(identities().filter((id) => id.startsWith('DELETE /members'))).toEqual([]);
  });

  it('mounts nothing for an inherited handler the controller redeclares undecorated', () => {
    // The base class declares `@Post('archive')`. NestJS reads route metadata
    // off the first `archive` on the prototype chain, which is the subclass
    // method, and that one carries none.
    expect(identities().filter((id) => id.includes('archive'))).toEqual([]);
  });

  it('splits one URL into one Route node per verb', () => {
    // `@Get()` and `@Post()` on the same controller share a URL. `routeNodeKey`
    // makes them distinct identities; collapsing them would drop a live
    // endpoint and hand its handler to the survivor.
    expect(
      routes()
        .filter((route) => route.identity.endsWith(' /venues'))
        .map((route) => `${route.identity} -> ${route.handler}`),
    ).toEqual(['GET /venues -> findAll', 'POST /venues -> create']);
  });

  it('carries a prefix-less @Controller() through to a bare URL', () => {
    // `@Controller()` maps to `prefix: null`, and null must reach the join as
    // "no prefix" rather than as the string 'null' or a leading empty segment.
    expect(identities()).toContain('GET /health');
    expect(identities().filter((id) => id.includes('//'))).toEqual([]);
  });

  it('records per-decorator provenance on the HANDLES_ROUTE edge', () => {
    // Nest routes are DECLARED by an annotation, so they take the generic
    // `decorator-<name>` source rather than a bespoke one — the same channel
    // Spring and FastAPI use, which is the point of modelling on `spring.ts`.
    const routeIds = new Set(routeNodes().map((node) => node.id));
    expect(
      [
        ...new Set(
          relationships()
            .filter((rel) => rel.type === 'HANDLES_ROUTE' && routeIds.has(rel.targetId))
            .map((rel) => String(rel.reason)),
        ),
      ].sort(),
    ).toEqual(['decorator-Delete', 'decorator-Get', 'decorator-Post']);
  });

  describe('precision — what must NOT become a route', () => {
    // Absence assertions are satisfied just as well by a file that was never
    // read, so prove ingestion first; otherwise this whole block is decoration.
    it('ingested the unreadable-prefix controller', () => {
      expect(
        nodes()
          .filter((node) => String(node.properties.filePath ?? '').endsWith('legacy.controller.ts'))
          .map((node) => String(node.properties.name)),
      ).toEqual(expect.arrayContaining(['LegacyController', 'legacyReports']));
    });

    it('drops a controller whose prefix is not a literal', () => {
      // `@Controller(ROUTE_PREFIXES.legacy)` — the URL is unknowable, and
      // `route_map` presents its output as fact. Emitting `/reports` here would
      // be a wrong route, which is worse than a missing one.
      expect(identities().filter((id) => id.includes('reports'))).toEqual([]);
      expect(identities().filter((id) => id.includes('legacy'))).toEqual([]);
    });

    it('ingested the decorated non-controller service', () => {
      expect(
        nodes()
          .filter((node) => String(node.properties.filePath ?? '').endsWith('venues.service.ts'))
          .map((node) => String(node.properties.name)),
      ).toEqual(expect.arrayContaining(['VenuesService', 'listVenues', 'searchVenues']));
    });

    it('does not mint routes from a class with no @Controller', () => {
      // Verb decorators are believed only inside a `@Controller` class; without
      // that gate any library sharing the names would mint phantom endpoints.
      expect(routes().filter((route) => route.handlerFile.endsWith('venues.service.ts'))).toEqual(
        [],
      );
    });
  });
});

describe('NestJS routes inherited from a base file written on one line', () => {
  // The sources are written here and not kept as fixture files, so the shape
  // under test sits next to its assertions. On one line a method is told from
  // its neighbours by its column only.
  const redeclared = [
    "@Get('distinct') action(@Res() res: any, extra: unknown) { res.json({ stale: 1 }); }",
    'action(@Res() res: any) { res.json({ active: 1 }); }',
    "@Get('collapsed') tie(@Res() res: any) { res.json({ oldTie: 1 }); }",
    'tie(@Res() res: any) { res.json({ newTie: 1 }); }',
  ].join('\n');
  const SOURCES: Record<string, string> = {
    'src/direct-duplicates.ts': [
      "import { Controller, Get, Res } from '@nestjs/common';",
      `@Controller('direct-duplicates') export class DirectDuplicates { ${redeclared} }`,
    ].join('\n'),
    'src/local-duplicates.ts': [
      "import { Controller, Get, Res } from '@nestjs/common';",
      `class LocalDuplicates { ${redeclared} }`,
      "@Controller('local-duplicates') export class LocalChild extends LocalDuplicates {}",
    ].join('\n'),
    'src/numbered-base.ts': [
      "import { Get, Res } from '@nestjs/common';",
      'export class NumberedBase {',
      "  @Get('duplicate') '10'(@Res() res: any) { res.json({ ten: 1 }); }",
      "  @Get('duplicate') '2'(@Res() res: any) { res.json({ two: 1 }); }",
      '}',
    ].join('\n'),
    'src/numbered-controller.ts': [
      "import { Controller } from '@nestjs/common';",
      "import { NumberedBase } from './numbered-base';",
      "@Controller('numbered') export class NumberedController extends NumberedBase {}",
    ].join('\n'),
    'src/literal.js': [
      "import { Controller, Get } from '@nestjs/common';",
      "class Other { '2'() {} }",
      "class LocalBase { @Get('winning') [0x2]() { return { local: 1 }; } }",
      "@Controller('local') export class Local extends LocalBase {}",
      "@Controller('direct') export class Direct { @Get('winning') '2'() { return { direct: 1 }; } }",
    ].join('\n'),
    // Two classes on the line, both with a `ping`.
    'src/shared/pair.ts': [
      "import { Get, Res } from '@nestjs/common';",
      "export class PairBase { @Get('ping') ping(@Res() res: any) { res.json({ pairKey: 1 }); } } export class PairOther { ping(@Res() res: any) { res.json({ otherKey: 2 }); } }",
      '',
    ].join('\n'),
    'src/expression.ts': [
      "import { Controller, Get } from '@nestjs/common';",
      "import { PairBase } from './shared/pair';",
      "export const Built = @Controller('x') class extends PairBase { @Get('own') own() {} };",
      "export const Again = @Controller('y') class { @Get('own') own() {} };",
    ].join('\n'),
    'src/expression-child.ts': [
      "import { Controller } from '@nestjs/common';",
      "import { Built } from './expression';",
      "@Controller('child') export class Child extends Built { own() {} }",
      "function factory() { const Built = class {}; @Controller('shadow') class Hidden extends Built {} return Hidden; }",
    ].join('\n'),
    'src/plain-expression.ts': [
      "import { Get } from '@nestjs/common';",
      "export const PlainBase = class { @Get('inherited') read() {} };",
    ].join('\n'),
    'src/plain-child.ts': [
      "import { Controller } from '@nestjs/common';",
      "import { PlainBase } from './plain-expression';",
      "@Controller('plain-child') export class PlainChild extends PlainBase {}",
    ].join('\n'),
    'src/named-expression.ts': [
      "import { Controller, Get } from '@nestjs/common';",
      "export const Named = @Controller('named-expression') class Inner { @Get('single') single() {} };",
    ].join('\n'),
    'src/distinct-methods.ts': [
      "import { Controller, Get } from '@nestjs/common';",
      'class Unrelated { run() {} }',
      "export const Zero = @Controller('zero') class { @Get() run() {} };",
      "export const One = @Controller('one') class { @Get() run(request: unknown) {} };",
    ].join('\n'),
    'src/pair.controller.ts': [
      "import { Controller } from '@nestjs/common';",
      "import { PairBase } from './shared/pair';",
      '',
      "@Controller('pair')",
      'export class PairController extends PairBase {}',
      '',
    ].join('\n'),
    'src/factory.controller.ts': [
      "import { Controller, Get } from '@nestjs/common';",
      "import { PairBase as Base } from './shared/pair';",
      'class Replacement {}',
      'type Constructable = new () => object;',
      'function factory(Base: Constructable) {',
      "  @Controller('api') class FactoryController extends Base { @Get('own') own() {} }",
      '  return FactoryController;',
      '}',
      'export const Created = factory(Replacement);',
      'export function unshadowed({ Base: other }: { Base: Constructable }) {',
      '  if (other) { const Base = other; void Base; }',
      "  @Controller('nested') class NestedController extends Base {}",
      '  return NestedController;',
      '}',
      "@Controller('module') export class ModuleController extends Base {}",
      "class LocalBase { @Get('read') read() {} }",
      'export function sameFile({ provider: LocalBase }: { provider: Constructable }) {',
      "  @Controller('same-file') class SameFileController extends LocalBase {}",
      '  return SameFileController;',
      '}',
    ].join('\n'),
    // One class, two handlers on the line.
    'src/shared/two.ts': [
      "import { Get, Res } from '@nestjs/common';",
      "export class TwoBase { @Get('first') first(@Res() res: any) { res.json({ firstKey: 1 }); } @Get('second') second(@Res() res: any) { res.json({ secondKey: 2 }); } }",
      '',
    ].join('\n'),
    'src/two.controller.ts': [
      "import { Controller } from '@nestjs/common';",
      "import { TwoBase } from './shared/two';",
      '',
      "@Controller('two')",
      'export class TwoController extends TwoBase {}',
      '',
    ].join('\n'),
  };
  let repo: string | undefined;
  let result: PipelineResult;

  beforeAll(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-nest-one-line-'));
    for (const [file, source] of Object.entries(SOURCES)) {
      await fs.mkdir(path.join(repo, path.dirname(file)), { recursive: true });
      await fs.writeFile(path.join(repo, file), source);
    }
    result = await runPipelineFromRepo(repo, () => {}, {});
  }, 120_000);

  afterAll(async () => {
    if (repo !== undefined) await fs.rm(repo, { recursive: true, force: true });
  });

  const route = (url: string) => {
    let responseKeys: unknown = 'no route';
    result.graph.forEachNode((node) => {
      if (node.label === 'Route' && node.properties.name === url) {
        responseKeys = node.properties.responseKeys;
      }
    });
    return { handledBy: handlingMethods(result, url), responseKeys };
  };

  it('retains each expression route without attaching a collapsed anonymous method', () => {
    for (const url of ['/x/own', '/y/own']) {
      let routeId: string | undefined;
      result.graph.forEachNode((node) => {
        if (node.label === 'Route' && node.properties.name === url) {
          routeId = node.id;
          expect(node.properties.handlerSymbolId).toBeUndefined();
        }
      });
      expect(routeId).toBeDefined();
      const sources: string[] = [];
      result.graph.forEachRelationship((edge) => {
        if (edge.type === 'HANDLES_ROUTE' && edge.targetId === routeId) sources.push(edge.sourceId);
      });
      expect(sources).toEqual(['File:src/expression.ts']);
    }
    expect(route('/named-expression/single').handledBy).toEqual(['Inner.single']);
  });

  it('links an inherited handler to its undecorated exported class expression', () => {
    const owners = new Map<string, unknown>();
    result.graph.forEachNode((node) => {
      if (node.label === 'Route')
        owners.set(String(node.properties.name), node.properties.handlerSymbolId);
    });
    expect(owners.get('/plain-child/inherited')).toBe('Method:src/plain-expression.ts:read#0');
    expect(owners.has('/inherited')).toBe(false);
  });

  it('attributes same-named methods with distinct graph identities to the exact expression', () => {
    const handlers = new Map<string, unknown>();
    result.graph.forEachNode((node) => {
      if (node.label === 'Route')
        handlers.set(String(node.properties.name), node.properties.handlerSymbolId);
    });
    expect(handlers.get('/zero')).toBe('Method:src/distinct-methods.ts:run#0');
    expect(handlers.get('/one')).toBe('Method:src/distinct-methods.ts:run#1');
  });

  it('inherits ordinary base handlers through the exported binding and respects overrides and shadowing', () => {
    for (const url of ['/x/ping', '/child/ping']) {
      expect(route(url)).toEqual({ handledBy: ['PairBase.ping'], responseKeys: ['pairKey'] });
    }
    for (const url of ['/child/own', '/shadow/own', '/shadow/ping']) {
      expect(route(url).responseKeys).toBe('no route');
    }
  });

  it('hands the route to the base method when another class on the line shares its name', () => {
    expect(route('/pair/ping')).toEqual({
      handledBy: ['PairBase.ping'],
      responseKeys: ['pairKey'],
    });
  });

  it('attributes a duplicate mount to the first own property in Nest prototype order', () => {
    expect(route('/numbered/duplicate')).toEqual({
      handledBy: ['NumberedBase.2'],
      responseKeys: ['two'],
    });
  });

  it('links each literal method to its own declaration when several classes use the key', () => {
    expect(handlingMethods(result, '/local/winning')).toEqual(['LocalBase.2']);
    expect(handlingMethods(result, '/direct/winning')).toEqual(['Direct.2']);
  });

  it.each([
    ['direct-duplicates', 'DirectDuplicates'],
    ['local-duplicates', 'LocalDuplicates'],
  ])('points %s routes at the final implementation of a decorated property', (prefix, owner) => {
    const distinct = `/${prefix}/distinct`;
    expect(route(distinct)).toEqual({ handledBy: [`${owner}.action`], responseKeys: ['active'] });
    expect(result.graph.getNode(`Route:GET ${distinct}`)?.properties.handlerSymbolId).toMatch(
      /action#1$/,
    );
    expect(route(`/${prefix}/collapsed`)).toEqual({ handledBy: [], responseKeys: ['newTie'] });
  });

  it('inherits only a module binding visible at the nested controller', () => {
    expect(route('/api/own').handledBy).toEqual(['FactoryController.own']);
    for (const url of ['/module/ping', '/nested/ping']) {
      expect(route(url)).toEqual({ handledBy: ['PairBase.ping'], responseKeys: ['pairKey'] });
    }
    for (const url of ['/api/ping', '/same-file/read']) {
      expect(route(url)).toEqual({ handledBy: [], responseKeys: 'no route' });
    }
  });

  it('gives two inherited handlers on one line one payload each', () => {
    expect({ first: route('/two/first'), second: route('/two/second') }).toEqual({
      first: { handledBy: ['TwoBase.first'], responseKeys: ['firstKey'] },
      second: { handledBy: ['TwoBase.second'], responseKeys: ['secondKey'] },
    });
  });
});

describe('NestJS controllers in one file with a handler of the same name', () => {
  // #4540: each decorator sits on one method of one class, so the owner is
  // known without a name lookup. Before, `x` matched two methods in the file
  // and neither route kept its method edge.
  const SOURCES: Record<string, string> = {
    'src/pair.controller.ts': [
      "import { Controller, Get, Res } from '@nestjs/common';",
      '',
      "@Controller('one')",
      'export class OneController {',
      "  @Get('x')",
      '  x(@Res() res: any) {',
      '    res.json({ oneKey: 1 });',
      '  }',
      '}',
      '',
      "@Controller('two')",
      'export class TwoController {',
      "  @Get('x')",
      '  x(@Res() res: any) {',
      '    res.json({ twoKey: 2 });',
      '  }',
      '}',
      '',
    ].join('\n'),
  };
  let repo: string | undefined;
  let result: PipelineResult;

  beforeAll(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-nest-same-name-'));
    for (const [file, source] of Object.entries(SOURCES)) {
      await fs.mkdir(path.join(repo, path.dirname(file)), { recursive: true });
      await fs.writeFile(path.join(repo, file), source);
    }
    result = await runPipelineFromRepo(repo, () => {}, {});
  }, 120_000);

  afterAll(async () => {
    if (repo !== undefined) await fs.rm(repo, { recursive: true, force: true });
  });

  const responseKeys = (url: string): unknown => {
    let keys: unknown = 'no route';
    result.graph.forEachNode((node) => {
      if (node.label === 'Route' && node.properties.name === url)
        keys = node.properties.responseKeys;
    });
    return keys;
  };

  it('links each route to the method of its own controller', () => {
    expect(handlingMethods(result, '/one/x')).toEqual(['OneController.x']);
    expect(handlingMethods(result, '/two/x')).toEqual(['TwoController.x']);
  });

  it('reads each response shape from its own method', () => {
    expect(responseKeys('/one/x')).toEqual(['oneKey']);
    expect(responseKeys('/two/x')).toEqual(['twoKey']);
  });
});
