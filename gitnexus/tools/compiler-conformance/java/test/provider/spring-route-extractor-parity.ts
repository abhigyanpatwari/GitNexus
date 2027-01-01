/**
 * Parity test: the two Spring route extractors must agree.
 *
 * The ingestion-layer extractor (`languages/java/spring-routes.ts`, producing
 * graph `Route` nodes) and the group-layer extractor
 * (`group/extractors/http-patterns/java.ts`, producing cross-repo HTTP
 * contracts) share their low-level primitives via `route-extractors/
 * spring-shared.ts`. They keep separate output shapes and the group layer
 * carries extra consumer/inheritance handling the ingestion side doesn't
 * need — but for plain Spring `@RestController` providers they MUST surface
 * the same set of (HTTP method, full URL) pairs.
 *
 * This test parses one shared fixture through both extractors and asserts
 * the provider method/path combinations match, so the two implementations
 * can't drift apart on the semantics they share.
 */
import { compareCodeUnits } from '../../../compare.mjs';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpRouteExtractor } from '../../../../../dist/core/group/extractors/http-route-extractor.js';
import Parser from 'tree-sitter';
import Java from 'tree-sitter-java';
import { extractSpringRoutes } from '../../../../../dist/core/ingestion/languages/java/spring-routes.js';
import { JAVA_HTTP_PLUGIN } from '../../../../../dist/core/group/extractors/http-patterns/java.js';
import { normalizeExtractedRoutePath } from '../../../../../dist/core/ingestion/route-extractors/route-path.js';

function parse(code: string): Parser.Tree {
  const parser = new Parser();
  parser.setLanguage(Java);
  return parser.parse(code);
}

/** Shared fixture: a Spring controller exercising every supported verb,
 *  positional + named args, and a class-level @RequestMapping prefix. */
const SPRING_FIXTURE = `
package com.example.controller;

import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/users")
public class UserController {
    @GetMapping("/list")
    public String list() { return "[]"; }

    @PostMapping("/create")
    public String create() { return "{}"; }

    @PutMapping(value = "/update")
    public void update() {}

    @DeleteMapping(path = "/delete")
    public void delete() {}

    @PatchMapping("/patch")
    public void patch() {}
}
`;

/** Normalize an ingestion route (separate routePath + prefix) to a full URL. */
function ingestionPairs(tree: Parser.Tree): Set<string> {
  return new Set(
    extractSpringRoutes(tree, 'UserController.java').map(
      (r) => `${r.httpMethod} ${normalizeExtractedRoutePath(r.routePath, r.prefix ?? null)}`,
    ),
  );
}

/** Normalize a group provider detection (path already prefix-joined) to a full URL. */
function groupPairs(tree: Parser.Tree): Set<string> {
  return new Set(
    JAVA_HTTP_PLUGIN.scan(tree)
      .filter((d) => d.role === 'provider')
      .map((d) => `${d.method} ${normalizeExtractedRoutePath(d.path, null)}`),
  );
}

describe('Spring route extractor parity (ingestion vs group)', () => {
  it('uses the nearest local superclass mapping unless the controller has its own (#4541)', () => {
    const tree = parse(`
package sample;
import org.springframework.web.bind.annotation.*;
@RequestMapping("/outer") abstract class Outer {}
@RequestMapping("/base") abstract class Base<T> extends Outer {}
abstract class Mid extends Base<String> {}
@RestController class Child extends Mid {
    @GetMapping("/lit") public String lit() { return "ok"; }
}
@RestController @RequestMapping("/own") class Own extends Base<Integer> {
    @PostMapping("/x") public void create() {}
}
@RestController @RequestMapping class Root extends Base<Integer> {
    @GetMapping("/root") public void root() {}
}
@RestController class Other extends elsewhere.Base {
    @GetMapping("/other") public void other() {}
}`);
    const expected = new Set(['GET /base/lit', 'POST /own/x', 'GET /root', 'GET /other']);
    assert.deepEqual(ingestionPairs(tree), expected);
    assert.deepEqual(groupPairs(tree), expected);
  });

  it('keeps the superclass mapping across unrelated implements clauses', () => {
    const tree = parse(`
import org.springframework.web.bind.annotation.*;
@RequestMapping("/base") class Base {}
@RestController class Child extends Base implements java.io.Serializable {
    @GetMapping("/direct") public void direct() {}
}
class Mid extends Base implements java.io.Serializable {}
@RestController class Leaf extends Mid {
    @GetMapping("/indirect") public void indirect() {}
}`);
    const expected = new Set(['GET /base/direct', 'GET /base/indirect']);
    assert.deepEqual(ingestionPairs(tree), expected);
    assert.deepEqual(groupPairs(tree), expected);
  });

  it('uses the enclosing type declaration that hides an inherited member type', () => {
    const tree = parse(`
import org.springframework.web.bind.annotation.*;
class Grand { @RequestMapping("/grand") static class Base {} }
class Outer extends Grand {
    @RequestMapping("/outer") static class Base {}
    @RestController static class Child extends Base {
        @GetMapping("/item") public void item() {}
    }
}`);
    const expected = new Set(['GET /outer/item']);
    assert.deepEqual(ingestionPairs(tree), expected);
    assert.deepEqual(groupPairs(tree), expected);
  });

  it('distinguishes one inherited member type reached twice from two distinct declarations', () => {
    const tree = parse(`
import org.springframework.web.bind.annotation.*;
interface Root { @RequestMapping("/base") class Base {} }
interface Left extends Root {}
interface Right extends Root {}
class Diamond implements Left, Right {
    @RestController static class Child extends Base {
        @GetMapping("/item") public void item() {}
    }
}
interface Other { @RequestMapping("/other") class Base {} }
class Ambiguous implements Left, Other {
    @RestController static class Unknown extends Base {
        @GetMapping("/ambiguous") public void item() {}
    }
}`);
    const expected = new Set(['GET /base/item', 'GET /ambiguous']);
    assert.deepEqual(ingestionPairs(tree), expected);
    assert.deepEqual(groupPairs(tree), expected);
  });

  it('does not let a static field obscure a package-qualified superclass', () => {
    const tree = parse(`
package p;
import static p.Holder.p;
import org.springframework.web.bind.annotation.*;
class Holder { static int p; }
@RequestMapping(path = "/pkg", method = RequestMethod.POST) class Base {}
@RestController class Child extends p.Base {
    @RequestMapping("/item") public void item() {}
}`);
    const expected = new Set(['POST /pkg/item']);
    assert.deepEqual(ingestionPairs(tree), expected);
    assert.deepEqual(groupPairs(tree), expected);
  });

  it('allows qualified private superclasses only within the declaring nest', () => {
    const tree = parse(`
package p;
import org.springframework.web.bind.annotation.*;
class Outer {
    @RequestMapping("/base") private static class Base {}
    @RestController static class Child extends Outer.Base {
        @GetMapping("/item") public void item() {}
    }
    @RestController static class Qualified extends p.Outer.Base {
        @GetMapping("/qualified") public void item() {}
    }
}
@RestController class Outside extends Outer.Base {
    @GetMapping("/outside") public void item() {}
}`);
    const expected = new Set(['GET /base/item', 'GET /base/qualified', 'GET /outside']);
    assert.deepEqual(ingestionPairs(tree), expected);
    assert.deepEqual(groupPairs(tree), expected);
  });

  it('does not use the package when a static import may supply the qualifier', () => {
    const tree = parse(`
package p;
import static q.Holder.p;
import org.springframework.web.bind.annotation.*;
@RequestMapping("/unrelated") class Base {}
@RestController class Child extends p.Base {
    @GetMapping("/item") public void item() {}
}`);
    const expected = new Set(['GET /item']);
    assert.deepEqual(ingestionPairs(tree), expected);
    assert.deepEqual(groupPairs(tree), expected);
  });

  it('recovers a Unicode-escaped superclass without selecting an implemented type', () => {
    const tree = parse(String.raw`
import org.springframework.web.bind.annotation.*;
@RequestMapping("/base") class Base {}
@RestController class Child extends B\u0061se implements java.io.Serializable {
    @GetMapping("/item") public void item() {}
}`);
    const expected = new Set(['GET /base/item']);
    assert.deepEqual(ingestionPairs(tree), expected);
    assert.deepEqual(groupPairs(tree), expected);
  });

  it('resolves a type qualifier before the package for both prefix and verb', () => {
    const tree = parse(`
package a;
import org.springframework.web.bind.annotation.*;
@RequestMapping(path = "/pkg", method = RequestMethod.DELETE) class Base {}
class a {
    @RequestMapping(path = "/nested", method = RequestMethod.POST) static class Base {}
}
@RestController class Child extends a.Base {
    @RequestMapping("/item") public void item() {}
}`);
    const expected = new Set(['POST /nested/item']);
    assert.deepEqual(ingestionPairs(tree), expected);
    assert.deepEqual(groupPairs(tree), expected);
  });

  it('inherits the request method constraint along with the superclass prefix', () => {
    const tree = parse(`
import org.springframework.web.bind.annotation.*;
@RequestMapping(path = "/v1", method = RequestMethod.POST) abstract class Api {}
@RestController class Child extends Api {
    @RequestMapping("/items") public void create() {}
}`);
    const expected = new Set(['POST /v1/items']);
    assert.deepEqual(ingestionPairs(tree), expected);
    assert.deepEqual(groupPairs(tree), expected);
  });

  it('both extractors surface the same provider method/path combinations', () => {
    const tree = parse(SPRING_FIXTURE);

    const ingestion = ingestionPairs(tree);
    const group = groupPairs(tree);

    // Both must agree on the full set — no route only one side sees.
    assert.deepEqual([...ingestion].sort(compareCodeUnits), [...group].sort(compareCodeUnits));

    // Sanity: the expected combinations are actually present (guards against
    // both extractors silently agreeing on an empty set).
    assert.deepEqual(
      ingestion,
      new Set([
        'GET /api/users/list',
        'POST /api/users/create',
        'PUT /api/users/update',
        'DELETE /api/users/delete',
        'PATCH /api/users/patch',
      ]),
    );
  });

  it('uses the class prefix itself for an empty or omitted provider path', () => {
    const tree = parse(`
@RestController
@RequestMapping("/api/users")
class UserController {
    @GetMapping("") public String list() { return "[]"; }
    @PostMapping public void create() {}
    @DeleteMapping("/item") public void delete() {}
}

@RestController
class RootController {
    @GetMapping public String root() { return "OK"; }
}
`);
    const expected = ['DELETE /api/users/item', 'GET /', 'GET /api/users', 'POST /api/users'];
    assert.deepEqual([...ingestionPairs(tree)].sort(compareCodeUnits), expected);
    // Compare the group path verbatim: normalizing it here strips the extra
    // trailing slash and would hide the very mismatch this test is guarding.
    assert.deepEqual(
      JAVA_HTTP_PLUGIN.scan(tree)
        .filter((d) => d.role === 'provider')
        .map((d) => `${d.method} ${d.path}`)
        .sort(compareCodeUnits),
      expected,
    );
  });

  it('preserves the declared prefix in raw endpoints and interior slashes in contract IDs', async (t) => {
    const source = `package r;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping(path = {"twins", "/twins/", "/in//ternal"})
public class PrefixPaths {
    @GetMapping("") public void literal() {}
    @PostMapping public void omitted() {}
}`;
    const paths = JAVA_HTTP_PLUGIN.scan(parse(source))
      .filter((d) => d.role === 'provider')
      .map((d) => `${d.method} ${d.path}`)
      .sort(compareCodeUnits);
    assert.deepEqual(paths, [
      'GET /in//ternal',
      'GET /twins',
      'GET /twins/',
      'POST /in//ternal',
      'POST /twins',
      'POST /twins/',
    ]);

    const dir = await mkdtemp(join(tmpdir(), 'spring-prefix-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'PrefixPaths.java'), source);
    const contracts = await new HttpRouteExtractor().extract(null, dir, {
      id: 'prefixes',
      path: dir,
      repoPath: dir,
      storagePath: dir,
    });
    assert.deepEqual(contracts.map((c) => c.contractId).sort(compareCodeUnits), [
      'http::GET::/in//ternal',
      'http::GET::/twins',
      'http::POST::/in//ternal',
      'http::POST::/twins',
    ]);
  });

  it('agree when there is no class-level prefix', () => {
    const tree = parse(`
@RestController
public class HealthController {
    @GetMapping("/health")
    public String health() { return "OK"; }

    @PostMapping("/ping")
    public String ping() { return "OK"; }
}
`);

    assert.deepEqual(
      [...ingestionPairs(tree)].sort(compareCodeUnits),
      [...groupPairs(tree)].sort(compareCodeUnits),
    );
  });
});
