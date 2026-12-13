import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Parser from 'tree-sitter';
import Java from 'tree-sitter-java';
import {
  declaredName,
  javaAnnotationFacts,
} from '../../../../../dist/core/ingestion/languages/java/spring-annotation-scope.js';
import {
  extractSpringRoutes,
  extractSpringTypes,
} from '../../../../../dist/core/ingestion/languages/java/spring-routes.js';
import type { RouteRetention } from '../../../../../dist/core/ingestion/language-provider.js';
import { resolveInheritedSpringRoutes } from '../../../../../dist/core/ingestion/route-extractors/spring-shared.js';
import { projectAnnotationRoutes } from '../../../../../dist/core/ingestion/route-extractors/spring-annotation-project.js';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { JAVA_HTTP_PLUGIN } from '../../../../../dist/core/group/extractors/http-patterns/java.js';
import { KOTLIN_HTTP_PLUGIN } from '../../../../../dist/core/group/extractors/http-patterns/kotlin.js';
import type { HttpLanguagePlugin } from '../../../../../dist/core/group/extractors/http-patterns/types.js';
import { runPipelineFromRepo } from '../../../../../dist/core/ingestion/pipeline.js';
import { writeFixtureRepo } from '../../../../../test/helpers/resolution-graph.js';
import { runProjectScan } from '../../../../../test/helpers/run-project-scan.js';

const web = 'org.springframework.web.bind.annotation';
const java = 'app/src/main/java/';
const kt = 'app/src/main/kotlin/';
const files: Record<string, string> = {
  [java + 'markers/Resource.java']: `package markers;
import ${web}.RequestMapping;
import java.lang.annotation.*;
@Retention(RetentionPolicy.RUNTIME) @Target(ElementType.TYPE)
@RequestMapping(path = {"/resource", "/resource-v2"}) public @interface Resource {}`,
  [java + 'app/ResourceApi.java']: `package app;
import markers.Resource;
@${web}.RestController @Resource class ResourceApi {
  @${web}.GetMapping("/list") public void list() {}
}`,
  [java + 'markers/Adjacent.java']: `package markers;
import ${web}.*;
@RestController @Resource class Adjacent {
  @GetMapping("/next") public void next() {}
}`,
  [java + 'fields/Values.java']: `package fields;
public class Values { public static final String Base = "unused"; }`,
  [java + 'holders/Child.java']: `package holders;
import static fields.Values.Base;
import ${web}.*;
class Base { @interface GetMapping { String value(); } }
@RestController class Child extends Base {
  @GetMapping("/foreign-inherited") void hidden() {}
  @${web}.GetMapping("/field-control") void keep() {}
}`,
  // Both Java route readers preserve the source spelling of escapes after stripping
  // quotes, including in folded constants. The JVM value contains one backslash.
  [java + 'regex/Paths.java']: String.raw`package regex;
import ${web}.*;
@RestController @RequestMapping("/user/{id:\\d+}") class Paths {
  @GetMapping("/child") void child() {}
}
@RestController class Arrays {
  @GetMapping({"/array-a", "/array-b"}) void value() {}
  @GetMapping(path = {"/array-c", "/array-d"}) void path() {}
}`,
  [kt + 'DefaultAlias.kt']: `import ${web}.RestController
import vendor.Fake as WinGetMapping
class Inside {
  class Layer { typealias GetMapping = ${web}.GetMapping }
  class Local { typealias GetMapping = standin.Fake }
}
@RestController class DefaultAlias {
  @Inside.Layer.GetMapping("/default-alias") fun keep() {}
  @Inside.Local.GetMapping("/foreign-default-alias") fun ignore() {}
  @WinGetMapping("/foreign-renamed") fun renamed() {}
}`,
  [kt + 'uses/Vendor.kt']: `package uses
import ${web}.RestController
import vendor.WinGetMapping
@RestController class VendorApi {
  @WinGetMapping("/vendor") fun keep() {}
}`,
  [java + 'custom/WinGetMapping.java']: `package custom;
import static fields.Values.Base;
import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
@SuppressWarnings("unused")
@Retention(RetentionPolicy.RUNTIME)
public @interface WinGetMapping { String value(); }`,
  [java + 'uses/Vendor.java']:
    `package uses; import org.springframework.web.bind.annotation.RestController; import custom.WinGetMapping; @RestController class Vendor { @WinGetMapping("/foreign-vendor") public String run() { return ""; } }`,

  [java + 'foo/bar/RequestMapping.java']: `package foo.bar;
public @interface RequestMapping { String value(); }`,
  [java + 'foo/bar/Block.java']: String.raw`package foo./* comment */\u0062ar;
import ${web}.*;
@RestController @RequestMapping("/foreign") class Block {
  @GetMapping("/package-block") void keep() {}
}`,
  [java + 'foo/bar/Line.java']: String.raw`package foo // a ; .
  . \u0062ar;
import ${web}.*;
@RestController @RequestMapping("/foreign") class Line {
  @GetMapping("/package-line") void keep() {}
}`,
  [java + 'foo/bar/Escaped.java']: String.raw`package foo.\u002f* ; comment *\u002f\u0062ar;
import ${web}.*;
@RestController @RequestMapping("/foreign") class Escaped {
  @GetMapping("/package-escaped") void keep() {}
}`,
  [java + 'foo/bar/Plain.java']: String.raw`package foo. /* normal */ bar;
import ${web}.*;
@RestController @RequestMapping("/foreign") class Plain {
  @GetMapping("/package-plain") void keep() {}
}`,
  [java + 'escaped/ImportComment.java']: String.raw`package escaped;
import sibling./* embedded ; static ignored */Get\u004dapping;
import ${web}.RestController;
@RestController class ImportComment {
  @GetMapping("/foreign-import-comment") void ignore() {}
  @${web}.GetMapping("/import-control") void keep() {}
}`,
  [java + 'escaped/ImportLine.java']: String.raw`package escaped;
import ${web}.// embedded ; ignored
Get\u004dapping;
import ${web}.RestController;
@RestController class ImportLine { @GetMapping("/import-line") void keep() {} }`,
  [kt + 'nested/NestedAlias.kt']: `package nested
import ${web}.RestController
class Outer {
  class Layer { typealias GetMapping = ${web}.GetMapping }
  class Local { typealias GetMapping = standin.Fake }
}
@RestController class NestedAlias {
  @nested.Outer.Layer.GetMapping("/qualified-alias") fun keep() {}
  @nested.Outer.Local.GetMapping("/foreign-qualified-alias") fun ignore() {}
}`,
  [java + 'p/Paths.java']:
    'package p; public class Paths { public static final int /* before */ GetMapping /* after */ = 1; }',
  [java + 'p/Types.java']:
    'package p; public class Types { public @interface GetMapping { String value(); } }',
  [java + 'sibling/GetMapping.java']:
    'package sibling; public @interface GetMapping { String value(); }',
  [java + 'metadata/SuppressWarnings.java']: `package metadata;
@java.lang.annotation.Retention(java.lang.annotation.RetentionPolicy.RUNTIME)
@${web}.RequestMapping("/actual")
public @interface SuppressWarnings {}`,
  [java + 'metadata/Shadow.java']: `package metadata;
import ${web}.*;
@RestController @SuppressWarnings class Shadow {
  static final String EMPTY = ""; @GetMapping(EMPTY) void root() {}
}`,
  [kt + 'row/RelativeAlias.kt']: 'package row\ntypealias GetMapping = Holder.Layer.GetMapping',
  [kt + 'relative/AliasUser.kt']: `package relative
import row.GetMapping
import ${web}.RestController
@RestController class AliasUser { @GetMapping("/relative-foreign") fun get() {} }`,
  [java + 'hidden/GetMapping.java']: 'package hidden; @interface GetMapping { String value(); }',
  [java + 'wild/Foreign.java']: `package wild; import sibling.*; import ${web}.RestController;
@RestController class Foreign {
  @GetMapping("/wild-foreign") void wrong() {}
  @sibling.GetMapping("/qualified-foreign") void qualified() {}
  @${web}.GetMapping("/wild-independent") void real() {}
}`,
  [java + 'wild/Member.java']: `package wild; import static p.Types.*; import ${web}.RestController;
@RestController class Member { @GetMapping("/wild-member") void ignored() {} }`,
  [java + 'wild/Ambiguous.java']: `package wild; import sibling.*; import ${web}.*;
@RestController class Ambiguous { @GetMapping("/ambiguous") void ignored() {} }`,
  [java + 'wild/Explicit.java']:
    `package wild; import sibling.*; import ${web}.GetMapping; import ${web}.RestController;
@RestController class Explicit { @GetMapping("/wild-explicit") void route() {} }`,
  [java + 'wild/Values.java']:
    `package wild; import static p.Paths.*; import hidden.*; import ${web}.*;
@RestController class Values { @GetMapping("/wild-field") void route() {} }`,
  [java + 'sibling/Unqualified.java']: `package sibling;
import ${web}.*;
@RestController class Unqualified { @GetMapping("/wrong") void run() {} }`,
  [java + 'sibling/Explicit.java']: `package sibling;
import ${web}.GetMapping; import ${web}.RestController;
@RestController class Explicit { @GetMapping("/explicit") void run() {} }`,
  [java + 'escaped/Currency.java']: String.raw`package escaped;
class \u20ACOuter { @interface GetMapping { String value(); } }
class \u203FOwner { @interface GetMapping { String value(); } }
@${web}.RestController class Currency {
  @\u20ACOuter.GetMapping("/wrong-currency") void first() {}
  @\u203FOwner.GetMapping("/wrong-connector") void second() {}
  @${web}.GetMapping("/currency-control") void actualSpringRoute() {}
}`,
  [java + 'escaped/ForeignPrefix.java']: String.raw`package escaped;
@${web}.RestController @for\u0065ign.RequestMapping("/bad") public class ForeignPrefix {
  @${web}.GetMapping("/independent") public void handle() {}
}`,
  [java + 'escaped/SpringPrefix.java']: String.raw`package escaped;
@${web}.RestController @org.springframework.web.bind.annotat\u0069on.RequestMapping("/real") public class SpringPrefix {
  @${web}.GetMapping("/requires-prefix") public void handle() {}
}`,
  [java + 'escaped/WildPrefix.java']: String.raw`package escaped;
import ${web}.*;
@RestController @RequestM\u0061pping("/wild-prefix") public class WildPrefix {
  @${web}.GetMapping("/item") public void handle() {}
  @GetMapping("/plain") public void plain() {}
}`,
  [java + 'escaped/Attached.java']: String.raw`package escaped;
import ${web}.*;
@RestC\u006fntroller @RequestMapping("/attached") public class Attached {
  @${web}.GetMapping("/item") public void handle() {}
}`,
  [java + 'local/LocalPrefix.java']: String.raw`package local;
import ${web}.*;
@java.lang.annotation.Retention(java.lang.annotation.RetentionPolicy.RUNTIME)
@interface RequestMapping { String value(); }
@RestController @RequestM\u0061pping("/foreign-top") class LocalPrefix {
  @GetMapping("/local-method") public void handle() {}
}`,
  [java + 'hidden/RequestMapping.java']:
    'package hidden; public @interface RequestMapping { String value(); }',
  [java + 'hidden/HiddenPrefix.java']: String.raw`package hidden;
import ${web}.*;
@RestController @RequestM\u0061pping("/bad-prefix") public class HiddenPrefix {
  @${web}.GetMapping("/shadow-item") public void handle() {}
}`,
  [java + 'isolated/Api.java']: `package isolated; import ${web}.*;
@RestController class Api { @GetMapping("/isolated") void run() {} }`,
  'elsewhere/src/main/java/isolated/GetMapping.java':
    'package isolated; public @interface GetMapping { String value(); }',
  [java + 'constants/ApiPaths.java']: `package constants;
public class ApiPaths { public static final String ROOT="/fixed", EMPTY=""; }`,
  [java + 'inherit/Composed.java']: `package inherit; import constants.ApiPaths; import ${web}.*;
@RequestMapping("/hidden") @interface Composed {}
@Composed interface CustomApi { @GetMapping(ApiPaths.EMPTY) void load(); }
@RestController class FromApi implements CustomApi { public void load() {} }
@RequestMapping("/interface-owner") interface PlainApi { @GetMapping(ApiPaths.EMPTY) void list(); }
@RestController @Composed class FromController implements PlainApi { public void list() {} }
@RestController @RequestMapping("/explicit-owner") class OwnMapping implements CustomApi {
  public void load() {}
}`,
  [java + 'inherit/Routes.java']: `package inherit; import constants.ApiPaths; import ${web}.*;
public interface Routes {
  @GetMapping(path={ApiPaths.ROOT,"/literal",java.util.jar.JarFile.MANIFEST_NAME}) String get();
  @PostMapping(ApiPaths.EMPTY) String empty();
  @DeleteMapping(java.util.jar.JarFile.MANIFEST_NAME) String unknown();
}`,
  [java + 'inherit/Controller.java']: `package inherit; import ${web}.*;
@RestController @RequestMapping("/base") public class Controller implements Routes {
  public String get(){return "";} public String empty(){return "";} public String unknown(){return "";}
}`,
  [java + 'app/JavaApi.java']: `package app;
import static p.Paths.GetMapping;
import ${web}.*;
@RestController public class JavaApi { @GetMapping("/field") public String field() { return ""; } }`,
  [java + 'app/OtherApi.java']: `package app;
import static p.Types.GetMapping;
import ${web}.*;
@RestController class OtherApi { @GetMapping("/member-type") public void ignored() {} }`,
  [java + 'app/Contract.java']: `package app;
import static p.Paths.GetMapping;
import ${web}.*;
public interface Contract { @GetMapping("/inherited") String inherited(); }`,
  [java + 'app/Implementor.java']: `package app;
import ${web}.RestController;
@RestController class Implementor implements Contract { public String inherited() { return ""; } }`,
  [kt + 'shared/Aliases.kt']: `package shared
import origin.Route as Declared
private typealias LocalRoute = Declared
typealias GetMapping = LocalRoute`,
  [kt + 'origin/Route.kt']: `package origin
typealias Route = ${web}.GetMapping
typealias Resource = ${web}.RestController
typealias Root = ${web}.RequestMapping`,
  [kt + 'app/Renamed.kt']: `package app
import origin.Resource
import origin.Route as Read
import origin.Root
import standin.Fake as Ignored
@Resource @Root("/renamed") class Renamed {
  @Read("/item") fun load() {}
  @Ignored("/decoy") fun ignore() {}
}`,
  [kt + 'visibility/Hidden.kt']:
    'package visibility\nprivate annotation class GetMapping(val value: String)\nclass Hidden { @GetMapping("/hidden") fun hidden() {} }',
  [kt + 'visibility/Public.kt']: `package visibility
import ${web}.*
@RestController class Public { @GetMapping("/visible") fun route() {} }`,
  [java + 'app/Shadow.java']: `package app;
import ${web}.*;
@RestController class Shadow { class GetMapping {} @GetMapping("/invalid") void route() {} }`,
  [kt + 'row/Holder.kt']:
    'package row\nclass Holder { class Layer { annotation class GetMapping(val value:String) }; annotation class PostMapping(val value:String) }',
  [kt + 'app/MemberApi.kt']: `package app
import row.Holder.*
import row.Holder.Layer.*
import ${web}.RestController
@RestController class MemberApi {
  @GetMapping("/nested-foreign") fun get() {}
  @PostMapping("/other-foreign") fun post() {}
  @${web}.GetMapping("/nested-real") fun real() {}
}`,
  [java + 'comment/ChildC.java']: String.raw`package comment; import ${web}.*;
class Base { @interface GetMapping { String value(); } }
@RestController class Child\u0043 // extends Base
{ @GetMapping("/comment") void handle() {} }`,
  [kt + 'standin/Fake.kt']: 'package standin\nannotation class Fake(val value: String)',
  [kt + 'foreign/Foreign.kt']: 'package foreign\ntypealias GetMapping = standin.Fake',
  [kt + 'app/KotlinApi.kt']: `package app
import shared.GetMapping
import ${web}.RestController
@RestController class KotlinApi {
  @GetMapping("/alias") fun aliased(): String = ""
}`,
  [kt + 'app/KotlinForeign.kt']: `package app
import foreign.GetMapping
import ${web}.RestController
@RestController class KotlinForeign {
  @GetMapping("/foreign") fun ignored(): String = ""
}`,
  [kt + 'org/springframework/web/bind/annotation/GetMapping.kt']:
    'package org.springframework.web.bind.annotation\nannotation class GetMapping(val value: String)',
  // The file-local wildcard alone would publish this route. The declaration
  // in the controller's own package takes precedence when all files are known.
  [kt + 'own/Alias.kt']: 'package own\ntypealias GetMapping = standin.Fake',
  [kt + 'own/SamePackage.kt']: `package own
import ${web}.*
@RestController class SamePackage {
  @GetMapping("/shadowed") fun ignored(): String = ""
}`,
  [kt + 'commented/GetMapping.kt']: `package commented
annotation /* internal */ class GetMapping(val value: String)`,
  [kt + 'commented/Consumer.kt']: `package commented
import ${web}.*
@RestController class Consumer {
  @GetMapping("/comment-shadow") fun ignored() {}
  @${web}.GetMapping("/comment-real") fun real() {}
}`,
  [kt + 'other/Org.kt']: `package other
class Org {
  class springframework {
    class web {
      class bind {
        class annotation {
          annotation class GetMapping(val value: String)
        }
      }
    }
  }
}
class Empty`,
  [kt + 'consumers/Masked.kt']: `package consumers
import other.Org as org
@${web}.RestController class Masked {
  @${web}.GetMapping("/masked-package") fun fake() {}
}`,
  [kt + 'consumers/Fallback.kt']: `package consumers
import other.Empty as org
@${web}.RestController class Fallback {
  @${web}.GetMapping("/fallback-package") fun real() {}
}`,
  [kt + 'app/Wildcard.kt']: `package app
import ${web}.*
@RestController class Wildcard {
  @GetMapping("/wildcard") fun wildcard(): String = ""
}`,
  // A different module owns the same FQN. Its alias cannot change the app's classifier.
  'sibling/src/main/kotlin/shared/Aliases.kt':
    'package shared\ntypealias GetMapping = standin.Fake',
};

async function groupRoutes(plugin: HttpLanguagePlugin, ext: string): Promise<string[]> {
  const paths = Object.keys(files).filter((file) => file.endsWith(ext));
  const parser = new Parser();
  const context = await plugin.prepareRepo?.({
    repoPath: '.',
    files: paths,
    parser,
    readFile: (file) => files[file],
    parseSource: (p, source) => p.parse(source),
  });
  const inputs = paths.map((filePath) => ({ filePath, tree: parser.parse(files[filePath]) }));
  const routes = inputs.flatMap(({ filePath, tree }) => plugin.scan(tree, context, filePath));
  for (const file of runProjectScan(plugin, inputs, context)) routes.push(...file.detections);
  return routes
    .filter((route) => route.role === 'provider')
    .map((route) => route.path)
    .sort();
}

it('binds static value imports for direct and inherited group routes, and excludes member types', async () => {
  assert.deepEqual(await groupRoutes(JAVA_HTTP_PLUGIN, '.java'), [
    '/',
    '/actual',
    '/array-a',
    '/array-b',
    '/array-c',
    '/array-d',
    '/attached/item',
    '/base',
    '/base/fixed',
    '/base/literal',
    '/comment',
    '/currency-control',
    '/explicit',
    '/explicit-owner',
    '/field',
    '/field-control',
    '/import-control',
    '/import-line',
    '/independent',
    '/inherited',
    '/interface-owner',
    '/isolated',
    '/local-method',
    '/package-block',
    '/package-escaped',
    '/package-line',
    '/package-plain',
    '/real/requires-prefix',
    '/resource-v2/list',
    '/resource-v2/next',
    '/resource/list',
    '/resource/next',
    '/shadow-item',
    String.raw`/user/{id:\\d+}/child`,
    '/wild-explicit',
    '/wild-field',
    '/wild-independent',
    '/wild-prefix/item',
    '/wild-prefix/plain',
  ]);
});

if (KOTLIN_HTTP_PLUGIN)
  it('binds imported alias chains in their declaring package and source set', async () => {
    assert.deepEqual(await groupRoutes(KOTLIN_HTTP_PLUGIN!, '.kt'), [
      '/alias',
      '/comment-real',
      '/default-alias',
      '/fallback-package',
      '/nested-real',
      '/qualified-alias',
      '/renamed/item',
      '/vendor',
      '/visible',
      '/wildcard',
    ]);
  });

it('emits the same routes on the worker-backed ingestion path', { timeout: 120000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spring-annotation-project-'));
  try {
    writeFixtureRepo(root, files);
    const result = await runPipelineFromRepo(root, () => {}, { workerPoolSize: 1 });
    const routes = [...result.graph.iterNodes()]
      .filter((n) => n.label === 'Route')
      .map((n) => [n.properties.name, n.properties.filePath])
      .sort();
    const expected = [
      ['/', java + 'inherit/Composed.java'],
      ['/actual', java + 'metadata/Shadow.java'],
      ['/interface-owner', java + 'inherit/Composed.java'],
      ['/array-a', java + 'regex/Paths.java'],
      ['/array-b', java + 'regex/Paths.java'],
      ['/array-c', java + 'regex/Paths.java'],
      ['/array-d', java + 'regex/Paths.java'],
      [String.raw`/user/{id:\\d+}/child`, java + 'regex/Paths.java'],
      ['/base', java + 'inherit/Controller.java'],
      ['/base/fixed', java + 'inherit/Controller.java'],
      ['/base/literal', java + 'inherit/Controller.java'],
      ['/comment', java + 'comment/ChildC.java'],
      ['/real/requires-prefix', java + 'escaped/SpringPrefix.java'],
      ['/wild-prefix/item', java + 'escaped/WildPrefix.java'],
      ['/wild-prefix/plain', java + 'escaped/WildPrefix.java'],
      ['/attached/item', java + 'escaped/Attached.java'],
      ['/shadow-item', java + 'hidden/HiddenPrefix.java'],
      ['/local-method', java + 'local/LocalPrefix.java'],
      ['/currency-control', java + 'escaped/Currency.java'],
      ['/import-control', java + 'escaped/ImportComment.java'],
      ['/import-line', java + 'escaped/ImportLine.java'],
      ['/package-block', java + 'foo/bar/Block.java'],
      ['/package-line', java + 'foo/bar/Line.java'],
      ['/package-escaped', java + 'foo/bar/Escaped.java'],
      ['/package-plain', java + 'foo/bar/Plain.java'],
      ['/resource-v2/list', java + 'app/ResourceApi.java'],
      ['/resource-v2/next', java + 'markers/Adjacent.java'],
      ['/resource/list', java + 'app/ResourceApi.java'],
      ['/resource/next', java + 'markers/Adjacent.java'],
      ['/wild-explicit', java + 'wild/Explicit.java'],
      ['/wild-field', java + 'wild/Values.java'],
      ['/wild-independent', java + 'wild/Foreign.java'],
      ['/explicit', java + 'sibling/Explicit.java'],
      ['/explicit-owner', java + 'inherit/Composed.java'],
      ['/field', java + 'app/JavaApi.java'],
      ['/field-control', java + 'holders/Child.java'],
      ['/isolated', java + 'isolated/Api.java'],
      ['/independent', java + 'escaped/ForeignPrefix.java'],
      ['/inherited', java + 'app/Implementor.java'],
    ];
    if (KOTLIN_HTTP_PLUGIN)
      expected.push(
        ['/comment-real', kt + 'commented/Consumer.kt'],
        ['/fallback-package', kt + 'consumers/Fallback.kt'],
        ['/default-alias', kt + 'DefaultAlias.kt'],
        ['/vendor', kt + 'uses/Vendor.kt'],
        ['/nested-real', kt + 'app/MemberApi.kt'],
        ['/qualified-alias', kt + 'nested/NestedAlias.kt'],
        ['/renamed/item', kt + 'app/Renamed.kt'],
        ['/alias', kt + 'app/KotlinApi.kt'],
        ['/wildcard', kt + 'app/Wildcard.kt'],
        ['/visible', kt + 'visibility/Public.kt'],
      );
    assert.deepEqual(routes, expected.sort());
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('retains independent first-pass routes on timeout, continues with the next reader, and propagates other failures', (t) => {
  const parser = new Parser();
  parser.setLanguage(Java);
  const parse = parser.parse.bind(parser);
  const failed = new Error('ordinary parse failure');
  t.mock.method(parser, 'parse', (source: string) => {
    if (source === 'timeout') return null;
    if (source === 'fail') throw failed;
    return parse(source);
  });
  const slowSource = `package app;
import org.springframework.web.bind.annotation.*;
interface Contract {
  @org.springframework.web.bind.annotation.GetMapping("/from-contract") void inherited();
  @org.springframework.web.bind.annotation.GetMapping("/must-not-fall-back") void bad();
  @GetMapping("/also-uncertain") void unknown();
}
@org.springframework.web.bind.annotation.RestController class Slow implements Contract {
  @GetMapping("/uncertain") public void bad() {} @org.springframework.web.bind.annotation.GetMapping("/overload") public void bad(int id) {}
  @org.springframework.web.bind.annotation.GetMapping("/stable") void good() {}
  public void inherited() {}
  public void unknown() {}
}
@org.springframework.web.bind.annotation.RestController class Independent {
  @org.springframework.web.bind.annotation.GetMapping("/other") void other() {}
}`;
  const slowFile = 'app/Slow.java';
  const original = parse(slowSource);
  const capturedRoutes = extractSpringRoutes(original, slowFile, 0);
  const inherited = extractSpringTypes(original, slowFile);
  assert.deepEqual(capturedRoutes.map((r) => r.routePath).sort(), [
    '/other',
    '/overload',
    '/stable',
    '/uncertain',
  ]);
  const reader = { packageName: 'app', definitions: [], requests: ['app.GetMapping'] };
  const facts = [
    {
      filePath: 'app/GetMapping.java',
      facts: {
        packageName: 'app',
        definitions: [{ name: 'app.GetMapping', kind: 'type' }],
        requests: [],
      },
    },
    { filePath: slowFile, facts: javaAnnotationFacts(original.rootNode, 0) },
    { filePath: 'app/Good.java', facts: reader },
    { filePath: 'app/Legacy.java', facts: reader },
    { filePath: 'app/Empty.java', facts: { ...reader, reads: [] } },
  ];
  const replaced: string[] = [];
  const resolve = projectAnnotationRoutes(
    () => parser,
    (_, filePath) => ({
      routes: [
        {
          filePath,
          routePath: '/good',
          httpMethod: 'GET',
          decoratorName: 'GetMapping',
          lineNumber: 1,
        },
      ],
    }),
  );
  const context = {
    readRouteSource(file: string) {
      if (file === slowFile) return 'timeout';
      if (file === 'app/Good.java') return 'class Good {}';
      return undefined;
    },
    replaceFileRoutes: (file: string, _replacement?: typeof inherited, retain?: RouteRetention) => {
      replaced.push(file);
      if (file !== slowFile) return;
      assert.ok(retain);
      assert.deepEqual(
        capturedRoutes
          .filter(retain.route)
          .map((r) => r.routePath)
          .sort(),
        ['/other', '/overload', '/stable'],
      );
      const retained = inherited.flatMap((type) => retain.inheritance(type) ?? []);
      assert.deepEqual(
        retained.map((type) => [type.name, type.methods.map((method) => method.name)]),
        [
          ['Contract', ['inherited', 'bad']],
          ['Slow', ['bad', 'good', 'inherited', 'unknown']],
          ['Independent', ['other']],
        ],
      );
      assert.deepEqual(
        resolveInheritedSpringRoutes(retained).map((r) => r.path),
        ['/from-contract'],
      );
    },
    resolveImportTargets: () => [],
  };
  assert.deepEqual(
    resolve(facts, context).map((route) => route.filePath),
    ['app/Good.java'],
  );
  assert.deepEqual(replaced, ['app/Slow.java', 'app/Good.java']);
  assert.throws(
    () => resolve(facts, { ...context, readRouteSource: () => 'fail' }),
    (err) => err === failed,
  );
});

it('recovers escaped Java identifiers using the JLS start and part characters', () => {
  const parser = new Parser();
  parser.setLanguage(Java);
  for (const [source, expected] of [
    [String.raw`\u20ACOuter`, '€Outer'],
    [String.raw`\u203FOwner`, '‿Owner'],
    [String.raw`Cafe\u0301`, 'Café'],
  ]) {
    const declaration = parser
      .parse(`class ${source} {}`)
      .rootNode.descendantsOfType('class_declaration')[0];
    assert.ok(declaration, source);
    assert.equal(declaredName(declaration), expected);
  }
});
