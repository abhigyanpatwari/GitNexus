/**
 * Spring route readers: the arms of the class-prefix, path and owner readers that the larger
 * parity suites do not reach, each asserted on the routes or contracts it yields.
 *
 * Expectations follow the Spring MVC mapping rules: a class-level `@RequestMapping` prefix applies
 * to every handler of the class, `path` and `value` are aliases that must agree, a method mapping
 * without a path maps the class prefix itself, and a path the source does not settle (a call, a
 * placeholder, an unreadable prefix) gives no route rather than a guessed one. Both sides run from
 * the packaged build, as the CLI ships it.
 */
import { compareCodeUnits } from '../../../compare.mjs';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Parser from 'tree-sitter';
import Java from 'tree-sitter-java';
import { JAVA_HTTP_PLUGIN } from '../../../../../dist/core/group/extractors/http-patterns/java.js';
import {
  extractSpringRoutes,
  extractSpringTypes,
} from '../../../../../dist/core/ingestion/languages/java/spring-routes.js';

import {
  extractJavaModuleConstants,
  foldJavaOperands,
} from '../../../../../dist/core/ingestion/route-extractors/java-const-resolver.js';

const parser = new Parser();
const parseSource = (p: Parser, source: string): Parser.Tree => {
  p.setLanguage(Java);
  return p.parse(source);
};
const parse = (source: string): Parser.Tree => parseSource(parser, source);

const HEAD = 'import org.springframework.web.bind.annotation.*;\n';
const CLASS = (mapping: string, body = '@GetMapping("/m") String m() { return ""; }') =>
  `${HEAD}@RestController ${mapping} class A { ${body} }`;

/** A prefix the parse phase still has to fold is shown by its reference, as `<P.X>`. */
const ingestion = (source: string) =>
  extractSpringRoutes(parse(source), 'A.java')
    .map((route) => {
      const references = route.prefixOperands?.map((op) =>
        op.kind === 'ref' ? op.name : op.value,
      );
      const prefix = references ? `<${references.join('+')}>` : (route.prefix ?? '');
      return `${route.httpMethod} ${prefix}${route.routePath}`;
    })
    .sort(compareCodeUnits);

describe('Spring class-prefix reader: ingestion routes and shared types', () => {
  // [name, source, routes, prefixes the shared type view carries, whether it flags them unreadable]
  const ROWS: [string, string, string[], string[], boolean][] = [
    ['one prefix', CLASS('@RequestMapping("/a")'), ['GET /a/m'], ['/a'], false],
    [
      'path and value that agree',
      CLASS('@RequestMapping(path = "/a", value = "/a")'),
      ['GET /a/m'],
      ['/a'],
      false,
    ],
    [
      'path and value that disagree',
      CLASS('@RequestMapping(path = "/a", value = "/b")'),
      [],
      [],
      true,
    ],
    [
      'path and value, one a constant',
      CLASS('@RequestMapping(path = "/a", value = P.X)'),
      [],
      [],
      true,
    ],
    [
      'path and value arrays that agree',
      CLASS('@RequestMapping(path = {"/a", "/a2"}, value = {"/a", "/a2"})'),
      ['GET /a/m', 'GET /a2/m'],
      ['/a', '/a2'],
      false,
    ],
    [
      'a comment among the arguments',
      CLASS('@RequestMapping(/*note*/ "/a")'),
      ['GET /a/m'],
      ['/a'],
      false,
    ],
    ['an empty array', CLASS('@RequestMapping({})'), ['GET /m'], [], false],
    [
      'matching partial aliases keep one copy of each arm',
      CLASS('@RequestMapping(path={"/a", P.X}, value={"/a", P.X})'),
      ['GET /a/m', 'GET <P.X>/m'],
      ['/a'],
      true,
    ],
    [
      'different constants in partial aliases cannot establish agreement',
      CLASS('@RequestMapping(path={"/a", P.X}, value={"/a", P.Y})'),
      [],
      [],
      true,
    ],
    [
      'two spellings of one prefix',
      CLASS('@RequestMapping({"/a", "a"})'),
      ['GET /a/m'],
      ['/a', 'a'],
      false,
    ],
    [
      'a prefix array with the root',
      CLASS('@RequestMapping({"/a", "/"})'),
      ['GET /a/m', 'GET /m'],
      ['/a', '/'],
      false,
    ],
    [
      'a prefix array of two literals',
      CLASS('@RequestMapping({"/a", "/b"})'),
      ['GET /a/m', 'GET /b/m'],
      ['/a', '/b'],
      false,
    ],
    [
      'a prefix array with a constant defers that arm',
      CLASS('@RequestMapping({"/a", P.X})'),
      ['GET /a/m', 'GET <P.X>/m'],
      ['/a'],
      true,
    ],
    [
      'a prefix array with a constant first defers that arm',
      CLASS('@RequestMapping({P.X, "/a"})'),
      ['GET /a/m', 'GET <P.X>/m'],
      ['/a'],
      true,
    ],
    [
      'a prefix array of constants defers every arm',
      CLASS('@RequestMapping({P.X, P.Y + "/y"})'),
      ['GET <P.X>/m', 'GET <P.Y+/y>/m'],
      [],
      true,
    ],
    [
      'a path variable with an escaped regex and a bounded repetition',
      CLASS(String.raw`@RequestMapping("/user/{id:\\d{2}\\w+}")`),
      [String.raw`GET /user/{id:\\d{2}\\w+}/m`],
      [String.raw`/user/{id:\\d{2}\\w+}`],
      false,
    ],
    ['an escape outside a constraint', CLASS(String.raw`@RequestMapping("/a\\b")`), [], [], true],
    [
      'a Java escape in a constraint needs decoding',
      CLASS(String.raw`@RequestMapping("/user/{id:\t}")`),
      [],
      [],
      true,
    ],
    ['a placeholder prefix', CLASS('@RequestMapping("${api.base}")'), [], [], true],
    [
      'a non-route member only',
      CLASS('@RequestMapping(produces = "text/plain")'),
      ['GET /m'],
      [],
      false,
    ],
  ];
  for (const [name, source, routes, prefixes, unreadable] of ROWS) {
    it(name, () => {
      assert.deepEqual(ingestion(source), routes);
      const [type] = extractSpringTypes(parse(source), 'A.java');
      assert.deepEqual(type.classPrefixes, prefixes);
      assert.equal(type.prefixUnreadable === true, unreadable);
    });
  }
});

describe('Spring method-path reader: ingestion routes and shared types', () => {
  // [name, class body, routes, paths the shared type view records for method `m`]
  const ROWS: [string, string, string[], string[], string?][] = [
    [
      'a bare mapping maps the class itself',
      '@GetMapping String m() { return ""; }',
      ['GET '],
      ['GET '],
    ],
    [
      'an empty positional array maps the class root',
      '@GetMapping({/*empty*/}) String m() { return ""; }',
      ['GET '],
      ['GET '],
    ],
    [
      'an empty named array maps the class root',
      '@GetMapping(path = {}) String m() { return ""; }',
      ['GET '],
      ['GET '],
    ],
    [
      'a mapping with only a non-route member',
      '@GetMapping(produces = "text/plain") String m() { return ""; }',
      ['GET '],
      ['GET '],
    ],
    [
      'a request mapping with only a method member',
      '@RequestMapping(method = RequestMethod.POST) String m() { return ""; }',
      ['POST '],
      ['POST '],
    ],
    ['a call is no path', '@GetMapping(foo()) String m() { return ""; }', [], []],
    [
      'conflicting method aliases do not fall back to the controller root',
      '@GetMapping(path = "/a", value = "/b") String m() { return ""; }',
      [],
      [],
    ],
    [
      'alias arrays must agree in order',
      '@RequestMapping(value = {"/a", "/b"}, path = {"/b", "/a"}) String m() { return ""; }',
      [],
      [],
    ],
    [
      'equal scalar and singleton aliases map once',
      '@GetMapping(value = {"/a"}, produces = "text/plain", path = "/a") String m() { return ""; }',
      ['GET /a'],
      ['GET /a'],
    ],
    [
      'an explicit empty array leaves the other alias in effect',
      '@GetMapping(path = {}, value = "/a") String m() { return ""; }',
      ['GET /a'],
      ['GET /a'],
    ],
    [
      'a blank path is an explicit arm and conflicts with a different value',
      '@GetMapping(value = "/a", path = "") String m() { return ""; }',
      [],
      [],
    ],
    [
      'equal constant arms retain one deferred reference',
      '@GetMapping(path = {P.B}, value = P.B) String m() { return ""; }',
      ['GET '],
      [],
      'P.B',
    ],
    [
      'a constant and literal do not prove agreement',
      '@GetMapping(path = P.B, value = "/b") String m() { return ""; }',
      [],
      [],
    ],
    [
      'an array keeps its literals and defers its constants',
      '@GetMapping({"/a", P.B, "/c"}) String m() { return ""; }',
      ['GET ', 'GET /a', 'GET /c'],
      ['GET /a', 'GET /c'],
      'P.B',
    ],
    [
      'a constant named value defers its path',
      '@GetMapping(value = P.B) String m() { return ""; }',
      ['GET '],
      [],
      'P.B',
    ],
    [
      'a named path beside a non-route member',
      '@GetMapping(produces = "text/plain", path = "/a") String m() { return ""; }',
      ['GET /a'],
      ['GET /a'],
    ],
    [
      'path and value arrays name every path',
      '@GetMapping(value = {"/a", "/b"}, produces = {"x"}) String m() { return ""; }',
      ['GET /a', 'GET /b'],
      ['GET /a', 'GET /b'],
    ],
  ];
  for (const [name, body, routes, paths, reference] of ROWS) {
    it(name, () => {
      const source = CLASS('', body);
      assert.deepEqual(ingestion(source), routes);
      const method = extractSpringTypes(parse(source), 'A.java')[0].methods.find(
        (m) => m.name === 'm',
      );
      assert.ok(method);
      assert.deepEqual(
        method.routes.flatMap((route) =>
          route.path === undefined ? [] : [`${route.method} ${route.path}`],
        ),
        paths,
      );
      assert.deepEqual(
        method.routes.flatMap((route) => (route.pathOperands ? [route.pathOperands] : [])),
        reference ? [[{ kind: 'ref', name: reference, javaOwner: 'A' }]] : [],
      );
    });
  }

  it('records the routes of an interface method and skips a method outside any type', () => {
    const iface = `${HEAD}interface A { @GetMapping("/a") String m(); }`;
    assert.deepEqual(ingestion(iface), []);
    assert.deepEqual(
      extractSpringTypes(parse(iface), 'A.java').map((type) => [
        type.kind,
        type.methods[0].routes[0].path,
      ]),
      [['interface', '/a']],
    );
    assert.deepEqual(ingestion(`${HEAD}@GetMapping("/x") void m() {}`), []);
  });

  it('keeps a type that has no name out of the shared view', () => {
    assert.deepEqual(
      extractSpringTypes(
        parse(`${HEAD}@RestController class { @GetMapping("/x") void m() {} }`),
        'A.java',
      ),
      [],
    );
  });
});

describe('Spring method owners: enums, records and nested types', () => {
  it('serves a method of a record under its own prefix, and of an enum nothing', () => {
    // A type-level `@RequestMapping("/r")` and a method-level `@GetMapping("/e")` combine to
    // `/r/e` on a record as on a class (javac and reflection: the record carries both annotations).
    // An enum is not a handler type the extractor can see: component scanning cannot instantiate
    // it, and a bean made from an enum constant is registered by a factory method it does not read.
    assert.deepEqual(
      ingestion(`${HEAD}enum A { X; @GetMapping("/e") String m() { return ""; } }`),
      [],
    );
    assert.deepEqual(
      ingestion(
        `${HEAD}@RestController class O { enum A { X; @GetMapping("/e") String m() { return ""; } } }`,
      ),
      [],
    );
    assert.deepEqual(
      ingestion(
        `${HEAD}@RestController @RequestMapping("/r") record A() { @GetMapping("/e") String m() { return ""; } }`,
      ),
      ['GET /r/e'],
    );
  });

  it('serves a record under its own prefix also inside a prefixed controller, and an enum nothing', () => {
    const inside = (type: string) =>
      `${HEAD}@RestController @RequestMapping("/o") class A { ${type} }`;
    assert.deepEqual(
      ingestion(
        inside(
          '@RestController @RequestMapping("/r") record R() { @GetMapping("/e") String m() { return ""; } }',
        ),
      ),
      ['GET /r/e'],
    );
    assert.deepEqual(
      ingestion(
        `${HEAD}@RequestMapping("/r") enum A { X; @GetMapping("/e") String m() { return ""; } }`,
      ),
      [],
    );
  });

  it('gives a nested record no route under an enclosing prefixed controller', () => {
    const source = `${HEAD}@RestController @RequestMapping("/o") class A { record R() { @GetMapping("/e") String m() { return ""; } } }`;
    assert.deepEqual(ingestion(source), []);
  });
});

describe('Spring relative root of a type-level prefix array', () => {
  it('attributes the folded empty path of an unrelated composed controller to the file', () => {
    // `A` serves "" under its prefix array; `B` carries an annotation the reader cannot see
    // through, so its constant path that folds to "" has no known prefix and falls back to the
    // relative root `A` established, by file.
    const source = `${HEAD}
@RestController @RequestMapping({"/a", "a"}) class A { @GetMapping("") String root() { return ""; } }
class P { static final String E = ""; }
@Composed @RestController class B { @GetMapping(P.E) String n() { return ""; } }`;
    const tree = parse(source);
    const extracted = extractSpringRoutes(tree, 'A.java');
    const operands = extracted.find((route) => route.emptyPathTarget === 'file')?.routePathOperands;
    assert.ok(operands?.length);
    assert.equal(
      foldJavaOperands('A.java', operands, new Map([['A.java', extractJavaModuleConstants(tree)]])),
      '',
    );
    const routes = extracted.map((route) => [
      route.httpMethod,
      route.prefix ?? '',
      route.routePath,
      route.emptyPathTarget ?? '',
    ]);
    assert.deepEqual(routes, [
      ['GET', '/a', '', ''],
      ['GET', '', '', 'file'],
    ]);
  });

  // `A` serves "" under its array, `B` a constant that folds to "". Neither file nor annotation
  // import says whose `@RequestMapping` it is, so `@Composed` can hide another prefix of `B`.
  for (const [arms, ownPrefix, target] of [
    ['{"/a", P.X}', '', 'file'],
    ['{P.X, P.Y}', '', 'unresolved'],
    ['{P.X}', '', 'unresolved'],
    ['{"", P.X}', '', 'unresolved'],
    ['{"/a", P.X}', '@RequestMapping("/b")', 'unresolved'],
    ['{"/a", P.X}', '@RequestMapping(P.Y)', 'unresolved'],
  ]) {
    it(`leaves the empty constant path of ${ownPrefix || 'a type without prefix'} ${target} beside ${arms}`, () => {
      const source = `@RestController @RequestMapping(${arms}) class A { @GetMapping("") String root() { return ""; } }
@Composed @RestController ${ownPrefix} class B { @GetMapping(P.E) String n() { return ""; } }`;
      const constantPaths = extractSpringRoutes(parse(source), 'A.java').filter(
        (route) => route.routePathOperands,
      );
      assert.deepEqual(
        constantPaths.map((route) => route.emptyPathTarget),
        [target],
      );
    });
  }
});

describe('Spring group provider scan: owners, bare mappings and constants', () => {
  const SRC_A = 'src/main/java/com/example/A.java';
  const SRC_P = 'src/main/java/com/example/P.java';
  async function scan(files: Record<string, string>, withContext = true): Promise<string[]> {
    const context = withContext
      ? await JAVA_HTTP_PLUGIN.prepareRepo?.({
          repoPath: '/repo',
          files: Object.keys(files),
          parser: new Parser(),
          readFile: (rel: string) => files[rel] ?? null,
          parseSource,
        })
      : undefined;
    const out: string[] = [];
    for (const rel of Object.keys(files)) {
      for (const d of JAVA_HTTP_PLUGIN.scan(parse(files[rel]), context, rel)) {
        out.push(`${d.role} ${d.framework} ${d.method} ${d.path}`);
      }
    }
    return out.sort(compareCodeUnits);
  }
  const PATHS =
    'package com.example;\npublic class P { public static final String X = "/x"; public static final String E = ""; }';
  const CTL = (mapping: string, method: string) =>
    `package com.example;\nimport com.example.P;\n${HEAD}@RestController ${mapping} class A { ${method} }`;

  it('checks aliases before publishing any method path in a group scan', async () => {
    const source = CTL(
      '@RequestMapping("/api")',
      `@GetMapping(value = "/a", path = "/b") void bad() {}
       @GetMapping(path = "", value = "/wrong") void blank() {}
       @GetMapping(value = {}, path = "/ok") void keep() {}
       @GetMapping(value = {"/one", "/two"}, path = {"/one", "/two"}) void equal() {}`,
    );
    assert.deepEqual(await scan({ [SRC_A]: source }), [
      'provider spring GET /api/ok',
      'provider spring GET /api/one',
      'provider spring GET /api/two',
    ]);
  });

  // The control for `kotlin-route-prefix-unreadable.test.ts`: a class-level path that needs the
  // application's own resolution gives no route, and an array publishes its readable arms only.
  for (const [label, mapping, routes] of [
    ['a placeholder', '@RequestMapping("${api.base}")', []],
    ['a SpEL expression', '@RequestMapping("#{props.base}")', []],
    ['a placeholder with a default', '@RequestMapping("${api.base:/v1}")', []],
    ['an array with one placeholder', '@RequestMapping({"/a", "${api.base}"})', ['GET /a/x']],
    ['an array with one SpEL expression', '@RequestMapping({"#{props.base}", "/a"})', ['GET /a/x']],
  ] as const) {
    it(`publishes ${routes.length ? 'the readable arms' : 'nothing'} under a class prefix that is ${label}`, async () => {
      const method = '@GetMapping("/x") String m() { return ""; }';
      assert.deepEqual(
        await scan({ [SRC_A]: CTL(mapping, method) }),
        routes.map((route) => `provider spring ${route}`),
      );
    });
  }

  // javac translates unicode escapes before lexing (JLS 3.3), so `@\\u0052equestMapping("/api")` is
  // `@RequestMapping("/api")`: a name or a member key written with an escape is read as the plain one.
  for (const [label, mapping, method, routes] of [
    ['an escaped class mapping', '@\\u0052equestMapping("/api")', '@GetMapping("/x")', ['/api/x']],
    [
      'an escaped member key',
      '@RequestMapping(pa\\u0074h = "/api")',
      '@GetMapping("/x")',
      ['/api/x'],
    ],
    ['an escaped method mapping', '@RequestMapping("/api")', '@\\u0047etMapping("/x")', ['/api/x']],
    [
      'an escaped method path key',
      '@RequestMapping("/api")',
      '@GetMapping(\\u0076alue = "/x")',
      ['/api/x'],
    ],
    [
      'a qualified name with an escape',
      '@RequestMapping("/api")',
      '@org.springframework.web.bind.annotation.\\u0047etMapping("/x")',
      ['/api/x'],
    ],
  ] as const) {
    it(`reads ${label} as the plain spelling`, async () => {
      const source = `${HEAD}@RestController ${mapping} class A { ${method} String m() { return ""; } }`;
      assert.deepEqual(
        ingestion(source),
        routes.map((route) => `GET ${route}`),
      );
      assert.deepEqual(
        await scan({ [SRC_A]: source }),
        routes.map((route) => `provider spring GET ${route}`),
      );
    });
  }

  it('preserves doubled backslashes in a path when repairing a Unicode escape in the header', async () => {
    for (const mapping of [
      String.raw`RequestM\u0061pping`,
      String.raw`org.springframework.web.bind.annotat\u0069on.RequestMapping`,
    ]) {
      const prefix = String.raw`/{v:\\u0061}/{w:\\u005c}`;
      const source = `${HEAD}@RestController @${mapping}("${prefix}") public class A {
        @GetMapping("/x") public void item() {}
      }`;
      assert.deepEqual(ingestion(source), [`GET ${prefix}/x`]);
      assert.deepEqual(await scan({ [SRC_A]: source }), [`provider spring GET ${prefix}/x`]);
    }
  });

  it('uses the single import for a simple mapping in a recovered controller header', async () => {
    const web = 'org.springframework.web.bind.annotation';
    const escapedController = String.raw`org.springframework.web.bind.annotat\u0069on.RestController`;
    for (const [controller, mapping, imported, prefix] of [
      [web + '.RestController', String.raw`RequestM\u0061pping`, web, '/api'],
      [escapedController, 'RequestMapping', web, '/api'],
      [web + '.RestController', String.raw`RequestM\u0061pping`, 'foreign', ''],
      [escapedController, 'RequestMapping', 'foreign', ''],
    ]) {
      const source = `import ${imported}.RequestMapping; @${controller} @${mapping}("/api") public class A { @${web}.GetMapping({"/one", "/two"}) public void routes() {} }`;
      const paths = [prefix + '/one', prefix + '/two'];
      assert.deepEqual(
        ingestion(source),
        paths.map((path) => `GET ${path}`),
      );
      assert.deepEqual(
        await scan({ [SRC_A]: source }),
        paths.map((path) => `provider spring GET ${path}`),
      );
    }
  });

  // javac translates the escapes before binding the wildcard imports. A
  // composed annotation with no recoverable mapping could still add a prefix.
  for (const [label, qualified, paths] of [
    ['a foreign qualifier', '@fo\\u0072eign.RequestMapping("/api")', ['/x']],
    [
      'the Spring name',
      '@org.springframework.web.bind.annotation.R\\u0065questMapping("/api")',
      ['/api/x'],
    ],
    ['an unknown composed mapping', '@route.C\\u006fmposed("/api")', []],
  ] as const) {
    it(`checks the class prefix after recovering an escape in ${label}`, async () => {
      const source = `${HEAD}@RestController ${qualified} class A { @GetMapping("/x") String m() { return ""; } }`;
      assert.deepEqual(
        ingestion(source),
        paths.map((path) => `GET ${path}`),
      );
      assert.deepEqual(
        await scan({ [SRC_A]: source }),
        paths.map((path) => `provider spring GET ${path}`),
      );
    });
  }

  // JLS 6.4.2: a type named like the first segment of a written-out package obscures the package,
  // so javac rejects `@org.springframework...GetMapping` there ("cannot find symbol"), whether the
  // type is declared at the top level, nested in an enclosing type or inherited. A field or a
  // method of that name obscures nothing in a type context and the name binds to the framework.
  // A file javac rejects gives no route on either side.
  const QUALIFIED =
    '@org.springframework.web.bind.annotation.GetMapping("/x") String m() { return ""; }';
  for (const [label, source, routes] of [
    ['a top-level type', `class org {}\nclass A { ${QUALIFIED} }`, []],
    ['a type nested in the enclosing type', `class A { static class org {} ${QUALIFIED} }`, []],
    [
      'a type inherited by the enclosing type',
      `class Base { static class org {} }\nclass A extends Base { ${QUALIFIED} }`,
      [],
    ],
    ['a field', `class A { String org; ${QUALIFIED} }`, ['GET /x']],
    ['a method', `class A { void org() {} ${QUALIFIED} }`, ['GET /x']],
  ] as const) {
    it(`reads a written-out framework name beside ${label} named like its first segment as javac does`, async () => {
      const full = `${HEAD}${source}`;
      assert.deepEqual(
        ingestion(full),
        routes.map((route) => `GET ${route.slice(4)}`),
      );
      assert.deepEqual(
        await scan({ [SRC_A]: full }),
        routes.map((route) => `provider spring ${route}`),
      );
    });
  }

  it('maps a bare method mapping to the class prefix', async () => {
    assert.deepEqual(
      await scan({
        [SRC_A]: CTL('@RequestMapping("/b")', '@GetMapping String m() { return ""; }'),
      }),
      ['provider spring GET /b'],
    );
  });

  it('requires a controller stereotype on the record that declares the method', async () => {
    const nested = (outer: string) =>
      `${HEAD}${outer} class A { record R() { @GetMapping("/e") String m() { return ""; } } }`;
    assert.deepEqual(
      await scan({ [SRC_A]: `${HEAD}enum A { X; @GetMapping("/e") String m() { return ""; } }` }),
      [],
    );
    assert.deepEqual(
      await scan({
        [SRC_A]: `${HEAD}class A { enum E { X; @GetMapping("/e") String m() { return ""; } } }`,
      }),
      [],
    );
    assert.deepEqual(
      await scan({
        [SRC_A]: `${HEAD}class A { Object o = new Object() { @GetMapping("/e") String m() { return ""; } }; }`,
      }),
      [],
    );
    assert.deepEqual(await scan({ [SRC_A]: nested('') }), []);
    assert.deepEqual(await scan({ [SRC_A]: nested('@RequestMapping("/o")') }), []);
    assert.deepEqual(
      await scan({
        [SRC_A]: `${HEAD}@RestController @RequestMapping("/outer") class A {
      @RestController record R() { @GetMapping("/e") String m() { return ""; } }
    }`,
      }),
      ['provider spring GET /e'],
    );
    // A record serves under its own prefix, as a class does.
    assert.deepEqual(
      await scan({
        [SRC_A]: `${HEAD}@RestController @RequestMapping("/r") record A() { @GetMapping("/e") String m() { return ""; } }`,
      }),
      ['provider spring GET /r/e'],
    );
    assert.deepEqual(
      await scan({
        [SRC_A]: `${HEAD}@RestController record A() { @GetMapping("/e") String m() { return ""; } }`,
      }),
      ['provider spring GET /e'],
    );
  });

  it('folds a constant path only with the repository constants it names', async () => {
    const files = {
      [SRC_A]: CTL('', '@GetMapping(P.X) String m() { return ""; }'),
      [SRC_P]: PATHS,
    };
    assert.deepEqual(await scan(files), ['provider spring GET /x']);
    assert.deepEqual(await scan(files, false), []);
    assert.deepEqual(
      await scan({
        [SRC_A]: CTL('', '@GetMapping(P.Missing) String m() { return ""; }'),
        [SRC_P]: PATHS,
      }),
      [],
    );
  });

  it('folds a constant class prefix only with the repository constants it names', async () => {
    const mapped = (constant: string) =>
      CTL(`@RequestMapping(${constant})`, '@GetMapping("/m") String m() { return ""; }');
    const files = { [SRC_A]: mapped('P.X'), [SRC_P]: PATHS };
    assert.deepEqual(await scan(files), ['provider spring GET /x/m']);
    assert.deepEqual(await scan(files, false), []);
    assert.deepEqual(await scan({ [SRC_A]: mapped('P.Missing'), [SRC_P]: PATHS }), []);
    // The project scan publishes what a controller inherits, so a file scan leaves it out.
    const inherited = `package com.example;\nimport com.example.P;\n${HEAD}@RequestMapping(P.X) interface Api { @GetMapping("/m") Object m(); }\n@RestController class C implements Api { public Object m() { return null; } }`;
    assert.deepEqual(await scan({ [SRC_A]: inherited, [SRC_P]: PATHS }), []);
  });
});

describe('Spring group consumer scan: Feign clients and HTTP interfaces', () => {
  const FEIGN = `${HEAD}import org.springframework.cloud.openfeign.FeignClient;\n`;
  async function consumers(
    source: string,
    extraFiles: Record<string, string> = {},
  ): Promise<string[]> {
    const files = { 'A.java': source, ...extraFiles };
    const context = await JAVA_HTTP_PLUGIN.prepareRepo?.({
      repoPath: '/repo',
      files: Object.keys(files),
      parser: new Parser(),
      readFile: (rel: string) => files[rel] ?? null,
      parseSource,
    });
    return JAVA_HTTP_PLUGIN.scan(parse(source), context, 'A.java')
      .filter((d) => d.role === 'consumer')
      .map((d) => `${d.framework} ${d.method} ${d.path}`)
      .sort(compareCodeUnits);
  }

  it('prefixes a Feign method with the client path', async () => {
    assert.deepEqual(
      await consumers(
        `${FEIGN}@FeignClient(name = "x", path = "/c") interface A { @GetMapping("/u") Object u(); }`,
      ),
      ['openfeign GET /c/u'],
    );
  });

  it('refuses a client that also carries a type-level mapping, and a locally declared FeignClient', async () => {
    assert.deepEqual(
      await consumers(
        `${FEIGN}@FeignClient(name = "x") @RequestMapping("/m") interface A { @GetMapping("/u") Object u(); }`,
      ),
      [],
    );
    assert.deepEqual(
      await consumers(
        `${FEIGN}@interface FeignClient { String name(); }\n@FeignClient(name = "x") interface A { @GetMapping("/u") Object u(); }`,
      ),
      [],
    );
  });

  it('takes one HTTP method for a Feign method and none when the mapping lists two', async () => {
    const source = `${FEIGN}@FeignClient(name = "x") interface A {
      @RequestMapping(value = "/u", method = {RequestMethod.GET, RequestMethod.POST}) Object u();
      @RequestMapping(value = "/v", method = RequestMethod.PUT) Object v();
    }`;
    assert.deepEqual(await consumers(source), ['openfeign PUT /v']);
  });

  it('reads a native @RequestLine on an interface only', async () => {
    assert.deepEqual(
      await consumers(
        'import feign.RequestLine; interface A { @RequestLine("GET /native") Object u(); }',
      ),
      ['openfeign GET /native'],
    );
    assert.deepEqual(
      await consumers(
        'import unrelated.RequestLine; interface A { @RequestLine("GET /native") Object u(); }',
      ),
      [],
    );

    assert.deepEqual(await consumers('interface A { @RequestLine("GET /u") Object u(); }'), [
      'openfeign GET /u',
    ]);
    assert.deepEqual(
      await consumers('class A { @RequestLine("GET /u") Object u() { return null; } }'),
      [],
    );
    assert.deepEqual(
      await consumers(
        `${FEIGN}@FeignClient(name = "x") @RequestMapping("/m") interface A { @RequestLine("POST /u") Object u(); }`,
      ),
      [],
    );
  });

  it('prefixes a native @RequestLine with the client path, or the interface mapping', async () => {
    assert.deepEqual(
      await consumers(
        `${FEIGN}@FeignClient(name = "x", path = "/c") interface A { @RequestLine("POST /u") Object u(); }`,
      ),
      ['openfeign POST /c/u'],
    );
    assert.deepEqual(
      await consumers(
        `${FEIGN}@RequestMapping("/m") interface A { @RequestLine("GET /u") Object u(); }`,
      ),
      ['openfeign GET /m/u'],
    );
  });

  it('reads an HTTP interface prefix from url or value, and ignores other members', async () => {
    const SVC = 'import org.springframework.web.service.annotation.*;\n';
    assert.deepEqual(
      await consumers(
        `${SVC}@HttpExchange("/h") interface A { @GetExchange("/g") Object g(); @GetExchange(accept = "text/plain") Object n(); }`,
      ),
      ['spring-http-interface GET /h', 'spring-http-interface GET /h/g'],
    );
    assert.deepEqual(
      await consumers(
        `${SVC}@HttpExchange(accept = "text/plain") interface A { @GetExchange(url = "/g") Object g(); @PostExchange(contentType = "text/plain") Object n(); }`,
      ),
      ['spring-http-interface GET /g', 'spring-http-interface POST /'],
    );
  });

  it('applies one scalar HTTP exchange prefix to explicit and default methods', async () => {
    const source = (prefix: string) =>
      'package example; import org.springframework.web.service.annotation.*; @HttpExchange(' +
      prefix +
      ') interface A { @GetExchange("/leaf") String explicit(); @GetExchange String implicit(); }';
    const paths = {
      'src/main/java/example/Paths.java':
        'package example; public class Paths { public static final String PREFIX = "/prefix"; }',
    };
    const accepted = [
      'spring-http-interface GET /prefix',
      'spring-http-interface GET /prefix/leaf',
    ];
    assert.deepEqual(await consumers(source('url = Paths.PREFIX'), paths), accepted);
    for (const aliases of [
      'url = "", value = Paths.PREFIX',
      'value = Paths.PREFIX, url = ""',
      'value = "", url = Paths.PREFIX',
      'url = Paths.PREFIX, value = ""',
    ]) {
      assert.deepEqual(await consumers(source(aliases), paths), accepted, aliases);
    }
    assert.deepEqual(await consumers(source('url = "", value = ""')), [
      'spring-http-interface GET /',
      'spring-http-interface GET /leaf',
    ]);
    assert.deepEqual(
      await consumers(source('value = "/prefix", url = Paths.PREFIX'), paths),
      accepted,
    );
    for (const arg of [
      'url = Missing.PREFIX',
      'url = {"/ok", Paths.PREFIX}',
      'url = {Paths.PREFIX, "/ok"}',
      'url = "${base}"',
      'value = "/other", url = Paths.PREFIX',
      'value = " ", url = Paths.PREFIX',
      'url = Paths.PREFIX, value = "/other"',
    ]) {
      assert.deepEqual(await consumers(source(arg), paths), []);
    }
  });

  it('resolves the URL aliases of each exchange method together, once', async () => {
    const service = 'package example; import org.springframework.web.service.annotation.*;';
    const paths = {
      'src/main/java/example/Paths.java':
        'package example; public class Paths { public static final String LEAF = "/leaf"; }',
    };
    assert.deepEqual(
      await consumers(
        `${service}@HttpExchange("/h") interface A {
          @GetExchange(url = "", value = "/x") String x();
          @GetExchange(value = "/y", url = "/y") String y();
          @PutExchange(url = Paths.LEAF, value = "") void update();
          @DeleteExchange(Paths.LEAF) void delete();
          @PostExchange(url = "", value = "") void create();
        }`,
        paths,
      ),
      [
        'spring-http-interface DELETE /h/leaf',
        'spring-http-interface GET /h/x',
        'spring-http-interface GET /h/y',
        'spring-http-interface POST /h',
        'spring-http-interface PUT /h/leaf',
      ],
    );
  });

  it('drops an exchange method if its aliases conflict or one cannot be resolved', async () => {
    const service = 'import org.springframework.web.service.annotation.*;';
    assert.deepEqual(
      await consumers(`${service}@HttpExchange("/h") interface A {
        @GetExchange(value = "/x", url = "/y") String conflict();
        @PutExchange(url = "/x", value = " ") void blank();
        @PostExchange(url = Missing.PATH, value = "/x") void unknown();
        @DeleteExchange(value = "/x", url = "\${base}") void placeholder();
      }`),
      [],
    );
  });

  it('distinguishes empty HTTP exchange paths from an explicit slash', async () => {
    const service = 'import org.springframework.web.service.annotation.*;\n';
    assert.deepEqual(
      await consumers(`${service}@HttpExchange("/api") interface A {
        @GetExchange void implicit();
        @GetExchange("") void empty();
        @GetExchange("/") void slash();
      }`),
      [
        'spring-http-interface GET /api',
        'spring-http-interface GET /api',
        'spring-http-interface GET /api/',
      ],
    );
  });

  it('publishes the interface root only when the exchange leaves the URL at its default', async () => {
    const service = 'import org.springframework.web.service.annotation.*;\n';
    assert.deepEqual(
      await consumers(`${service}@HttpExchange("/h/") interface A {
      @GetExchange void explicitDefault();
      @PostExchange(url = Paths.UNKNOWN) void unknown();
    }`),
      ['spring-http-interface GET /h/'],
    );
    assert.deepEqual(
      await consumers(
        `${service}@HttpExchange(url = Paths.UNKNOWN) interface A { @GetExchange void unknown(); }`,
      ),
      [],
    );
    assert.deepEqual(
      await consumers(
        `@interface PostExchange { String contentType(); } interface A { @PostExchange(contentType = "text/plain") void x(); }`,
      ),
      [],
    );
  });
});
