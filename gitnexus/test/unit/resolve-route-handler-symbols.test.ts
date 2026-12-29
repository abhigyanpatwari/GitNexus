/**
 * Direct unit tests for `resolveRouteHandlerSymbols` (#2138 Part 2).
 *
 * Pins the P2 fixes from the review:
 *   - ambiguity → fail-open: a same-name lookup returning ≠1 yields NO
 *     handlerSymbolId (never an arbitrary `[0]` guess).
 *   - first-writer-wins reservation: ordinary route declarations reserve an
 *     identity even when unresolved; unproven data-table entries do not because
 *     the routes phase suppresses them entirely.
 *   - happy path: a uniquely-resolvable handler is stamped, keyed by the route's
 *     `(method, url)` identity (`routeNodeKey`).
 *   - multi-verb identity (#2289): `GET /x` and `POST /x` are distinct keys, so
 *     each verb's handler is resolved independently.
 */
import { describe, it, expect } from 'vitest';
import { createSemanticModel } from '../../src/core/ingestion/model/index.js';
import { resolveRouteHandlerSymbols } from '../../src/core/ingestion/call-processor.js';
import { routeNodeKey } from '../../src/core/ingestion/route-extractors/route-path.js';
import type { ExtractedDecoratorRoute } from '../../src/core/ingestion/workers/parse-worker.js';
import type { ExtractedRoute } from '../../src/core/ingestion/route-extractors/laravel.js';
import { DATA_ROUTE_TABLE_SOURCE } from '../../src/core/ingestion/route-extractors/data-route-table.js';

const FILE = 'src/OrderController.java';

function decoratorRoute(overrides: Partial<ExtractedDecoratorRoute> = {}): ExtractedDecoratorRoute {
  return {
    filePath: FILE,
    routePath: '/orders',
    httpMethod: 'GET',
    decoratorName: 'GetMapping',
    lineNumber: 1,
    handlerName: 'list',
    ...overrides,
  };
}

describe('resolveRouteHandlerSymbols — decorator routes', () => {
  const GET_ORDERS = routeNodeKey('GET', '/orders');

  it('uniquely-resolvable handler is stamped, keyed by (method, url) identity', () => {
    const model = createSemanticModel();
    model.symbols.add(FILE, 'list', 'method:OrderController.list', 'Method');

    const out = resolveRouteHandlerSymbols(model, [], [decoratorRoute()]);

    expect(out.get(GET_ORDERS)).toBe('method:OrderController.list');
  });

  it('ambiguous same-name handler (overloads) → fail-open, no stamp', () => {
    const model = createSemanticModel();
    // Two same-(file,name) defs → lookupExactAll returns 2 → refuse to guess.
    model.symbols.add(FILE, 'list', 'method:OrderController.list#1', 'Method');
    model.symbols.add(FILE, 'list', 'method:OrderController.list#2', 'Method');

    const out = resolveRouteHandlerSymbols(model, [], [decoratorRoute()]);

    expect(out.has(GET_ORDERS)).toBe(false);
  });

  it('unknown handler name → fail-open, no stamp', () => {
    const model = createSemanticModel(); // nothing registered

    const out = resolveRouteHandlerSymbols(model, [], [decoratorRoute({ handlerName: 'ghost' })]);

    expect(out.has(GET_ORDERS)).toBe(false);
  });

  it('looks the handler up in `handlerFilePath` when the route names one', () => {
    // A NestJS controller serves a handler its base class declares in another
    // file: the route is the controller's, the method is not.
    const model = createSemanticModel();
    model.symbols.add('src/crud.controller.ts', 'list', 'method:CrudController.list', 'Method');

    const out = resolveRouteHandlerSymbols(
      model,
      [],
      [decoratorRoute({ handlerFilePath: 'src/crud.controller.ts' })],
    );

    expect(out.get(GET_ORDERS)).toBe('method:CrudController.list');
  });

  it('ignores a same-name symbol of the route file when `handlerFilePath` is set', () => {
    const model = createSemanticModel();
    model.symbols.add(FILE, 'list', 'function:list', 'Function');
    model.symbols.add('src/crud.controller.ts', 'list', 'method:CrudController.list', 'Method');

    const out = resolveRouteHandlerSymbols(
      model,
      [],
      [decoratorRoute({ handlerFilePath: 'src/crud.controller.ts' })],
    );

    expect(out.get(GET_ORDERS)).toBe('method:CrudController.list');
  });

  it('ambiguous name in `handlerFilePath` → fail-open, no stamp', () => {
    const model = createSemanticModel();
    // The route file would resolve the name; the named file cannot.
    model.symbols.add(FILE, 'list', 'function:list', 'Function');
    model.symbols.add('src/crud.controller.ts', 'list', 'method:CrudController.list', 'Method');
    model.symbols.add('src/crud.controller.ts', 'list', 'method:OtherBase.list', 'Method');

    const out = resolveRouteHandlerSymbols(
      model,
      [],
      [decoratorRoute({ handlerFilePath: 'src/crud.controller.ts' })],
    );

    expect(out.has(GET_ORDERS)).toBe(false);
  });

  describe('a name `handlerFilePath` declares twice', () => {
    const BASE = 'src/crud.controller.ts';
    type Starts = Record<string, readonly [line: number, column: number]>;
    // Where the graph says each method starts, both counted from 0.
    const TWO_CLASSES: Starts = {
      'method:CrudController.list': [4, 2],
      'method:OtherBase.list': [11, 2],
    };
    // The same two classes in a file written on one line.
    const ONE_LINE: Starts = {
      'method:CrudController.list': [2, 31],
      'method:OtherBase.list': [2, 78],
    };
    const context = (starts: Starts) => ({
      files: [],
      resolveImportTarget: () => null,
      isExportedSymbol: () => false,
      nodeStartLine: (nodeId: string) => starts[nodeId]?.[0],
      nodeStartColumn: (nodeId: string) => starts[nodeId]?.[1],
    });
    const modelWithBothClasses = () => {
      const model = createSemanticModel();
      model.symbols.add(BASE, 'list', 'method:CrudController.list', 'Method');
      model.symbols.add(BASE, 'list', 'method:OtherBase.list', 'Method');
      return model;
    };
    // A declaration range counts lines from 1 and columns from 0.
    const startingAt = (startLine: number, startCol: number) =>
      decoratorRoute({
        handlerFilePath: BASE,
        handlerRange: { startLine, startCol, endLine: startLine, endCol: startCol + 20 },
      });

    it.each([
      { label: 'the first class', at: [5, 2], starts: TWO_CLASSES, expected: 'CrudController' },
      { label: 'the second class', at: [12, 2], starts: TWO_CLASSES, expected: 'OtherBase' },
      {
        label: 'the first method of a line',
        at: [3, 31],
        starts: ONE_LINE,
        expected: 'CrudController',
      },
      {
        label: 'the second method of a line',
        at: [3, 78],
        starts: ONE_LINE,
        expected: 'OtherBase',
      },
    ])('stamps $label when the route names its range', ({ at, starts, expected }) => {
      const out = resolveRouteHandlerSymbols(
        modelWithBothClasses(),
        [],
        [startingAt(at[0], at[1])],
        context(starts),
      );

      expect(out.get(GET_ORDERS)).toBe(`method:${expected}.list`);
    });

    it.each([
      { label: 'a line before both methods', at: [1, 2] },
      { label: 'a line between the two methods', at: [8, 2] },
      { label: 'the 0-based line of a method', at: [4, 2] },
      { label: 'another column of a method line', at: [5, 9] },
    ])('stamps nothing for $label', ({ at }) => {
      // The nearest definition is a different declaration, not a close match.
      const out = resolveRouteHandlerSymbols(
        modelWithBothClasses(),
        [],
        [startingAt(at[0], at[1])],
        context(TWO_CLASSES),
      );

      expect(out.has(GET_ORDERS)).toBe(false);
    });

    it('reads each same-name declaration once across many hits and misses', () => {
      const model = createSemanticModel();
      const starts: Starts = {};
      const routes: ExtractedDecoratorRoute[] = [];
      const count = 64;
      for (let index = 0; index < count; index++) {
        const id = 'method:owner' + index;
        starts[id] = [0, index];
        model.symbols.add(BASE, 'list', id, 'Method');
        routes.push({ ...startingAt(1, index), routePath: '/hit/' + index });
        routes.push({ ...startingAt(2, index), routePath: '/miss/' + index });
      }
      let lines = 0;
      let columns = 0;
      const out = resolveRouteHandlerSymbols(model, [], routes, {
        ...context(starts),
        nodeStartLine: (id) => {
          lines++;
          return starts[id]?.[0];
        },
        nodeStartColumn: (id) => {
          columns++;
          return starts[id]?.[1];
        },
      });
      expect(out.size).toBe(count);
      for (let index = 0; index < count; index++) {
        expect(out.get('GET /hit/' + index)).toBe('method:owner' + index);
      }
      expect(lines).toBeLessThanOrEqual(count);
      expect(columns).toBeLessThanOrEqual(count);
    });

    it('reads changed graph positions again on the next resolution', () => {
      const model = modelWithBothClasses();
      const route = startingAt(5, 2);
      expect(
        resolveRouteHandlerSymbols(model, [], [route], context(TWO_CLASSES)).get(GET_ORDERS),
      ).toBe('method:CrudController.list');
      const moved = {
        'method:CrudController.list': [11, 2],
        'method:OtherBase.list': [4, 2],
      } satisfies Starts;
      expect(resolveRouteHandlerSymbols(model, [], [route], context(moved)).get(GET_ORDERS)).toBe(
        'method:OtherBase.list',
      );
    });

    it('stamps nothing when both methods start at the named position', () => {
      const out = resolveRouteHandlerSymbols(
        modelWithBothClasses(),
        [],
        [startingAt(5, 2)],
        context({ 'method:CrudController.list': [4, 2], 'method:OtherBase.list': [4, 2] }),
      );

      expect(out.has(GET_ORDERS)).toBe(false);
    });

    it.each([
      { label: 'no position', readers: undefined },
      {
        label: 'no column',
        readers: { ...context(TWO_CLASSES), nodeStartColumn: undefined },
      },
      {
        label: 'no line',
        readers: { ...context(TWO_CLASSES), nodeStartLine: undefined },
      },
    ])('stamps nothing when $label can be read', ({ readers }) => {
      const out = resolveRouteHandlerSymbols(
        modelWithBothClasses(),
        [],
        [startingAt(5, 2)],
        readers,
      );

      expect(out.has(GET_ORDERS)).toBe(false);
    });

    it('keeps a name the file declares once, whatever range the route names', () => {
      const model = createSemanticModel();
      model.symbols.add(BASE, 'list', 'method:CrudController.list', 'Method');

      const out = resolveRouteHandlerSymbols(model, [], [startingAt(40, 0)], context(TWO_CLASSES));

      expect(out.get(GET_ORDERS)).toBe('method:CrudController.list');
    });
  });

  it('treats an empty routePath as a valid root route when resolving its handler', () => {
    const model = createSemanticModel();
    model.symbols.add(FILE, 'root', 'method:OrderController.root', 'Method');

    const out = resolveRouteHandlerSymbols(
      model,
      [],
      [decoratorRoute({ routePath: '', handlerName: 'root' })],
    );

    expect(out.get(routeNodeKey('GET', '/'))).toBe('method:OrderController.root');
  });

  it('same-identity collision: an unresolvable first route reserves the slot so a later resolvable route cannot stamp it', () => {
    const model = createSemanticModel();
    // Only the SECOND route's handler exists in the model.
    model.symbols.add(FILE, 'second', 'method:OrderController.second', 'Method');

    const out = resolveRouteHandlerSymbols(
      model,
      [],
      [
        // First route at GET /orders is unresolvable (no such symbol) — but it is
        // the route the routes phase makes the Route-node winner, so its slot must
        // be reserved (empty), NOT filled by the later same-identity route.
        decoratorRoute({ handlerName: 'first_missing' }),
        decoratorRoute({ handlerName: 'second' }),
      ],
    );

    // Reservation holds: the identity carries no (wrong) handler. Pre-fix this
    // would have stamped `method:OrderController.second` onto the first node.
    expect(out.has(GET_ORDERS)).toBe(false);
  });

  it('first-writer-wins among resolvable same-identity routes', () => {
    const model = createSemanticModel();
    model.symbols.add(FILE, 'winner', 'method:OrderController.winner', 'Method');
    model.symbols.add(FILE, 'loser', 'method:OrderController.loser', 'Method');

    const out = resolveRouteHandlerSymbols(
      model,
      [],
      [decoratorRoute({ handlerName: 'winner' }), decoratorRoute({ handlerName: 'loser' })],
    );

    expect(out.get(GET_ORDERS)).toBe('method:OrderController.winner');
  });

  it('multi-verb same URL (#2289): GET /orders and POST /orders resolve to distinct keys', () => {
    const model = createSemanticModel();
    model.symbols.add(FILE, 'list', 'method:OrderController.list', 'Method');
    model.symbols.add(FILE, 'create', 'method:OrderController.create', 'Method');

    const out = resolveRouteHandlerSymbols(
      model,
      [],
      [
        decoratorRoute({ httpMethod: 'GET', handlerName: 'list' }),
        decoratorRoute({ httpMethod: 'POST', decoratorName: 'PostMapping', handlerName: 'create' }),
      ],
    );

    // Two independent identities — neither evicts the other (the pre-#2289
    // URL-only key would have dropped POST /orders as a duplicate of GET /orders).
    expect(out.get(routeNodeKey('GET', '/orders'))).toBe('method:OrderController.list');
    expect(out.get(routeNodeKey('POST', '/orders'))).toBe('method:OrderController.create');
  });

  it('data-table bare handlers resolve in their lexical file', () => {
    const model = createSemanticModel();
    model.symbols.add('src/routes.js', 'list', 'function:list', 'Function');

    const out = resolveRouteHandlerSymbols(
      model,
      [],
      [
        decoratorRoute({
          filePath: 'src/routes.js',
          source: DATA_ROUTE_TABLE_SOURCE,
          handlerName: 'list',
        }),
      ],
    );

    expect(out.get(GET_ORDERS)).toBe('function:list');
  });

  it('data-table named imports resolve only exported callables', () => {
    const model = createSemanticModel();
    const exported = model.symbols.add(
      'src/handlers.js',
      'listUsers',
      'function:listUsers',
      'Function',
    );

    const out = resolveRouteHandlerSymbols(
      model,
      [],
      [
        decoratorRoute({
          filePath: 'src/routes.js',
          source: DATA_ROUTE_TABLE_SOURCE,
          handlerName: 'handleUsers',
        }),
      ],
      {
        files: [
          {
            filePath: 'src/routes.js',
            localDefs: [],
            parsedImports: [
              {
                kind: 'named',
                localName: 'handleUsers',
                importedName: 'listUsers',
                targetRaw: './handlers.js',
              },
            ],
          },
        ],
        resolveImportTarget: () => 'src/handlers.js',
        isExportedSymbol: (nodeId) => nodeId === exported.nodeId,
      },
    );

    expect(out.get(GET_ORDERS)).toBe(exported.nodeId);
  });

  it('data-table named imports reject private callables', () => {
    const model = createSemanticModel();
    model.symbols.add('src/handlers.js', 'listUsers', 'function:listUsers', 'Function');

    const out = resolveRouteHandlerSymbols(
      model,
      [],
      [
        decoratorRoute({
          filePath: 'src/routes.js',
          source: DATA_ROUTE_TABLE_SOURCE,
          handlerName: 'handleUsers',
        }),
      ],
      {
        files: [
          {
            filePath: 'src/routes.js',
            localDefs: [],
            parsedImports: [
              {
                kind: 'named',
                localName: 'handleUsers',
                importedName: 'listUsers',
                targetRaw: './handlers.js',
              },
            ],
          },
        ],
        resolveImportTarget: () => 'src/handlers.js',
        isExportedSymbol: () => false,
      },
    );

    expect(out.has(GET_ORDERS)).toBe(false);
  });

  it('data-table named-import members reject private owners', () => {
    const model = createSemanticModel();
    const owner = model.symbols.add('src/handlers.js', 'auth', 'object:auth', 'Variable');
    model.methods.register(owner.nodeId, 'getCurrentUser', {
      filePath: 'src/handlers.js',
      qualifiedName: 'getCurrentUser',
      nodeId: 'method:auth.getCurrentUser',
      type: 'Method',
      ownerId: owner.nodeId,
    });

    const out = resolveRouteHandlerSymbols(
      model,
      [],
      [
        decoratorRoute({
          filePath: 'src/routes.js',
          source: DATA_ROUTE_TABLE_SOURCE,
          handlerName: 'authService.getCurrentUser',
        }),
      ],
      {
        files: [
          {
            filePath: 'src/routes.js',
            localDefs: [],
            parsedImports: [
              {
                kind: 'named',
                localName: 'authService',
                importedName: 'auth',
                targetRaw: './handlers.js',
              },
            ],
          },
        ],
        resolveImportTarget: () => 'src/handlers.js',
        isExportedSymbol: () => false,
      },
    );

    expect(out.has(GET_ORDERS)).toBe(false);
  });

  it('data-table members resolve through their proven same-file owner', () => {
    const model = createSemanticModel();
    model.symbols.add('src/routes.js', 'auth', 'object:auth', 'Variable');
    model.methods.register('object:auth', 'getCurrentUser', {
      filePath: 'src/routes.js',
      qualifiedName: 'getCurrentUser',
      nodeId: 'method:auth.getCurrentUser',
      type: 'Method',
      ownerId: 'object:auth',
    });

    const out = resolveRouteHandlerSymbols(
      model,
      [],
      [
        decoratorRoute({
          filePath: 'src/routes.js',
          source: DATA_ROUTE_TABLE_SOURCE,
          handlerName: 'auth.getCurrentUser',
        }),
      ],
    );

    expect(out.get(GET_ORDERS)).toBe('method:auth.getCurrentUser');
  });

  it('data-table members refuse an unrelated terminal-name decoy', () => {
    const model = createSemanticModel();
    model.symbols.add('src/routes.js', 'getCurrentUser', 'function:decoy', 'Function');

    const out = resolveRouteHandlerSymbols(
      model,
      [],
      [
        decoratorRoute({
          filePath: 'src/routes.js',
          source: DATA_ROUTE_TABLE_SOURCE,
          handlerName: 'externalAuth.getCurrentUser',
        }),
      ],
    );

    expect(out.has(GET_ORDERS)).toBe(false);
  });

  it('data-table members suppress unsupported multi-level receiver chains', () => {
    const model = createSemanticModel();
    model.symbols.add('src/routes.js', 'services', 'object:services', 'Variable');
    model.methods.register('object:services', 'getCurrentUser', {
      filePath: 'src/routes.js',
      qualifiedName: 'getCurrentUser',
      nodeId: 'method:decoy',
      type: 'Method',
      ownerId: 'object:services',
    });

    const out = resolveRouteHandlerSymbols(
      model,
      [],
      [
        decoratorRoute({
          filePath: 'src/routes.js',
          source: DATA_ROUTE_TABLE_SOURCE,
          handlerName: 'services.auth.getCurrentUser',
        }),
      ],
    );

    expect(out.has(GET_ORDERS)).toBe(false);
  });

  it('an unresolved data-table entry does not reserve a valid framework route identity', () => {
    const model = createSemanticModel();
    model.symbols.add(FILE, 'list', 'method:OrderController.list', 'Method');

    const out = resolveRouteHandlerSymbols(
      model,
      [],
      [
        decoratorRoute({
          filePath: 'src/routes.js',
          source: DATA_ROUTE_TABLE_SOURCE,
          handlerName: 'missing.handler',
        }),
        decoratorRoute({ handlerName: 'list' }),
      ],
    );

    expect(out.get(GET_ORDERS)).toBe('method:OrderController.list');
  });

  it('an unresolved data-table duplicate suppresses the route identity', () => {
    const model = createSemanticModel();
    model.symbols.add('src/routes.js', 'second', 'function:second', 'Function');

    const out = resolveRouteHandlerSymbols(
      model,
      [],
      [
        decoratorRoute({
          filePath: 'src/routes.js',
          source: DATA_ROUTE_TABLE_SOURCE,
          handlerName: 'missing',
        }),
        decoratorRoute({
          filePath: 'src/routes.js',
          source: DATA_ROUTE_TABLE_SOURCE,
          handlerName: 'second',
        }),
      ],
    );

    expect(out.has(GET_ORDERS)).toBe(false);
  });

  it('different resolvable handlers for one data-table identity are suppressed', () => {
    const model = createSemanticModel();
    model.symbols.add('src/routes.js', 'first', 'function:first', 'Function');
    model.symbols.add('src/routes.js', 'second', 'function:second', 'Function');

    const out = resolveRouteHandlerSymbols(
      model,
      [],
      [
        decoratorRoute({
          filePath: 'src/routes.js',
          source: DATA_ROUTE_TABLE_SOURCE,
          handlerName: 'first',
        }),
        decoratorRoute({
          filePath: 'src/routes.js',
          source: DATA_ROUTE_TABLE_SOURCE,
          handlerName: 'second',
        }),
      ],
    );

    expect(out.has(GET_ORDERS)).toBe(false);
  });

  it('fails closed for default imports even when the target file has an exported callable', () => {
    const model = createSemanticModel();
    const exported = model.symbols.add(
      'src/handlers.js',
      'listUsers',
      'function:listUsers',
      'Function',
    );
    const privateHelper = model.symbols.add(
      'src/handlers.js',
      'helper',
      'function:helper',
      'Function',
    );

    const out = resolveRouteHandlerSymbols(
      model,
      [],
      [
        decoratorRoute({
          filePath: 'src/routes.js',
          source: DATA_ROUTE_TABLE_SOURCE,
          handlerName: 'handleUsers',
        }),
      ],
      {
        files: [
          {
            filePath: 'src/routes.js',
            localDefs: [],
            parsedImports: [
              {
                kind: 'alias',
                localName: 'handleUsers',
                importedName: 'default',
                alias: 'handleUsers',
                targetRaw: './handlers.js',
              },
            ],
          },
          {
            filePath: 'src/handlers.js',
            localDefs: [exported, privateHelper],
            parsedImports: [],
          },
        ],
        resolveImportTarget: () => 'src/handlers.js',
        isExportedSymbol: (nodeId) => nodeId === exported.nodeId,
      },
    );

    expect(out.has(GET_ORDERS)).toBe(false);
  });

  it('does not infer a barrel helper as a default re-export target', () => {
    const model = createSemanticModel();
    const helper = model.symbols.add('src/barrel.js', 'helper', 'function:helper', 'Function');

    const out = resolveRouteHandlerSymbols(
      model,
      [],
      [
        decoratorRoute({
          filePath: 'src/routes.js',
          source: DATA_ROUTE_TABLE_SOURCE,
          handlerName: 'handleUsers',
        }),
      ],
      {
        files: [
          {
            filePath: 'src/routes.js',
            localDefs: [],
            parsedImports: [
              {
                kind: 'alias',
                localName: 'handleUsers',
                importedName: 'default',
                alias: 'handleUsers',
                targetRaw: './barrel.js',
              },
            ],
          },
          {
            filePath: 'src/barrel.js',
            localDefs: [{ ...helper, nodeId: 'def:helper', qualifiedName: 'helper' }],
            parsedImports: [
              {
                kind: 'named',
                localName: 'default',
                importedName: 'default',
                targetRaw: './actual.js',
              },
            ],
          },
        ],
        resolveImportTarget: (parsedImport) =>
          parsedImport.targetRaw === './barrel.js' ? 'src/barrel.js' : 'src/actual.js',
        isExportedSymbol: (nodeId) => nodeId === helper.nodeId,
      },
    );

    expect(out.has(GET_ORDERS)).toBe(false);
  });

  it('ordinary decorator routes do not gain the repo-wide fallback', () => {
    const model = createSemanticModel();
    model.symbols.add('src/other.js', 'list', 'function:other.list', 'Function');

    const out = resolveRouteHandlerSymbols(model, [], [decoratorRoute()]);

    expect(out.has(GET_ORDERS)).toBe(false);
  });
});

describe('resolveRouteHandlerSymbols — Laravel framework routes', () => {
  const CTRL = 'app/Http/Controllers/OrderController.php';

  function laravelRoute(overrides: Partial<ExtractedRoute> = {}): ExtractedRoute {
    return {
      filePath: 'routes/web.php',
      httpMethod: 'get',
      routePath: '/orders',
      routeName: null,
      controllerName: 'OrderController',
      methodName: 'index',
      middleware: [],
      prefix: null,
      lineNumber: 1,
      ...overrides,
    };
  }

  it('resolvable controller + unique method → stamped', () => {
    const model = createSemanticModel();
    model.symbols.add(CTRL, 'OrderController', 'class:OrderController', 'Class');
    model.symbols.add(CTRL, 'index', 'method:OrderController.index', 'Method', {
      ownerId: 'class:OrderController',
    });

    const out = resolveRouteHandlerSymbols(model, [laravelRoute()], []);

    expect(out.get(routeNodeKey('GET', '/orders'))).toBe('method:OrderController.index');
  });

  it('ambiguous exact method name in controller file → fail-open, no stamp', () => {
    const model = createSemanticModel();
    model.symbols.add(CTRL, 'OrderController', 'class:OrderController', 'Class');
    model.symbols.add(CTRL, 'index', 'method:OrderController.index#1', 'Method', {
      ownerId: 'class:OrderController',
    });
    model.symbols.add(CTRL, 'index', 'method:OrderController.index#2', 'Method', {
      ownerId: 'class:OrderController',
    });

    const out = resolveRouteHandlerSymbols(model, [laravelRoute()], []);

    expect(out.has(routeNodeKey('GET', '/orders'))).toBe(false);
  });

  it('an empty routePath still resolves its handler as the root route', () => {
    const model = createSemanticModel();
    model.symbols.add(CTRL, 'OrderController', 'class:OrderController', 'Class');
    model.symbols.add(CTRL, 'index', 'method:OrderController.index', 'Method', {
      ownerId: 'class:OrderController',
    });

    const out = resolveRouteHandlerSymbols(model, [laravelRoute({ routePath: '' })], []);

    expect(out.get(routeNodeKey('GET', '/'))).toBe('method:OrderController.index');
  });

  it('a handler spelled in another case resolves to the controller method', () => {
    const model = createSemanticModel();
    model.symbols.add(CTRL, 'OrderController', 'class:OrderController', 'Class');
    model.symbols.add(CTRL, 'index', 'method:OrderController.index', 'Method', {
      ownerId: 'class:OrderController',
    });

    const out = resolveRouteHandlerSymbols(model, [laravelRoute({ methodName: 'INDEX' })], []);

    expect(out.get(routeNodeKey('GET', '/orders'))).toBe('method:OrderController.index');
  });

  it('two same-name methods owned by another class do not block the case-insensitive fallback', () => {
    const model = createSemanticModel();
    model.symbols.add(CTRL, 'OrderController', 'class:OrderController', 'Class');
    model.symbols.add(CTRL, 'index', 'method:OrderController.index', 'Method', {
      ownerId: 'class:OrderController',
    });
    model.symbols.add(CTRL, 'INDEX', 'method:Other.INDEX#1', 'Method', {
      ownerId: 'class:Other',
    });
    model.symbols.add(CTRL, 'INDEX', 'method:Other.INDEX#2', 'Method', {
      ownerId: 'class:Other',
    });

    const out = resolveRouteHandlerSymbols(model, [laravelRoute({ methodName: 'INDEX' })], []);

    expect(out.get(routeNodeKey('GET', '/orders'))).toBe('method:OrderController.index');
  });

  it('uses case-insensitive fallback when a single unrelated same-name method exists in another class', () => {
    const model = createSemanticModel();
    model.symbols.add(CTRL, 'Other', 'class:Other', 'Class');
    model.symbols.add(CTRL, 'INDEX', 'method:Other.INDEX', 'Method', {
      ownerId: 'class:Other',
    });
    model.symbols.add(CTRL, 'OrderController', 'class:OrderController', 'Class');
    model.symbols.add(CTRL, 'index', 'method:OrderController.index', 'Method', {
      ownerId: 'class:OrderController',
    });

    const out = resolveRouteHandlerSymbols(model, [laravelRoute({ methodName: 'INDEX' })], []);

    expect(out.get(routeNodeKey('GET', '/orders'))).toBe('method:OrderController.index');
  });

  it('a case-insensitive match owned by another class is not stamped', () => {
    const model = createSemanticModel();
    model.symbols.add(CTRL, 'OrderController', 'class:OrderController', 'Class');
    model.symbols.add(CTRL, 'index', 'method:Helper.index', 'Method', {
      ownerId: 'class:Helper',
    });

    const out = resolveRouteHandlerSymbols(model, [laravelRoute({ methodName: 'INDEX' })], []);

    expect(out.has(routeNodeKey('GET', '/orders'))).toBe(false);
  });

  it('an exact-case match owned by another class is not stamped', () => {
    const model = createSemanticModel();
    model.symbols.add(CTRL, 'OrderController', 'class:OrderController', 'Class');
    model.symbols.add(CTRL, 'index', 'method:Helper.index', 'Method', {
      ownerId: 'class:Helper',
    });

    const out = resolveRouteHandlerSymbols(model, [laravelRoute({ methodName: 'index' })], []);

    expect(out.has(routeNodeKey('GET', '/orders'))).toBe(false);
  });

  it('non-PHP route file does not use case-insensitive controller method fallback', () => {
    const model = createSemanticModel();
    model.symbols.add(CTRL, 'OrderController', 'class:OrderController', 'Class');
    model.symbols.add(CTRL, 'index', 'method:OrderController.index', 'Method', {
      ownerId: 'class:OrderController',
    });

    const out = resolveRouteHandlerSymbols(
      model,
      [laravelRoute({ filePath: 'routes/web.py', methodName: 'INDEX' })],
      [],
    );

    expect(out.has(routeNodeKey('GET', '/orders'))).toBe(false);
  });

  it('ambiguous controller short-name (>1) → fail-open, no stamp', () => {
    const model = createSemanticModel();
    model.symbols.add(
      'app/A/OrderController.php',
      'OrderController',
      'class:A.OrderController',
      'Class',
    );
    model.symbols.add(
      'app/B/OrderController.php',
      'OrderController',
      'class:B.OrderController',
      'Class',
    );

    const out = resolveRouteHandlerSymbols(model, [laravelRoute()], []);

    expect(out.has(routeNodeKey('GET', '/orders'))).toBe(false);
  });
});

describe('resolveRouteHandlerSymbols — provider-owned handler resolution', () => {
  const GET_X = routeNodeKey('GET', '/x');
  const ROUTE_FILE = 'app/router/router.go';

  const baseContext = {
    files: [
      {
        filePath: ROUTE_FILE,
        localDefs: [],
        parsedImports: [
          {
            kind: 'namespace' as const,
            localName: 'handlers',
            importedName: 'handlers',
            targetRaw: 'example.com/app/handlers',
          },
        ],
      },
    ],
    resolveImportTarget: () => null,
    isExportedSymbol: () => false,
  };

  it('asks the route language hook instead of the same-file lookup', () => {
    const model = createSemanticModel();
    // A same-file def the default path would pick — the hook must win.
    model.symbols.add(ROUTE_FILE, 'Login', 'function:same-file', 'Function');

    const out = resolveRouteHandlerSymbols(
      model,
      [],
      [decoratorRoute({ filePath: ROUTE_FILE, routePath: '/x', handlerName: 'Login' })],
      { ...baseContext, providerRouteHandler: () => () => 'method:from-hook' },
    );

    expect(out.get(GET_X)).toBe('method:from-hook');
  });

  it('hands the hook every file a unique import binding resolves to', () => {
    const seen: (readonly string[])[] = [];
    resolveRouteHandlerSymbols(
      createSemanticModel(),
      [],
      [decoratorRoute({ filePath: ROUTE_FILE, routePath: '/x', handlerName: 'handlers.H' })],
      {
        ...baseContext,
        resolveImportTargets: () => ['app/handlers/a.go', 'app/handlers/b.go'],
        providerRouteHandler: () => (route, ctx) => {
          seen.push(ctx.importTargetsFor(route.filePath, 'handlers'));
          seen.push(ctx.importTargetsFor(route.filePath, 'missing'));
          return undefined;
        },
      },
    );

    expect(seen).toEqual([['app/handlers/a.go', 'app/handlers/b.go'], []]);
  });

  it('a declined hook still reserves the identity (first-writer-wins)', () => {
    const model = createSemanticModel();
    model.symbols.add(FILE, 'list', 'method:later', 'Method');

    const out = resolveRouteHandlerSymbols(
      model,
      [],
      [
        decoratorRoute({ filePath: ROUTE_FILE, routePath: '/x', handlerName: 'h.List' }),
        decoratorRoute({ routePath: '/x', handlerName: 'list' }),
      ],
      {
        ...baseContext,
        providerRouteHandler: (filePath) => (filePath === ROUTE_FILE ? () => undefined : undefined),
      },
    );

    expect(out.has(GET_X)).toBe(false);
  });

  it('keeps the same-file lookup for a language without the hook', () => {
    const model = createSemanticModel();
    model.symbols.add(FILE, 'list', 'method:OrderController.list', 'Method');

    const out = resolveRouteHandlerSymbols(model, [], [decoratorRoute()], {
      ...baseContext,
      providerRouteHandler: () => undefined,
    });

    expect(out.get(routeNodeKey('GET', '/orders'))).toBe('method:OrderController.list');
  });
});
