import { describe, expect, it, vi } from 'vitest';
import Parser from 'tree-sitter';
import TypeScript from 'tree-sitter-typescript';
import JavaScript from 'tree-sitter-javascript';
import {
  extractNestInheritanceFacts,
  extractNestRoutes,
} from '../../src/core/ingestion/languages/typescript/nest.js';
import { normalizeExtractedRoutePath } from '../../src/core/ingestion/route-extractors/route-path.js';

const tsParser = new Parser();
tsParser.setLanguage(TypeScript.typescript);

// The extractor is registered on the JavaScript provider too, and the two
// grammars place a method decorator differently, so both must be exercised.
const jsParser = new Parser();
jsParser.setLanguage(JavaScript);

const extract = (source: string) =>
  extractNestRoutes(tsParser.parse(source), 'src/x.controller.ts');

const extractJs = (source: string) =>
  extractNestRoutes(jsParser.parse(source), 'src/x.controller.js');

/** What the routes phase will key the Route node by: verb + joined path. */
const format = (routes: ReturnType<typeof extract>) =>
  routes.map(
    (r) => `${r.httpMethod} ${normalizeExtractedRoutePath(r.routePath, r.prefix ?? null)}`,
  );

const urls = (source: string) => format(extract(source));
const jsUrls = (source: string) => format(extractJs(source));

describe('NestJS decorator routes', () => {
  it.each([extract, extractJs])('enumerates array indices before other prototype keys', (read) => {
    const names = ['10', '09', '4294967295', '2', '4294967294', '__proto__', '0'];
    const members = names.map((name) => `@Get('${name}') '${name}'() {}`).join('\n');
    const expected = ['0', '2', '10', '4294967294', '09', '4294967295', '__proto__'];
    const direct = `@Controller('x') class Direct { ${members} }`;
    const inherited = `class Base { ${members} } @Controller('x') class Child extends Base {}`;
    for (const source of [direct, inherited]) {
      expect(read(source).map((route) => route.routePath)).toEqual(expected);
    }
  });

  it('joins the controller prefix with each method path', () => {
    expect(
      urls(`
        @Controller('venues')
        export class VenueController {
          @Get()
          findAll() {}

          @Get('search')
          search() {}

          @Post(':id/follow')
          follow(@Param('id') id: string) {}

          @Delete(':id')
          remove() {}
        }
      `),
    ).toEqual([
      'GET /venues',
      'GET /venues/search',
      'POST /venues/:id/follow',
      'DELETE /venues/:id',
    ]);
  });

  it("emits '/' rather than '' for a pathless @Get, so the handler still resolves", () => {
    // call-processor's claim() short-circuits on a falsy routePath, so ''
    // would create the Route node but silently lose its handler symbol.
    // Both spellings normalize to the same URL.
    const [route] = extract(`
      @Controller('venues')
      export class VenueController {
        @Get()
        findAll() {}
      }
    `);
    expect(route.routePath).toBe('/');
    expect(normalizeExtractedRoutePath(route.routePath, route.prefix ?? null)).toBe('/venues');
  });

  it('handles a prefixless @Controller()', () => {
    expect(
      urls(`
        @Controller()
        export class AppController {
          @Get('health')
          health() {}
        }
      `),
    ).toEqual(['GET /health']);
  });

  it('captures the handler method name for symbol resolution', () => {
    const routes = extract(`
      @Controller('users')
      export class UserController {
        @Patch(':id')
        updateOne() {}
      }
    `);

    expect(routes).toHaveLength(1);
    expect(routes[0]).toMatchObject({
      httpMethod: 'PATCH',
      routePath: ':id',
      prefix: 'users',
      decoratorName: 'Patch',
      handlerName: 'updateOne',
      filePath: 'src/x.controller.ts',
    });
  });

  it('supports a non-exported controller and all verbs', () => {
    expect(
      urls(`
        @Controller('a')
        class A {
          @Put('p') p() {}
          @Head('h') h() {}
          @Options('o') o() {}
          @All('any') any() {}
        }
      `),
    ).toEqual(['PUT /a/p', 'HEAD /a/h', 'OPTIONS /a/o', '* /a/any']);
  });

  it('applies each controller its own prefix when a file declares several', () => {
    expect(
      urls(`
        @Controller('one')
        export class One { @Get('x') x() {} }

        @Controller('two')
        export class Two { @Get('y') y() {} }
      `),
    ).toEqual(['GET /one/x', 'GET /two/y']);
  });

  it('carries stacked decorators through to the route', () => {
    expect(
      urls(`
        @Controller('secure')
        export class SecureController {
          @UseGuards(AuthGuard)
          @Get('me')
          me() {}
        }
      `),
    ).toEqual(['GET /secure/me']);
  });

  it('sees through a comment between the decorators and the method', () => {
    // Found on a real controller: four stacked decorators, then a JSDoc block,
    // then the method. Breaking the backward walk at the comment made the
    // entire route invisible.
    expect(
      urls(`
        @Controller('dev')
        export class DevController {
          @Post('simulate-expiry')
          @HttpCode(HttpStatus.OK)
          @ApiOperation({ summary: 'x' })
          /**
           * Simulate an expiry.
           */
          simulateExpiry() {}
        }
      `),
    ).toEqual(['POST /dev/simulate-expiry']);
  });

  it('sees through a comment between @Controller and the class', () => {
    expect(
      urls(`
        @Controller('docs')
        /** The controller. */
        export class DocsController {
          @Get('x') x() {}
        }
      `),
    ).toEqual(['GET /docs/x']);
  });

  // ─── Precision guards ──────────────────────────────────────────────

  it('ignores verb-named decorators on a class that is not a @Controller', () => {
    // `Get`/`Post` are ordinary identifiers; without the @Controller
    // requirement any library reusing those names mints phantom endpoints.
    // The unrelated controller is what makes this test reach the per-class
    // check: without a `@Controller` anywhere the file short-circuits at the
    // parse-free substring gate and the assertion proves nothing.
    expect(
      urls(`
        @Controller('y')
        export class RealController {
          @Get('real')
          real() {}
        }

        @Injectable()
        export class NotAController {
          @Get('looks-like-a-route')
          nope() {}
        }
      `),
    ).toEqual(['GET /y/real']);
  });

  it.each([
    { label: 'a constant it cannot read', argument: 'ROUTES.SEARCH' },
    { label: 'an interpolated template', argument: '`${prefix}/search`' },
    { label: 'an array with one element it cannot read', argument: "['a', ROUTES.ADMIN]" },
  ])('drops a route whose path is $label', ({ argument }) => {
    // A wrong URL is worse than a missing one — route_map presents this as fact.
    // The array row is why one bad element poisons the whole array rather than
    // emitting its readable siblings: a half-mapped controller reads as a fully
    // mapped one, which is the same lie with less to notice.
    expect(
      extract(`
        @Controller('x')
        export class C {
          @Get(${argument})
          search() {}
        }
      `),
    ).toEqual([]);
  });

  it('drops every route of a controller whose prefix cannot be read', () => {
    expect(
      extract(`
        @Controller(BASE_PATH)
        export class C {
          @Get('search')
          search() {}
        }
      `),
    ).toEqual([]);
  });

  it('returns nothing for a file with no @Controller at all', () => {
    expect(extract(`export function get() { return 1; }`)).toEqual([]);
  });

  // ─── Literal decoding ──────────────────────────────────────────────

  it('decodes an escape in a path instead of deleting it', () => {
    // The source below spells the Nest regex param the way a controller does,
    // `@Get(':id(\\d+)')`, whose runtime value is `:id(\d+)`. tree-sitter SPLITS
    // that literal around the escape_sequence, so keeping only the
    // string_fragment children and joining them yielded `:id(d+)` — a URL the
    // app never serves, i.e. the wrong-path outcome this module calls worse
    // than a missing one.
    const [route] = extract(`
      @Controller('users')
      export class UserController {
        @Get(':id(\\\\d+)')
        one() {}
      }
    `);
    expect(route.routePath).toBe(':id(\\d+)');
  });

  it('decodes a unicode escape rather than dropping its payload', () => {
    expect(
      urls(`
        @Controller('v')
        export class C {
          @Get('/v\\u0069ews')
          views() {}
        }
      `),
    ).toEqual(['GET /v/views']);
  });

  it("treats an empty @Controller('') as carrying no prefix", () => {
    const [route] = extract(`
      @Controller('')
      export class C {
        @Get('a') a() {}
      }
    `);
    expect(route.prefix).toBeNull();
    expect(normalizeExtractedRoutePath(route.routePath, route.prefix ?? null)).toBe('/a');
  });

  // ─── Multi-path (array form) ───────────────────────────────────────

  it('emits one route per path for the array form', () => {
    // `@Get(['a','b'])` mounts the handler at BOTH URLs, so both are routes.
    // N paths needs no new field to say so: N routes is what an
    // ExtractedDecoratorRoute[] already is, the same representation spring.ts
    // uses for `@GetMapping({"/a","/b"})`.
    const routes = extract(`
      @Controller('x')
      export class C {
        @Get(['a', 'b'])
        search() {}
      }
    `);

    expect(format(routes)).toEqual(['GET /x/a', 'GET /x/b']);
    // Everything other than the path is the same route twice — in particular
    // the handler, or only one of the two URLs would resolve to a symbol.
    expect(routes.map((r) => r.handlerName)).toEqual(['search', 'search']);
  });

  it('skips comments in both the controller options array and the method paths', () => {
    expect(
      urls(`@Controller({ path: ['cats' /* controller */] })
export class Cats {
  @Get(['first', /* method */ 'second'])
  both() {}
}`),
    ).toEqual(['GET /cats/first', 'GET /cats/second']);
  });

  it('reads a single-element array as that one path', () => {
    expect(
      urls(`
        @Controller(['a'])
        export class C {
          @Get(['b']) b() {}
        }
      `),
    ).toEqual(['GET /a/b']);
  });

  it('emits nothing for an empty array path, and drops only the route it skips', () => {
    // `@Get([])` is legal and mounts no URL. It is neither a pathless `@Get()`
    // nor an unreadable path: reading it as the first would mint `GET /x`, a
    // URL the app does not serve.
    expect(
      extract(`
        @Controller('x')
        export class C {
          @Get([]) none() {}
        }
      `),
    ).toEqual([]);

    // Whichever the reason a path yields no route — knowably empty, or
    // unreadable — it costs exactly its own route and not the controller's
    // others, which is what makes a per-decorator skip safe.
    expect(
      urls(`
        @Controller('x')
        export class C {
          @Get([]) none() {}
          @Get(ROUTES.ADMIN) admin() {}
          @Get('a') a() {}
        }
      `),
    ).toEqual(['GET /x/a']);
  });

  it('decodes escapes inside array elements too', () => {
    // Each element goes through the same `plainString` a scalar path does, so
    // the split-around-escape_sequence trap cannot come back on this arm alone.
    expect(
      extract(`
        @Controller('u')
        export class C {
          @Get([':id(\\\\d+)', '/v\\u0069ews'])
          one() {}
        }
      `).map((r) => r.routePath),
    ).toEqual([':id(\\d+)', '/views']);
  });

  // ─── Controller shapes ─────────────────────────────────────────────

  it('extracts routes from an abstract controller base class', () => {
    // `export abstract class` parses as abstract_class_declaration, a separate
    // node type — and a decorated abstract base sharing CRUD routes with its
    // subclasses is ordinary Nest, so missing it drops the whole controller.
    expect(
      urls(`
        @Controller('base')
        export abstract class BaseController {
          @Get('a') a() {}
        }
      `),
    ).toEqual(['GET /base/a']);
  });

  it('reads the path out of the object form used for URI versioning', () => {
    expect(
      urls(`
        @Controller({ path: 'cats', version: '1' })
        export class CatsController {
          @Get('breeds') breeds() {}
        }
      `),
    ).toEqual(['GET /cats/breeds']);
  });

  it('reads a quoted path key, rather than dropping the class over the quotes', () => {
    expect(
      urls(`
        @Controller({ 'path': 'cats' })
        export class CatsController {
          @Get('breeds') breeds() {}
        }
      `),
    ).toEqual(['GET /cats/breeds']);
  });

  it.each([
    { label: 'no path key', argument: "{ version: '1' }" },
    { label: 'a computed path', argument: '{ path: BASE_PATH }' },
    { label: 'a computed path key', argument: "{ [PATH_KEY]: 'cats' }" },
  ])('still drops a controller whose object form has $label', ({ argument }) => {
    expect(
      extract(`
        @Controller(${argument})
        export class C {
          @Get('a') a() {}
        }
      `),
    ).toEqual([]);
  });

  // A `path` pair proves the mount point only when nothing ELSE in the object
  // can replace it. `{ path: 'cats', ...options }` reads as `cats` under a
  // first-match scan and mounts wherever `options.path` says at runtime;
  // `{ path: 'cats', path: 'dogs' }` mounts at `dogs`. Both are the wrong-URL
  // outcome this module calls worse than a missing one, and both are silent —
  // a published `/cats` looks exactly like a correct one. So the object is read
  // only when every member is a named, non-repeated pair: the whole-entry
  // fail-closed shape `routeFromObject` uses in data-route-table.ts.
  it.each([
    // `options.path` overrides the pair above it, so the extracted prefix and
    // the served prefix disagree with nothing in the file to say so.
    { label: 'a trailing spread', argument: "{ path: 'cats', ...options }" },
    // Deterministically SAFE under JS evaluation order — a later `path` pair
    // always wins over an earlier spread — and refused anyway. Reading member
    // order as proof makes the verdict turn on which side of the spread the
    // author happened to type `path`, and how often each spelling occurs in
    // real controllers is unmeasured. Meanwhile the two failure directions are
    // not symmetric: reading it wrong publishes a URL the app never serves, and
    // `route_map`/`api_impact` present that as fact, while refusing omits a
    // route that is still findable in source.
    { label: 'a leading spread', argument: "{ ...options, path: 'cats' }" },
    { label: 'nothing but a spread', argument: '{ ...options }' },
    // Last write wins at runtime, so a first-match scan names the loser.
    { label: 'a repeated path key', argument: "{ path: 'cats', path: 'dogs' }" },
    // Visible only through `propertyName`: compared as raw key text, `path` and
    // `'path'` are two different keys and the duplicate check never fires.
    {
      label: 'a repeated path key in its quoted spelling',
      argument: "{ path: 'cats', 'path': 'dogs' }",
    },
    // Refusal is on ANY repeated key, not only `path` — a duplicate anywhere is
    // evidence the object is not the fixed literal it reads as.
    {
      label: 'a repeated key other than path',
      argument: "{ path: 'a', version: '1', version: '2' }",
    },
    // A computed key could evaluate to `path` and take the mount with it.
    { label: 'a computed key beside the path', argument: "{ path: 'a', [dynamicKey]: 'b' }" },
    // `shorthand_property_identifier` and `method_definition`; neither is a
    // `pair`, so neither offers a key/value this file can read.
    { label: 'a shorthand property', argument: '{ path }' },
    { label: 'a method', argument: "{ path: 'a', getFoo() {} }" },
  ])('refuses an object form whose path another member could override: $label', ({ argument }) => {
    expect(
      extract(`
        @Controller(${argument})
        export class C {
          @Get('b') b() {}
        }
      `),
    ).toEqual([]);
  });

  it.each([
    // A comment between two pairs is ordinary formatting. It has to be skipped
    // BEFORE the not-a-pair test above, or the refusal fires on it and costs
    // the controller every route it has.
    {
      label: 'a comment between its pairs',
      argument: "{ path: 'a', /* URI versioning */ version: '1' }",
    },
    // Only `path` has to be provable. A non-literal value on an unrelated key
    // is benign: `containsExecutingExpression` in data-route-table.ts refuses
    // these, but it guards whole-entry declarativeness for a static route
    // table — a different invariant from "can this member move the mount".
    {
      label: 'non-literal values on keys other than path',
      argument: "{ path: 'a', host: 'x', scope: Scope.REQUEST, durable: true }",
    },
  ])('still reads the prefix out of an object form with $label', ({ argument }) => {
    expect(
      urls(`
        @Controller(${argument})
        export class C {
          @Get('b') b() {}
        }
      `),
    ).toEqual(['GET /a/b']);
  });

  it.each([
    { label: 'a single path', argument: "{ path: 'a' }" },
    { label: 'an array of paths', argument: "{ path: ['a', 'b'] }" },
    // The verb gate short-circuits on the object form before the object is
    // walked at all, so the class-form refusal never gets a say here.
    { label: 'an object the class form would also refuse', argument: "{ path: 'a', ...options }" },
  ])('mints nothing from the object form on a VERB decorator ($label)', ({ argument }) => {
    // `@Controller` takes the object form; `@Get` and friends take
    // `string | string[]`. Nest mounts nothing here, so emitting a route would
    // invent a URL — the failure this module exists to avoid, and the reason
    // the class prefix below is deliberately readable: the route is dropped
    // because the METHOD path is unreadable, not because the class was.
    expect(
      extract(`
        @Controller('x')
        export class C {
          @Get(${argument}) a() {}
        }
      `),
    ).toEqual([]);
  });

  it.each([
    { label: 'the bare array form', argument: "['a', 'b']" },
    { label: 'an array inside the object form', argument: "{ path: ['a', 'b'] }" },
  ])('mounts every handler under each path of a multi-path controller: $label', ({ argument }) => {
    // Checked on a running NestJS 12.5.0: the six URLs answer, each from the
    // handler named here, and Nest registers them in this order — the whole
    // class under the first path, then the whole class under the second.
    const routes = extract(`
      @Controller(${argument})
      export class C {
        @Get('x') x() {}
        @Get(['y', 'z']) yz() {}
      }
    `);

    expect(format(routes)).toEqual([
      'GET /a/x',
      'GET /a/y',
      'GET /a/z',
      'GET /b/x',
      'GET /b/y',
      'GET /b/z',
    ]);
    expect(routes.map((route) => route.handlerName)).toEqual(['x', 'yz', 'yz', 'x', 'yz', 'yz']);
  });

  it('mounts a multi-path controller of a .js file under each path', () => {
    expect(
      jsUrls(`
        @Controller(['a', 'b'])
        export class C {
          @All('any')
          any() {}
        }
      `),
    ).toEqual(['* /a/any', '* /b/any']);
  });

  it('reads an empty entry of a multi-path controller as the root mount', () => {
    // `@Controller(['', 'b'])` serves `/x` and `/b/x`: the empty entry is the
    // prefix-less controller, not an entry to skip.
    expect(
      urls(`
        @Controller(['', 'b'])
        export class C {
          @Get('x') x() {}
        }
      `),
    ).toEqual(['GET /x', 'GET /b/x']);
  });

  it('mounts inherited handlers under each path, after the routes of the controller itself', () => {
    // The redeclared `hidden` answers 404 under both paths, as it does under one.
    expect(
      urls(`
        class Base {
          @Get('inherited') inherited() {}
          @Delete('hidden') hidden() {}
        }

        @Controller(['a', 'b'])
        export class C extends Base {
          @Get('own') own() {}
          hidden() {}
        }
      `),
    ).toEqual(['GET /a/own', 'GET /a/inherited', 'GET /b/own', 'GET /b/inherited']);
  });

  it('still drops a multi-path controller when one of its paths cannot be read', () => {
    // Nest serves both mounts. Publishing the readable one alone would show a
    // controller as fully mapped while half of its URLs are missing.
    expect(
      extract(`
        @Controller(['a', ROUTES.ADMIN])
        export class C {
          @Get('x') x() {}
        }
      `),
    ).toEqual([]);
  });

  it('extracts from a .js controller, where a decorator is a CHILD of the method', () => {
    // tree-sitter-javascript nests a method decorator inside method_definition
    // rather than placing it before as a sibling. The same extractor serves the
    // JavaScript provider, so reading siblings only meant every .js Nest
    // controller emitted nothing while the wiring claimed nestjs coverage.
    expect(
      jsUrls(`
        @Controller('venues')
        export class VenueController {
          @UseGuards(AuthGuard)
          @Get('search')
          search() {}
        }
      `),
    ).toEqual(['GET /venues/search']);
  });

  // ─── Verb coverage ─────────────────────────────────────────────────

  it('treats @Sse as the GET endpoint it mounts', () => {
    expect(
      urls(`
        @Controller('events')
        export class EventsController {
          @Sse('stream') stream() {}
        }
      `),
    ).toEqual(['GET /events/stream']);
  });

  it('emits nothing for a decorator that mounts no endpoint', () => {
    // Paired with the @Sse case above: without it, an unsupported route
    // decorator and a non-route decorator are the same silent [].
    expect(
      extract(`
        @Controller('events')
        export class EventsController {
          @UseGuards(AuthGuard) guarded() {}
        }
      `),
    ).toEqual([]);
  });

  it.each(['toString', 'constructor'])(
    'does not mint a route for a decorator named @%s',
    (name) => {
      // The verb table is looked up by decorator name, so a plain object would
      // answer `Object.prototype.toString` here — truthy, and emitted verbatim
      // as the route's httpMethod.
      expect(
        extract(`
        @Controller('x')
        export class C {
          @${name}() f() {}
        }
      `),
      ).toEqual([]);
    },
  );

  it("does not carry a decorated property's decorators onto the next method", () => {
    // The decorator run is accumulated in one forward pass over the class body;
    // a non-method member must reset it, the way the backward walk used to stop.
    expect(
      urls(`
        @Controller('di')
        export class C {
          @Inject(SERVICE)
          private readonly svc: Service;

          @Get('a') a() {}
        }
      `),
    ).toEqual(['GET /di/a']);
  });

  // A Nest route decorator is a FACTORY: `@Get()` invokes it and returns the
  // decorator that registers the route. A bare `@Get` is the factory itself,
  // never applied to anything, so Nest registers nothing — emitting a route for
  // it publishes a URL the app does not serve. `@Get()` with no argument IS a
  // real pathless route and must keep working; the difference is the call, not
  // the argument list.
  it.each([
    { label: 'a bare verb decorator', member: '@Get a() {}' },
    {
      label: 'a bare verb decorator beside a real one',
      member: "@Get a() {}\n  @Post('b') b() {}",
    },
  ])('mints no route for $label', ({ member }) => {
    expect(
      urls(`
        @Controller('x')
        export class C {
          ${member}
        }
      `).filter((route) => route.startsWith('GET')),
    ).toEqual([]);
  });

  it('drops a class whose @Controller is bare rather than invoked', () => {
    // Same rule one level up: an uninvoked `@Controller` registers no
    // controller, so its methods are not routes either.
    expect(
      extract(`
        @Controller
        export class C {
          @Get('a') a() {}
        }
      `),
    ).toEqual([]);
  });

  it('still emits a pathless route for an INVOKED decorator with no argument', () => {
    // The control: `@Get()` differs from `@Get` by the call, and only the call.
    expect(
      urls(`
        @Controller('x')
        export class C {
          @Get() a() {}
        }
      `),
    ).toEqual(['GET /x']);
  });

  // ─── Members Nest never registers as handlers ──────────────────────

  /** Routes a controller emits when `member` is its only member. */
  const memberUrls = (member: string) =>
    urls(`
      @Controller('v')
      export class C {
        ${member}
      }
    `);

  /** A non-handler followed by a real one — the shape both arms below need. */
  const STATIC_THEN_INSTANCE = `
      @Controller('v')
      export class C {
        @Get('s')
        static s() {}

        @Get('i')
        i() {}
      }
    `;

  // Nest's `RequestMapping` writes the handler onto the class PROTOTYPE's
  // `descriptor.value`, and `RouterExplorer` scans prototype instance methods
  // for that metadata. A `static` method lives on the constructor and is never
  // scanned; an accessor's descriptor carries `get`/`set` and no `value` to
  // register. A verb decorator on any of the three mounts NOTHING, so a route
  // minted from one is a URL the app does not serve — the same
  // wrong-answer-dressed-as-fact the object-form refusals above exist for.
  it.each([
    { label: 'a static method', member: "@Get('s') static s() {}" },
    { label: 'a getter', member: "@Get('s') get s(): string { return ''; }" },
    { label: 'a setter', member: "@Get('s') set s(v: string) {}" },
  ])('mints nothing for $label, which Nest never registers as a handler', ({ member }) => {
    expect(memberUrls(member)).toEqual([]);
  });

  // The other half of the modifier check, and the half a mutation can actually
  // reach: these modifiers must NOT reject. `async` matters most — it is the
  // dominant shape of a real Nest handler, so widening the exclusion set to
  // include it would silently delete most routes in most Nest repos while the
  // table above stayed green. `override` and an accessibility modifier are the
  // other tokens that sit in the same position on a `method_definition`, and a
  // method merely NAMED `get`/`set`/`static` is a property_identifier, not a
  // modifier — it must survive too.
  it.each([
    { label: 'an async method', member: "@Get('s') async s() {}" },
    { label: 'a public method', member: "@Get('s') public s() {}" },
    { label: 'a protected method', member: "@Get('s') protected s() {}" },
    {
      label: 'an async method with an accessibility modifier',
      member: "@Get('s') public async s() {}",
    },
    { label: 'a method named get', member: "@Get('s') get() {}" },
    { label: 'a method named static', member: "@Get('s') static() {}" },
    // The control for the mints-nothing table above: identical source minus the
    // modifier, which is what makes those three empty results evidence of the
    // check rather than of a fixture that happens to parse to nothing.
    { label: 'a plain instance method', member: "@Get('s') s() {}" },
  ])('still emits the route for $label', ({ member }) => {
    expect(memberUrls(member)).toEqual(['GET /v/s']);
  });

  it.each([
    ['ts', tsParser],
    ['js', jsParser],
  ] as const)(
    'recognizes method names across distinct syntax-node wrappers in %s',
    (ext, parser) => {
      const tree = parser.parse(`
      @Controller('v') class C {
        @Get('instance') get() {}
        @Get('getter') get actual() { return 1; }
        @Get('static') static hidden() {}
      }
    `);
      const method = tree.rootNode.descendantsOfType('method_definition')[0];
      const prototype = Object.getPrototypeOf(method) as Parser.SyntaxNode;
      const original = prototype.childForFieldName;
      // The native binding can return another JS wrapper for the same syntax node.
      const fields = vi.spyOn(prototype, 'childForFieldName').mockImplementation(function (
        this: Parser.SyntaxNode,
        key: string,
      ) {
        const node = original.call(this, key);
        return key === 'name' && node ? (Object.create(node) as Parser.SyntaxNode) : node;
      });
      try {
        expect(format(extractNestRoutes(tree, 'controller.' + ext))).toEqual(['GET /v/instance']);
      } finally {
        fields.mockRestore();
      }
    },
  );

  it('drops a decorated static method under the JavaScript grammar too', () => {
    // tree-sitter-javascript makes a method decorator a CHILD of
    // `method_definition`, so `children` reads `decorator | static |
    // property_identifier | …` and the modifier is NOT at a fixed index — the
    // check has to test every child's type. The instance method beside it is
    // the in-fixture control: its route proves this .js arm still measures
    // something rather than passing on a fixture that parses to nothing.
    expect(jsUrls(STATIC_THEN_INSTANCE)).toEqual(['GET /v/i']);
  });

  it("does not donate a non-handler member's decorator run to the method after it", () => {
    // Pins the UNCONDITIONAL `pending.length = 0` at the end of the member
    // loop, NOT the modifier check: a non-handler must fall through to that
    // clear rather than `continue` past it. Deliberately green before the
    // modifier check existed too — there the static member consumed the run
    // into its own (wrong) route and then cleared it — so this goes red only
    // if a future edit adds the early `continue`. Asserted over the routes
    // attributed to `i`, because the whole-output form would instead be
    // measuring the modifier check the table above already covers.
    const routes = extract(STATIC_THEN_INSTANCE);

    expect(format(routes.filter((route) => route.handlerName === 'i'))).toEqual(['GET /v/i']);
  });

  // ─── Routes inherited from a base class in the same file ───────────
  //
  // Where the extractor follows the chain, the expectation was checked against
  // a running NestJS 12.5.0 application: the listed URLs answer, the absent
  // ones return 404. Two kinds of case say nothing about NestJS. A base class
  // the extractor cannot single out pins a refusal: those snippets are only
  // parsed, and do not establish what NestJS serves. A chain that loops cannot
  // run at all: its case pins that the walk ends, with the routes it met
  // before the chain closed.

  it('mounts the handlers of a same-file base class under the controller prefix', () => {
    const routes = extract(`
      abstract class BaseHealth {
        @Get('ping')
        ping() {}
      }

      @Controller('health')
      export class HealthController extends BaseHealth {}
    `);

    expect(format(routes)).toEqual(['GET /health/ping']);
    // The handler is the base method, on the line where it is declared.
    expect(routes[0]).toMatchObject({ handlerName: 'ping', lineNumber: 4, decoratorName: 'Get' });
  });

  it('lists own routes first, then each base class from the nearest up', () => {
    expect(
      urls(`
        class Root {
          @Get('root') root() {}
        }

        class Mid extends Root {
          @Get('mid') mid() {}
        }

        @Controller('levels')
        export class LevelsController extends Mid {
          @Get('own') own() {}
        }
      `),
    ).toEqual(['GET /levels/own', 'GET /levels/mid', 'GET /levels/root']);
  });

  it('gives each controller that extends the base its own copy of the routes', () => {
    expect(
      urls(`
        class Shared {
          @Get('ping') ping() {}
        }

        @Controller('one')
        export class OneController extends Shared {}

        @Controller('two')
        export class TwoController extends Shared {}
      `),
    ).toEqual(['GET /one/ping', 'GET /two/ping']);
  });

  it('inherits from a base class that is a controller itself', () => {
    expect(
      urls(`
        @Controller('base')
        export class BaseController {
          @Get('ping') ping() {}
        }

        @Controller('sub')
        export class SubController extends BaseController {}
      `),
    ).toEqual(['GET /base/ping', 'GET /sub/ping']);
  });

  it('reads the base through type arguments and an implements clause', () => {
    expect(
      urls(`
        abstract class Crud<T> {
          @Get(':id') findOne(): T | undefined { return undefined; }
        }

        @Controller('users')
        export class UsersController extends Crud<User> implements Marker {}
      `),
    ).toEqual(['GET /users/:id']);
  });

  it('inherits every path of a multi-path decorator and a method-agnostic route', () => {
    expect(
      urls(`
        class Base {
          @Get(['a', 'b']) both() {}
          @All('any') any() {}
        }

        @Controller('multi')
        export class MultiController extends Base {}
      `),
    ).toEqual(['GET /multi/a', 'GET /multi/b', '* /multi/any']);
  });

  it.each([
    {
      label: 'redeclared without a route decorator',
      controllerMember: 'list() {}',
      expected: ['GET /x/kept'],
    },
    {
      label: 'redeclared with another route',
      controllerMember: "@Post('changed') list() {}",
      expected: ['POST /x/changed', 'GET /x/kept'],
    },
    {
      label: 'hidden by an accessor of the same name',
      controllerMember: 'get list() { return () => 1; }',
      expected: ['GET /x/kept'],
    },
    {
      label: 'redeclared under a quoted name',
      controllerMember: "'list'() {}",
      expected: ['GET /x/kept'],
    },
  ])('drops an inherited route $label', ({ controllerMember, expected }) => {
    // Nest walks the prototype chain from the controller up and keeps the first
    // declaration of each name, so the base decorator is never read.
    expect(
      urls(`
        class Base {
          @Get('list') list() {}
          @Get('kept') kept() {}
        }

        @Controller('x')
        export class XController extends Base {
          ${controllerMember}
        }
      `),
    ).toEqual(expected);
  });

  it.each([
    { label: 'a class field', controllerMember: 'list = () => 1;' },
    { label: 'a static method', controllerMember: 'static list() {}' },
    { label: 'a private method', controllerMember: '#list() {}' },
  ])('keeps an inherited route beside $label of the same name', ({ controllerMember }) => {
    // None of the three is a property of the controller prototype, so the base
    // method is still the one Nest finds there.
    expect(
      urls(`
        class Base {
          @Get('list') list() {}
        }

        @Controller('x')
        export class XController extends Base {
          ${controllerMember}
        }
      `),
    ).toEqual(['GET /x/list']);
  });

  it('applies the nearest redeclaration when a class between the two redeclares a handler', () => {
    expect(
      urls(`
        class Root {
          @Get('plain') plain() {}
          @Get('changed') changed() {}
          @Get('kept') kept() {}
        }

        class Mid extends Root {
          plain() {}
          @Post('moved') changed() {}
        }

        @Controller('x')
        export class XController extends Mid {}
      `),
    ).toEqual(['POST /x/moved', 'GET /x/kept']);
  });

  it.each([
    ['TypeScript', urls],
    ['JavaScript', jsUrls],
  ] as const)('respects lexical value bindings in standalone %s extraction', (_language, read) => {
    expect(
      read(`
      class Base { @Get('ping') ping() {} }
      function build({ provider: Base }) {
        @Controller('parameter') class FromParameter extends Base {}
      }
      function initialize() {
        if (true) { var Base = class {}; }
        @Controller('variable') class FromVariable extends Base {}
      }
      try {} catch (Base) {
        @Controller('catch') class FromCatch extends Base {}
      }
      for (const Base of []) {
        @Controller('loop') class FromLoop extends Base {}
      }
      function useModule({ Base: other = Base }) {
        { const Base = other; void Base; }
        @Controller('visible') class FromModule extends Base {}
      }
    `),
    ).toEqual(['GET /visible/ping']);
  });

  it.each([
    ['JavaScript', JavaScript, 'misleading.ts'],
    ['TypeScript', TypeScript.typescript, ''],
    ['TSX', TypeScript.tsx, 'embedded.vue'],
  ] as const)(
    'reuses the parsed %s tree for standalone inheritance',
    (_name, grammar, filePath) => {
      const parser = new Parser();
      parser.setLanguage(grammar);
      const source = String.raw`
      class Base { @Get('ping') ['p\u0069ng']() {} }
      function visible() { @Controller('visible') class Good extends Base {} }
      function shadowed(Base) { @Controller('shadowed') class Hidden extends Base {} }
    `;
      const tree = parser.parse(source);
      expect(tree.rootNode.hasError).toBe(false);
      const parse = vi.spyOn(Parser.prototype, 'parse');
      try {
        const routes = extractNestRoutes(tree, filePath);
        expect(format(routes)).toEqual(['GET /visible/ping']);
        expect(routes.map((route) => route.handlerName)).toEqual(['ping']);
        expect(parse).not.toHaveBeenCalled();
      } finally {
        parse.mockRestore();
      }
    },
  );

  it('does not inherit a decorated static method or accessor of the base', () => {
    expect(
      urls(`
        class Base {
          @Get('static') static make() {}
          @Get('getter') get value() { return 1; }
          @Get('ok') ok() {}
        }

        @Controller('x')
        export class XController extends Base {}
      `),
    ).toEqual(['GET /x/ok']);
  });

  it.each([
    { label: 'imported from another file', declaration: '', heritage: 'Base' },
    {
      label: 'reached through a namespace',
      declaration: "class Base { @Get('ping') ping() {} }",
      heritage: 'ns.Base',
    },
    {
      label: 'wrapped in a mixin call',
      declaration: "class Base { @Get('ping') ping() {} }",
      heritage: 'Mixin(Base)',
    },
    {
      label: 'declared inside a function',
      declaration: "function scope() { class Base { @Get('ping') ping() {} } }",
      heritage: 'Base',
    },
    {
      label: 'declared twice in the file',
      declaration:
        "class Base { @Get('ping') ping() {} }\nfunction scope() { class Base { @Get('pong') pong() {} } }",
      heritage: 'Base',
    },
  ])('inherits nothing from a base class $label', ({ declaration, heritage }) => {
    // Which class the clause reaches is not provable from this file alone, and
    // a wrong base would publish URLs the application does not serve.
    expect(
      urls(`
        ${declaration}

        @Controller('x')
        export class XController extends ${heritage} {
          @Get('own') own() {}
        }
      `),
    ).toEqual(['GET /x/own']);
  });

  it.each([
    {
      label: 'the controller has a computed key',
      base: "@Get('list') list() {}",
      controllerMember: '[HANDLER]() {}',
    },
    {
      label: 'the base handler has a computed key',
      base: "@Get('list') [HANDLER]() {}",
      controllerMember: '',
    },
  ])('inherits nothing when $label', ({ base, controllerMember }) => {
    // `['list']() {}` on the controller takes the place of the base `list`
    // exactly as `list() {}` does, and a computed key does not say which name
    // it is. The own route beside it shows the controller is still read.
    expect(
      urls(`
        class Base {
          ${base}
        }

        @Controller('x')
        export class XController extends Base {
          @Get('own') own() {}
          ${controllerMember}
        }
      `),
    ).toEqual(['GET /x/own']);
  });

  it('drops inherited routes too when the controller prefix cannot be read', () => {
    expect(
      extract(`
        class Base {
          @Get('ping') ping() {}
        }

        @Controller(ROUTES.X)
        export class XController extends Base {}
      `),
    ).toEqual([]);
  });

  it('stops at a class that extends itself through another', () => {
    expect(
      urls(`
        class A extends B {
          @Get('a') a() {}
        }

        class B extends A {
          @Get('b') b() {}
        }

        @Controller('x')
        export class XController extends A {}
      `),
    ).toEqual(['GET /x/a', 'GET /x/b']);
  });

  it('inherits under the JavaScript grammar, where the extends clause has no wrapper node', () => {
    expect(
      jsUrls(`
        class Base {
          @Get('ping')
          ping() {}
        }

        @Controller('health')
        export class HealthController extends Base {}
      `),
    ).toEqual(['GET /health/ping']);
  });

  // ─── A controller written without a name ───────────────────────────
  //
  // `export default class { … }` is a class declaration without a name.
  // tree-sitter gives it the `class` node of a class expression, as the value
  // of the export statement, where a named class is a `class_declaration`.
  // NestJS 12.5.0 serves each form below as listed.

  it.each([
    {
      label: 'the decorator before `export`',
      source: `
        @Controller('x')
        export default class {
          @Get('own')
          own() {}
        }
      `,
    },
    {
      label: 'the decorator after `default`',
      source: `
        export default @Controller('x') class {
          @Get('own')
          own() {}
        }
      `,
    },
  ])('reads a controller without a name, with $label', ({ source }) => {
    expect(urls(source)).toEqual(['GET /x/own']);
    expect(jsUrls(source)).toEqual(['GET /x/own']);
  });

  it('gives a controller without a name the routes of a same-file base class', () => {
    expect(
      urls(`
        class Base {
          @Get('ping')
          ping() {}

          @Get('hidden')
          hidden() {}
        }

        @Controller('x')
        export default class extends Base {
          @Get('own')
          own() {}

          hidden() {}
        }
      `),
    ).toEqual(['GET /x/own', 'GET /x/ping']);
  });

  it('reads a controller without a name beside a named one', () => {
    expect(
      urls(`
        @Controller('named')
        export class NamedController {
          @Get('a')
          a() {}
        }

        @Controller('x')
        export default class {
          @Get('b')
          b() {}
        }
      `),
    ).toEqual(['GET /named/a', 'GET /x/b']);
  });

  it('reads a decorated class bound directly to an exported const', () => {
    // SWC legacy decorators preserve both decorators. tsc experimentalDecorators
    // rejects class-expression decorators with TS1206.
    const source = `class Base { @Get('base') parent() {} }
      export const Built = @Controller('x') class extends Base { @Get('own') own() {} };`;
    expect(urls(source)).toEqual(['GET /x/own', 'GET /x/base']);
    expect(jsUrls(source)).toEqual(['GET /x/own', 'GET /x/base']);
  });

  it('reads a module-local const controller mounted in its own Nest module', () => {
    const source = `class Base { @Get('base') parent() {} }
      const Built = @Controller('x') class Inner extends Base { @Get('own') own() {} };
      @Module({ controllers: [Built] }) class AppModule {}
      @Controller('child') class Child extends Built {}
      @Controller('outside') class Outside extends Inner {}`;
    for (const read of [urls, jsUrls]) {
      expect(read(source)).toEqual([
        'GET /x/own',
        'GET /x/base',
        'GET /child/own',
        'GET /child/base',
      ]);
    }
  });

  it.each([
    'export let Built = EXPR;',
    'export var Built = EXPR;',
    'export const Built = factory(EXPR);',
    'export const { Built } = EXPR;',
    'function make() { const Built = EXPR; return Built; }',
  ])('declines an indirect, mutable or nested controller binding: %s', (source) => {
    const expression = "@Controller('x') class { @Get('own') own() {} }";
    expect(urls(source.replace('EXPR', expression))).toEqual([]);
    expect(jsUrls(source.replace('EXPR', expression))).toEqual([]);
  });

  it('declines a namespace-local export', () => {
    expect(
      urls("namespace Outer { export const Built = @Controller('x') class { @Get() own() {} }; }"),
    ).toEqual([]);
  });
});

describe.each([
  ['TypeScript', tsParser],
  ['JavaScript', jsParser],
] as const)('Nest extraction work in one %s file', (_language, parser) => {
  it.each([16, 64])(
    'bounds shared prototype body reads across %i controllers and preserves method identity',
    (size) => {
      const cases = Array.from({ length: size }, (_, i) => i);
      const source = [
        `class Root { @Get('original') 'action'() {} @Get('other') other() {} }`,
        `class Middle extends Root {
          get action() { return 1 }
          ${cases.map((i) => `@Post('skip') static helper${i}() {}`).join('\n')}
        }`,
        ...cases.map(
          (i) => `export const C${i} = @Controller('c${i}') class N${i} extends Middle {
          @Get('own') own() {}
        };`,
        ),
      ].join('\n');
      const tree = parser.parse(source);
      const middle = tree.rootNode.namedChildren.find(
        (node) => node.childForFieldName('name')?.text === 'Middle',
      );
      const body = middle?.childForFieldName('body');
      expect(body?.type).toBe('class_body');
      const prototype: Parser.SyntaxNode = Object.getPrototypeOf(body);
      // Different wrappers can represent this body. Count the native node across all of them.
      const bodyReads = vi.spyOn(prototype, 'namedChildren', 'get');
      const countReads = () =>
        bodyReads.mock.contexts.filter((node: Parser.SyntaxNode) => node.id === body.id).length;
      try {
        expect(format(extractNestRoutes(tree, 'routes.ts'))).toEqual(
          cases.flatMap((i) => [`GET /c${i}/own`, `GET /c${i}/other`]),
        );
        const routeReads = countReads();
        expect(routeReads).toBeGreaterThan(0);
        expect(extractNestInheritanceFacts(tree, 'routes.ts', [])?.controllers).toEqual([]);
        const totalReads = countReads();
        expect(totalReads).toBeGreaterThan(routeReads);
        expect(totalReads).toBeLessThan(10);
      } finally {
        bodyReads.mockRestore();
      }
    },
  );

  it('preserves controller order across shared ancestors declared at different depths', () => {
    const tree = parser.parse(`
      class Root { @Get('root') root() {} }
      class Shallow extends Root { @Get('shared') shared() {} }
      class Deep extends Shallow { get root() {return 0} }
      @Controller('first') class First extends Deep {}
      @Controller('second') class Second extends Shallow {}
      @Controller('third') class Third extends Deep { shared() {} }
    `);
    expect(format(extractNestRoutes(tree, 'routes.ts'))).toEqual([
      'GET /first/shared',
      'GET /second/shared',
      'GET /second/root',
    ]);
  });

  it('exports aliases of a redeclared var and retains its directly exported binding', () => {
    const tree = parser.parse(`
      export var item; var item;
      export { item as one, item as two };
      export * from './base';
    `);
    const facts = extractNestInheritanceFacts(tree, 'barrel.js', [
      { kind: 'wildcard', targetRaw: './base', exportsOnly: true },
    ]);
    expect(facts?.explicitValueExports).toEqual(['item', 'one', 'two']);
  });

  it('indexes all imported bases once, preserving value, duplicate and type-only aliases', () => {
    const cases = Array.from({ length: 32 }, (_, i) => i);
    const tree = parser.parse(
      cases.map((i) => `@Controller('c${i}') class C${i} extends B${i} {}`).join('\n'),
    );
    let reads = 0;
    const imports = cases.map((i) => ({
      get kind(): 'alias' {
        reads++;
        return 'alias';
      },
      localName: `B${i}`,
      alias: `B${i}`,
      importedName: `Base${i}`,
      targetRaw: './base',
      typeOnly: i === 0,
    }));
    imports.push(imports[1]);
    const facts = extractNestInheritanceFacts(tree, 'routes.ts', imports);
    expect(facts?.controllers.map(({ base }) => base.name)).toEqual(
      cases.slice(2).map((i) => `Base${i}`),
    );
    expect(reads).toBeLessThanOrEqual(6 * imports.length);
  });
});

describe('Nest module value export evidence', () => {
  const facts = (source: string, file = 'leaf.ts') =>
    extractNestInheritanceFacts(tsParser.parse(source), file, []);

  it('keeps local value aliases while omitting erased exports, private bindings and declaration files', () => {
    const source = `
      const local = 42; export { local as Base };
      export interface Erased { key: string }
      export type OnlyType = string;
      export declare const ambient: number;
      const privateValue = 0;
    `;
    expect(facts(source)?.explicitValueExports).toEqual(['Base']);
    expect(facts('export type { Local as Base }; interface Local {}')).toBeUndefined();
    expect(facts('interface Local {}; export default (Local);')).toBeUndefined();
    expect(facts('class Internal {}')).toBeUndefined();
    expect(facts('export class Ambient {}', 'leaf.d.mts')).toBeUndefined();
    expect(facts('export default 42')?.explicitValueExports).toEqual(['default']);
  });

  it('distinguishes a captured default expression from live aliases of the class binding', () => {
    const member = "class Base { @Get('ping') ping() {} }";
    const snapshot = facts(`export ${member}; export default (/* value */ Base);`);
    expect(snapshot?.classes[0]).toMatchObject({
      name: 'Base',
      exportedAs: ['Base', 'default'],
      defaultExpression: true,
    });
    for (const src of [
      `export default ${member}; export { Base };`,
      `export ${member}; export { Base as default };`,
    ]) {
      const cls = facts(src)?.classes[0];
      expect(cls?.exportedAs.slice().sort()).toEqual(['Base', 'default']);
      expect(cls).not.toHaveProperty('defaultExpression');
    }
  });
});
