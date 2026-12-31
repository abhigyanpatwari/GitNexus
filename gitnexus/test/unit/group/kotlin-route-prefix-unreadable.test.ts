/**
 * A class-level path that the extractor cannot read (a property placeholder `${...}`, a SpEL
 * expression `#{...}`, an escape) needs the application's own resolution. Spring registers the
 * handler under the resolved prefix, so a route published without it, or under the source spelling
 * of the placeholder, is a route the application does not serve. The Java scan withholds such a
 * prefix and publishes the readable arms of a prefix array only; the Kotlin scan must agree, for
 * the controller routes and for the OpenFeign client it classifies from the same argument.
 *
 * The Java rows are the control (`spring-route-arms.ts` runs them against the Java scan); the
 * Kotlin spelling of a placeholder escapes the dollar sign, as Kotlin source must.
 */
import { describe, expect, it } from 'vitest';
import Parser from 'tree-sitter';
import { requireVendoredGrammar } from '../../../src/core/tree-sitter/vendored-grammars.js';
import { KOTLIN_HTTP_PLUGIN } from '../../../src/core/group/extractors/http-patterns/kotlin.js';
import { compareCodeUnits } from '../../../src/lib/utils.js';

let Kotlin: Parser.Language | null = null;
try {
  Kotlin = requireVendoredGrammar('tree-sitter-kotlin');
} catch {
  // Optional grammar; the rows are skipped when its native binding is absent.
}

const parser = new Parser();
if (Kotlin) parser.setLanguage(Kotlin);
const describeKotlin = Kotlin && KOTLIN_HTTP_PLUGIN ? describe : describe.skip;

const HEAD = `package p
import org.springframework.web.bind.annotation.*
import org.springframework.cloud.openfeign.FeignClient
`;

function detections(source: string, role: 'consumer' | 'provider'): string[] {
  return (KOTLIN_HTTP_PLUGIN?.scan(parser.parse(source), undefined, 'C.kt') ?? [])
    .filter((detection) => detection.role === role)
    .map((detection) => `${detection.method} ${detection.path}`)
    .sort(compareCodeUnits);
}

const controller = (argument: string): string =>
  `${HEAD}@RestController @RequestMapping(${argument})\nclass C { @GetMapping("/x") fun f(): String = "" }`;

const client = (argument: string): string =>
  `${HEAD}@FeignClient(name = "n", ${argument})\ninterface C { @GetMapping("/x") fun f(): String }`;

const PLACEHOLDER = String.raw`\${api.base}`;

describeKotlin('Kotlin class-level paths the extractor cannot read', () => {
  // [row, the argument of the class-level @RequestMapping, the provider routes]
  it.each([
    ['a placeholder', `"${PLACEHOLDER}"`, []],
    ['a SpEL expression', '"#{props.base}"', []],
    ['a placeholder with a default', String.raw`"\${api.base:/v1}"`, []],
    ['a named path that is a placeholder', `path = ["${PLACEHOLDER}"]`, []],
    ['a named value that is a SpEL expression', 'value = ["#{props.base}"]', []],
    ['an escape', String.raw`"/a\\b"`, []],
    ['an array of placeholders', `value = ["${PLACEHOLDER}", "#{props.base}"]`, []],
    ['an array with one placeholder', `value = ["/a", "${PLACEHOLDER}"]`, ['GET /a/x']],
    ['an array with one SpEL expression', 'value = ["#{props.base}", "/a"]', ['GET /a/x']],
    ['arrayOf with one SpEL expression', 'path = arrayOf("/a", "#{props.base}")', ['GET /a/x']],
    ['a plain literal', '"/a"', ['GET /a/x']],
  ])('%s on a controller', (_label, argument, expected) => {
    expect(detections(controller(argument), 'provider')).toEqual(expected);
  });

  // [row, the path of the @FeignClient, the consumer routes]; the client prefix is a path too.
  it.each([
    ['a placeholder', `path = "${PLACEHOLDER}"`, []],
    ['a SpEL expression', 'path = "#{props.base}"', []],
    ['a placeholder after a literal segment', `path = "/a/${PLACEHOLDER}"`, []],
    ['a plain literal', 'path = "/a"', ['GET /a/x']],
  ])('%s on a Feign client', (_label, argument, expected) => {
    expect(detections(client(argument), 'consumer')).toEqual(expected);
  });
});
