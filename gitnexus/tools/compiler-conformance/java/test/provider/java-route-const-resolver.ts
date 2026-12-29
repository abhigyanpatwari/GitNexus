/**
 * Java route-path constant resolution (#2391 Java binding).
 *
 * Fixtures sampled from REAL Winning Health WiNEX-Outpatient source shapes
 * (lesson from the vendor-alias PR #2883 review: hand-written textbook
 * fixtures missed the dominant real-world spelling — 1198 constant-ref
 * routes vs 2 literals in the real repo).
 *
 * Value shapes covered, spelled with the Spring annotations this branch
 * actually recognises (`@PostMapping` & co., bare or fully qualified):
 *  - `@PostMapping(ApiPathConstants.DIAGNOSIS_SAVE_V1)` — qualified ref, the
 *    dominant real-world spelling (1063 occurrences in the source corpus)
 *  - `@PostMapping(value = ApiPathConstants.X)` / `(path = X)` — named
 *    argument, 414+ occurrences
 *  - `@PostMapping(API_CIS_GET_TREATMENT_ORDER_V1)` — static-imported bare
 *    name, 79 files
 *  - `public static final String API = OTHER + "suffix"` — composed constant
 *  - interface constants (implicitly static final)
 *  - escaped characters survive folding identically to the literal path
 *  - same-package simple-name collision floors to skip across Maven modules
 *  - FQN-qualified annotation value (4 occurrences)
 *  - unresolvable references floor to skip (never a phantom path)
 *  - an empty-valued constant folds to `''` (success), distinct from the
 *    `null` skip floor
 *
 * NOT covered, deliberately: the vendor alias `@WinPostMapping`. The corpus is
 * dominated by it, but Spring alias recognition is an EXACT-NAME map
 * (`spring-shared.ts`) on this base — there is no `*Mapping`-suffix rule, #2883
 * is still open — so `@PostMapping(...)` extracts zero routes here no matter
 * how the constant folds. A fixture written in that spelling would be dead
 * (one was, and CodeQL flagged it). Constant folding and alias recognition are
 * independent: when #2883 lands, every shape below works unchanged for aliases.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Parser from 'tree-sitter';
import Java from 'tree-sitter-java';
import {
  expandJavaWildcardStaticImports,
  extractJavaModuleConstants,
  foldJavaOperands,
  isJavaConstantFile,
  parseJavaConstOperands,
  prepareJavaRouteConstants,
  resolveJavaConstant,
  resolveJavaImport,
  type RepoConstants,
} from '../../../../../dist/core/ingestion/route-extractors/java-const-resolver.js';
import { javaProvider } from '../../../../../dist/core/ingestion/languages/java.js';
import { unquoteSpringLiteral } from '../../../../../dist/core/ingestion/route-extractors/spring-shared.js';
import { createKnowledgeGraph } from '../../../../../dist/core/graph/graph.js';
import type { KnowledgeGraph } from '../../../../../dist/core/graph/types.js';
import {
  setJavaSpringMessageProducerFacts,
  setJavaSpringNonHttpHandlerFacts,
} from '../../../../../dist/core/ingestion/languages/java/capture-side-channel.js';
import {
  springDestinationsPhase,
  type SpringDestinationsOutput,
} from '../../../../../dist/core/ingestion/pipeline-phases/spring-destinations.js';
import type {
  PhaseResult,
  PipelineContext,
} from '../../../../../dist/core/ingestion/pipeline-phases/types.js';

const parser = new Parser();
parser.setLanguage(Java);

function parse(src: string): Parser.Tree {
  return parser.parse(src);
}

/** Build a RepoConstants map from virtual files: { 'a/b/C.java': source }. */
function repoOf(files: Record<string, string>): RepoConstants {
  const map = new Map();
  for (const [key, src] of Object.entries(files)) {
    map.set(key, extractJavaModuleConstants(parse(src)));
  }
  return map;
}

// ─── Real WiNEX shapes ────────────────────────────────────────────────────

const CONSTANTS_FILE = `package com.winning.opt.diagnosis.api.constants;

import static com.winning.opt.common.constants.api.ApiPath.API_CIS_V1;

public class ApiPathConstants {

    private ApiPathConstants() {
    }

    public static final String DIAGNOSIS_SAVE_V1 = "/api/v1/app_record_cis_outpatient_diagnosis/encounter_diagnosis/add";

    public static final String DIAGNOSIS_SAVE_V2 = "/api/v2/app_record_cis_outpatient_diagnosis/encounter_diagnosis/add";

    public static final String API_CIS_SAVE_SUMMARY = API_CIS_V1 + "summary/save";
}`;

const COMMON_API_FILE = `package com.winning.opt.common.constants.api;

public class ApiPath {

    public static final String API_CIS_V1 = "/api/v1/cis/";
}`;

const CONTROLLER_FILE = `package com.winning.opt.diagnosis.controller;

import com.winning.opt.diagnosis.api.constants.ApiPathConstants;

public class DiagnosisController {

    @PostMapping(ApiPathConstants.DIAGNOSIS_SAVE_V1)
    public String save() { return "{}"; }

    @PostMapping(value = ApiPathConstants.DIAGNOSIS_SAVE_V2)
    public String saveV2() { return "{}"; }

    @PostMapping(path = ApiPathConstants.API_CIS_SAVE_SUMMARY)
    public String saveSummary() { return "{}"; }
}`;

const STATIC_IMPORT_CONTROLLER = `package com.winning.opt.cis.controller;

import static com.winning.opt.diagnosis.api.constants.ApiPathConstants.DIAGNOSIS_SAVE_V1;

public class CisController {

    @PostMapping(DIAGNOSIS_SAVE_V1)
    public String save() { return "{}"; }
}`;

const INTERFACE_CONSTANTS_FILE = `package com.winning.opt.labtest.api.constants;

public interface LabApiPath {
    String LAB_QUERY_V1 = "/api/v1/labtest/query";
}`;

describe('extractJavaModuleConstants', () => {
  it('collects static final String literals with class-qualified aliases', () => {
    const mc = extractJavaModuleConstants(parse(CONSTANTS_FILE));
    assert.equal(
      mc.literals.get('DIAGNOSIS_SAVE_V1'),
      '/api/v1/app_record_cis_outpatient_diagnosis/encounter_diagnosis/add',
    );
    assert.equal(
      mc.literals.get('ApiPathConstants.DIAGNOSIS_SAVE_V1'),
      '/api/v1/app_record_cis_outpatient_diagnosis/encounter_diagnosis/add',
    );
  });

  it('records composed constants as operand expressions', () => {
    const mc = extractJavaModuleConstants(parse(CONSTANTS_FILE));
    const expr = mc.exprs.get('API_CIS_SAVE_SUMMARY');
    assert.deepEqual(expr, [
      { kind: 'ref', name: 'API_CIS_V1' },
      { kind: 'literal', value: 'summary/save' },
    ]);
  });

  it('records class and static imports', () => {
    const mc = extractJavaModuleConstants(parse(CONTROLLER_FILE));
    assert.deepEqual(mc.imports.get('ApiPathConstants'), {
      module: 'com.winning.opt.diagnosis.api.constants.ApiPathConstants',
      originalName: 'ApiPathConstants',
    });
    const mcStatic = extractJavaModuleConstants(parse(STATIC_IMPORT_CONTROLLER));
    assert.deepEqual(mcStatic.imports.get('DIAGNOSIS_SAVE_V1'), {
      module: 'com.winning.opt.diagnosis.api.constants.ApiPathConstants',
      originalName: 'ApiPathConstants.DIAGNOSIS_SAVE_V1',
    });
  });

  it('collects interface constants (implicitly static final)', () => {
    const mc = extractJavaModuleConstants(parse(INTERFACE_CONSTANTS_FILE));
    assert.equal(mc.literals.get('LAB_QUERY_V1'), '/api/v1/labtest/query');
  });

  it('ignores non-static or non-String fields', () => {
    const src = `package p;
public class C {
    public static final int COUNT = 5;
    public String instance = "x";
    static final String PRIVATE_OK = "/ok";
}`;
    const mc = extractJavaModuleConstants(parse(src));
    assert.equal(mc.literals.has('COUNT'), false);
    assert.equal(mc.literals.has('instance'), false);
    assert.equal(mc.literals.get('PRIVATE_OK'), '/ok');
  });
});

describe('resolveJavaImport', () => {
  const keys = new Set([
    'winning-opt-diagnosis/src/main/java/com/winning/opt/diagnosis/api/constants/ApiPathConstants.java',
    'winning-opt-common/src/main/java/com/winning/opt/common/constants/api/ApiPath.java',
  ]);

  it('resolves a package import to the unique path-suffix file', () => {
    const hit = resolveJavaImport(
      'winning-opt-diagnosis/src/main/java/com/winning/opt/diagnosis/controller/DiagnosisController.java',
      'com.winning.opt.diagnosis.api.constants.ApiPathConstants',
      keys,
    );
    assert.equal(
      hit,
      'winning-opt-diagnosis/src/main/java/com/winning/opt/diagnosis/api/constants/ApiPathConstants.java',
    );
  });

  it('resolves a static import (class.member → class file)', () => {
    const hit = resolveJavaImport(
      'winning-opt-cis/src/main/java/com/winning/opt/cis/controller/CisController.java',
      'com.winning.opt.diagnosis.api.constants.ApiPathConstants',
      keys,
    );
    assert.equal(
      hit,
      'winning-opt-diagnosis/src/main/java/com/winning/opt/diagnosis/api/constants/ApiPathConstants.java',
    );
  });

  it('returns null when the class does not exist in the repo map', () => {
    const hit = resolveJavaImport('a/A.java', 'com.example.notthere.NoConst', keys);
    assert.equal(hit, null);
  });
});

describe('resolveJavaConstant end-to-end (real repo shapes)', () => {
  const repo = repoOf({
    'winning-opt-diagnosis/src/main/java/com/winning/opt/diagnosis/api/constants/ApiPathConstants.java':
      CONSTANTS_FILE,
    'winning-opt-common/src/main/java/com/winning/opt/common/constants/api/ApiPath.java':
      COMMON_API_FILE,
  });
  const controllerKey =
    'winning-opt-diagnosis/src/main/java/com/winning/opt/diagnosis/controller/DiagnosisController.java';

  it('resolves qualified refs via the class import chain', () => {
    // The controller imports ApiPathConstants; the ref name is qualified.
    // Hand-rolled two-step: import resolves the class, qualified alias carries the field.
    const mc = extractJavaModuleConstants(parse(CONTROLLER_FILE));
    const targetFile = resolveJavaImport(
      controllerKey,
      mc.imports.get('ApiPathConstants')!.module,
      new Set(repo.keys()),
    );
    assert.ok(targetFile);
    const value = resolveJavaConstant(targetFile!, 'ApiPathConstants.DIAGNOSIS_SAVE_V1', repo);
    assert.equal(value, '/api/v1/app_record_cis_outpatient_diagnosis/encounter_diagnosis/add');
  });

  it('folds composed constants across files (static import + concat)', () => {
    const mc = extractJavaModuleConstants(parse(CONSTANTS_FILE));
    const targetFile = resolveJavaImport(
      'winning-opt-diagnosis/src/main/java/com/winning/opt/diagnosis/api/constants/ApiPathConstants.java',
      mc.imports.get('API_CIS_V1')!.module,
      new Set(repo.keys()),
    );
    assert.equal(
      targetFile,
      'winning-opt-common/src/main/java/com/winning/opt/common/constants/api/ApiPath.java',
    );
    const value = resolveJavaConstant(
      'winning-opt-diagnosis/src/main/java/com/winning/opt/diagnosis/api/constants/ApiPathConstants.java',
      'API_CIS_SAVE_SUMMARY',
      repo,
    );
    assert.equal(value, '/api/v1/cis/summary/save');
  });

  it('floors to null on unresolvable names (skip, never guess)', () => {
    assert.equal(resolveJavaConstant(controllerKey, 'NOT_A_THING', repo), null);
  });
});

describe('parseJavaConstOperands', () => {
  it('parses a bare identifier ref', () => {
    const tree = parse(`package p; public class C { static final String X = Y; }`);
    const valueNode =
      tree.rootNode.descendantsOfType('variable_declarator').at(-1)?.childForFieldName('value') ??
      null;
    assert.deepEqual(parseJavaConstOperands(valueNode), [{ kind: 'ref', name: 'Y' }]);
  });

  it('parses left-associative + chains', () => {
    const tree = parse(`package p; public class C { static final String X = A + "/b" + C; }`);
    const valueNode =
      tree.rootNode.descendantsOfType('variable_declarator').at(-1)?.childForFieldName('value') ??
      null;
    assert.deepEqual(parseJavaConstOperands(valueNode), [
      { kind: 'ref', name: 'A' },
      { kind: 'literal', value: '/b' },
      { kind: 'ref', name: 'C' },
    ]);
  });

  it('returns null for calls and non-string shapes', () => {
    const tree = parse(
      `package p; public class C { static final String X = String.format("%s", a); }`,
    );
    const valueNode =
      tree.rootNode.descendantsOfType('variable_declarator').at(-1)?.childForFieldName('value') ??
      null;
    assert.equal(parseJavaConstOperands(valueNode), null);
  });
});

// ── Ingestion extractor level: constant-referencing annotation values ──
// (regression for the review finding where the route loop's `!valueNode`
// guard dropped every @value_expr match before the operand branch ran)
describe('extractSpringRoutes constant value', () => {
  it('emits routePathExpr + operands for @Mapping(CONSTS.X)', async () => {
    const { extractSpringRoutes } =
      await import('../../../../../dist/core/ingestion/languages/java/spring-routes.js');
    const tree = parser.parse(`
package com.winning.opt.demo;
public class DemoController {
  @org.springframework.web.bind.annotation.PostMapping(ApiPathConstants.DIAGNOSIS_SAVE_V1)
  public String save() { return "ok"; }
}`);
    const routes = extractSpringRoutes(tree, 'DemoController.java', 0);
    assert.equal(routes.length, 1);
    assert.equal(routes[0].httpMethod, 'POST');
    assert.equal(routes[0].routePathExpr, 'ApiPathConstants.DIAGNOSIS_SAVE_V1');
    assert.ok(routes[0].routePathOperands && routes[0].routePathOperands.length > 0);
    assert.equal(routes[0].routePath, '');
  });

  it('keeps literal routes unchanged', async () => {
    const { extractSpringRoutes } =
      await import('../../../../../dist/core/ingestion/languages/java/spring-routes.js');
    const tree = parser.parse(`
package com.winning.opt.demo;
public class DemoController {
  @org.springframework.web.bind.annotation.PostMapping("/literal/path")
  public String save() { return "ok"; }
}`);
    const routes = extractSpringRoutes(tree, 'DemoController.java', 0);
    assert.equal(routes.length, 1);
    assert.equal(routes[0].routePath, '/literal/path');
    assert.equal(routes[0].routePathExpr, undefined);
  });
});

describe('qualified-ref recursion cycle guard (maintainer point 5)', () => {
  it('self-import: qualified self-reference terminates with null, not a stack overflow', () => {
    const repo = repoOf({
      'src/main/java/com/example/SelfConsts.java': `package com.example;
import com.example.SelfConsts;
public class SelfConsts {
  public static final String X = SelfConsts.X + "/x";
}`,
    });
    // In-file expr records the qualified ref `SelfConsts.X`; resolving it
    // re-enters the same file via the (self) import head — must hit the depth
    // cap, not the V8 stack.
    assert.equal(
      resolveJavaConstant('src/main/java/com/example/SelfConsts.java', 'SelfConsts.X', repo),
      null,
    );
  });

  it('mutual imports: A.X -> B.Y -> A.X terminates with null', () => {
    const repo = repoOf({
      'src/main/java/com/example/AConsts.java': `package com.example;
import com.example.BConsts;
public class AConsts {
  public static final String X = BConsts.Y;
}`,
      'src/main/java/com/example/BConsts.java': `package com.example;
import com.example.AConsts;
public class BConsts {
  public static final String Y = AConsts.X;
}`,
    });
    assert.equal(
      resolveJavaConstant('src/main/java/com/example/AConsts.java', 'AConsts.X', repo),
      null,
    );
  });
});

// ─── Review round 2 regressions (#2980) ───────────────────────────────────

describe('F4: class nested in an interface is NOT implicitly final', () => {
  const SRC = `package p;
public interface Api {
  String BASE = "/api";
  class Holder {
    String mutable = "/mutable";
    static final String OK = "/ok";
  }
  interface Inner {
    String IMPLICIT = "/implicit";
    class Deep {
      String alsoMutable = "/also";
    }
  }
}`;

  it('harvests the interface own fields and explicit static final nested fields', () => {
    const mc = extractJavaModuleConstants(parse(SRC));
    assert.equal(mc.literals.get('BASE'), '/api');
    assert.equal(mc.literals.get('OK'), '/ok');
    assert.equal(mc.literals.get('Holder.OK'), '/ok');
  });

  it('does NOT harvest mutable fields of a class nested in an interface', () => {
    const mc = extractJavaModuleConstants(parse(SRC));
    assert.equal(mc.literals.has('mutable'), false);
    assert.equal(mc.literals.has('alsoMutable'), false);
    assert.equal(mc.literals.has('Holder.mutable'), false);
    assert.equal(mc.exprs.has('mutable'), false);
  });

  it('still harvests a class directly nested in an interface (own implicit semantics recomputed at each boundary)', () => {
    const mc = extractJavaModuleConstants(parse(SRC));
    assert.equal(mc.literals.get('IMPLICIT'), '/implicit');
    assert.equal(mc.literals.get('Inner.IMPLICIT'), '/implicit');
  });
});

describe('F5: same-name shadowing across nested types drops the stale entry', () => {
  const SRC = `package p;
public class Outer {
  public static final String PATH = "/v1";
  static class Inner {
    // shadows Outer.PATH with a non-foldable initializer
    public static final String PATH = compute();
    static String compute() { return "/v2"; }
  }
}`;

  it('a non-foldable shadow must drop the outer literal, not keep it (skip floor)', () => {
    const mc = extractJavaModuleConstants(parse(SRC));
    assert.equal(mc.literals.has('PATH'), false);
    assert.equal(mc.exprs.has('PATH'), false);
  });

  it('qualified aliases survive per class (Outer.PATH resolvable, Inner.PATH not)', () => {
    const mc = extractJavaModuleConstants(parse(SRC));
    assert.equal(mc.literals.get('Outer.PATH'), '/v1');
    assert.equal(mc.literals.has('Inner.PATH'), false);
  });

  it('a foldable shadow REPLACES the outer value (last binding wins in source order)', () => {
    const src = `package p;
public class Outer {
  public static final String PATH = "/v1";
  static class Inner {
    public static final String PATH = "/v2";
  }
}`;
    const mc = extractJavaModuleConstants(parse(src));
    assert.equal(mc.literals.get('PATH'), '/v2');
    assert.equal(mc.literals.get('Outer.PATH'), '/v1');
    assert.equal(mc.literals.get('Inner.PATH'), '/v2');
  });
});

describe('F3: multi-segment FQN annotation values and constant initializers', () => {
  const constValueOf = (src: string): Parser.SyntaxNode => {
    const cls = parse(src).rootNode.descendantsOfType('class_declaration')[0]!;
    const body = cls.childForFieldName('body')!;
    const field = body.children.find((c) => c.type === 'field_declaration')!;
    const decl = field.children.find((c) => c.type === 'variable_declarator')!;
    return decl.childForFieldName('value')!;
  };

  it('parses com.example.ApiPaths.USERS as ONE ref (nested field_access chain flattened)', () => {
    const ops = parseJavaConstOperands(
      constValueOf(`package p;
public class W {
  public static final String X = com.example.ApiPaths.USERS;
}`),
    );
    assert.deepEqual(ops, [{ kind: 'ref', name: 'com.example.ApiPaths.USERS' }]);
  });

  it('still rejects call/object-side chains: f().X, this.X, arr[0].X', () => {
    assert.equal(
      parseJavaConstOperands(
        constValueOf(`package p;
public class W { public static final String A = f().X; static Object f(){return null;} }`),
      ),
      null,
    );
    assert.equal(
      parseJavaConstOperands(
        constValueOf(`package p;
public class W { public static final String B = this.Y; String Y = "y"; }`),
      ),
      null,
    );
    assert.equal(
      parseJavaConstOperands(
        constValueOf(`package p;
public class W { public static final String C = arr[0].Z; }`),
      ),
      null,
    );
  });

  it('resolves an FQN-qualified annotation constant end-to-end (query → operands → fold)', () => {
    const repo = repoOf({
      'src/main/java/com/example/ApiPaths.java': `package com.example;
public class ApiPaths {
  public static final String USERS = "/api/v1/users";
}`,
      'src/main/java/com/example/Ctl.java': `package com.example;
import org.springframework.web.bind.annotation.PostMapping;
public class Ctl {
  @PostMapping(com.example.ApiPaths.USERS)
  public void list() {}
}`,
    });
    // The whole FQN arrives as one ref operand (verified against the real
    // tree-sitter-java parse shape); the resolver must follow it via the
    // longest-prefix import fallback.
    assert.equal(
      resolveJavaConstant('src/main/java/com/example/Ctl.java', 'com.example.ApiPaths.USERS', repo),
      '/api/v1/users',
    );
  });
});

describe('escaped characters survive folding (review P1)', () => {
  // tree-sitter-java splits a string_literal AROUND its escape_sequence
  // children, so a string_fragment-only join silently deleted every escape:
  // the standard Spring path-variable constraint `{id:\\d+}` folded to
  // `{id:d+}` and a pure-escape literal folded to ''. Worse, the LITERAL path
  // keeps escapes verbatim, so one Java route had two spellings.
  const cases = [
    [String.raw`"/user/{id:\d+}"`, String.raw`/user/{id:\d+}`],
    [String.raw`"/a\tb"`, String.raw`/a\tb`],
    [String.raw`"/a\u002Fb"`, String.raw`/a\u002Fb`],
    [String.raw`"\t"`, String.raw`\t`],
    ['""', ''],
    ['"/plain"', '/plain'],
  ] as const;

  for (const example of cases) {
    it(`keeps ${example[0]} intact through the constant path`, () => {
      const [literal, expected] = example;

      const mc = extractJavaModuleConstants(
        parse(`public class C { public static final String X = ${literal}; }`),
      );
      assert.equal(mc.literals.get('X'), expected);
    });
  }

  for (const example of cases) {
    it(`agrees with the literal path for ${example[0]}`, () => {
      const [literal, expected] = example;

      // The constant path and `unquoteSpringLiteral` (what a literal-valued
      // @GetMapping goes through) must produce the SAME string, or the graph
      // carries two irreconcilable spellings of one route.
      assert.equal(unquoteSpringLiteral(literal), expected);
    });
  }
});

describe('a non-foldable rebind drops the static import too (review P1)', () => {
  it('returns null rather than the shadowed imported value', () => {
    const repo = repoOf({
      'src/main/java/com/x/Base.java': `package com.x;
public class Base { public static final String PATH = "/WRONG-imported"; }`,
      'src/main/java/com/y/C.java': `package com.y;
import static com.x.Base.PATH;
public class C { public static final String PATH = compute(); }`,
    });
    // A local `static final` shadows a static import of the same simple name
    // inside that class (JLS 6.4.1), so the only correct answer is
    // "unresolvable". Leaving the import alive made the fold fall through to
    // it and return the imported literal — a wrong path where the skip floor
    // is owed (#2393's Python defect, reproduced for Java).
    assert.equal(repo.get('src/main/java/com/y/C.java')!.imports.has('PATH'), false);
    assert.equal(
      foldJavaOperands('src/main/java/com/y/C.java', [{ kind: 'ref', name: 'PATH' }], repo),
      null,
    );
  });

  it('the drop is file-scoped: a sibling class floors to skip, never to a wrong value', () => {
    // These maps are file-level by design (nested types flatten into one
    // namespace), so dropping the import costs a sibling class that
    // legitimately uses it. javac would answer `/imported/b` here; we answer
    // null. Pinned deliberately — the alternative direction is a wrong path.
    const repo = repoOf({
      'src/main/java/com/x/Base.java': `package com.x;
public class Base { public static final String PATH = "/imported"; }`,
      'src/main/java/com/y/Two.java': `package com.y;
import static com.x.Base.PATH;
class A { public static final String PATH = compute(); }
class B { public static final String USE = PATH + "/b"; }`,
    });
    assert.equal(
      foldJavaOperands('src/main/java/com/y/Two.java', [{ kind: 'ref', name: 'B.USE' }], repo),
      null,
    );
  });

  it('a FOLDABLE rebind still wins over the import', () => {
    const repo = repoOf({
      'src/main/java/com/x/Base.java': `package com.x;
public class Base { public static final String PATH = "/imported"; }`,
      'src/main/java/com/y/C.java': `package com.y;
import static com.x.Base.PATH;
public class C { public static final String PATH = "/local"; }`,
    });
    assert.equal(
      foldJavaOperands('src/main/java/com/y/C.java', [{ kind: 'ref', name: 'PATH' }], repo),
      '/local',
    );
  });
});

describe('isJavaConstantFile — one gate, both subsystems (review P1)', () => {
  // The ingestion provider and the group extractor's prepareRepo pre-pass used
  // to spell this gate differently. A constant INTERFACE passed the group's and
  // failed ingestion's, so the group published a provider contract while the
  // graph got no Route node — an R4 parity break in the losing direction.
  const shapes = [
    [
      'constant interface (implicitly static final, no import)',
      `package com.x;
public interface ApiPathConstants { String SAVE = "/api/v1/save"; }`,
    ],
    [
      'lowercase interface name',
      `package com.x;
public interface apiPaths { String SAVE = "/api/v1/save"; }`,
    ],
    [
      'reversed modifier order',
      `package com.x;
public class P { public final static String SAVE = "/api/v1/save"; }`,
    ],
    [
      'conventional order',
      `package com.x;
public class P { public static final String SAVE = "/api/v1/save"; }`,
    ],
    [
      'modifiers interleaved',
      `package com.x;
public class P { static public final String SAVE = "/api/v1/save"; }`,
    ],
    [
      'fully-qualified java.lang.String',
      `package com.x;
public class P { public static final java.lang.String SAVE = "/api/v1/save"; }`,
    ],
    [
      'fully-qualified type in an interface',
      `package com.x;
public interface P { java.lang.String SAVE = "/api/v1/save"; }`,
    ],
    [
      'annotation arguments between modifiers',
      `class P { public static @SuppressWarnings({"unused", "unchecked"}) final String SAVE = "/api/v1/save"; }`,
    ],
    [
      'comments between field tokens',
      `class P { static final String /* name */ SAVE /* value */ = "/api/v1/save"; }`,
    ],
    [
      'an assignment after a blank final declarator',
      `class P { static final String FIRST, SAVE = "/api/v1/save"; static { FIRST = ""; } }`,
    ],
  ] as const;

  for (const example of shapes) {
    it(`admits ${example[0]} on BOTH sides`, () => {
      const [_name, src] = example;

      assert.equal(isJavaConstantFile(src), true);
      // The provider hook is what the parse worker actually calls — drive it,
      // not just the regex, so the gate itself is covered and not only the
      // extractor behind it.
      assert.equal(javaProvider.moduleConstantHeuristic?.(src), true);
      assert.equal(extractJavaModuleConstants(parse(src)).literals.get('SAVE'), '/api/v1/save');
    });
  }

  it('keeps U+FEFF inside Java identifiers when scanning for String fields', () => {
    assert.equal(isJavaConstantFile('interface P { String PA\uFEFFTH = "/x"; }'), true);
    assert.equal(isJavaConstantFile('interface P { int String\uFEFFVALUE = 1; }'), false);
  });

  for (const example of [
    [
      'no constant-bearing syntax',
      `package com.x;
public class P { void run() { System.out.println("/not-a-constant"); } }`,
    ],
    [
      'a local String inside a static method',
      `package com.x;
public class P { static void run() { String s = "/local"; } }`,
    ],
    [
      'prose that merely mentions an interface',
      `/** interface EXTENDS (#1951). */
public class A { void f() {} }`,
    ],
  ] as const) {
    it(`still skips ${example[0]}`, () => {
      const [_name, src] = example;

      assert.equal(isJavaConstantFile(src), false);
      assert.equal(extractJavaModuleConstants(parse(src)).literals.size, 0);
    });
  }
});

describe('resolveJavaImport honours the documented skip floor (review P2)', () => {
  it('returns null when the same package+class exists in two modules', () => {
    // A nearest-shared-directory tie-break used to pick one. javac resolves
    // duplicate FQNs by classpath order, so proximity can hand back a
    // src/test fixture copy — a silently wrong literal in a resolver whose
    // contract is skip-or-correct.
    const keys = new Set([
      'svc-order/src/main/java/com/x/ApiPaths.java',
      'svc-user/src/main/java/com/x/ApiPaths.java',
    ]);
    assert.equal(
      resolveJavaImport(
        'svc-order/src/main/java/com/x/web/OrderController.java',
        'com.x.ApiPaths',
        keys,
      ),
      null,
    );
  });

  it('still resolves a unique full-suffix match', () => {
    const keys = new Set([
      'svc-order/src/main/java/com/x/ApiPaths.java',
      'svc-user/src/main/java/com/y/ApiPaths.java',
    ]);
    assert.equal(
      resolveJavaImport(
        'svc-order/src/main/java/com/x/web/OrderController.java',
        'com.x.ApiPaths',
        keys,
      ),
      'svc-order/src/main/java/com/x/ApiPaths.java',
    );
  });
});

describe('enum and record constants are collected', () => {
  for (const example of [
    ['enum', 'public enum E { A, B; public static final String P = "/e"; }', 'E'],
    ['record', 'public record R(int x) { public static final String P = "/r"; }', 'R'],
  ] as const) {
    it(`harvests a static final String declared in a ${example[0]}`, () => {
      const [_kind, src, owner] = example;

      const mc = extractJavaModuleConstants(parse(src));
      assert.equal(mc.literals.get('P'), src.includes('enum') ? '/e' : '/r');
      assert.equal(mc.literals.get(`${owner}.P`), src.includes('enum') ? '/e' : '/r');
    });
  }

  it('does not harvest a non-static field of a record', () => {
    const mc = extractJavaModuleConstants(parse('public record R(int x) { String p = "/r"; }'));
    assert.equal(mc.literals.has('p'), false);
  });
});

describe('constants composed across files through a qualified ref', () => {
  it('folds `X = BConsts.Y + "/tail"` across the import', () => {
    // Operands found INSIDE an initializer used to go straight to the agnostic
    // fold, which only knows bare names — so a qualified operand missed and
    // floored the whole chain to null, even acyclically.
    const repo = repoOf({
      'src/com/example/AConsts.java': `package com.example;
import com.example.BConsts;
public class AConsts { public static final String X = BConsts.Y + "/tail"; }`,
      'src/com/example/BConsts.java': `package com.example;
public class BConsts { public static final String Y = "/y"; }`,
    });
    assert.equal(resolveJavaConstant('src/com/example/AConsts.java', 'X', repo), '/y/tail');
    assert.equal(
      foldJavaOperands('src/com/example/AConsts.java', [{ kind: 'ref', name: 'AConsts.X' }], repo),
      '/y/tail',
    );
  });

  it('a missing link in the chain still floors to null', () => {
    const repo = repoOf({
      'src/com/example/AConsts.java': `package com.example;
import com.example.BConsts;
public class AConsts { public static final String X = BConsts.MISSING + "/tail"; }`,
      'src/com/example/BConsts.java': `package com.example;
public class BConsts { public static final String Y = "/y"; }`,
    });
    assert.equal(resolveJavaConstant('src/com/example/AConsts.java', 'X', repo), null);
  });
});

describe('the fold is bounded in time as well as depth', () => {
  it(
    'folds a 30-level shared-descendant DAG instead of exploring 2^30 paths',
    { timeout: 5_000 },
    () => {
      // `X_k = X_{k+1} + X_{k+1}` re-folds each child once per reference without a
      // memo — O(2^depth). MAX_FOLD_LENGTH cannot save it here because every
      // intermediate value is the EMPTY string, so nothing ever accumulates.
      // Un-memoized this took 2.7 s at 26 levels and 11 s at 28, on the main
      // thread, for one route. The assertion is the explicit timeout below: a
      // regression does not fail this test slowly, it fails it.
      const lines = ['public static final String X30 = "";'];
      for (let i = 29; i >= 0; i--) {
        lines.push(`public static final String X${i} = X${i + 1} + X${i + 1};`);
      }
      const repo = repoOf({ 'C.java': `public class C {\n${lines.join('\n')}\n}` });
      assert.equal(resolveJavaConstant('C.java', 'X0', repo), '');
    },
  );

  it('still caps a chain that genuinely produces a huge string', { timeout: 5_000 }, () => {
    const lines = ['public static final String X30 = "a";'];
    for (let i = 29; i >= 0; i--) {
      lines.push(`public static final String X${i} = X${i + 1} + X${i + 1};`);
    }
    const repo = repoOf({ 'C.java': `public class C {\n${lines.join('\n')}\n}` });
    assert.equal(resolveJavaConstant('C.java', 'X0', repo), null);
  });
});

describe('text blocks keep the skip floor', () => {
  it('does not fold a text-block constant into a path with newlines and indentation', () => {
    // `unquoteSpringLiteral` has a `"""` arm that slices 3/-3, which would hand
    // back the raw block — leading newline and incidental indentation included,
    // both of which Java strips — and nothing downstream normalizes it. The old
    // fragment-join returned '' here, i.e. a skip; keep the skip.
    const src = [
      'public class C {',
      '  public static final String X = """',
      '      /api/v1/tb',
      '      """;',
      '}',
    ].join('\n');
    assert.equal(extractJavaModuleConstants(parse(src)).literals.has('X'), false);
  });
});

describe('wildcard static imports (`import static a.b.C.*`)', () => {
  const WILDCARD_CONTROLLER = `package com.y;
import static com.x.ApiPaths.*;
public class C {
    @PostMapping(SAVE)
    public void save() {}
}`;

  it('records the class FQN and does not bind the class simple name as a field', () => {
    const mc = extractJavaModuleConstants(parse(WILDCARD_CONTROLLER));
    assert.deepEqual(mc.wildcardImports, ['com.x.ApiPaths']);
    assert.equal(mc.imports.has('ApiPaths'), false);
    assert.equal(mc.imports.has('SAVE'), false);
  });

  it('materializes bare names and does not overwrite an explicit static import', () => {
    const constants = extractJavaModuleConstants(
      parse(`package com.x;
public class ApiPaths {
  public static final String SAVE = "/api/v1/save";
  public static final String OTHER = "/api/v1/other";
}`),
    );
    const controller = extractJavaModuleConstants(
      parse(`package com.y;
import static com.x.ApiPaths.SAVE;
import static com.x.ApiPaths.*;
public class C {}`),
    );
    assert.deepEqual(controller.wildcardImports, ['com.x.ApiPaths']);
    assert.deepEqual(controller.imports.get('SAVE'), {
      module: 'com.x.ApiPaths',
      originalName: 'ApiPaths.SAVE',
    });
    const repo: RepoConstants = new Map([
      ['src/com/x/ApiPaths.java', constants],
      ['src/com/y/C.java', controller],
    ]);
    expandJavaWildcardStaticImports(controller, 'src/com/y/C.java', repo);
    assert.deepEqual(controller.imports.get('SAVE'), {
      module: 'com.x.ApiPaths',
      originalName: 'ApiPaths.SAVE',
    });
    assert.deepEqual(controller.imports.get('OTHER'), {
      module: 'com.x.ApiPaths',
      originalName: 'ApiPaths.OTHER',
    });
  });

  it('folds a wildcard-imported route constant', () => {
    const repo = repoOf({
      'src/main/java/com/x/ApiPaths.java': `package com.x;
public class ApiPaths { public static final String SAVE = "/api/v1/save"; }`,
      'src/main/java/com/y/C.java': WILDCARD_CONTROLLER,
    });
    expandJavaWildcardStaticImports(
      repo.get('src/main/java/com/y/C.java')!,
      'src/main/java/com/y/C.java',
      repo,
    );
    assert.equal(
      foldJavaOperands('src/main/java/com/y/C.java', [{ kind: 'ref', name: 'SAVE' }], repo),
      '/api/v1/save',
    );
  });

  it('unresolved wildcard target stays at the skip floor', () => {
    const mc = extractJavaModuleConstants(parse(WILDCARD_CONTROLLER));
    const repo: RepoConstants = new Map([['src/com/y/C.java', mc]]);
    expandJavaWildcardStaticImports(mc, 'src/com/y/C.java', repo);
    assert.equal(foldJavaOperands('src/com/y/C.java', [{ kind: 'ref', name: 'SAVE' }], repo), null);
  });

  it('does not resurrect a wildcard member shadowed by an unfoldable local field', () => {
    const repo = repoOf({
      'src/com/x/ApiPaths.java': `package com.x;
public class ApiPaths { public static final String SAVE = "/imported"; }`,
      'src/com/y/C.java': `package com.y;
import static com.x.ApiPaths.*;
public class C {
  static final String SAVE = compute();
  @PostMapping(SAVE) public void save() {}
}`,
    });
    const controller = repo.get('src/com/y/C.java')!;
    expandJavaWildcardStaticImports(controller, 'src/com/y/C.java', repo);
    assert.equal(controller.imports.has('SAVE'), false);
    assert.equal(foldJavaOperands('src/com/y/C.java', [{ kind: 'ref', name: 'SAVE' }], repo), null);
  });

  it('binds only fields owned by the wildcard target type', () => {
    const repo = repoOf({
      'src/com/x/ApiPaths.java': `package com.x;
public class ApiPaths { public static final String ROUTE = "/right"; }
class Other {
  public static final String ROUTE = "/wrong";
  public static final String OTHER_ONLY = "/other";
}`,
      'src/com/y/C.java': `package com.y;
import static com.x.ApiPaths.*;
public class C {}`,
    });
    const controller = repo.get('src/com/y/C.java')!;
    expandJavaWildcardStaticImports(controller, 'src/com/y/C.java', repo);
    assert.equal(
      foldJavaOperands('src/com/y/C.java', [{ kind: 'ref', name: 'ROUTE' }], repo),
      '/right',
    );
    assert.equal(controller.imports.has('OTHER_ONLY'), false);
  });

  it('floors duplicate wildcard members while preserving an explicit import', () => {
    const sources = {
      'src/a/A.java': `package a;
public class A { public static final String ROUTE = "/a"; }`,
      'src/b/B.java': `package b;
public class B { public static final String ROUTE = "/b"; }`,
    };
    const ambiguous = repoOf({
      ...sources,
      'src/c/C.java': `package c;
import static a.A.*;
import static b.B.*;
public class C {}`,
    });
    expandJavaWildcardStaticImports(ambiguous.get('src/c/C.java')!, 'src/c/C.java', ambiguous);
    assert.equal(
      foldJavaOperands('src/c/C.java', [{ kind: 'ref', name: 'ROUTE' }], ambiguous),
      null,
    );

    const explicit = repoOf({
      ...sources,
      'src/c/C.java': `package c;
import static a.A.*;
import static b.B.*;
import static b.B.ROUTE;
public class C {}`,
    });
    expandJavaWildcardStaticImports(explicit.get('src/c/C.java')!, 'src/c/C.java', explicit);
    assert.equal(
      foldJavaOperands('src/c/C.java', [{ kind: 'ref', name: 'ROUTE' }], explicit),
      '/b',
    );
  });

  it('does not bind the wildcard target type name', () => {
    const repo = repoOf({
      'src/com/x/ApiPaths.java': `package com.x;
public class ApiPaths { public static final String SAVE = "/api/v1/save"; }`,
      'src/com/y/C.java': WILDCARD_CONTROLLER,
    });
    const controller = repo.get('src/com/y/C.java')!;
    expandJavaWildcardStaticImports(controller, 'src/com/y/C.java', repo);
    assert.equal(controller.imports.has('ApiPaths'), false);
    assert.equal(
      foldJavaOperands('src/com/y/C.java', [{ kind: 'ref', name: 'ApiPaths.SAVE' }], repo),
      null,
    );
    assert.equal(
      foldJavaOperands('src/com/y/C.java', [{ kind: 'ref', name: 'SAVE' }], repo),
      '/api/v1/save',
    );
  });

  it('admits wildcard-only files on the harvest heuristic', () => {
    assert.equal(javaProvider.moduleConstantHeuristic?.(WILDCARD_CONTROLLER), true);
    assert.equal(
      javaProvider.moduleConstantHeuristic?.('import com.example.api.*;\nclass C {}'),
      false,
    );
  });
});

describe('resolveJavaImport POSIX key compare', () => {
  it('matches a backslash-keyed Windows repo path', () => {
    const keys = new Set([String.raw`src\main\java\com\x\ApiPath.java`]);
    assert.equal(
      resolveJavaImport(String.raw`a\A.java`, 'com.x.ApiPath', keys),
      String.raw`src\main\java\com\x\ApiPath.java`,
    );
  });
});

describe('an empty fold is a success, not a skip', () => {
  // `null` from this fold is the SKIP FLOOR: it means "a piece was
  // unresolvable", and every caller acts on it by dropping the route. An
  // empty-valued constant is not that case — it resolved, to the empty string.
  // Spring reads `@GetMapping(ROOT)` with `ROOT = ""` exactly as it reads
  // `@GetMapping("")`, and the group extractor's literal branch already keeps
  // the latter. Collapsing the two silently lost the route for the constant
  // spelling alone.
  const EMPTY = 'src/main/java/com/example/Paths.java';

  it('concatenating empty constants folds to the empty string', () => {
    const repo = repoOf({
      [EMPTY]: `package com.example;
public class Paths {
  public static final String A = "";
  public static final String B = "";
}`,
    });
    assert.equal(
      foldJavaOperands(
        EMPTY,
        [
          { kind: 'ref', name: 'A' },
          { kind: 'ref', name: 'B' },
        ],
        repo,
      ),
      '',
    );
  });

  it('still floors to skip when a piece is genuinely unresolvable', () => {
    // The control: the two outcomes have to stay distinguishable, or the fix
    // would trade one conflation for another.
    const repo = repoOf({
      [EMPTY]: `package com.example;
public class Paths { public static final String ROOT = compute(); }`,
    });
    assert.equal(foldJavaOperands(EMPTY, [{ kind: 'ref', name: 'ROOT' }], repo), null);
  });

  it('floors to skip when an empty piece precedes an unresolvable one', () => {
    // Order matters: the empty constant comes FIRST, so an empty accumulator
    // must not mask the later failure.
    const repo = repoOf({
      [EMPTY]: `package com.example;
public class Paths {
  public static final String ROOT = "";
  public static final String BAD = compute();
}`,
    });
    assert.equal(
      foldJavaOperands(
        EMPTY,
        [
          { kind: 'ref', name: 'ROOT' },
          { kind: 'ref', name: 'BAD' },
        ],
        repo,
      ),
      null,
    );
  });

  it('floors to skip when there are no operands at all', () => {
    // No operands is not a resolved-empty path: nothing was folded, so the
    // empty accumulator must not be reported as a success.
    const repo = repoOf({
      [EMPTY]: `package com.example;
public class Paths { public static final String ROOT = ""; }`,
    });
    assert.equal(foldJavaOperands(EMPTY, [], repo), null);
  });

  it('agrees with resolveJavaConstant, which never collapsed empty to null', () => {
    // The binding used to disagree with itself: the single-constant resolver
    // returns `""` (pinned by the 30-level DAG case above, whose every
    // intermediate value is empty), and `resolveOperands` in the shared
    // language-agnostic core returns `foldExpr` unfiltered. Only this fold
    // collapsed.
    const repo = repoOf({
      [EMPTY]: `package com.example;
public class Paths { public static final String ROOT = ""; }`,
    });
    assert.equal(resolveJavaConstant(EMPTY, 'ROOT', repo), '');
    assert.equal(foldJavaOperands(EMPTY, [{ kind: 'ref', name: 'ROOT' }], repo), '');
  });
});

describe('a Java messaging destination named by an empty constant', () => {
  // The spring-destinations phase reaches the same fold through the provider's
  // `foldRoutePathOperands` hook. A resolved-empty constant now folds to `''`
  // instead of `null`, so the cascade files it as `empty-constant-address`
  // rather than `unresolved-constant`; either way no address is minted.
  const FILE = 'src/main/java/com/example/Orders.java';
  const RANGE = { startLine: 4, startCol: 4, endLine: 6, endCol: 5 } as const;

  async function runPhase(topic: string): Promise<{
    output: SpringDestinationsOutput;
    graph: KnowledgeGraph;
  }> {
    const moduleConstants = repoOf({
      [FILE]: `package com.example;
public class Orders {
  static final String TOPIC = "${topic}";
}`,
    });
    setJavaSpringNonHttpHandlerFacts(FILE, [
      {
        ownerScopeId: `${FILE}#consume` as never,
        ownerFilePath: FILE,
        ownerRange: RANGE,
        annotations: [
          {
            name: 'KafkaListener',
            line: 3,
            text: '@KafkaListener(topics = TOPIC)',
            args: [{ name: 'topics', text: 'TOPIC' }],
          },
        ],
      },
    ]);
    setJavaSpringMessageProducerFacts(FILE, [
      {
        ownerScopeId: `${FILE}#publish` as never,
        ownerRange: RANGE,
        template: 'kafka',
        receiverName: 'kafkaTemplate',
        methodName: 'send',
        args: [{ text: 'TOPIC' }, { text: 'payload' }],
      },
    ]);
    const graph = createKnowledgeGraph();
    const deps = new Map<string, PhaseResult<unknown>>([
      [
        'parse',
        { phaseName: 'parse', durationMs: 0, output: { allPaths: [FILE], moduleConstants } },
      ],
      ['scopeResolution', { phaseName: 'scopeResolution', durationMs: 0, output: {} }],
      ['springConfig', { phaseName: 'springConfig', durationMs: 0, output: {} }],
    ]);
    const ctx = {
      repoPath: '/repo',
      graph,
      onProgress: () => {},
      pipelineStart: 0,
    } as unknown as PipelineContext;
    const output = (await springDestinationsPhase.execute(ctx, deps)) as SpringDestinationsOutput;
    return { output, graph };
  }

  const addresses = (graph: KnowledgeGraph): unknown[] =>
    [...graph.iterNodes()]
      .filter((node) => node.label === 'Destination' && node.properties.address !== undefined)
      .map((node) => node.properties.address);

  it('resolves a non-empty constant (the premise: the fold is reached)', async () => {
    const { output, graph } = await runPhase('orders');
    assert.deepEqual(output.refusalsByReason, {});
    assert.deepEqual(addresses(graph), ['orders']);
  });

  it('refuses an empty constant as empty-constant-address and mints no address', async () => {
    const { output, graph } = await runPhase('');
    assert.deepEqual(output.refusalsByReason, { 'empty-constant-address': 2 });
    assert.equal(output.resolvedDestinations, 0);
    assert.deepEqual(addresses(graph), []);
  });
});

describe('a constant of a same-package class needs no import (#4541)', () => {
  // Spring MVC 6.1.14 registers `GET /x` for `@GetMapping(Consts.X)` here, with
  // `Consts` declared in another file of package `probe7` and not imported.
  const CONSTS = 'src/main/java/probe7/Consts.java';
  const CTL = 'src/main/java/probe7/B3.java';
  const CONSTS_SRC = `package probe7;
public class Consts {
  static final String X = "/x";
  static final String Y = X + "/y";
  static final String DYNAMIC = String.valueOf(1);
  static String MUTABLE = "/mutable";
}`;
  const CTL_SRC = `package probe7;
import org.springframework.web.bind.annotation.*;
@RestController
public class B3 {}`;
  const ref = (name: string) => ({ kind: 'ref' as const, name });

  it('records the declared package and the declared types', () => {
    const mc = extractJavaModuleConstants(
      parse(`package a.b;
class Top { static class Nested {} }
interface Other {}`),
    );
    assert.equal(mc.javaPackage, 'a.b');
    assert.deepEqual([...mc.javaTopLevelTypes].sort(), ['Other', 'Top']);
    assert.deepEqual([...mc.javaDeclaredTypes].sort(), ['Nested', 'Other', 'Top']);
    assert.equal(extractJavaModuleConstants(parse('class C {}')).javaPackage, '');
  });

  it('does not walk up from unrelated method expressions to classify declarations', (t) => {
    const tree = parse(`package probe7;
class Paths {
  static final String X = "/x";
  static class Nested {}
  int sum(int n) { return ${Array(256).fill('n').join('+')}; }
}`);
    const proto: Parser.SyntaxNode = Reflect.get(Parser, 'SyntaxNode').prototype;
    const parent = t.mock.getter(proto, 'parent');
    const mc = extractJavaModuleConstants(tree);
    assert.equal(mc.literals.get('Paths.X'), '/x');
    assert.deepEqual([...mc.javaTopLevelTypes], ['Paths']);
    assert.ok(parent.mock.callCount() < 10, `${parent.mock.callCount()} parent reads`);
  });

  it('binds initializer references in their declaring type regardless of member order', () => {
    const api = 'static class Api { static final String X = BASE + "/public"; }';
    const decoy = `static class Internal {
      static final String BASE = "/wrong";
      static class Api { static final String X = "/private"; }
    }`;
    for (const members of [api + decoy, decoy + api]) {
      const repo = repoOf({
        [CONSTS]: `package probe7; import other.Api;
          class Consts {
            static final String BASE = "/api";
            static final String USERS = BASE + "/users";
            static final String PUBLIC = Api.X;
            ${members}
          }`,
        [CTL]: CTL_SRC,
        'other/Api.java':
          'package other; public class Api { public static final String X = "/imported"; }',
      });
      assert.equal(resolveJavaConstant(CTL, 'Consts.USERS', repo), '/api/users');
      assert.equal(resolveJavaConstant(CTL, 'Consts.Api.X', repo), '/api/public');
      assert.equal(resolveJavaConstant(CTL, 'Consts.PUBLIC', repo), '/api/public');
      assert.equal(resolveJavaConstant(CTL, 'Consts.Internal.Api.X', repo), '/private');
    }
  });

  it('folds a qualified reference and a concatenation through the package', () => {
    const repo = repoOf({ [CONSTS]: CONSTS_SRC, [CTL]: CTL_SRC });
    assert.equal(resolveJavaConstant(CTL, 'Consts.X', repo), '/x');
    assert.equal(resolveJavaConstant(CTL, 'Consts.Y', repo), '/x/y');
    assert.equal(
      foldJavaOperands(CTL, [ref('Consts.X'), { kind: 'literal', value: '/y' }], repo),
      '/x/y',
    );
  });

  it('sees newly competing declarations in a raw map and after another preparation', () => {
    const repo = new Map(repoOf({ [CONSTS]: CONSTS_SRC, [CTL]: CTL_SRC }));
    const duplicate = extractJavaModuleConstants(parse('package probe7; class Consts {}'));
    for (const prepared of [false, true]) {
      repo.delete('second/Other.java');
      if (prepared) prepareJavaRouteConstants(repo);
      assert.equal(resolveJavaConstant(CTL, 'Consts.X', repo), '/x');
      repo.set('second/Other.java', duplicate);
      if (prepared) prepareJavaRouteConstants(repo);
      assert.equal(resolveJavaConstant(CTL, 'Consts.X', repo), null);
      assert.equal(foldJavaOperands(CTL, [ref('Consts.X')], repo), null);
    }
  });

  it('does not interpret a dot inside a directory name as a package separator', () => {
    const repo = repoOf({
      'src/lib.api/Consts.java': CONSTS_SRC,
      [CTL]: 'package client; import lib.api.Consts; class B3 {}',
    });
    prepareJavaRouteConstants(repo);
    assert.equal(resolveJavaConstant(CTL, 'Consts.X', repo), null);
  });

  it('finds the type by its declaration, not by its file name', () => {
    // A package-private top-level class may live in a file named after another type.
    const repo = repoOf({
      'src/main/java/probe7/Holder.java': `package probe7;
public class Holder {}
class Consts { static final String X = "/x"; }`,
      [CTL]: CTL_SRC,
    });
    assert.equal(resolveJavaConstant(CTL, 'Consts.X', repo), '/x');
  });

  it('resolves a nested constants class through its top-level type', () => {
    const repo = repoOf({
      'src/main/java/probe7/Paths.java': `package probe7;
public class Paths { public static class Api { public static final String X = "/api/x"; } }`,
      [CTL]: CTL_SRC,
    });
    assert.equal(resolveJavaConstant(CTL, 'Paths.Api.X', repo), '/api/x');
  });

  it('never folds a member that is missing, mutable or not a compile-time constant', () => {
    const repo = repoOf({ [CONSTS]: CONSTS_SRC, [CTL]: CTL_SRC });
    assert.equal(resolveJavaConstant(CTL, 'Consts.DYNAMIC', repo), null);
    assert.equal(resolveJavaConstant(CTL, 'Consts.MUTABLE', repo), null);
    assert.equal(resolveJavaConstant(CTL, 'Consts.MISSING', repo), null);
    assert.equal(foldJavaOperands(CTL, [ref('Consts.X'), ref('Consts.DYNAMIC')], repo), null);
  });

  it('never takes a same-named class of another package', () => {
    const repo = repoOf({
      'src/main/java/probe8/Consts.java': `package probe8;
public class Consts { static final String X = "/wrong"; }`,
      [CTL]: CTL_SRC,
    });
    assert.equal(resolveJavaConstant(CTL, 'Consts.X', repo), null);
  });

  it('matches the declared package, not a path that ends like it', () => {
    // The path ends in `probe7/Consts.java`, but the file declares `other.probe7`.
    const repo = repoOf({
      'lib/src/other/probe7/Consts.java': `package other.probe7;
public class Consts { static final String X = "/wrong"; }`,
      [CTL]: CTL_SRC,
    });
    assert.equal(resolveJavaConstant(CTL, 'Consts.X', repo), null);
  });

  it('floors to skip when two modules declare the type in the same package', () => {
    const repo = repoOf({
      'svc-a/src/main/java/probe7/Consts.java': `package probe7;
public class Consts { static final String X = "/a"; }`,
      'svc-b/src/main/java/probe7/Consts.java': `package probe7;
public class Consts { static final String X = "/b"; }`,
      'svc-a/src/main/java/probe7/B3.java': CTL_SRC,
    });
    assert.equal(resolveJavaConstant('svc-a/src/main/java/probe7/B3.java', 'Consts.X', repo), null);
  });

  it('floors to skip when the other module declares the type with only a non-constant member', () => {
    // svc-b's `Consts` folds nothing (its X is computed at run time), yet it is
    // still a second `probe7.Consts`: which one the controller binds is a
    // classpath question, so the reference cannot be pinned to svc-a's.
    const svcA = `package probe7;
public class Consts { static final String X = "/a"; }`;
    const ctl = 'svc-a/src/main/java/probe7/B3.java';
    for (const svcB of [
      `package probe7;
public class Consts { static final String X = System.getProperty("x"); }`,
      `package probe7;
import java.util.Objects;
public class Consts { static final String X = Objects.toString(null); }`,
    ]) {
      const repo = repoOf({
        'svc-a/src/main/java/probe7/Consts.java': svcA,
        'svc-b/src/main/java/probe7/Consts.java': svcB,
        [ctl]: CTL_SRC,
      });
      assert.equal(resolveJavaConstant(ctl, 'Consts.X', repo), null);
    }
  });

  it('floors to skip without a lexical site when a type of the file can inherit the name', () => {
    const imported = 'src/main/java/shared/Consts.java';
    const other = 'src/main/java/probe7/Other.java';
    for (const [header, value] of [
      ['public class B3', '/shared'],
      ['public class B3 {} class C extends Other', null],
    ] as const) {
      const repo = repoOf({
        [imported]:
          'package shared; public class Consts { public static final String X = "/shared"; }',
        [other]:
          'package probe7; class Other { static class Consts { static final String X = "/other"; } }',
        [CTL]: `package probe7;\nimport shared.*;\n${header} {}`,
      });
      assert.equal(resolveJavaConstant(CTL, 'Consts.X', repo), value);
    }
  });

  it('lets a type declared in the referring file shadow the package type', () => {
    const shadowing = (field: string) =>
      repoOf({
        [CONSTS]: CONSTS_SRC,
        [CTL]: `package probe7;
public class B3 { static class Consts { ${field} } }`,
      });
    assert.equal(
      resolveJavaConstant(CTL, 'Consts.X', shadowing('static final String X = "/inner";')),
      '/inner',
    );
    // The nested type has no constant X, so the answer is unknown, never the package's `/x`.
    assert.equal(resolveJavaConstant(CTL, 'Consts.X', shadowing('static String X = "/m";')), null);
    assert.equal(resolveJavaConstant(CTL, 'Consts.X', shadowing('')), null);
  });

  it('lets an explicit single-type import outrank the package type', () => {
    const repo = repoOf({
      [CONSTS]: CONSTS_SRC,
      'src/main/java/other/Consts.java': `package other;
public class Consts { public static final String X = "/imported"; }`,
      [CTL]: `package probe7;
import other.Consts;
public class B3 {}`,
    });
    assert.equal(resolveJavaConstant(CTL, 'Consts.X', repo), '/imported');
  });

  it('does not apply in the default package', () => {
    const repo = repoOf({
      'Consts.java': 'public class Consts { static final String X = "/x"; }',
      'B3.java': 'import org.springframework.web.bind.annotation.*;\npublic class B3 {}',
    });
    assert.equal(resolveJavaConstant('B3.java', 'Consts.X', repo), null);
  });

  it('treats an entry without declaration facts as unknown', () => {
    // An entry from an older producer carries no package: it must not be
    // read as the default package or any other.
    const repo = new Map(repoOf({ [CONSTS]: CONSTS_SRC, [CTL]: CTL_SRC }));
    const entry: Record<string, unknown> = { ...repo.get(CTL) };
    delete entry.javaPackage;
    delete entry.javaTopLevelTypes;
    delete entry.javaDeclaredTypes;
    repo.set(CTL, entry as unknown as ReturnType<typeof extractJavaModuleConstants>);
    assert.equal(resolveJavaConstant(CTL, 'Consts.X', repo), null);
  });

  it('admits a controller with only on-demand imports when an annotation names a qualified value', () => {
    const wildcardController = `package probe7;
import org.springframework.web.bind.annotation.*;
@RestController
public class B3 { @GetMapping(Consts.X) public String single() { return "b"; } }`;
    assert.equal(javaProvider.moduleConstantHeuristic?.(wildcardController), true);
    // Argument syntax cannot hide a declaration in a named package.
    for (const args of [
      'produces = ")", value = Consts.X',
      'produces = "\\")", value = Consts.X',
      'produces = "a", value = { ")", Consts.X }',
      'Consts . X',
      'Consts /* gap */ .\n X',
      'name = ("nested"), value = Consts.X',
      'meta = @Meta("x"), value = Consts.X',
      '/* ) */ value = Consts.X',
      '// )\nvalue = Consts.X',
    ]) {
      assert.equal(
        javaProvider.moduleConstantHeuristic?.(
          `package probe7;\nimport org.springframework.web.bind.annotation.*;\n@RestController public class B3 { @GetMapping(${args}) public String x() { return ""; } }`,
        ),
        true,
        args,
      );
    }
    // This class can still compete with a p.C in a different module.
    assert.equal(
      javaProvider.moduleConstantHeuristic?.(
        'package p;\nimport a.b.*;\n@RestController class C { @GetMapping("/x") String x() { return ""; } }',
      ),
      true,
    );
    assert.equal(javaProvider.moduleConstantHeuristic?.('import a.b.*; class C {}'), false);
  });
});
