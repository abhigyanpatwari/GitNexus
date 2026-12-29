/**
 * Group ↔ ingestion parity for Java constant-valued Spring route paths (#2980).
 *
 * Drives `JAVA_HTTP_PLUGIN.prepareRepo` + `scan(tree, ctx, rel)` with all three
 * arguments and compares the result against what `extractSpringRoutes` + the
 * Java operand fold produce on the ingestion side. The existing Spring parity
 * guards call `scan(tree)` with ONE argument, which makes them structurally
 * blind here: without a repo context the plugin drops every constant-valued
 * route, so no fixture they carry can exercise this feature.
 *
 * Asserted:
 *   • a constant-valued mapping resolves to the SAME path on both sides;
 *   • a CONSTANT class prefix suppresses the method route on both sides — the
 *     prefix cannot be folded at extraction time, and emitting the route
 *     unprefixed would publish a path the application does not serve;
 *   • without a repo context the group side emits nothing (the documented skip
 *     floor, and the branch that makes the 1-arg guards blind);
 *   • an empty-valued constant uses the verified prefix of its owning type;
 *   • OpenFeign rejects a type-level MVC mapping even with a literal client
 *     path. A client with an unreadable path also yields no consumer;
 *   • ingestion can use a known root arm or a single graph identity from a
 *     prefix array. The group scan emits every readable literal arm;
 *   • constant arrays under non-route members (`produces`, …) change nothing;
 *   • a type-level mapping the extractors cannot read (a record or enum
 *     carrying one, a parenthesized or ternary element, `@FeignClient(path =
 *     (…))`) suppresses the routes under it, and a nested record does not
 *     borrow the outer controller's prefix;
 *   • literal routes are untouched.
 */

import { compareCodeUnits } from '../../../compare.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import Parser from 'tree-sitter';
import Java from 'tree-sitter-java';
import { JAVA_HTTP_PLUGIN } from '../../../../../dist/core/group/extractors/http-patterns/java.js';
import type { HttpDetection } from '../../../../../dist/core/group/extractors/http-patterns/types.js';
import {
  extractSpringRoutes,
  extractSpringTypes,
} from '../../../../../dist/core/ingestion/languages/java/spring-routes.js';
import { javaProvider } from '../../../../../dist/core/ingestion/languages/java.js';
import {
  expandJavaWildcardStaticImports,
  extractJavaModuleConstants,
  foldJavaOperands,
} from '../../../../../dist/core/ingestion/route-extractors/java-const-resolver.js';
import { resolveInheritedSpringRoutes } from '../../../../../dist/core/ingestion/route-extractors/spring-shared.js';
import { normalizeExtractedRoutePath } from '../../../../../dist/core/ingestion/route-extractors/route-path.js';
import { runPipelineFromRepo } from '../../../../../dist/core/ingestion/pipeline.js';
import { writeFixtureRepo } from '../../../../../test/helpers/resolution-graph.js';

const parser = new Parser();
const parseSource = (p: Parser, src: string): Parser.Tree => {
  p.setLanguage(Java);
  return p.parse(src);
};
const parse = (src: string): Parser.Tree => parseSource(parser, src);

/** Group side: prepareRepo + a 3-argument scan over every .java file. */
async function groupProviders(files: Record<string, string>): Promise<string[]> {
  return groupRoutes(files, 'provider');
}

/** Group side, OpenFeign and HTTP-interface consumers instead of providers. */
async function groupConsumers(files: Record<string, string>): Promise<string[]> {
  return groupRoutes(files, 'consumer');
}

async function groupRoutes(
  files: Record<string, string>,
  role: HttpDetection['role'],
): Promise<string[]> {
  const ctx = await JAVA_HTTP_PLUGIN.prepareRepo?.({
    repoPath: '/repo',
    files: Object.keys(files),
    parser: new Parser(),
    readFile: (rel: string) => files[rel] ?? null,
    parseSource,
  });
  const out: string[] = [];
  for (const rel of Object.keys(files)) {
    const detections: HttpDetection[] = JAVA_HTTP_PLUGIN.scan(parse(files[rel]), ctx, rel);
    for (const d of detections) {
      if (d.role === role) out.push(`${d.method} ${d.path}`);
    }
  }
  return out.sort(compareCodeUnits);
}

/**
 * Ingestion side: extract routes, fold operands against the same map, then
 * join prefix and path with the production `normalizeExtractedRoutePath`, the
 * helper that builds the Route node identity.
 */
function ingestionRoutes(files: Record<string, string>): string[] {
  const repo = new Map<string, ReturnType<typeof extractJavaModuleConstants>>();
  for (const [rel, src] of Object.entries(files)) {
    repo.set(rel, extractJavaModuleConstants(parse(src)));
  }
  for (const [rel, mc] of repo) {
    expandJavaWildcardStaticImports(mc, rel, repo);
  }
  const out: string[] = [];
  for (const [rel, src] of Object.entries(files)) {
    for (const route of extractSpringRoutes(parse(src), rel, 0)) {
      const path = route.routePathOperands
        ? foldJavaOperands(rel, route.routePathOperands, repo)
        : route.routePath;
      if (path === null || (path === '' && route.emptyPathTarget === 'unresolved')) continue;
      out.push(`${route.httpMethod} ${normalizeExtractedRoutePath(path, route.prefix ?? null)}`);
    }
  }
  return out.sort(compareCodeUnits);
}

const CONSTS = 'src/main/java/com/example/ApiPaths.java';
const CTL = 'src/main/java/com/example/OrderController.java';

const CONSTS_SRC = `package com.example;
public class ApiPaths {
  public static final String BASE = "/api/v1";
  public static final String ORDERS = "/api/v1/orders";
}`;

describe('Java constant-valued routes: group ↔ ingestion parity (#2980)', () => {
  it('resolves a constant-valued mapping to the same path on both sides', async () => {
    const files = {
      [CONSTS]: CONSTS_SRC,
      [CTL]: `package com.example;
import com.example.ApiPaths;
public class OrderController {
  @GetMapping(ApiPaths.ORDERS)
  public void list() {}
}`,
    };
    assert.deepEqual(await groupProviders(files), ['GET /api/v1/orders']);
    assert.deepEqual(ingestionRoutes(files), await groupProviders(files));
  });

  it('suppresses the method route under a CONSTANT class prefix on both sides', async () => {
    // The class prefix needs the repo-wide constant map, which does not exist
    // at extraction time on either side. Emitting the method route would drop
    // the prefix and publish `GET /api/v1/orders`-without-its-base — a path the
    // application never serves. On base such a route was not emitted at all, so
    // shipping it unprefixed would turn a missing fact into a wrong one.
    const files = {
      [CONSTS]: CONSTS_SRC,
      [CTL]: `package com.example;
import com.example.ApiPaths;
@RequestMapping(ApiPaths.BASE)
public class OrderController {
  @GetMapping(ApiPaths.ORDERS)
  public void list() {}

  @GetMapping("/literal")
  public void literal() {}
}`,
    };
    assert.deepEqual(await groupProviders(files), []);
    assert.deepEqual(ingestionRoutes(files), []);
  });

  it('still applies a LITERAL class prefix', async () => {
    const files = {
      [CONSTS]: CONSTS_SRC,
      [CTL]: `package com.example;
import com.example.ApiPaths;
@RequestMapping("/api/v1")
public class OrderController {
  @GetMapping("/orders")
  public void list() {}
}`,
    };
    assert.deepEqual(await groupProviders(files), ['GET /api/v1/orders']);
    assert.deepEqual(ingestionRoutes(files), ['GET /api/v1/orders']);
  });

  it('emits nothing for a constant route when scanned without a repo context', () => {
    // This is the branch that makes the 1-argument parity guards blind to the
    // whole feature; pin it so it is not silently dead in the suite.
    const src = `package com.example;
import com.example.ApiPaths;
public class OrderController {
  @GetMapping(ApiPaths.ORDERS)
  public void list() {}
}`;
    const detections = JAVA_HTTP_PLUGIN.scan(parse(src));
    assert.deepEqual(
      detections.filter((d) => d.role === 'provider'),
      [],
    );
  });

  it('suppresses a NO-ARGUMENT mapping under a constant class prefix on both sides', async () => {
    // A bare `@GetMapping` IS the class prefix, so an unfoldable class prefix
    // leaves nothing to emit. Ingestion routes these through a separate loop
    // from the path-carrying ones, and that loop needs the same guard — without
    // it ingestion emitted an empty-path Route where the group emitted nothing.
    const files = {
      [CONSTS]: CONSTS_SRC,
      [CTL]: `package com.example;
import com.example.ApiPaths;
@RequestMapping(ApiPaths.BASE)
public class OrderController {
  @GetMapping public void list() {}
  @PostMapping public void create() {}
}`,
    };
    assert.deepEqual(ingestionRoutes(files), []);
    assert.deepEqual(await groupProviders(files), []);
  });

  it('measures import ambiguity over the same candidate set on both sides', async () => {
    // Ingestion's harvest gate also admits import-only files, so its repo map is
    // a superset of the group's. When ambiguity was measured over every key, a
    // duplicate FQN belonging to a class that defines NOTHING was invisible to
    // the group and made ingestion alone floor to skip — reopening the very
    // parity break this feature exists to close. Both sides now measure over
    // constant-DEFINING files only.
    const files = {
      'svc-a/src/main/java/com/x/ApiPaths.java': `package com.x;
public class ApiPaths { public static final String ORDERS = "/api/v1/orders"; }`,
      // Same FQN, different module, defines no constant — must not create ambiguity.
      'svc-b/src/main/java/com/x/ApiPaths.java': `package com.x;
import java.util.List;
public class ApiPaths {}`,
      'svc-a/src/main/java/com/x/web/OrderController.java': `package com.x.web;
import com.x.ApiPaths;
public class OrderController {
  @GetMapping(ApiPaths.ORDERS)
  public void list() {}
}`,
    };
    // Guard the premise: the two maps really are different sizes.
    const ingestionKeys = Object.entries(files).filter(([, src]) =>
      javaProvider.moduleConstantHeuristic?.(src),
    ).length;
    assert.equal(ingestionKeys, 3);
    assert.deepEqual(await groupProviders(files), ['GET /api/v1/orders']);
    assert.deepEqual(ingestionRoutes(files), ['GET /api/v1/orders']);
  });

  it('resolves a wildcard-static-imported mapping on both sides', async () => {
    const files = {
      [CONSTS]: CONSTS_SRC,
      [CTL]: `package com.example;
import static com.example.ApiPaths.*;
public class OrderController {
  @GetMapping(ORDERS)
  public void list() {}
}`,
    };
    assert.equal(javaProvider.moduleConstantHeuristic?.(files[CTL]), true);
    assert.deepEqual(await groupProviders(files), ['GET /api/v1/orders']);
    assert.deepEqual(ingestionRoutes(files), await groupProviders(files));
  });

  it('keeps an unfoldable local field above a wildcard member on both sides', async () => {
    const files = {
      [CONSTS]: CONSTS_SRC,
      [CTL]: `package com.example;
import static com.example.ApiPaths.*;
public class OrderController {
  static final String ORDERS = runtimePath();
  @GetMapping(ORDERS)
  public void list() {}
}`,
    };
    assert.deepEqual(await groupProviders(files), []);
    assert.deepEqual(ingestionRoutes(files), []);
  });

  it('imports only members owned by the wildcard target type on both sides', async () => {
    const files = {
      [CONSTS]: `package com.example;
public class ApiPaths { public static final String ORDERS = "/right"; }
class Other { public static final String ORDERS = "/wrong"; }`,
      [CTL]: `package com.example;
import static com.example.ApiPaths.*;
public class OrderController {
  @GetMapping(ORDERS)
  public void list() {}
}`,
    };
    assert.deepEqual(await groupProviders(files), ['GET /right']);
    assert.deepEqual(ingestionRoutes(files), ['GET /right']);
  });

  it('floors duplicate wildcard members on both sides', async () => {
    const files = {
      'src/main/java/a/A.java': `package a;
public class A { public static final String ROUTE = "/a"; }`,
      'src/main/java/b/B.java': `package b;
public class B { public static final String ROUTE = "/b"; }`,
      [CTL]: `package com.example;
import static a.A.*;
import static b.B.*;
public class OrderController {
  @GetMapping(ROUTE)
  public void list() {}
}`,
    };
    assert.deepEqual(await groupProviders(files), []);
    assert.deepEqual(ingestionRoutes(files), []);
  });

  it('does not fold a type-qualified ref from a static wildcard alone', async () => {
    // Outside com.example, the static wildcard imports members of ApiPaths.
    // The type name itself is out of scope, so this fixture cannot compile.
    const files = {
      [CONSTS]: CONSTS_SRC,
      [CTL]: `package com.example.web;
import static com.example.ApiPaths.*;
public class OrderController {
  @GetMapping(ApiPaths.ORDERS)
  public void list() {}
}`,
    };
    assert.deepEqual(await groupProviders(files), []);
    assert.deepEqual(ingestionRoutes(files), []);
  });

  it('leaves literal routes unchanged with no constant map at all', async () => {
    const files = {
      [CTL]: `package com.example;
public class OrderController {
  @PostMapping("/api/v1/orders")
  public void create() {}
}`,
    };
    assert.deepEqual(await groupProviders(files), ['POST /api/v1/orders']);
    assert.deepEqual(ingestionRoutes(files), ['POST /api/v1/orders']);
  });
});

describe('an empty-valued constant route matches its literal spelling', () => {
  // Before this fix the two spellings diverged: `@GetMapping("")` was kept and
  // `@GetMapping(ApiPaths.ROOT)` with `ROOT = ""` was dropped, because the fold
  // collapsed a resolved-empty result into the skip floor. The parity is
  // asserted under a class-level prefix, where an empty method path resolves
  // to the prefix itself, and without one, where it resolves to the root.
  const ROOT_CONSTS = `package com.example;
public class ApiPaths {
  public static final String ROOT = "";
}`;

  const controller = (mapping: string): string => `package com.example;
import com.example.ApiPaths;
@RequestMapping("/api/v1")
public class RootController {
  @GetMapping(${mapping})
  public void root() {}
}`;

  it('resolves the constant spelling to the same path as the literal one', async () => {
    const literal = { [CTL]: controller('""') };
    const constant = { [CONSTS]: ROOT_CONSTS, [CTL]: controller('ApiPaths.ROOT') };

    // Premise: the literal spelling emits the route on each side. Without it,
    // the comparison below would also pass with both sides empty.
    assert.deepEqual(await groupProviders(literal), ['GET /api/v1']);
    assert.deepEqual(ingestionRoutes(literal), ['GET /api/v1']);

    assert.deepEqual(await groupProviders(constant), await groupProviders(literal));
    assert.deepEqual(ingestionRoutes(constant), ingestionRoutes(literal));
  });

  // Spring combines a class prefix and a method path by their text (`AntPathMatcher.combine`): the
  // value of a constant is the text its initializer holds (JLS 4.12.4, 13.1), so an annotation
  // written `@GetMapping(ApiPaths.ROOT)` carries the very value `@GetMapping("")` does. javac 21
  // reads both values back from the class files (see the run recorded with this change). A prefix
  // spelled with a trailing slash names the same route node, `/api`, as one without.
  const PREFIXES: [string, string][] = [
    ['a prefix', '"/api"'],
    ['a prefix with a trailing slash', '"/api/"'],
    ['a prefix without a leading slash', '"api"'],
    ['a prefix with a doubled slash', '"/api//"'],
    ['an array of two spellings of one prefix', '{"/api/", "api"}'],
  ];
  for (const [label, prefix] of PREFIXES) {
    it(`links an empty constant like an empty literal under ${label}`, async () => {
      const controller = (mapping: string): string => `package com.example;
import com.example.ApiPaths;
@RequestMapping(${prefix})
public class RootController {
  @GetMapping(${mapping})
  public void root() {}
}`;
      const literal = { [CTL]: controller('""') };
      const constant = { [CONSTS]: ROOT_CONSTS, [CTL]: controller('ApiPaths.ROOT') };

      // Premise: the literal spelling emits the route on each side.
      assert.deepEqual(ingestionRoutes(literal), ['GET /api']);
      assert.deepEqual(ingestionRoutes(constant), ingestionRoutes(literal));
      assert.deepEqual(await groupProviders(constant), await groupProviders(literal));
    });
  }

  it('emits the same route on both sides', async () => {
    // Both sides give the class prefix itself for an empty method path, as
    // Spring serves it. The group side used to append a `/` here (#4476).
    const files = { [CONSTS]: ROOT_CONSTS, [CTL]: controller('ApiPaths.ROOT') };
    assert.deepEqual(await groupProviders(files), ['GET /api/v1']);
    assert.deepEqual(ingestionRoutes(files), ['GET /api/v1']);
  });

  it('resolves the constant spelling as the literal one without a class prefix', async () => {
    // No type-level prefix: the empty method path is the root itself, and both
    // spellings must still agree on each side.
    const bare = (mapping: string): string => `package com.example;
import com.example.ApiPaths;
public class RootController {
  @GetMapping(${mapping})
  public void root() {}
}`;
    const literal = { [CTL]: bare('""') };
    const constant = { [CONSTS]: ROOT_CONSTS, [CTL]: bare('ApiPaths.ROOT') };

    assert.deepEqual(await groupProviders(literal), ['GET /']);
    assert.deepEqual(ingestionRoutes(literal), ['GET /']);

    assert.deepEqual(await groupProviders(constant), ['GET /']);
    assert.deepEqual(ingestionRoutes(constant), ['GET /']);
  });

  it('suppresses the empty constant under a CONSTANT class prefix on both sides', async () => {
    // `ROOT = ""` resolves to the class prefix itself, and that prefix is a
    // constant neither side can fold at extraction time, so the route must not
    // ship as `GET /`.
    const consts = `package com.example;
public class ApiPaths {
  public static final String BASE = "/api/v1";
  public static final String ROOT = "";
}`;
    const controller = (prefix: string): string => `package com.example;
import com.example.ApiPaths;
@RequestMapping(${prefix})
public class RootController {
  @GetMapping(ApiPaths.ROOT)
  public void root() {}
}`;
    // Premise: under a literal prefix the same route is emitted on each side.
    const literal = { [CONSTS]: consts, [CTL]: controller('"/api/v1"') };
    assert.deepEqual(await groupProviders(literal), ['GET /api/v1']);
    assert.deepEqual(ingestionRoutes(literal), ['GET /api/v1']);

    const files = { [CONSTS]: consts, [CTL]: controller('ApiPaths.BASE') };
    assert.deepEqual(await groupProviders(files), []);
    assert.deepEqual(ingestionRoutes(files), []);
  });
});

// The five method shapes every prefix fixture below carries: literal `""`,
// empty-valued constant, no-argument mapping, literal `/x`, constant `/items`.
const SHAPES_CONSTS = `package com.example;
public class ApiPaths {
  public static final String V1 = "/api/v1";
  public static final String V2 = "/api/v2";
  public static final String ROOT = "";
  public static final String ITEMS = "/items";
  public static final String JSON = "application/json";
  public static final String H = "X-Api=1";
  public static final String P = "v=1";
}`;

const CLIENT = 'src/main/java/com/example/BooksClient.java';

const feignClient = (annotations: string): string => `package com.example;
import com.example.ApiPaths;
import org.springframework.cloud.openfeign.FeignClient;
import org.springframework.web.bind.annotation.*;
${annotations}
public interface BooksClient {
  @GetMapping("")
  String litEmpty();
  @PostMapping(ApiPaths.ROOT)
  String constEmpty();
  @PutMapping
  String noArg();
  @DeleteMapping("/x")
  String litX();
  @PatchMapping(ApiPaths.ITEMS)
  String constItems();
}`;

describe('a Feign interface prefix that cannot be folded suppresses its consumers', () => {
  // The interface-level prefix exists but is a constant, so the group side
  // cannot know it. Emitting the consumers anyway publishes them at the
  // unprefixed path, which the remote service does not serve. Ingestion skips
  // interfaces entirely, so these rows are group-side only.

  /** Premise for the `[]` rows: the same client without a prefix emits all five. */
  const assertUnprefixedClientEmits = async (): Promise<void> => {
    assert.deepEqual(
      await groupConsumers({
        [CONSTS]: SHAPES_CONSTS,
        [CLIENT]: feignClient('@FeignClient(name = "books")'),
      }),
      ['DELETE /x', 'GET /', 'PATCH /items', 'POST /', 'PUT /'],
    );
  };

  it('emits no consumer under @RequestMapping(ApiPaths.V1)', async () => {
    await assertUnprefixedClientEmits();
    const files = {
      [CONSTS]: SHAPES_CONSTS,
      [CLIENT]: feignClient('@FeignClient(name = "books")\n@RequestMapping(ApiPaths.V1)'),
    };
    assert.deepEqual(await groupConsumers(files), []);
  });

  it('emits no consumer under @FeignClient(path = ApiPaths.V1)', async () => {
    await assertUnprefixedClientEmits();
    const files = {
      [CONSTS]: SHAPES_CONSTS,
      [CLIENT]: feignClient('@FeignClient(name = "books", path = ApiPaths.V1)'),
    };
    assert.deepEqual(await groupConsumers(files), []);
  });

  it('rejects a Feign interface with a constant client path and a literal MVC mapping', async () => {
    const files = {
      [CONSTS]: SHAPES_CONSTS,
      [CLIENT]: feignClient(
        '@FeignClient(name = "books", path = ApiPaths.V1)\n@RequestMapping("/lit")',
      ),
    };
    assert.deepEqual(await groupConsumers(files), []);
  });

  it('emits no consumer for a constant @FeignClient(path) written after a literal @RequestMapping', async () => {
    // Same pair as above in the other annotation order: the decision must not
    // depend on which annotation the scan meets first.
    const files = {
      [CONSTS]: SHAPES_CONSTS,
      [CLIENT]: feignClient(
        '@RequestMapping("/lit")\n@FeignClient(name = "books", path = ApiPaths.V1)',
      ),
    };
    assert.deepEqual(await groupConsumers(files), []);
  });

  for (const [order, annotations] of [
    ['path first', '@FeignClient(name = "books", path = "/lit")\n@RequestMapping(ApiPaths.V1)'],
    ['path last', '@RequestMapping(ApiPaths.V1)\n@FeignClient(name = "books", path = "/lit")'],
    [
      'array, path first',
      '@FeignClient(name = "books", path = "/lit")\n@RequestMapping({ApiPaths.V1})',
    ],
  ]) {
    it(`rejects a Feign interface with a type-level MVC mapping (${order})`, async () => {
      const files = { [CONSTS]: SHAPES_CONSTS, [CLIENT]: feignClient(annotations) };
      assert.deepEqual(await groupConsumers(files), []);
    });
  }

  it('uses the literal Feign path for a client with no type-level MVC mapping', async () => {
    const files = {
      [CONSTS]: SHAPES_CONSTS,
      [CLIENT]: feignClient('@FeignClient(name = "books", path = "/lit")'),
    };
    assert.deepEqual(await groupConsumers(files), [
      'DELETE /lit/x',
      'GET /lit/',
      'PATCH /lit/items',
      'POST /lit/',
      'PUT /lit/',
    ]);
  });

  for (const mapping of [
    '@RequestMapping("/lit")',
    '@RequestMapping({"/a", ApiPaths.V2})',
    '@RequestMapping',
  ]) {
    it(`rejects the type-level MVC annotation ${mapping} on a Feign client`, async () => {
      const files = {
        [CONSTS]: SHAPES_CONSTS,
        [CLIENT]: feignClient('@FeignClient(name = "books")\n' + mapping),
      };
      assert.deepEqual(await groupConsumers(files), []);
    });
  }

  it('emits no native @RequestLine consumer under @FeignClient(path = ApiPaths.V1)', async () => {
    // `@RequestLine` routes take the same interface prefix as the Spring
    // mappings beside them, so an unknown prefix hides both.
    const client = (feignClientAnnotation: string): string => `package com.example;
import com.example.ApiPaths;
${feignClientAnnotation}
public interface BooksClient {
  @RequestLine("GET /rl")
  String rl();
  @GetMapping("/gm")
  String gm();
}`;
    // Premise: under a literal path both routes are consumers.
    assert.deepEqual(
      await groupConsumers({
        [CONSTS]: SHAPES_CONSTS,
        [CLIENT]: client('@FeignClient(name = "books", path = "/lit")'),
      }),
      ['GET /lit/gm', 'GET /lit/rl'],
    );
    assert.deepEqual(
      await groupConsumers({
        [CONSTS]: SHAPES_CONSTS,
        [CLIENT]: client('@FeignClient(name = "books", path = ApiPaths.V1)'),
      }),
      [],
    );
  });

  it('keeps a @RequestLine consumer of an interface nested in a constant-prefixed class', async () => {
    // The outer class's `@RequestMapping` is not the nested interface's
    // prefix: the client calls `GET /rl`, as `main` published. Only the
    // interface whose prefix is applied may suppress it.
    const files = {
      [CONSTS]: SHAPES_CONSTS,
      [CTL]: `package com.example;
import com.example.ApiPaths;
@RestController
@RequestMapping(ApiPaths.V1)
public class Outer {
  interface Cl {
    @feign.RequestLine("GET /rl")
    void rl();
  }
}`,
    };
    assert.deepEqual(await groupConsumers(files), ['GET /rl']);
  });
});

const shapesController = (annotations: string): string => `package com.example;
import com.example.ApiPaths;
import org.springframework.web.bind.annotation.*;
@RestController
${annotations}
public class BooksController {
  @GetMapping("")
  public void litEmpty() {}
  @PostMapping(ApiPaths.ROOT)
  public void constEmpty() {}
  @PutMapping
  public void noArg() {}
  @DeleteMapping("/x")
  public void litX() {}
  @PatchMapping(ApiPaths.ITEMS)
  public void constItems() {}
}`;

describe('an array-form class prefix publishes a route under each readable arm', () => {
  // `@RequestMapping({...})` registers every method under each element. Both
  // sides emit that cross-product for the literal elements; a constant element
  // is unknown, so its half is missing, and when every element is a constant
  // nothing is emitted. Neither side emits a method unprefixed, whatever the
  // method path shape.

  it('suppresses every route under an array of constants on both sides', async () => {
    // Premise: the same controller without a prefix emits all five routes.
    const unprefixed = { [CONSTS]: SHAPES_CONSTS, [CTL]: shapesController('') };
    assert.equal((await groupProviders(unprefixed)).length, 5);
    assert.equal(ingestionRoutes(unprefixed).length, 5);

    const files = {
      [CONSTS]: SHAPES_CONSTS,
      [CTL]: shapesController('@RequestMapping({ApiPaths.V1, ApiPaths.V2})'),
    };
    assert.deepEqual(await groupProviders(files), []);
    assert.deepEqual(ingestionRoutes(files), []);
  });

  for (const mapping of [
    '@RequestMapping({"/a", ApiPaths.V2})',
    '@RequestMapping({ApiPaths.V2, "/a"})',
    '@RequestMapping(path = {"/a", ApiPaths.V2})',
  ]) {
    it(`keeps the literal arm of ${mapping} on both sides`, async () => {
      // Spring serves every method under `/a`, so both sides keep that arm, as
      // `main` does on the group side; only the constant's half stays missing.
      // Element order and the named key must not change the answer.
      const files = { [CONSTS]: SHAPES_CONSTS, [CTL]: shapesController(mapping) };
      const expected = ['DELETE /a/x', 'GET /a', 'PATCH /a/items', 'POST /a', 'PUT /a'];
      assert.deepEqual(await groupProviders(files), expected);
      assert.deepEqual(ingestionRoutes(files), expected);
    });
  }

  it('ignores constant arrays under the non-route members of the class mapping', async () => {
    // `produces`, `consumes`, `headers` and `params` are not paths. Their
    // constant arrays must not make the `/a` prefix look unknown on either side.
    const literalOnly = {
      [CONSTS]: SHAPES_CONSTS,
      [CTL]: shapesController('@RequestMapping(path = "/a")'),
    };
    const withConstants = {
      [CONSTS]: SHAPES_CONSTS,
      [CTL]: shapesController(
        '@RequestMapping(path = "/a", produces = {ApiPaths.JSON}, consumes = {ApiPaths.JSON}, headers = {ApiPaths.H}, params = {ApiPaths.P})',
      ),
    };
    assert.deepEqual(await groupProviders(literalOnly), [
      'DELETE /a/x',
      'GET /a',
      'PATCH /a/items',
      'POST /a',
      'PUT /a',
    ]);
    assert.deepEqual(ingestionRoutes(literalOnly), [
      'DELETE /a/x',
      'GET /a',
      'PATCH /a/items',
      'POST /a',
      'PUT /a',
    ]);
    assert.deepEqual(await groupProviders(withConstants), await groupProviders(literalOnly));
    assert.deepEqual(ingestionRoutes(withConstants), ingestionRoutes(literalOnly));
  });

  it('emits the cross-product of an array of literals on both sides', async () => {
    const files = {
      [CONSTS]: SHAPES_CONSTS,
      [CTL]: shapesController('@RequestMapping({"/a", "/b"})'),
    };
    const expected = [
      'DELETE /a/x',
      'DELETE /b/x',
      'GET /a',
      'GET /b',
      'PATCH /a/items',
      'PATCH /b/items',
      'POST /a',
      'POST /b',
      'PUT /a',
      'PUT /b',
    ];
    assert.deepEqual(await groupProviders(files), expected);
    assert.deepEqual(ingestionRoutes(files), expected);
  });

  it('keeps the method-relative route and the prefixed one of {"/a", "/"} on both sides', async () => {
    // Spring registers each handler at `/a/x` and at `/x`: a root arm does not
    // hide the other arm.
    const files = {
      [CONSTS]: SHAPES_CONSTS,
      [CTL]: shapesController('@RequestMapping({"/a", "/"})'),
    };
    const expected = [
      'DELETE /a/x',
      'DELETE /x',
      'GET /',
      'GET /a',
      'PATCH /a/items',
      'PATCH /items',
      'POST /',
      'POST /a',
      'PUT /',
      'PUT /a',
    ];
    assert.deepEqual(await groupProviders(files), expected);
    assert.deepEqual(ingestionRoutes(files), expected);
  });

  for (const mapping of ['@RequestMapping({"", "/"})', '@RequestMapping(value = {"", "/"})']) {
    it(`reads ${mapping} as the one root prefix it spells on both sides`, async () => {
      // Every element normalizes to the same prefix, so the array is that
      // scalar prefix: Spring serves `/x` and `/`, and `main` published them.
      const files = { [CONSTS]: SHAPES_CONSTS, [CTL]: shapesController(mapping) };
      const expected = ['DELETE /x', 'GET /', 'PATCH /items', 'POST /', 'PUT /'];
      assert.deepEqual(ingestionRoutes(files), expected);
      // The group side emits one copy per element; the set is the same.
      assert.deepEqual([...new Set(await groupProviders(files))], expected);
    });
  }

  it('reads {"/a", "/a/"} as the single prefix /a', async () => {
    const files = {
      [CONSTS]: SHAPES_CONSTS,
      [CTL]: shapesController('@RequestMapping({"/a", "/a/"})'),
    };
    assert.deepEqual(ingestionRoutes(files), [
      'DELETE /a/x',
      'GET /a',
      'PATCH /a/items',
      'POST /a',
      'PUT /a',
    ]);
    // Spring registers both prefix spellings for each empty method path.
    assert.deepEqual(
      [...new Set(await groupProviders(files))],
      [
        'DELETE /a/x',
        'GET /a',
        'GET /a/',
        'PATCH /a/items',
        'POST /a',
        'POST /a/',
        'PUT /a',
        'PUT /a/',
      ],
    );
  });

  it('keeps every route without a class prefix, the empty constant as the literal', async () => {
    // The control: with no type-level prefix nothing is unknown, so nothing is
    // suppressed, and `POST` (constant `ROOT = ""`) lands where `GET` (literal
    // `""`) does.
    const files = { [CONSTS]: SHAPES_CONSTS, [CTL]: shapesController('') };
    const expected = ['DELETE /x', 'GET /', 'PATCH /items', 'POST /', 'PUT /'];
    assert.deepEqual(await groupProviders(files), expected);
    assert.deepEqual(ingestionRoutes(files), expected);
  });
});

/** The five shapes in any type declaration: `record R(int x)`, `enum E`, … */
const shapesType = (annotations: string, declaration: string, firstLine = ''): string =>
  `package com.example;
import com.example.ApiPaths;
${annotations}
public ${declaration} {${firstLine}
  @GetMapping("")
  public void litEmpty() {}
  @PostMapping(ApiPaths.ROOT)
  public void constEmpty() {}
  @PutMapping
  public void noArg() {}
  @DeleteMapping("/x")
  public void litX() {}
  @PatchMapping(ApiPaths.ITEMS)
  public void constItems() {}
}`;

describe('a type-level mapping the extractor cannot read suppresses its routes', () => {
  // The prefix machinery reads class and interface declarations and a fixed
  // set of value shapes. Anything else — a record or enum carrying a mapping,
  // a parenthesized or ternary element — used to look like "no prefix", so
  // its routes shipped unprefixed. The gate classifies the nearest type's
  // mapping from the AST and skips when that prefix exists but was not read.

  for (const [name, annotations] of [
    ['a constant prefix', '@RestController\n@RequestMapping(ApiPaths.V1)'],
    ['an array of constants', '@RestController\n@RequestMapping({ApiPaths.V1, ApiPaths.V2})'],
  ]) {
    it(`emits nothing from a record controller under ${name}`, async () => {
      const files = {
        [CONSTS]: SHAPES_CONSTS,
        [CTL]: shapesType(annotations, 'record BooksController(int x)'),
      };
      assert.deepEqual(ingestionRoutes(files), []);
      assert.deepEqual(await groupProviders(files), []);
    });
  }

  it('serves a record controller under its literal prefix, as a class controller', async () => {
    // A record is a class (JLS 8.10): the type-level prefix applies to every handler, so the
    // five shapes sit under `/api/v1`, the empty constant where the empty literal does.
    const files = {
      [CONSTS]: SHAPES_CONSTS,
      [CTL]: shapesType(
        '@RestController\n@RequestMapping("/api/v1")',
        'record BooksController(int x)',
      ),
    };
    const expected = [
      'DELETE /api/v1/x',
      'GET /api/v1',
      'PATCH /api/v1/items',
      'POST /api/v1',
      'PUT /api/v1',
    ];
    assert.deepEqual(ingestionRoutes(files), expected);
    assert.deepEqual(await groupProviders(files), expected);
  });

  it('keeps a record controller without a mapping, the empty constant as the literal', async () => {
    // No type-level prefix: nothing is unknown, so the gate keeps whatever
    // ingestion emits, and `POST` (constant `ROOT = ""`) lands where `GET`
    // (literal `""`) does.
    const files = {
      [CONSTS]: SHAPES_CONSTS,
      [CTL]: shapesType('@RestController', 'record BooksController(int x)'),
    };
    const ingestion = ingestionRoutes(files);
    assert.ok(ingestion.includes('GET /'), `ingestion: ${ingestion.join(', ')}`);
    assert.equal(ingestion.includes('POST /'), ingestion.includes('GET /'));
    // The group side reads a top-level record as it reads a class, a mapping without a path too.
    assert.deepEqual(await groupProviders(files), [
      'DELETE /x',
      'GET /',
      'PATCH /items',
      'POST /',
      'PUT /',
    ]);
  });

  it('keeps a record whose mapping has no path member, as one without a mapping', async () => {
    // `produces` is not a prefix: the routes sit where they would with no
    // mapping at all, and `main` published them there.
    const bare = {
      [CONSTS]: SHAPES_CONSTS,
      [CTL]: shapesType('@RestController', 'record BooksController(int x)'),
    };
    const files = {
      [CONSTS]: SHAPES_CONSTS,
      [CTL]: shapesType(
        '@RestController\n@RequestMapping(produces = "application/json")',
        'record BooksController(int x)',
      ),
    };
    assert.ok(ingestionRoutes(bare).length > 0);
    assert.deepEqual(ingestionRoutes(files), ingestionRoutes(bare));
    assert.deepEqual(await groupProviders(files), await groupProviders(bare));
    assert.deepEqual(await groupProviders(files), [
      'DELETE /x',
      'GET /',
      'PATCH /items',
      'POST /',
      'PUT /',
    ]);
  });

  it('maps only the nested record that declares its own controller stereotype', async () => {
    const files = {
      [CONSTS]: SHAPES_CONSTS,
      [CTL]: `package com.example;
import com.example.ApiPaths;
@RestController
@RequestMapping(produces = {ApiPaths.JSON})
public class BooksController {
  @GetMapping("/outer")
  public void outer() {}
  public record Inner(int x) {
    @GetMapping("/plain")
    public void inner() {}
  }
  @RestController public record Handler(int x) {
    @GetMapping("/inner")
    public void inner() {}
  }
}`,
    };
    assert.deepEqual(await groupProviders(files), ['GET /inner', 'GET /outer']);
    assert.deepEqual(ingestionRoutes(files), ['GET /inner', 'GET /outer']);
  });

  it('emits nothing from an enum carrying a mapping', async () => {
    const files = {
      [CONSTS]: SHAPES_CONSTS,
      [CTL]: shapesType('@RequestMapping("/e")', 'enum BooksController', '\n  A;'),
    };
    assert.deepEqual(ingestionRoutes(files), []);
    // The group side emits nothing for a top-level enum today, whatever its
    // mapping: `findEnclosingClass` skips enums, so there is no owner.
    assert.deepEqual(await groupProviders(files), []);
  });

  for (const mapping of [
    '@RequestMapping((ApiPaths.V1))',
    '@RequestMapping({(ApiPaths.V1)})',
    '@RequestMapping({ApiPaths.V1 == null ? "/a" : "/b"})',
  ]) {
    it(`suppresses every route under ${mapping} on both sides`, async () => {
      const files = { [CONSTS]: SHAPES_CONSTS, [CTL]: shapesController(mapping) };
      assert.deepEqual(await groupProviders(files), []);
      assert.deepEqual(ingestionRoutes(files), []);
    });
  }

  it('emits no consumer under @FeignClient(path = (ApiPaths.V1))', async () => {
    const files = {
      [CONSTS]: SHAPES_CONSTS,
      [CLIENT]: feignClient('@FeignClient(name = "books", path = (ApiPaths.V1))'),
    };
    assert.deepEqual(await groupConsumers(files), []);
  });

  it('does not lend an outer controller prefix to a nested record', async () => {
    // The nearest type decides: the record's routes are not the controller's,
    // so they must not ship under `/api/v1`. The outer route is unaffected.
    const files = {
      [CONSTS]: SHAPES_CONSTS,
      [CTL]: `package com.example;
import com.example.ApiPaths;
@RestController
@RequestMapping("/api/v1")
public class BooksController {
  @GetMapping("/outer")
  public void outer() {}
  public record Inner(int x) {
    @GetMapping("/inner")
    public void inner() {}
    @PostMapping(ApiPaths.ROOT)
    public void innerEmpty() {}
    @PutMapping
    public void innerNoArg() {}
  }
}`,
    };
    assert.deepEqual(await groupProviders(files), ['GET /api/v1/outer']);
    assert.deepEqual(ingestionRoutes(files), ['GET /api/v1/outer']);
  });

  it('reads a comment-only array as no prefix on both sides', async () => {
    // A comment is not an element: `{ /* none */ }` is the empty array, which
    // Spring reads as no prefix, and `main` published these routes.
    const files = {
      [CONSTS]: SHAPES_CONSTS,
      [CTL]: shapesController('@RequestMapping({ /* none */ })'),
    };
    const expected = ['DELETE /x', 'GET /', 'PATCH /items', 'POST /', 'PUT /'];
    assert.deepEqual(await groupProviders(files), expected);
    assert.deepEqual(ingestionRoutes(files), expected);
  });

  it('emits no @RequestLine consumer under @FeignClient(path = (ApiPaths.V1))', async () => {
    // The parenthesized path is captured by no query, so only the type-mapping
    // gate sees that the prefix exists.
    const files = {
      [CONSTS]: SHAPES_CONSTS,
      [CLIENT]: `package com.example;
import com.example.ApiPaths;
@FeignClient(name = "books", path = (ApiPaths.V1))
public interface BooksClient {
  @RequestLine("GET /rl")
  String rl();
}`,
    };
    assert.deepEqual(await groupConsumers(files), []);
  });

  it('keeps every route when constant arrays sit only under non-route members', async () => {
    // No `path`: the mapping has no prefix member at all, so neither side may
    // read the constant `produces`/`consumes`/`headers`/`params` arrays as an
    // unknown prefix. `main` published these routes unprefixed, which is right.
    const files = {
      [CONSTS]: SHAPES_CONSTS,
      [CTL]: shapesController(
        '@RequestMapping(produces = {ApiPaths.JSON}, consumes = {ApiPaths.JSON}, headers = {ApiPaths.H}, params = {ApiPaths.P})',
      ),
    };
    const expected = ['DELETE /x', 'GET /', 'PATCH /items', 'POST /', 'PUT /'];
    assert.deepEqual(await groupProviders(files), expected);
    assert.deepEqual(ingestionRoutes(files), expected);
  });
});

describe('Spring handler mappings for empty constant paths', () => {
  const paths = `package r;
public class ApiPaths {
  public static final String EMPTY = "";
  public static final String BASE = "/external";
}`;
  const filesFor = (source: string) => ({
    'src/main/java/r/ApiPaths.java': paths,
    'src/main/java/r/Controllers.java': `package r;
import org.springframework.web.bind.annotation.*;
import java.lang.annotation.*;
import org.springframework.core.annotation.AliasFor;
import r.ApiPaths;
${source}`,
  });

  const annotated = `@RestController @SuppressWarnings("unused") @RequestMapping("/api")
class Annotated {
  static final String ROOT = "";
  static final String LOCAL = "/one";
  @GetMapping(ROOT) public void root() {}
  @GetMapping({LOCAL, ApiPaths.BASE}) public void get() {}
  @PostMapping(path = {ApiPaths.BASE + "/more", LOCAL}, produces = {"application/json"})
  public void post() {}
}`;

  it('retains the declared type prefix beside a non-routing annotation', () => {
    assert.ok(ingestionRoutes(filesFor(annotated)).includes('GET /api'));
  });

  it('keeps the root under an unrelated non-composed annotation named RequestMapping', async () => {
    const foreign = `class Other {
  @Target(ElementType.TYPE) @Retention(RetentionPolicy.RUNTIME)
  @interface RequestMapping { String value(); }
}
@RestController @SuppressWarnings("unused") @Other.RequestMapping("/foreign")
class Foreign {
  static final String EMPTY = "";
  @GetMapping(EMPTY) public void root() {}
}`;
    assert.deepEqual(ingestionRoutes(filesFor(foreign)), ['GET /']);
    assert.deepEqual(await groupProviders(filesFor(foreign)), ['GET /']);
    const composed = foreign.replace(
      '@interface RequestMapping',
      '@org.springframework.web.bind.annotation.RequestMapping("/actual") @interface RequestMapping',
    );
    assert.deepEqual(ingestionRoutes(filesFor(composed)), []);
    assert.deepEqual(await groupProviders(filesFor(composed)), []);
  });

  // `Other.RequestMapping` names the annotation type nested in `Other`, which javac binds it to,
  // and not Spring's: it supplies no class prefix to a method path that is written out.
  it('does not read an annotation qualified by another type as the class prefix', async () => {
    const files = filesFor(`class Other {
  @Target(ElementType.TYPE) @Retention(RetentionPolicy.RUNTIME)
  @interface RequestMapping { String value(); }
}
@RestController @Other.RequestMapping("/foreign")
class Foreign {
  @GetMapping("/literal") public void literal() {}
}`);
    assert.deepEqual(ingestionRoutes(files), ['GET /literal']);
    assert.deepEqual(await groupProviders(files), ['GET /literal']);
  });

  it('folds every positional and named mapping array element', () => {
    assert.deepEqual(
      ingestionRoutes(filesFor(annotated)).filter((route) => route !== 'GET /api'),
      ['GET /api/external', 'GET /api/one', 'POST /api/external/more', 'POST /api/one'],
    );
  });

  it('reports the same mapping array routes from the group scan', async () => {
    assert.deepEqual(
      await groupProviders(filesFor(annotated)),
      ingestionRoutes(filesFor(annotated)),
    );
  });

  it('reads a runtime marker prefix for literal and folded paths and prefers a direct mapping', async () => {
    const files = filesFor(`@Target(ElementType.TYPE) @Retention(RetentionPolicy.RUNTIME)
@RequestMapping("/org") @interface OrgPrefix {}
@RestController @OrgPrefix class Composed {
  @GetMapping(ApiPaths.EMPTY) public void composedRoot() {}
  @GetMapping("/item") public void item() {}
}
@RestController @OrgPrefix @RequestMapping("/own") class Direct {
  @GetMapping("/other") public void other() {}
}
@RequestMapping("/invisible") @interface OnlyInClass {}
@RestController @OnlyInClass class Ordinary {
  @GetMapping("/plain") public void plain() {}
}`);
    const expected = ['GET /org', 'GET /org/item', 'GET /own/other', 'GET /plain'];
    assert.deepEqual(ingestionRoutes(files), expected);
    assert.deepEqual(await groupProviders(files), expected);
  });

  for (const [label, source] of [
    [
      'aliased',
      `@Target(ElementType.TYPE) @Retention(RetentionPolicy.RUNTIME)
@RequestMapping @interface OrgPath {
  @AliasFor(annotation = RequestMapping.class, attribute = "path") String[] value() default {};
}
@RestController @OrgPath("/alias-org") class ComposedAlias {
  @PostMapping(ApiPaths.EMPTY) public void aliasRoot() {}
  @GetMapping("/item") public void item() {}
}`,
    ],
    [
      'interface',
      `@RequestMapping("/inherited") interface Contract {}
@RestController class Inherited implements Contract {
  @PutMapping(ApiPaths.EMPTY) public void inheritedRoot() {}
}`,
    ],
    [
      'superclass',
      `@RequestMapping("/super") class RootBase {}
@RestController class SuperCtl extends RootBase {
  @DeleteMapping(ApiPaths.EMPTY) public void superRoot() {}
}`,
    ],
    [
      'property',
      `@RestController @RequestMapping("\${api.prefix}") class PropertyCtl {
  @GetMapping(ApiPaths.EMPTY) public void configuredRoot() {}
}`,
    ],
  ]) {
    it(`declines a folded empty path under an unresolved ${label} mapping`, async () => {
      const files = filesFor(source);
      assert.deepEqual(await groupProviders(files), []);
      assert.deepEqual(ingestionRoutes(files), []);
    });
  }

  it('retains existing nonempty and omitted routes under an unverified type hierarchy', async () => {
    const files =
      filesFor(`@RestController @Deprecated class Unmapped implements java.io.Serializable {
  @GetMapping(ApiPaths.EMPTY) public void uncertainRoot() {}
  @PostMapping(ApiPaths.BASE) public void existingConstant() {}
  @PutMapping("/literal") public void existingLiteral() {}
  @DeleteMapping public void existingOmitted() {}
}`);
    const expected = ['DELETE /', 'POST /external', 'PUT /literal'];
    assert.deepEqual(await groupProviders(files), expected);
    assert.deepEqual(ingestionRoutes(files), expected);
  });

  it('preserves a URI template in a known type mapping', async () => {
    const files = filesFor(`@RestController @RequestMapping("/{id}") class Variable {
  @GetMapping(ApiPaths.EMPTY) public void variableRoot() {}
}`);
    assert.deepEqual(await groupProviders(files), ['GET /{id}']);
    assert.deepEqual(ingestionRoutes(files), ['GET /{id}']);
  });

  // The root arm publishes the method-relative routes; another literal arm publishes its own
  // prefixed copies, and a constant arm, which ingestion cannot fold, publishes none.
  for (const [other, expected] of [
    ['"/v2"', ['DELETE /', 'DELETE /v2', 'GET /health', 'GET /v2/health', 'POST /', 'POST /v2']],
    ['ApiPaths.BASE', ['DELETE /', 'GET /health', 'POST /']],
  ] as const) {
    for (const arms of [`"", ${other}`, `${other}, ""`]) {
      it(`retains the root arm of {${arms}} for literal, folded and omitted method paths`, () => {
        const files = filesFor(`@RestController @RequestMapping(path = {${arms}}) class RootArm {
  @GetMapping("/health") public void health() {}
  @PostMapping(ApiPaths.EMPTY) public void emptyRootArm() {}
  @DeleteMapping public void omitted() {}
}`);
        assert.deepEqual(ingestionRoutes(files), expected);
      });
    }
  }

  it('uses the nested controller as the owner of its own mapping', async () => {
    const files = filesFor(`@RequestMapping(ApiPaths.BASE) interface Holder {
  @RestController @RequestMapping("/inner") class Nested {
    @GetMapping("/books") public void nestedBooks() {}
  }
}`);
    assert.deepEqual(await groupProviders(files), ['GET /inner/books']);
    assert.deepEqual(ingestionRoutes(files), ['GET /inner/books']);
  });

  it('reads the path on a nested Feign interface independently of its enclosing type', async () => {
    const files = filesFor(`@RequestMapping(ApiPaths.BASE) class ClientOwner {
  @org.springframework.cloud.openfeign.FeignClient(name = "nested", path = "/client")
  interface Client {
    @GetMapping("/books") String books();
  }
}`);
    assert.deepEqual(await groupConsumers(files), ['GET /client/books']);
  });

  it('declines Spring MVC consumers for a locally declared FeignClient annotation', async () => {
    const files = filesFor(`@interface FeignClient { String name(); String path(); }
@RequestMapping(ApiPaths.BASE) class ClientOwner {
  @FeignClient(name = "local", path = "/client")
  interface Client { @GetMapping("/books") String books(); }
}`);
    assert.deepEqual(await groupConsumers(files), []);
  });

  it('declines Spring MVC consumers for a FeignClient annotation nested in another type', async () => {
    const files = filesFor(`class Other {
  @Target(ElementType.TYPE) @Retention(RetentionPolicy.RUNTIME)
  @interface FeignClient { String name(); String path(); }
}
@Other.FeignClient(name = "local", path = "/client")
interface Client { @GetMapping("/books") String books(); }`);
    assert.deepEqual(await groupConsumers(files), []);
    assert.deepEqual(await groupProviders(files), []);
  });

  it('keeps an anonymous object’s method out of the controller', async () => {
    const files = filesFor(`@RestController @RequestMapping("/outer") class AnonymousCtl {
  final Object worker = new Object() {
    @GetMapping(ApiPaths.EMPTY) public void anonymousOnly() {}
  };
  @GetMapping("/real") public void outerReal() {}
}`);
    assert.deepEqual(await groupProviders(files), ['GET /outer/real']);
    assert.deepEqual(ingestionRoutes(files), ['GET /outer/real']);
  });

  // The simple name of a type-level annotation is resolved where the annotated type is declared:
  // in the member types of the enclosing types and their supertypes, then in the top-level types of
  // the file, then in the imports (JLS 6.4.1, 6.3). The annotated type's own members are not in
  // scope for its own modifiers, and a private member is not inherited. javac 21 printed the
  // annotation type each row below binds to, with stand-ins for the Spring annotations in
  // `org.springframework.web.bind.annotation`: the type-level `@RequestMapping` was Spring's in the
  // rows that expect `GET /api` and the file's own annotation type in the rows that expect none; a method-level
  // `@RequestMapping` inside the controller that declares its own is the nested one. A
  // `@Validated` beside the mapping makes the type possibly composed, so an empty constant path is
  // folded only when the mapping is Spring's. Spring's documented rule for the rows: the folded
  // empty path of the handler is the type prefix, and no Spring jar was run here.
  const LOCAL_MAPPING = '@interface RequestMapping { String[] value() default {}; }';
  const COMPOSED_CONTROLLER = `@RestController @Validated @RequestMapping("/api") class Ctl {
  @GetMapping(ApiPaths.EMPTY) public void root() {}
}`;
  for (const [label, source, expected] of [
    [
      'nested in an unrelated type',
      `class Other { ${LOCAL_MAPPING} }\n${COMPOSED_CONTROLLER}`,
      ['GET /api'],
    ],
    [
      'nested in the annotated controller itself',
      `@RestController @Validated @RequestMapping("/api") class Ctl {
  ${LOCAL_MAPPING}
  @RequestMapping("/not-spring") public void local() {}
  @GetMapping(ApiPaths.EMPTY) public void root() {}
}`,
      ['GET /api'],
    ],
    [
      'a member of a superclass of the annotated controller',
      `class Base { ${LOCAL_MAPPING} }
@RestController @Validated @RequestMapping("/api") class Ctl extends Base {
  @GetMapping(ApiPaths.EMPTY) public void root() {}
}`,
      ['GET /api'],
    ],
    [
      'a private member of a superclass of the enclosing type',
      `class Base { private ${LOCAL_MAPPING} }
class Outer extends Base {
  @RestController @Validated @RequestMapping("/api") static class Ctl {
    @GetMapping(ApiPaths.EMPTY) public void root() {}
  }
}`,
      ['GET /api'],
    ],
    ['a top-level type of the file', `${LOCAL_MAPPING}\n${COMPOSED_CONTROLLER}`, []],
    [
      'a member of the enclosing type',
      `class Outer {
  ${LOCAL_MAPPING}
  @RestController @Validated @RequestMapping("/api") static class Ctl {
    @GetMapping(ApiPaths.EMPTY) public void root() {}
  }
}`,
      [],
    ],
    [
      'a member of a superclass of the enclosing type',
      `class Base { ${LOCAL_MAPPING} }
class Outer extends Base {
  @RestController @Validated @RequestMapping("/api") static class Ctl {
    @GetMapping(ApiPaths.EMPTY) public void root() {}
  }
}`,
      [],
    ],
    [
      'a member of an interface of the enclosing type',
      `interface Contract { ${LOCAL_MAPPING} }
class Outer implements Contract {
  @RestController @Validated @RequestMapping("/api") static class Ctl {
    @GetMapping(ApiPaths.EMPTY) public void root() {}
  }
}`,
      [],
    ],
    [
      'a member of a superinterface of the enclosing interface',
      `interface Contract { ${LOCAL_MAPPING} }
interface Outer extends Contract {
  @RestController @Validated @RequestMapping("/api") class Ctl {
    @GetMapping(ApiPaths.EMPTY) public void root() {}
  }
}`,
      [],
    ],
    [
      'a member of an interface of the enclosing record',
      `interface Contract { ${LOCAL_MAPPING} }
record Outer(int id) implements Contract {
  @RestController @Validated @RequestMapping("/api") static class Ctl {
    @GetMapping(ApiPaths.EMPTY) public void root() {}
  }
}`,
      [],
    ],
    [
      'a member of an interface of the enclosing enum',
      `interface Contract { ${LOCAL_MAPPING} }
enum Outer implements Contract {
  ONE;
  @RestController @Validated @RequestMapping("/api") static class Ctl {
    @GetMapping(ApiPaths.EMPTY) public void root() {}
  }
}`,
      [],
    ],
    [
      'a member of a type the enclosing type does not extend',
      `class Base { ${LOCAL_MAPPING} }
class Outer {
  @RestController @Validated @RequestMapping("/api") static class Ctl {
    @GetMapping(ApiPaths.EMPTY) public void root() {}
  }
}`,
      ['GET /api'],
    ],
  ] as const) {
    it(`reads the type-level RequestMapping by the scope rules when an annotation type of that name is ${label}`, async () => {
      const files = filesFor(source);
      assert.deepEqual(ingestionRoutes(files), expected);
      assert.deepEqual(await groupProviders(files), expected);
    });
  }

  // A mapping without a path serves the root of its type. A record is a class and can be a
  // controller; an enum is not a handler type the extractor can see, so it serves nothing; an
  // interface's mapping is published for the class that inherits it, from the type collector.
  for (const [label, declaration, routes] of [
    ['a class', 'class Owner { @GetMapping String root() { return ""; } }', ['GET /']],
    ['a record', 'record Owner(int id) { @GetMapping String root() { return ""; } }', ['GET /']],
    ['an enum', 'enum Owner { ONE; @GetMapping String root() { return ""; } }', []],
  ] as const) {
    it(`publishes ${routes.length ? 'a' : 'no'} mapping without a path on ${label}`, async () => {
      const files = filesFor(`@RestController ${declaration}`);
      assert.deepEqual(ingestionRoutes(files), routes);
    });
  }

  it('publishes a mapping without a path on an interface through its implementing class', () => {
    const source = `@RestController interface Contract { @GetMapping String root(); }
@RestController @RequestMapping("/base") class Impl implements Contract {
  public String root() { return ""; }
}`;
    const tree = parse(source);
    assert.deepEqual(extractSpringRoutes(tree, 'Contract.java'), []);
    const types = extractSpringTypes(tree, 'Contract.java');
    const contract = types.find((t) => t.name === 'Contract');
    assert.deepEqual(contract?.methods, [
      {
        name: 'root',
        startIndex: source.indexOf('@GetMapping'),
        routes: [{ method: 'GET', path: '' }],
      },
    ]);
    assert.deepEqual(
      resolveInheritedSpringRoutes(types).map((route) => route.path),
      ['/base'],
    );
  });

  it('reads duplicate prefix arrays a bounded number of times per declaration', (t) => {
    const length = 96;
    const source = `package r;
import org.springframework.web.bind.annotation.*;
@RestController @RequestMapping(path = {${Array(length).fill('"/p"').join(',')}})
class Repeated96 { @GetMapping("/ok") public void repeated() {} }`;
    const tree = parse(source);
    const array = tree.rootNode.descendantsOfType('element_value_array_initializer')[0];
    const proto: Parser.SyntaxNode = Reflect.get(Parser, 'SyntaxNode').prototype;
    const read = Object.getOwnPropertyDescriptor(proto, 'namedChildren')!.get!;
    let reads = 0;
    t.mock.getter(proto, 'namedChildren', function (this: Parser.SyntaxNode) {
      if (this.id === array.id) reads++;
      return read.call(this);
    });
    const routes = extractSpringRoutes(tree, 'Repeated96.java');
    assert.deepEqual(
      routes.map((r) => normalizeExtractedRoutePath(r.routePath, r.prefix ?? null)),
      ['/p/ok'],
    );
    assert.ok(reads <= 4, `read the same prefix array ${reads} times`);
  });
});

describe('a constant of a same-package class in another file (#4541)', () => {
  // The reproduction from #4541. Spring MVC 6.1.14 registers GET /x, DELETE /x
  // and DELETE /x/y; `Consts` is not imported because it shares B3's package.
  const web = 'org.springframework.web.bind.annotation';
  const CONSTS7 = 'src/main/java/probe7/Consts.java';
  const B3 = 'src/main/java/probe7/B3.java';
  const PROBE = {
    [CONSTS7]: `package probe7;
public class Consts {
    static final String X = "/x";
}`,
    [B3]: `package probe7;
import ${web}.*;
@RestController
public class B3 {
    @GetMapping(Consts.X)
    public String single() { return "b"; }

    @DeleteMapping(value = {Consts.X, Consts.X + "/y"})
    public String array() { return "b"; }
}`,
  };
  const SPRING = ['DELETE /x', 'DELETE /x/y', 'GET /x'];

  it('records the routes Spring registers, on both sides', async () => {
    assert.deepEqual(await groupProviders(PROBE), SPRING);
    assert.deepEqual(ingestionRoutes(PROBE), SPRING);
  });

  it('resolves each mapping in its own enclosing type', async () => {
    const files = {
      [CONSTS7]: PROBE[CONSTS7],
      [B3]: `package probe7;
import ${web}.*;
class Holder { static class Consts { static final String X = "/other"; } }
@RestController class B3 {
  static final String BASE = "/here";
  static class Helper { static final String BASE = "/elsewhere"; }
  @GetMapping(Consts.X + BASE) public void sibling() {}
}
@RestController class Local {
  static class Consts { static final String X = "/local"; }
  @GetMapping(Consts.X) public void local() {}
}
@RestController class Shadow {
  static class Consts {}
  @PostMapping(Consts.X) public void missing() {}
}`,
    };
    const expected = ['GET /local', 'GET /x/here'];
    assert.deepEqual(await groupProviders(files), expected);
    assert.deepEqual(ingestionRoutes(files), expected);
  });

  it('uses one package index for every mapping on a controller', async (t) => {
    const files: Record<string, string> = {
      [CONSTS7]: PROBE[CONSTS7],
      [B3]: `package probe7; import ${web}.*;
        @RestController class B3 {
          ${Array.from({ length: 12 }, (_, i) => `@GetMapping(probe7.Consts.X + "/${i}") public void m${i}() {}`).join('\n')}
        }`,
    };
    assert.ok(JAVA_HTTP_PLUGIN.prepareRepo);
    const ctx = (await JAVA_HTTP_PLUGIN.prepareRepo({
      repoPath: '/repo',
      files: Object.keys(files),
      parser: new Parser(),
      readFile: (rel) => files[rel],
      parseSource,
    })) as { constants: Map<string, ReturnType<typeof extractJavaModuleConstants>> };
    const types = ctx.constants.get(CONSTS7)?.javaTopLevelTypes;
    assert.ok(types);
    const visits = t.mock.method(types, Symbol.iterator);
    const routes = JAVA_HTTP_PLUGIN.scan(parse(files[B3]), ctx, B3);
    assert.equal(new Set(routes.map((r) => r.path)).size, 12);
    assert.ok(visits.mock.callCount() <= 1, `${visits.mock.callCount()} package scans`);
  });

  it('keeps named package declarations and qualified arguments through the worker and group prepass', async () => {
    const files = {
      [CONSTS7]: `package probe7;
class Consts {
  static @SuppressWarnings("unused") final String BASE /* note */ = "/api";
  static final String USERS = BASE + "/users";
  static class Api { static final String X = "/public"; }
  static class Internal {
    static final String BASE = "/admin";
    static class Api { static final String X = "/private"; }
  }
}`,
      [B3]: `package probe7; import ${web}.*;
@RestController class B3 {
  @GetMapping(name = ("web"), /* ) */ value = {Consts . USERS, Consts /* gap */ . Api.X})
  public void users() {}
}`,
      'app/Paths.java':
        'package spaced /* gap */ . api; class Paths { static final String X = "/ok"; }',
      'app/Fully.java': `package spaced.api;
@${web}.RestController class Fully {
  @${web}.GetMapping(Paths.X) public void ok() {}
}
@${web}.RestController class Hidden {
  static class Paths { static final int X = 1; }
  @${web}.PostMapping("/v" + Paths.X) public void ambiguous() {}
}`,
    };
    await assertWorkerAndGroup(files, ['GET /api/users', 'GET /ok', 'GET /public']);
  });

  it('counts competing top-level declarations even in files with no string constants', async () => {
    const files: Record<string, string> = {};
    for (const [i, other] of [
      'class Consts { static final int VERSION = 2; }',
      'class Holder {} class Consts {}',
      'import java.util.*; interface Consts {}',
      'import java.util.List; record Consts() {}',
      'class Consts { static @SuppressWarnings("unused") final String VERSION = "2"; }',
    ].entries()) {
      const pkg = `service${i}.web`;
      files[`a/${i}/Consts.java`] =
        `package ${pkg}; class Consts { static final String VERSION = "1"; }`;
      files[`b/${i}/Other.java`] = `package service${i} . web; ${other}`;
      files[`a/${i}/B3.java`] = `package ${pkg}; import ${web}.*;
        @RestController class B3 {
          @GetMapping("/v" + Consts.VERSION + "/orders${i}") public void orders() {}
        }`;
    }
    await assertWorkerAndGroup(files, []);
  });

  async function assertWorkerAndGroup(files: Record<string, string>, expected: string[]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'java-route-ownership-'));
    try {
      writeFixtureRepo(root, files);
      const { graph } = await runPipelineFromRepo(root, () => {}, { workerPoolSize: 1 });
      const routes = [...graph.iterNodes()]
        .filter((n) => n.label === 'Route')
        .map((n) => `${n.properties.method} ${n.properties.name}`)
        .sort(compareCodeUnits);
      assert.deepEqual(routes, expected);
      assert.deepEqual(await groupProviders(files), expected);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  it('keeps controller-local and imported constants beside the same-package one', async () => {
    const files = {
      [CONSTS]: CONSTS_SRC,
      'src/main/java/probe7/Consts.java': PROBE[CONSTS7],
      'src/main/java/probe7/Mixed.java': `package probe7;
import ${web}.*;
import com.example.ApiPaths;
@RestController
public class Mixed {
    static final String P = "/local";
    @GetMapping(P) public String local() { return ""; }
    @GetMapping(Mixed.P + "/own") public String own() { return ""; }
    @GetMapping(ApiPaths.ORDERS) public String imported() { return ""; }
    @GetMapping(Consts.X + "/same-package") public String samePackage() { return ""; }
}`,
    };
    const expected = ['GET /api/v1/orders', 'GET /local', 'GET /local/own', 'GET /x/same-package'];
    assert.deepEqual(await groupProviders(files), expected);
    assert.deepEqual(ingestionRoutes(files), expected);
  });

  // `RequestMappingHandlerMapping` of Spring MVC 6.1.14 registers each non-empty list. javac 21
  // rejects the sources of the empty ones, except the class that two modules declare.
  const PACKAGE_IMPORTS = {
    'src/main/java/api/paths/Paths.java': `package api.paths;
public final class Paths {
  public static final String ORDERS = "/orders";
  public static final class V2 { public static final String ORDERS = "/v2/orders"; }
}`,
    'src/main/java/api/more/Derived.java': `package api.more;
import api.paths.*;
public interface Derived { String ITEMS = Paths.ORDERS + "/items"; }`,
    'src/main/java/api/other/Paths.java': `package api.other;
public final class Paths { public static final String ORDERS = "/other"; }`,
    'src/main/java/api/own/Paths.java': `package api.own;
class Paths { static final String ORDERS = "/own"; }`,
    'src/main/java/api/hidden/Paths.java': `package api.hidden;
/* not public */ final class Paths { public static final String ORDERS = "/hidden"; }`,
    'a/src/main/java/twice/Shared.java': `package twice;
public class Shared { public static final String X = "/a"; }`,
    'b/src/main/java/twice/Shared.java': `package twice;
public class Shared { public static final String X = "/b"; }`,
    'src/main/java/alone/Shared.java': `package alone;
public class Shared { public static final String X = "/alone"; }`,
  };
  for (const [label, pkg, imports, body, expected] of [
    ['a class', 'web', 'import api.paths.*;', 'Paths.ORDERS', ['GET /orders']],
    ['a nested class', 'web', 'import api.paths.*;', 'Paths.V2.ORDERS', ['GET /v2/orders']],
    [
      'an interface whose constant is built the same way',
      'web',
      'import api.more.*;',
      'Derived.ITEMS',
      ['GET /orders/items'],
    ],
    [
      'one of two packages',
      'web',
      'import api.more.*; import api.paths.*;',
      'Paths.ORDERS',
      ['GET /orders'],
    ],
    [
      'a package that a single-type import overrides',
      'web',
      'import api.paths.*; import api.other.Paths;',
      'Paths.ORDERS',
      ['GET /other'],
    ],
    [
      'a package whose class the own package also declares',
      'api.own',
      'import api.paths.*;',
      'Paths.ORDERS',
      ['GET /own'],
    ],
    [
      'two packages that both declare the class',
      'web',
      'import api.paths.*; import api.other.*;',
      'Paths.ORDERS',
      [],
    ],
    [
      'a package beside another whose class is not public',
      'web',
      'import api.hidden.*; import api.paths.*;',
      'Paths.ORDERS',
      ['GET /orders'],
    ],
    ['a package whose class is not public', 'web', 'import api.hidden.*;', 'Paths.ORDERS', []],
    ['a package that two modules declare', 'web', 'import twice.*;', 'Shared.X', []],
    [
      'a package that two modules declare, beside another one',
      'web',
      'import alone.*; import twice.*;',
      'Shared.X',
      [],
    ],
    ['the parent package', 'web', 'import api.*;', 'Paths.ORDERS', []],
    ['the member types of the class only', 'web', 'import api.paths.Paths.*;', 'Paths.ORDERS', []],
  ] as const) {
    it(`reads a constant through a package import: ${label}`, async () => {
      await assertWorkerAndGroup(
        {
          ...PACKAGE_IMPORTS,
          [`src/main/java/${pkg.replaceAll('.', '/')}/Ctl.java`]: `package ${pkg};
import ${web}.*;
${imports}
@RestController
public class Ctl { @GetMapping(${body}) public String get() { return ""; } }`,
        },
        [...expected],
      );
    });
  }

  it('joins a Kafka producer and listener whose topic comes through a package import', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'java-package-import-topic-'));
    try {
      writeFixtureRepo(root, {
        'src/main/java/api/paths/Topics.java': `package api.paths;
public final class Topics { public static final String CREATED = "orders.created"; }`,
        'src/main/java/web/Listener.java': `package web;
import api.paths.Topics;
import org.springframework.kafka.annotation.KafkaListener;
class Listener { @KafkaListener(topics = Topics.CREATED) void on(String order) {} }`,
        'src/main/java/web/Producer.java': `package web;
import api.paths.*;
import org.springframework.kafka.core.KafkaTemplate;
class Producer {
  KafkaTemplate<String, String> kafkaTemplate;
  void send(String order) { kafkaTemplate.send(Topics.CREATED, order); }
}`,
      });
      const { graph } = await runPipelineFromRepo(root, () => {}, { workerPoolSize: 1 });
      const topics = [...graph.iterNodes()].filter((n) => n.label === 'Destination');
      assert.deepEqual(
        topics.map((n) => n.properties.name),
        ['orders.created'],
      );
      const linked = [...graph.iterRelationships()].filter((e) => e.targetId === topics[0].id);
      assert.deepEqual(linked.map((e) => e.type).sort(compareCodeUnits), [
        'CONSUMES_FROM',
        'PUBLISHES_TO',
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps a nested class ahead of the one a package import supplies', async () => {
    await assertWorkerAndGroup(
      {
        ...PACKAGE_IMPORTS,
        'src/main/java/web/Ctl.java': `package web;
import ${web}.*;
import api.paths.*;
@RestController
public class Ctl {
  static class Paths { static final String ORDERS = "/nested"; }
  @GetMapping(Paths.ORDERS) public String get() { return ""; }
}`,
      },
      ['GET /nested'],
    );
  });

  // javac 21 gives each expected value. It rejects the sources where two types are inherited.
  const MEMBER = 'static class Paths { public static final String ORDERS = "/inherited"; }';
  const LIB_BASE = (access: string, kind = 'class') => ({
    'src/main/java/lib/Base.java': `package lib; public ${kind} Base { ${access} ${MEMBER} }`,
  });
  const WEB = (source: string) => ({ 'src/main/java/web/Base.java': `package web; ${source}` });
  for (const [label, files, header, expected, imports] of [
    ['a superclass', WEB(`class Base { ${MEMBER} }`), 'class Ctl extends Base', '/inherited'],
    [
      'a superclass, ahead of a single-type import',
      WEB(`class Base { ${MEMBER} }`),
      'class Ctl extends Base',
      '/inherited',
      'import api.paths.Paths;',
    ],
    [
      'a superclass of another package',
      LIB_BASE('protected'),
      'class Ctl extends lib.Base',
      '/inherited',
    ],
    [
      'a generic superclass behind a package import',
      { 'src/main/java/lib/Base.java': `package lib; public class Base<T> { public ${MEMBER} }` },
      'class Ctl extends Base<String>',
      '/inherited',
      'import api.paths.*; import lib.*;',
    ],
    [
      'an interface',
      LIB_BASE('', 'interface'),
      'class Ctl implements Runnable, Base',
      '/inherited',
      'import api.paths.*; import lib.Base;',
    ],
    [
      'an interface that two interfaces extend',
      WEB(`interface Base { ${MEMBER} } interface A extends Base {} interface B extends Base {}`),
      'class Ctl implements A, B',
      '/inherited',
    ],
    [
      'a member class imported by name',
      {
        'src/main/java/lib/Holder.java': `package lib;
public class Holder { public static class Base { public ${MEMBER} } }`,
      },
      'class Ctl extends Base',
      '/inherited',
      'import api.paths.*; import lib.Holder.Base;',
    ],
    [
      'a member class imported by a static import',
      {
        'src/main/java/lib/Holder.java': `package lib;
public class Holder { public static class Base { public ${MEMBER} } }`,
      },
      'class Ctl extends Base',
      '/inherited',
      'import api.paths.*; import static lib.Holder.Base;',
    ],
    [
      'an inner class of a generic class',
      WEB(`class Holder<T> { class Base { ${MEMBER} } }`),
      'class Outer extends Holder<String> { @RestController class Ctl extends Holder<String>.Base',
      '/inherited',
    ],
    [
      'the superclass of an enclosing class',
      WEB(`class Base { ${MEMBER} }`),
      'class Outer extends Base { @RestController static class Ctl',
      '/inherited',
    ],
    [
      'a superclass that the enclosing class inherits, ahead of a type of that class',
      WEB(`class Base { static class Up { ${MEMBER} } }`),
      `class Outer extends Base { static class Paths { static final String ORDERS = "/outer"; }
@RestController static class Ctl extends Up`,
      '/inherited',
    ],
    [
      'two interfaces that hand down different ones',
      WEB(`interface Base { ${MEMBER} } interface Other { ${MEMBER} }`),
      'class Ctl implements Base, Other',
      null,
    ],
    [
      'two interfaces at the same path in two packages',
      { ...LIB_BASE('', 'interface'), ...WEB(`interface Base { ${MEMBER} }`) },
      'class Ctl implements Base, lib.Base',
      null,
    ],
    [
      'an enclosing class with two interfaces that hand down different ones',
      WEB(`interface Base { ${MEMBER} } interface Other { ${MEMBER} }`),
      'class Outer implements Base, Other { @RestController static class Ctl',
      null,
    ],
    [
      'a superclass that is not indexed, while a class has a member of that name',
      WEB(`class Base { ${MEMBER} }`),
      'class Ctl extends java.util.Observable',
      null,
    ],
    [
      'a superclass that is not indexed, with no such member anywhere',
      {},
      'class Ctl extends java.util.Observable',
      '/orders',
    ],
    [
      'a superclass that is not indexed, with a type of that name in the package',
      {
        ...WEB(`class Base { ${MEMBER} }`),
        'src/main/java/web/Paths.java':
          'package web; class Paths { static final String ORDERS = "/own"; }',
      },
      'class Ctl extends java.util.Observable',
      '/own',
    ],
    [
      'a superclass without such a member, while another class has one',
      WEB(`class Base {} class Other { ${MEMBER} }`),
      'class Ctl extends /* the */ Base',
      '/orders',
    ],
    [
      'no superclass, while a class has a member of that name',
      WEB(`class Base { ${MEMBER} }`),
      'class Ctl',
      '/orders',
    ],
    [
      'a private member',
      WEB(`class Base { private ${MEMBER} }`),
      'class Ctl extends Base',
      '/orders',
    ],
    [
      'a package-private member of another package',
      LIB_BASE(''),
      'class Ctl extends lib.Base',
      '/orders',
    ],
    [
      'a private member that hides an inherited one',
      WEB(`class Base { ${MEMBER} }
class Mid extends Base { private static class Paths { static final String ORDERS = "/mid"; } }`),
      'class Ctl extends Mid',
      '/orders',
    ],
  ] as [string, Record<string, string>, string, string | null, string?][]) {
    it(`looks up an inherited member type before the imports: ${label}`, async () => {
      const nested = header.includes('{') ? '}' : '';
      await assertWorkerAndGroup(
        {
          ...PACKAGE_IMPORTS,
          ...files,
          'src/main/java/web/Ctl.java': `package web;
import ${web}.*;
${imports ?? 'import api.paths.*;'}
${nested ? '' : '@RestController'}
${header} { @GetMapping(Paths.ORDERS) public String get() { return ""; } public void run() {} }
${nested}`,
        },
        expected === null ? [] : [`GET ${expected}`],
      );
    });
  }

  it('looks up an inherited member type in the unnamed package', async () => {
    await assertWorkerAndGroup(
      {
        'src/main/java/Ctl.java': `import ${web}.*;
@RestController
public class Ctl extends Base {
  @GetMapping(Paths.Admin.ORDERS) public String get() { return ""; }
}
class Base { static class Paths { static class Admin { static final String ORDERS = "/admin"; } } }`,
      },
      ['GET /admin'],
    );
  });

  it('folds a constant where the inherited type declares it', async () => {
    await assertWorkerAndGroup(
      {
        ...PACKAGE_IMPORTS,
        'src/main/java/lib/Base.java': `package lib;
public class Base {
  static final String ROOT = "/root";
  public static class Paths { public static final String ORDERS = ROOT + "/orders"; }
}`,
        'src/main/java/lib/Derived.java': `package lib;
import api.paths.*;
public class Derived extends Base { public static final String ITEMS = Paths.ORDERS + "/items"; }`,
        'src/main/java/web/Ctl.java': `package web;
import ${web}.*;
import lib.Derived;
@RestController
public class Ctl { @GetMapping(Derived.ITEMS) public String get() { return ""; } }`,
      },
      ['GET /root/orders/items'],
    );
  });

  it('takes a superclass from its own package before a package import, without constants', async () => {
    await assertWorkerAndGroup(
      {
        ...PACKAGE_IMPORTS,
        'src/main/java/lib/Root.java': `package lib; public class Root { public ${MEMBER} }`,
        // Read for its constants, although it has none that can be folded.
        'src/main/java/lib/Base.java': `package lib;
public abstract class Base extends Root {
  private static final Object LOCK = null;
  protected String name() { String name = "base"; return name; }
}`,
        ...WEB('abstract class Base {}'),
        'src/main/java/web/Ctl.java': `package web;
import ${web}.*;
import api.paths.*;
import lib.*;
@RestController
public class Ctl extends Base { @GetMapping(Paths.ORDERS) public String get() { return ""; } }`,
      },
      ['GET /orders'],
    );
  });

  // The group prepass parses the files that declare constants or compete with them. A class in
  // between is not one of them. With a package import, the contract is then left out.
  it('follows a class without constants in the graph, and leaves the contract out', async () => {
    const files = {
      ...PACKAGE_IMPORTS,
      ...WEB(`class Base { ${MEMBER} }`),
      'src/main/java/web/Mid.java': 'package web; class Mid extends Base {}',
      'src/main/java/web/Ctl.java': `package web;
import ${web}.*;
import api.paths.*;
@RestController
public class Ctl extends Mid { @GetMapping(Paths.ORDERS) public String get() { return ""; } }`,
    };
    assert.deepEqual(ingestionRoutes(files), ['GET /inherited']);
    assert.deepEqual(await groupProviders(files), []);
  });

  it('ends on classes that extend each other', () => {
    const files = {
      ...PACKAGE_IMPORTS,
      ...WEB(`class Base extends Ctl {} class Other { ${MEMBER} }`),
      'src/main/java/web/Ctl.java': `package web;
import ${web}.*;
import api.paths.*;
@RestController
public class Ctl extends Base { @GetMapping(Paths.ORDERS) public String get() { return ""; } }`,
    };
    assert.deepEqual(ingestionRoutes(files), []);
  });

  it('never borrows a same-named class from an unrelated package', async () => {
    const files = {
      'src/main/java/probe8/Consts.java': `package probe8;
public class Consts { static final String X = "/wrong"; }`,
      'lib/src/other/probe7/Consts.java': `package other.probe7;
public class Consts { static final String X = "/wrong-too"; }`,
      [B3]: PROBE[B3],
    };
    assert.deepEqual(await groupProviders(files), []);
    assert.deepEqual(ingestionRoutes(files), []);
  });

  it('records no route for a reference it cannot prove constant', async () => {
    const files = {
      [CONSTS7]: `package probe7;
public class Consts {
    static final String DYNAMIC = System.getProperty("x");
    static String MUTABLE = "/m";
}`,
      [B3]: `package probe7;
import ${web}.*;
@RestController
public class B3 {
    @GetMapping(Consts.DYNAMIC) public String dynamic() { return ""; }
    @GetMapping(Consts.MUTABLE) public String mutable() { return ""; }
    @GetMapping(Consts.MISSING) public String missing() { return ""; }
}`,
    };
    assert.deepEqual(await groupProviders(files), []);
    assert.deepEqual(ingestionRoutes(files), []);
  });

  it('records no route when another module declares the type with only a non-constant member', async () => {
    // svc-b's `probe7.Consts` defines no foldable constant, but it is still a
    // second declaration of the type; the reference cannot be pinned to svc-a's.
    for (const imports of ['', 'import java.util.Objects;\n']) {
      const files = {
        'svc-a/src/main/java/probe7/Consts.java': PROBE[CONSTS7],
        'svc-b/src/main/java/probe7/Consts.java': `package probe7;
${imports}public class Consts {
    static final String X = System.getProperty("x");
}`,
        'svc-a/src/main/java/probe7/B3.java': PROBE[B3],
      };
      assert.deepEqual(await groupProviders(files), [], imports);
      assert.deepEqual(ingestionRoutes(files), [], imports);
    }
  });

  it('still records nothing under a class prefix written through a same-package constant', async () => {
    // Spring registers GET /api/x. Neither side folds a class-level prefix
    // constant yet (a separate part of #4541), so both decline rather than
    // publish the unprefixed GET /x.
    const files = {
      'src/main/java/probe7/Paths.java': `package probe7;
public class Paths { public static final String API = "/api"; }`,
      [CONSTS7]: PROBE[CONSTS7],
      'src/main/java/probe7/Prefixed.java': `package probe7;
import ${web}.*;
@RestController
@RequestMapping(Paths.API)
public class Prefixed {
    @GetMapping("/x") public String literal() { return ""; }
    @GetMapping(Consts.X) public String constant() { return ""; }
}`,
    };
    assert.deepEqual(await groupProviders(files), []);
    assert.deepEqual(ingestionRoutes(files), []);
  });

  it('publishes the Route nodes through the analysis pipeline', async () => {
    // `ingestionRoutes` folds over every file. The pipeline also applies the
    // worker's harvest gate, which a controller with only on-demand imports
    // has to pass for its package to be known.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'java-same-package-routes-'));
    try {
      writeFixtureRepo(root, {
        ...PROBE,
        'src/main/java/probe8/Consts.java': `package probe8;
public class Consts { static final String X = "/wrong"; }`,
      });
      const result = await runPipelineFromRepo(root, () => {}, { workerPoolSize: 1 });
      const routes = [...result.graph.iterNodes()]
        .filter((n) => n.label === 'Route')
        .map((n) => `${n.properties.method} ${n.properties.name}`)
        .sort(compareCodeUnits);
      assert.deepEqual(routes, SPRING);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('admits a controller whose string argument holds a closing parenthesis', async () => {
    // The harvest gate must not stop reading the annotation at the `)` inside
    // `produces = ")"`, or the controller's package is never recorded.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'java-same-package-paren-'));
    try {
      writeFixtureRepo(root, {
        [CONSTS7]: PROBE[CONSTS7],
        [B3]: `package probe7;
import ${web}.*;
@RestController
public class B3 {
    @GetMapping(produces = ")", value = Consts.X)
    public String single() { return "b"; }

    @GetMapping(produces = "\\")", value = Consts.X + "/escaped")
    public String escaped() { return "b"; }
}`,
      });
      const result = await runPipelineFromRepo(root, () => {}, { workerPoolSize: 1 });
      const routes = [...result.graph.iterNodes()]
        .filter((n) => n.label === 'Route')
        .map((n) => `${n.properties.method} ${n.properties.name}`)
        .sort(compareCodeUnits);
      assert.deepEqual(routes, ['GET /x', 'GET /x/escaped']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
