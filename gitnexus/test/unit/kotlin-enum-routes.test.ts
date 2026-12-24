/**
 * A Kotlin `enum class` is not a Spring handler type the extractors can see: component scanning
 * cannot make a bean of an enum (its constructor cannot be called reflectively), and a bean made
 * from an enum constant by a factory method is a registration they do not read. The Java readers
 * give an enum no route (`nonClassOwnerServes`); the Kotlin group scan and the Kotlin ingestion
 * extractor must agree. A plain class, a data class and an object keep serving their routes.
 *
 * That an enum cannot be instantiated by scanning rests on Spring's documented bean rules; no
 * Spring runtime ran here.
 */
import { describe, expect, it } from 'vitest';
import Parser from 'tree-sitter';
import { requireVendoredGrammar } from '../../src/core/tree-sitter/vendored-grammars.js';
import { kotlinProvider } from '../../src/core/ingestion/languages/kotlin.js';
import { KOTLIN_HTTP_PLUGIN } from '../../src/core/group/extractors/http-patterns/kotlin.js';
import { compareCodeUnits } from '../../src/lib/utils.js';
import { runProjectScan } from '../helpers/run-project-scan.js';

let Kotlin: Parser.Language | null = null;
try {
  Kotlin = requireVendoredGrammar('tree-sitter-kotlin');
} catch {
  // Optional grammar; the rows are skipped when its native binding is absent.
}

const parser = new Parser();
if (Kotlin) parser.setLanguage(Kotlin);
const requireKotlinPlugin = (): NonNullable<typeof KOTLIN_HTTP_PLUGIN> => {
  if (!KOTLIN_HTTP_PLUGIN) throw new Error('the Kotlin grammar is not available');
  return KOTLIN_HTTP_PLUGIN;
};
const describeKotlin = Kotlin && KOTLIN_HTTP_PLUGIN ? describe : describe.skip;

const HEAD = 'package p\nimport org.springframework.web.bind.annotation.*\n';
const METHOD = '@GetMapping("/e") fun f(): String = ""';

const groupRoutes = (source: string): string[] =>
  (KOTLIN_HTTP_PLUGIN?.scan(parser.parse(source), undefined, 'C.kt') ?? [])
    .filter((detection) => detection.role === 'provider')
    .map((detection) => `${detection.method} ${detection.path}`)
    .sort(compareCodeUnits);

const ingestionRoutes = (source: string): string[] =>
  (kotlinProvider.extractDecoratorRoutes?.(parser.parse(source), 'C.kt', 0) ?? [])
    .map((route) => `${route.httpMethod} ${route.prefix ?? ''}${route.routePath}`)
    .sort(compareCodeUnits);

const both = (source: string): [string[], string[]] => [
  groupRoutes(source),
  ingestionRoutes(source),
];

describeKotlin('Kotlin enum class owners', () => {
  // [row, the annotated declaration, the routes the group scan and the ingestion publish]
  it.each([
    ['an enum with @RestController', `@RestController enum class E { A;\n${METHOD} }`],
    ['an enum with @Controller', `@Controller enum class E { A;\n${METHOD} }`],
    [
      'an enum with a class-level prefix',
      `@RestController @RequestMapping("/r") enum class E { A;\n${METHOD} }`,
    ],
    [
      'an enum nested in a controller',
      `@RestController class O { enum class E { A;\n${METHOD} } }`,
    ],
    [
      'an enum nested in a prefixed controller',
      `@RestController @RequestMapping("/o") class O { @RestController enum class E { A;\n${METHOD} } }`,
    ],
  ])('serves nothing for %s', (_label, declaration) => {
    expect(both(`${HEAD}${declaration}`)).toEqual([[], []]);
  });

  // [row, declaration, group scan routes, ingestion routes]. The ingestion extractor reads classes
  // only, so an object gives it nothing, as on main.
  it.each([
    ['a class', `@RestController class C {\n${METHOD} }`, ['GET /e'], ['GET /e']],
    [
      'a class with a prefix',
      `@RestController @RequestMapping("/r") class C {\n${METHOD} }`,
      ['GET /r/e'],
      ['GET /r/e'],
    ],
    [
      'a data class',
      `@RestController data class C(val id: Int) {\n${METHOD} }`,
      ['GET /e'],
      ['GET /e'],
    ],
    ['an object', `@RestController object C {\n${METHOD} }`, ['GET /e'], []],
    [
      'a class nested in a controller',
      `@RestController class O { @RestController class C {\n${METHOD} } }`,
      ['GET /e'],
      ['GET /e'],
    ],
  ])('keeps serving %s', (_label, declaration, group, ingestion) => {
    expect(both(`${HEAD}${declaration}`)).toEqual([group, ingestion]);
  });

  // [row, the controller that implements the interface, the provider routes the project scan joins]
  it.each([
    [
      'an enum',
      '@RestController enum class Impl : Api { A;\noverride fun list(): Any = TODO() }',
      [],
    ],
    [
      'a class',
      '@RestController class Impl : Api {\noverride fun list(): Any = TODO() }',
      ['GET /items'],
    ],
  ])(
    'inherits the routes of an interface into %s as the Java scan does',
    (_label, impl, expected) => {
      const source = `${HEAD}interface Api {\n@GetMapping("/items") fun list(): Any }\n${impl}`;
      const routes = runProjectScan(requireKotlinPlugin(), [
        { filePath: 'C.kt', tree: parser.parse(source) },
      ])
        .flatMap((file) => file.detections)
        .filter((detection) => detection.role === 'provider')
        .map((detection) => `${detection.method} ${detection.path}`);
      expect(routes).toEqual(expected);
    },
  );
});
