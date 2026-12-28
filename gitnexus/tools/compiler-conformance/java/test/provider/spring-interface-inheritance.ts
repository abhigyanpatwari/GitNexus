/**
 * Unit coverage for the ingestion-side Spring interface-inheritance resolution
 * (#2288): a concrete `@RestController` inherits the `@*Mapping`s declared on
 * the interface it implements. This pins the two pieces the cross-file pipeline
 * pass wires together:
 *   1. `extractSpringTypes` — the per-file `SharedSpringType` collector.
 *   2. `resolveInheritedSpringRoutes` — the shared, language-agnostic algorithm
 *      (also used by the group Java/Kotlin plugins) that attributes inherited
 *      routes to the implementing controller.
 *
 * It also pins the suppression half: `extractSpringRoutes` must NOT emit an
 * interface method's own `@*Mapping` as a standalone route (that route is
 * resolved onto the controller by the inheritance pass instead).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Parser from 'tree-sitter';
import Java from 'tree-sitter-java';
import {
  javaAnnotationFacts,
  springAnnotationBinder,
} from '../../../../../dist/core/ingestion/languages/java/spring-annotation-scope.js';
import { SpringAnnotationProject } from '../../../../../dist/core/ingestion/route-extractors/spring-annotation-project.js';
import {
  extractSpringRoutes,
  extractSpringTypes,
} from '../../../../../dist/core/ingestion/languages/java/spring-routes.js';
import {
  extractJavaModuleConstants,
  foldJavaOperands,
} from '../../../../../dist/core/ingestion/route-extractors/java-const-resolver.js';
import { resolveInheritedSpringRoutes } from '../../../../../dist/core/ingestion/route-extractors/spring-shared.js';
import { JAVA_HTTP_PLUGIN } from '../../../../../dist/core/group/extractors/http-patterns/java.js';
import { runProjectScan } from '../../../../../test/helpers/run-project-scan.js';

function parse(src: string): Parser.Tree {
  const p = new Parser();
  p.setLanguage(Java);
  return p.parse(src);
}

/** Run extractSpringTypes over several files and resolve inherited routes. */
function inherited(files: Array<{ path: string; src: string }>) {
  const types = files.flatMap((f) => extractSpringTypes(parse(f.src), f.path));
  return resolveInheritedSpringRoutes(types).map((r) => ({
    filePath: r.filePath,
    methodName: r.methodName,
    key: `${r.method} ${r.path}`,
  }));
}

/** ingestion inherited routes as a `METHOD path` set (cross-file pass result). */
function ingestionInheritedKeys(files: Array<{ path: string; src: string }>): Set<string> {
  return new Set(inherited(files).map((r) => r.key));
}

/** group inherited provider routes via the project-level scan, as a `METHOD path` set. */
function groupInheritedKeys(files: Array<{ path: string; src: string }>): Set<string> {
  const inputs = files.map((f) => ({ filePath: f.path, tree: parse(f.src) }));
  const out = new Set<string>();
  for (const fileDet of runProjectScan(JAVA_HTTP_PLUGIN, inputs)) {
    for (const d of fileDet.detections) {
      if (d.role === 'provider') out.add(`${d.method} ${d.path}`);
    }
  }
  return out;
}

describe('Spring interface-inheritance resolution (ingestion, #2288)', () => {
  it('recognizes top-level annotation declarations across wrappers for the same root', () => {
    const root = parse(`package example;
import org.springframework.web.bind.annotation.*;
@RequestMapping("/hidden") @interface Custom {}
@Custom interface Api {}
@example.Custom interface Other {}`).rootNode;
    // Tree-sitter can return a fresh JS wrapper from a child's parent accessor.
    const bind = springAnnotationBinder(new Proxy(root, {}));
    const markers = root.descendantsOfType('marker_annotation');
    assert.equal(markers.length, 2);
    for (const marker of markers) assert.deepEqual(bind.mappingPaths?.(marker), [], marker.text);
  });

  // Spring MVC 6.1.14 ignores CLASS-retained markers. A runtime marker
  // on the controller takes precedence over an interface mapping.
  for (const [onApi, onController, expected] of [
    ['@Custom', '', ['/']],
    ['', '@Custom', ['/']],
    ['@RequestMapping("/api")', '@Custom', ['/api']],
    ['@Custom', '@RequestMapping("/own")', ['/own']],
    ['@ClassOnly', '', ['/']],
    ['@SourceOnly', '', ['/']],
    ['@Visible', '', ['/hidden']],
    ['', '@Visible', ['/hidden']],
    ['@RequestMapping("/api")', '@Visible', ['/hidden']],
    ['@Visible', '@RequestMapping("/own")', ['/own']],
    ['@RuntimePath', '', []],
    ['', '@RuntimePath', []],
    ['@RequestMapping("/api")', '@RequestMapping("/own")', ['/own']],
    ['@RequestMapping("/api")', '@RequestMapping("")', ['/']],
    ['@RequestMapping("/api")', '@RequestMapping', ['/']],
    ['@RequestMapping("/api")', '@RequestMapping({"/v1", "/v2"})', ['/v1', '/v2']],
    ['', '', ['/']],
    ['@RequestMapping("/api")', '', ['/api']],
  ] as const) {
    it(`folds an empty interface path under ${onApi || 'a plain API'} and ${onController || 'a plain controller'}`, async () => {
      const files: Record<string, string> = {
        'src/main/java/example/Api.java': `package example;
import static example.Paths.EMPTY;
import org.springframework.web.bind.annotation.*;
import java.lang.annotation.*;
@RequestMapping("/hidden") @interface Custom {}
@Retention(RetentionPolicy.CLASS) @RequestMapping("/hidden") @interface ClassOnly {}
@Retention(RetentionPolicy.SOURCE) @RequestMapping("/hidden") @interface SourceOnly {}
@Retention(RetentionPolicy.RUNTIME) @RequestMapping("/hidden") @interface Visible {}
@Retention(RetentionPolicy.RUNTIME) @RequestMapping("\${prefix}") @interface RuntimePath {}
${onApi} interface Api { @GetMapping(EMPTY) void get(); }`,
        'src/main/java/example/Paths.java':
          'package example; public class Paths { public static final String EMPTY = ""; }',
        'src/main/java/example/C.java': `package example;
import org.springframework.web.bind.annotation.*;
@RestController ${onController} class C implements Api { public void get() {} }`,
      };
      const inputs = Object.entries(files).map(([filePath, src]) => ({
        filePath,
        tree: parse(src),
      }));
      const project = new SpringAnnotationProject();
      for (const { filePath, tree } of inputs)
        project.add(filePath, javaAnnotationFacts(tree.rootNode));
      const types = inputs.flatMap(({ filePath, tree }) =>
        extractSpringTypes(
          tree,
          filePath,
          springAnnotationBinder(tree.rootNode, project.lookup(filePath, 'example')),
        ),
      );
      assert.deepEqual(
        resolveInheritedSpringRoutes(types, () => '').map((r) => r.path),
        expected,
      );
      const context = await JAVA_HTTP_PLUGIN.prepareRepo!({
        repoPath: '/repo',
        files: Object.keys(files),
        parser: new Parser(),
        readFile: (file) => files[file] ?? null,
        parseSource: (_parser, source) => parse(source),
      });
      const scan = JAVA_HTTP_PLUGIN.projectScan!;
      for (const initial of [context, undefined]) {
        const facts = inputs.map((input) => scan.collect(input, initial));
        const results = scan.resolve(structuredClone(facts), context);
        // Without a project at collection time the controller cannot see
        // the marker in Api.java. Do not infer a root from missing evidence.
        const unbound = initial === undefined && ['@Custom', '@Visible'].includes(onController);
        assert.deepEqual(
          results.flatMap((file) => file.detections.map((d) => d.path)),
          unbound ? [] : expected,
        );
      }
    });
  }

  it('folds deferred interface method operands in the declaring file at project resolution', async () => {
    const files: Record<string, string> = {
      'src/main/java/example/Api.java':
        'package example; import static example.Paths.PATH; import org.springframework.web.bind.annotation.*; interface Api { @GetMapping(PATH) String get(); }',
      'src/main/java/example/Paths.java':
        'package example; public class Paths { public static final String PATH = "/from-interface"; }',
      'src/main/java/example/C.java':
        'package example; import org.springframework.web.bind.annotation.*; @RestController class C implements Api { public String get() { return ""; } }',
    };
    const scan = JAVA_HTTP_PLUGIN.projectScan!;
    const facts = Object.entries(files).map(([filePath, src]) =>
      scan.collect({ filePath, tree: parse(src) }),
    );
    assert.deepEqual(scan.resolve(facts), []);
    const context = await JAVA_HTTP_PLUGIN.prepareRepo!({
      repoPath: '/repo',
      files: Object.keys(files),
      parser: new Parser(),
      readFile: (file) => files[file] ?? null,
      parseSource: (_parser, source) => parse(source),
    });
    const results = scan.resolve(structuredClone(facts), context);
    assert.deepEqual(
      results.flatMap((file) => file.detections.map((d) => [file.filePath, d.method, d.path])),
      [['src/main/java/example/C.java', 'GET', '/from-interface']],
    );
  });

  it('attributes an interface-declared route to the implementing controller', () => {
    const iface = {
      path: 'OrderApi.java',
      src: `package com.example;
import org.springframework.web.bind.annotation.*;
public interface OrderApi {
  @GetMapping("/orders") Object list();
}
`,
    };
    const controller = {
      path: 'OrderController.java',
      src: `package com.example;
import org.springframework.web.bind.annotation.*;
@RestController
public class OrderController implements OrderApi {
  public Object list() { return null; }
}
`,
    };

    const routes = inherited([iface, controller]);
    assert.deepEqual(routes, [
      { filePath: 'OrderController.java', methodName: 'list', key: 'GET /orders' },
    ]);
  });

  it('uses the controller class prefix in place of the interface one', () => {
    const iface = {
      path: 'Api.java',
      src: `package com.example;
import org.springframework.web.bind.annotation.*;
@RequestMapping("/api")
public interface Api {
  @GetMapping("/list") Object list();
  @PostMapping({"/a", "/b"}) Object multi();
}
`,
    };
    const controller = {
      path: 'C.java',
      src: `package com.example;
import org.springframework.web.bind.annotation.*;
@RestController
@RequestMapping("/v1")
public class C implements Api {
  public Object list() { return null; }
  public Object multi() { return null; }
}
`,
    };

    const keys = new Set(inherited([iface, controller]).map((r) => r.key));
    assert.deepEqual(keys, new Set(['GET /v1/list', 'POST /v1/a', 'POST /v1/b']));
  });

  it('does NOT inherit a route the controller overrides with its own @*Mapping', () => {
    const iface = {
      path: 'Api.java',
      src: `package com.example;
import org.springframework.web.bind.annotation.*;
public interface Api {
  @GetMapping("/from-iface") Object get();
}
`,
    };
    const controller = {
      path: 'C.java',
      src: `package com.example;
import org.springframework.web.bind.annotation.*;
@RestController
public class C implements Api {
  @GetMapping("/own") public Object get() { return null; }
}
`,
    };
    // The controller's own @GetMapping wins; the interface route is not also added.
    assert.deepEqual(inherited([iface, controller]), []);
  });

  it('extractSpringRoutes suppresses an interface method route (handled by the pass)', () => {
    const iface = `package com.example;
import org.springframework.web.bind.annotation.*;
@RequestMapping("/api")
public interface OrderApi {
  @GetMapping("/orders") Object list();
}
`;
    // The interface file on its own must yield NO standalone route.
    assert.deepEqual(extractSpringRoutes(parse(iface), 'OrderApi.java'), []);
  });

  it('still emits concrete class routes unchanged', () => {
    const ctrl = `package com.example;
import org.springframework.web.bind.annotation.*;
@RestController
@RequestMapping("/api")
public class C {
  @GetMapping("/x") public Object x() { return null; }
}
`;
    const routes = extractSpringRoutes(parse(ctrl), 'C.java');
    assert.equal(routes.length, 1);
    assert.partialDeepStrictEqual(routes[0], {
      routePath: '/x',
      httpMethod: 'GET',
      prefix: '/api',
    });
  });
});

describe('Spring interface-inheritance parity — ingestion vs group projectScan (#2078)', () => {
  // The strongest anti-drift guard: the same fixture must yield the same
  // inherited provider routes from the ingestion cross-file pass and the group
  // project-level scan. Both call the shared resolveInheritedSpringRoutes, so
  // this pins that the two SharedSpringType collectors agree on every shape.

  it('agrees on a plain interface-inherited route', () => {
    const files = [
      {
        path: 'OrderApi.java',
        src: `package com.example;
import org.springframework.web.bind.annotation.*;
public interface OrderApi { @GetMapping("/orders") Object list(); }
`,
      },
      {
        path: 'OrderController.java',
        src: `package com.example;
import org.springframework.web.bind.annotation.*;
@RestController
public class OrderController implements OrderApi { public Object list() { return null; } }
`,
      },
    ];
    assert.deepEqual(ingestionInheritedKeys(files), groupInheritedKeys(files));
    assert.deepEqual(groupInheritedKeys(files), new Set(['GET /orders']));
  });

  it('agrees with interface + controller prefixes and an array mapping', () => {
    const files = [
      {
        path: 'Api.java',
        src: `package com.example;
import org.springframework.web.bind.annotation.*;
@RequestMapping("/api")
public interface Api {
  @GetMapping("/list") Object list();
  @PostMapping({"/a", "/b"}) Object multi();
}
`,
      },
      {
        path: 'C.java',
        src: `package com.example;
import org.springframework.web.bind.annotation.*;
@RestController
@RequestMapping("/v1")
public class C implements Api {
  public Object list() { return null; }
  public Object multi() { return null; }
}
`,
      },
    ];
    const group = groupInheritedKeys(files);
    // Pin the expected set — this is the array-form fixture (the #2265 root),
    // so the parity assertion must not be vacuously true on two empty sets.
    assert.deepEqual(group, new Set(['POST /v1/a', 'POST /v1/b', 'GET /v1/list']));
    assert.deepEqual(ingestionInheritedKeys(files), group);
  });

  it('agrees on inherited @RequestMapping verbs and wildcard mappings', () => {
    const files = [
      {
        path: 'LegacyApi.java',
        src: `package com.example;
import org.springframework.web.bind.annotation.*;
@RequestMapping("/api")
public interface LegacyApi {
  @RequestMapping(path = "/save", method = RequestMethod.POST) Object save();
  @RequestMapping("/all") Object all();
}
`,
      },
      {
        path: 'LegacyController.java',
        src: `package com.example;
import org.springframework.web.bind.annotation.*;
@RestController
public class LegacyController implements LegacyApi {
  public Object save() { return null; }
  public Object all() { return null; }
}
`,
      },
    ];

    const expected = new Set(['POST /api/save', '* /api/all']);
    assert.deepEqual(groupInheritedKeys(files), expected);
    assert.deepEqual(ingestionInheritedKeys(files), expected);
  });

  it('agrees on fully-qualified annotation names', () => {
    // Both sides normalise an FQN annotation to its trailing segment, so an
    // interface using `@org.springframework...GetMapping` still resolves.
    const files = [
      {
        path: 'Api.java',
        src: `package com.example;
@org.springframework.web.bind.annotation.RequestMapping("/api")
public interface Api {
  @org.springframework.web.bind.annotation.GetMapping("/list") Object list();
}
`,
      },
      {
        path: 'C.java',
        src: `package com.example;
@org.springframework.web.bind.annotation.RestController
public class C implements Api { public Object list() { return null; } }
`,
      },
    ];
    assert.deepEqual(ingestionInheritedKeys(files), groupInheritedKeys(files));
    assert.deepEqual(groupInheritedKeys(files), new Set(['GET /api/list']));
  });

  it('agrees that an ambiguous (duplicated) interface name drops its routes', () => {
    const files = [
      {
        path: 'a/Api.java',
        src: `package a;
import org.springframework.web.bind.annotation.*;
public interface Api { @GetMapping("/x") Object x(); }
`,
      },
      {
        path: 'b/Api.java',
        src: `package b;
import org.springframework.web.bind.annotation.*;
public interface Api { @GetMapping("/y") Object x(); }
`,
      },
      {
        path: 'C.java',
        src: `package com.example;
import org.springframework.web.bind.annotation.*;
@RestController
public class C implements Api { public Object x() { return null; } }
`,
      },
    ];
    // Ambiguous interface name → both sides drop the inherited routes.
    assert.deepEqual(ingestionInheritedKeys(files), groupInheritedKeys(files));
    assert.deepEqual(ingestionInheritedKeys(files), new Set());
  });

  it('agrees on a controller implementing multiple interfaces', () => {
    const files = [
      {
        path: 'ReadApi.java',
        src: `package com.example;
import org.springframework.web.bind.annotation.*;
public interface ReadApi { @GetMapping("/read") Object read(); }
`,
      },
      {
        path: 'WriteApi.java',
        src: `package com.example;
import org.springframework.web.bind.annotation.*;
public interface WriteApi { @PostMapping("/write") Object write(); }
`,
      },
      {
        path: 'C.java',
        src: `package com.example;
import org.springframework.web.bind.annotation.*;
@RestController
@RequestMapping("/api")
public class C implements ReadApi, WriteApi {
  public Object read() { return null; }
  public Object write() { return null; }
}
`,
      },
    ];
    assert.deepEqual(ingestionInheritedKeys(files), groupInheritedKeys(files));
    assert.deepEqual(groupInheritedKeys(files), new Set(['GET /api/read', 'POST /api/write']));
  });

  it('agrees that a non-controller class does NOT inherit interface routes', () => {
    const files = [
      {
        path: 'Api.java',
        src: `package com.example;
import org.springframework.web.bind.annotation.*;
public interface Api { @GetMapping("/x") Object x(); }
`,
      },
      {
        path: 'PlainImpl.java',
        src: `package com.example;
// No @RestController/@Controller — not a provider, must inherit nothing.
public class PlainImpl implements Api { public Object x() { return null; } }
`,
      },
    ];
    assert.deepEqual(ingestionInheritedKeys(files), groupInheritedKeys(files));
    assert.deepEqual(ingestionInheritedKeys(files), new Set());
  });

  it('agrees when a controller mixes its own mapping with an inherited one', () => {
    // `own()` carries its own @*Mapping (resolved by extractSpringRoutes, NOT the
    // inheritance pass); `inh()` inherits from the interface. The inheritance
    // result must contain only the inherited route on both sides.
    const files = [
      {
        path: 'Api.java',
        src: `package com.example;
import org.springframework.web.bind.annotation.*;
public interface Api { @GetMapping("/inherited") Object inh(); }
`,
      },
      {
        path: 'C.java',
        src: `package com.example;
import org.springframework.web.bind.annotation.*;
@RestController
@RequestMapping("/api")
public class C implements Api {
  @GetMapping("/own") public Object own() { return null; }
  public Object inh() { return null; }
}
`,
      },
    ];
    assert.deepEqual(ingestionInheritedKeys(files), groupInheritedKeys(files));
    assert.deepEqual(groupInheritedKeys(files), new Set(['GET /api/inherited']));
  });
});

// Fixtures for the collector tests below: one interface route and its controllers.
const API = {
  path: 'Api.java',
  src: `package com.example;
import org.springframework.web.bind.annotation.*;
public interface Api { @GetMapping("/items") Object list(); }
`,
};

function controller(path: string, header: string, body: string) {
  return {
    path,
    src: `package com.example;
import org.springframework.web.bind.annotation.*;
@RestController
${header}
{
${body}
}
`,
  };
}

function assertBothSides(files: Array<{ path: string; src: string }>, expected: string[]) {
  assert.deepEqual(ingestionInheritedKeys(files), new Set(expected));
  assert.deepEqual(groupInheritedKeys(files), new Set(expected));
}

describe('Spring type collector: methods of nested and anonymous types', () => {
  // javac/java reflection: the methods of a nested enum, record or anonymous class
  // are not methods of the enclosing class (see the PRRT_kwDOPXS5wc7BImoN probe).
  const NESTED = [
    ['a nested enum', 'enum Mode { A; Object list() { return null; } }'],
    ['a nested record', 'record R(int x) { Object list() { return null; } }'],
    ['an anonymous class', 'Object anon = new Object() { Object list() { return null; } };'],
  ];
  for (const [label, nested] of NESTED) {
    it(`ignores an unmapped method of ${label} when the controller maps list() itself`, () => {
      const ctl = controller(
        'Ctl.java',
        'public class Ctl implements Api',
        `@GetMapping("/mine") public Object list() { return null; }\n${nested}`,
      );
      assertBothSides([API, ctl], []);
    });
  }

  it('inherits for an unannotated override alongside a nested enum homonym', () => {
    const ctl = controller(
      'Ctl.java',
      'public class Ctl implements Api',
      `public Object list() { return null; }\nenum Mode { A; Object list() { return null; } }`,
    );
    assertBothSides([API, ctl], ['GET /items']);
  });

  it('keeps a method declared only in a nested enum out of the controller method list', () => {
    const ctl = controller(
      'Ctl.java',
      'public class Ctl',
      'enum Mode { A; Object list() { return null; } }',
    );
    const owner = extractSpringTypes(parse(ctl.src), ctl.path).find((type) => type.name === 'Ctl');
    assert.ok(owner);
    assert.deepEqual(
      owner.methods.map((method) => method.name),
      [],
    );
  });
});

describe('Spring type collector: class prefixes written through a constant (#4541)', () => {
  // Spring MVC 6.1.14 registers the listed paths. A prefix this repository does not settle publishes
  // nothing: no file declares `None`, and the placeholder of `HELD` needs the application's value.
  const PATHS = `package api;
public class Paths {
  public static final String BASE = "/base";
  public static final String OWN = "/own";
  public static final String HELD = "\${api.base}";
}`;
  for (const [onApi, onController, expected] of [
    ['@RequestMapping(Paths.BASE + "/v1")', '', ['GET /base/v1/items']],
    ['@RequestMapping({"/a", Paths.BASE})', '', ['GET /a/items', 'GET /base/items']],
    ['@RequestMapping(Paths.BASE)', '@RequestMapping(Paths.OWN)', ['GET /own/items']],
    ['@RequestMapping("/lit")', '@RequestMapping(Paths.OWN)', ['GET /own/items']],
    ['@RequestMapping(Paths.BASE)', '@RequestMapping(None.X)', []],
    ['@RequestMapping(None.X)', '', []],
    ['@RequestMapping(Paths.HELD)', '', []],
  ] as const) {
    it(`inherits ${expected.join(', ') || 'nothing'} from ${onApi} into ${onController || 'a plain controller'}`, async () => {
      // Each file imports `Paths` for itself, so a prefix folds in the file that wrote it.
      const file = (type: string) => `package example;
import api.Paths;
import org.springframework.web.bind.annotation.*;
${type}`;
      const files: Record<string, string> = {
        'src/main/java/api/Paths.java': PATHS,
        'src/main/java/example/Api.java': file(
          `${onApi} interface Api { @GetMapping("/items") Object list(); }`,
        ),
        'src/main/java/example/Ctl.java': file(
          `@RestController ${onController} class Ctl implements Api { public Object list() { return null; } }`,
        ),
      };
      const inputs = Object.entries(files).map(([filePath, src]) => ({
        filePath,
        tree: parse(src),
      }));
      const constants = new Map(
        inputs.map(({ filePath, tree }) => [filePath, extractJavaModuleConstants(tree)]),
      );
      const types = inputs.flatMap(({ filePath, tree }) => extractSpringTypes(tree, filePath));
      const routes = resolveInheritedSpringRoutes(types, (filePath, operands) =>
        foldJavaOperands(filePath, operands, constants),
      );
      assert.deepEqual(
        routes.map((r) => `${r.method} ${r.path}`),
        expected,
      );
      const { prepareRepo, projectScan } = JAVA_HTTP_PLUGIN;
      assert.ok(prepareRepo && projectScan);
      const context = await prepareRepo({
        repoPath: '/repo',
        files: Object.keys(files),
        parser: new Parser(),
        readFile: (path) => files[path] ?? null,
        parseSource: (_parser, source) => parse(source),
      });
      const facts = inputs.map((input) => structuredClone(projectScan.collect(input, context)));
      assert.deepEqual(
        projectScan
          .resolve(facts, context)
          .flatMap((group) => group.detections.map((d) => `${d.method} ${d.path}`)),
        expected,
      );
    });
  }
});

describe('Spring type collector: class prefixes it cannot read', () => {
  // java reflection: `@RequestMapping(Paths.BASE)` is "/base" (PRRT_kwDOPXS5wc7BSp55 probe), so
  // an inherited route cannot be published without it. No file here declares `Paths`.
  const UNREADABLE = [
    ['a constant on the interface', '@RequestMapping(Paths.BASE)', ''],
    ['a placeholder on the interface', '@RequestMapping("${api.base}")', ''],
  ];
  for (const [label, mapping] of UNREADABLE) {
    it(`publishes nothing for ${label}`, () => {
      const iface = {
        path: 'Api.java',
        src: `package com.example;
import org.springframework.web.bind.annotation.*;
${mapping}
public interface Api { @GetMapping("/items") Object list(); }
`,
      };
      const ctl = controller(
        'Ctl.java',
        'public class Ctl implements Api',
        'public Object list() { return null; }',
      );
      assertBothSides([iface, ctl], []);
    });
  }

  // java reflection: the annotation value of `{"/a", Paths.BASE}` is the array ["/a", "/base"], and
  // Spring MVC registers a handler under every path of a class-level mapping. The collector reads
  // "/a" and cannot read the constant, so the route is published under the readable arm only and
  // never without its prefix. A prefix with no readable arm stays refused (rows above).
  const MIXED = ['{"/a", Paths.BASE}', '{Paths.BASE, "/a"}', 'path = {"/a", Paths.BASE}'];
  for (const arms of MIXED) {
    it(`keeps the readable arm of @RequestMapping(${arms}) on the interface`, () => {
      const iface = {
        path: 'Api.java',
        src: `package com.example;
import org.springframework.web.bind.annotation.*;
@RequestMapping(${arms})
public interface Api { @GetMapping("/items") Object list(); }
`,
      };
      const ctl = controller(
        'Ctl.java',
        'public class Ctl implements Api',
        'public Object list() { return null; }',
      );
      assertBothSides([iface, ctl], ['GET /a/items']);
    });

    it(`keeps the readable arm of @RequestMapping(${arms}) on the controller`, () => {
      const ctl = controller(
        'Ctl.java',
        `@RequestMapping(${arms})\npublic class Ctl implements Api`,
        'public Object list() { return null; }',
      );
      assertBothSides([API, ctl], ['GET /a/items']);
    });
  }

  it('publishes nothing when the controller prefix is a constant', () => {
    const ctl = controller(
      'Ctl.java',
      '@RequestMapping(Paths.BASE)\npublic class Ctl implements Api',
      'public Object list() { return null; }',
    );
    assertBothSides([API, ctl], []);
  });

  it('keeps a readable prefix that sits beside an unreadable type', () => {
    const other = {
      path: 'Other.java',
      src: `package com.example;
import org.springframework.web.bind.annotation.*;
@RequestMapping("/v2")
public interface Other { @GetMapping("/other") Object other(); }
`,
    };
    const ctl = controller(
      'Ctl.java',
      '@RequestMapping(Paths.BASE)\npublic class Ctl implements Api',
      'public Object list() { return null; }',
    );
    const ok = controller(
      'Ok.java',
      '@RequestMapping("/base")\npublic class Ok implements Other',
      'public Object other() { return null; }',
    );
    assertBothSides([API, other, ctl, ok], ['GET /base/other']);
  });
});

describe('Spring type collector: records and enums that implement a mapped interface', () => {
  // A record is a class (JLS 8.10) that may implement interfaces, so it inherits the mappings of
  // an interface as a class does; an enum serves nothing, as for its own mappings.
  const PREFIXED_API = {
    path: 'Api.java',
    src: `package com.example;
import org.springframework.web.bind.annotation.*;
@RequestMapping("/v1")
public interface Api { @GetMapping("/items") Object list(); }
`,
  };
  const LIST = 'public Object list() { return null; }';
  const REPEATED = '@GetMapping("/own") public Object list() { return null; }';
  const nested = (outer: string, inner: string) => ({
    path: 'Outer.java',
    src: `package com.example;
import org.springframework.web.bind.annotation.*;
${outer} class Outer {
  ${inner}
}
`,
  });

  // [row, interface, implementing type, the inherited routes]. The class rows are the oracle: a
  // record implementing the interface gives what the same class gives.
  const ROWS: Array<[string, (typeof API)[], string, string, string[]]> = [
    ['a record', [API], 'public record R(int id) implements Api', LIST, ['GET /items']],
    ['a class', [API], 'public class R implements Api', LIST, ['GET /items']],
    [
      'a record under a prefixed interface',
      [PREFIXED_API],
      'public record R(int id) implements Api',
      LIST,
      ['GET /v1/items'],
    ],
    [
      'a record with a prefix under a prefixed interface',
      [PREFIXED_API],
      '@RequestMapping("/r") public record R(int id) implements Api',
      LIST,
      ['GET /r/items'],
    ],
    [
      'a class with a prefix under a prefixed interface',
      [PREFIXED_API],
      '@RequestMapping("/r") public class R implements Api',
      LIST,
      ['GET /r/items'],
    ],
    [
      'a record with a prefix under an unprefixed interface',
      [API],
      '@RequestMapping("/r") public record R(int id) implements Api',
      LIST,
      ['GET /r/items'],
    ],
    [
      'a record that repeats the mapping when overriding',
      [API],
      'public record R(int id) implements Api',
      REPEATED,
      [],
    ],
    ['an enum', [API], 'public enum R implements Api', `ONE;\n${LIST}`, []],
  ];
  for (const [label, interfaces, header, body, expected] of ROWS) {
    it(`${label} inherits ${expected.length ? expected.join(', ') : 'nothing'}`, () => {
      assertBothSides([...interfaces, controller('R.java', header, body)], expected);
    });
  }

  it('inherits into a record nested in an unprefixed class, and into one with its own prefix', () => {
    const inner = `@RestController record R(int id) implements Api { ${LIST} }`;
    assertBothSides([API, nested('', inner)], ['GET /items']);
    const prefixed = `@RestController @RequestMapping("/r") record R(int id) implements Api { ${LIST} }`;
    assertBothSides(
      [API, nested('@RestController @RequestMapping("/o")', prefixed)],
      ['GET /r/items'],
    );
  });

  it('uses the nested record’s own controller stereotype and the interface method’s path', () => {
    const outer = '@RestController @RequestMapping("/o")';
    const record = `record R(int id) implements Api { ${LIST} }`;
    assertBothSides([API, nested(outer, record)], []);
    assertBothSides([API, nested(outer, '@RestController ' + record)], ['GET /items']);
  });

  it('inherits nothing into an enum nested in a class', () => {
    const inner = `@RestController enum E implements Api { ONE; ${LIST} }`;
    assertBothSides([API, nested('', inner)], []);
  });
});

describe('Spring type collector: a controller mapping replaces the interface mapping (#4541)', () => {
  // Spring MVC takes the type-level mapping from the controller first and from the interface only
  // when the controller has none (RequestMappingHandlerMapping#getMappingForMethod).
  const OWN_API = {
    path: 'Api.java',
    src: `package com.example;
import org.springframework.web.bind.annotation.*;
@RequestMapping("/api")
public interface Api { @GetMapping Object bare(); @DeleteMapping("/x") Object sub(); }
`,
  };
  const BODY = 'public Object bare() { return null; }\npublic Object sub() { return null; }';
  for (const [mapping, expected] of [
    ['@RequestMapping("/ctl")', ['GET /ctl', 'DELETE /ctl/x']],
    ['@RequestMapping("/api")', ['GET /api', 'DELETE /api/x']],
    ['@RequestMapping({"/a", "/b"})', ['GET /a', 'GET /b', 'DELETE /a/x', 'DELETE /b/x']],
    ['@RequestMapping', ['GET /', 'DELETE /x']],
    ['@RequestMapping("")', ['GET /', 'DELETE /x']],
    ['@RequestMapping(produces = "text/plain")', ['GET /', 'DELETE /x']],
    ['', ['GET /api', 'DELETE /api/x']],
  ] as const) {
    it(`publishes ${expected.join(', ')} under ${mapping || 'no controller mapping'}`, () => {
      const ctl = controller('Ctl.java', `${mapping}\npublic class Ctl implements Api`, BODY);
      assertBothSides([OWN_API, ctl], [...expected]);
    });
  }
});

describe('Spring type collector: annotation names written with unicode escapes', () => {
  // javac translates unicode escapes before lexing (JLS 3.3): `@\u0052estController` is
  // `@RestController`, so the class is a controller and inherits the interface route.
  const ROWS: Array<[string, string, string]> = [
    [
      'an implemented interface',
      'public class Ctl implements \\u0041pi',
      'public Object list() { return null; }',
    ],
    [
      'an implemented interface with an escape inside its name and a second interface',
      'public class Ctl implements Runnable, A\\u0070i',
      'public Object list() { return null; }',
    ],
    [
      'a controller annotation',
      '@\\u0052estController public class Ctl implements Api',
      'public Object list() { return null; }',
    ],
  ];
  it('joins an interface declared with an escape in its name', () => {
    const escapedApi = {
      path: 'Api.java',
      src: API.src.replace('interface Api', 'interface A\\u0070i'),
    };
    const ctl = controller(
      'Ctl.java',
      'public class Ctl implements Api',
      'public Object list() { return null; }',
    );
    assertBothSides([escapedApi, ctl], ['GET /items']);
  });

  for (const [label, header, body] of ROWS) {
    it(`joins ${label}`, () => {
      const ctl = {
        path: 'Ctl.java',
        src: `package com.example;
import org.springframework.web.bind.annotation.*;
${header.startsWith('@') ? '' : '@RestController'}
${header}
{
${body}
}
`,
      };
      assertBothSides([API, ctl], ['GET /items']);
    });
  }
});

describe('Spring type collector: implemented interfaces', () => {
  // java reflection: `implements Handler<Api>` implements Handler only (PRRT_kwDOPXS5wc7BSp6B probe).
  const GENERIC = [
    'Handler<Api>',
    'java.util.function.Supplier<Api>',
    'Handler<java.util.List<Api>>',
  ];
  for (const implemented of GENERIC) {
    it(`does not inherit from a generic type argument in implements ${implemented}`, () => {
      const ctl = controller(
        'Ctl.java',
        `public class Ctl implements ${implemented}`,
        'public Object list() { return null; }',
      );
      assertBothSides([API, ctl], []);
    });
  }

  it('inherits from an interface that is itself generic', () => {
    const generic = {
      path: 'Api.java',
      src: `package com.example;
import org.springframework.web.bind.annotation.*;
public interface Api<T> { @GetMapping("/items") Object list(); }
`,
    };
    const ctl = controller(
      'Ctl.java',
      'public class Ctl implements Api<String>, Runnable',
      'public Object list() { return null; }',
    );
    assertBothSides([generic, ctl], ['GET /items']);
  });
});
