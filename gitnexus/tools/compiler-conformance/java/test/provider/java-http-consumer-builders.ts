import Parser from 'tree-sitter';
import Java from 'tree-sitter-java';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  extractOkHttpUrlExpression,
  extractStaticPathExpression,
  extractWebClientUriBuilderLambdaPath,
} from '../../../../../dist/core/group/extractors/http-patterns/java-static-path.js';

// Runs against spring-web and OkHttp. Each initializer is a distinct, observable URI.
const program = `import java.net.URI;
import java.util.List;
import java.util.function.Function;
import java.util.function.Supplier;
import okhttp3.HttpUrl;
import org.springframework.web.util.DefaultUriBuilderFactory;
import org.springframework.web.util.UriBuilder;
import org.springframework.web.util.UriComponentsBuilder;
class UriBuilders {
  static String suffix() { return "tail"; }
  public static void main(String[] args) {
    String suffix = suffix();
    HttpUrl replacement = new HttpUrl.Builder().scheme("https").host("h")
        .addPathSegment("old").encodedPath("/new").addPathSegment("leaf").build();
    System.out.println(replacement.encodedPath());
    Function<UriBuilder, URI> conditional = u -> {
      if (args.length != 0) return u.path("/a").build();
      return u.path("/b").build();
    };
    Function<UriBuilder, URI> changed = u -> {
      if (args.length != 0) u.path("/prefix");
      return u.path("/suffix").build();
    };
    URI seed = UriComponentsBuilder.fromUri(URI.create("/start?q=1"))
        .path("/a").pathSegment("b", "c").encode().build().toUri();
    URI simple = UriComponentsBuilder.fromPath("/root").pathSegment("leaf").build().toUri();
    URI emptySeed = UriComponentsBuilder.newInstance().path("/fresh").build().toUri();
    URI variable = UriComponentsBuilder.fromUriString("/vars").pathSegment(suffix).build().toUri();
    URI replaced = UriComponentsBuilder.fromPath("/original").replacePath("/replacement").build().toUri();
    Function<UriBuilder, URI> typed = (UriBuilder u) -> {
      return u.path("/block").queryParam("q", 1).pathSegment("leaf").build();
    };
    Function<UriBuilder, URI> inferred = (u) -> u.scheme("https").host("host").path("/single").build();
    Function<UriBuilder, URI> dynamic = u -> u.path("/vars/").path(suffix).build();
    Function<UriBuilder, URI> replace = u -> u.replacePath("/replacement").build();
    Function<UriBuilder, URI> external = u -> URI.create("/outside");
    Function<UriBuilder, URI> empty = u -> u.build();
    Supplier<URI> supplier = () -> URI.create("/other");
    for (var uri : List.of(seed, simple, emptySeed, variable, replaced, supplier.get()))
      System.out.println(uri.getPath());
    for (var fn : List.of(typed, inferred, dynamic, replace, external, empty, conditional, changed))
      System.out.println(fn.apply(new DefaultUriBuilderFactory().builder()).getPath());
  }
}`;

const parser = new Parser();
parser.setLanguage(Java);
const declarations = parser.parse(program).rootNode.descendantsOfType('variable_declarator');
function initializer(name: string): Parser.SyntaxNode {
  const declaration = declarations.find((d) => d.childForFieldName('name')?.text === name);
  const value = declaration?.childForFieldName('value');
  if (!value) throw new Error(`Missing initializer for ${name}`);
  return value;
}

describe('Java URI builder argument resolution', () => {
  it('resolves literal seeds and segments and declines unknown operations', () => {
    assert.equal(extractStaticPathExpression(initializer('seed')), '/start/a/b/c');
    assert.equal(extractStaticPathExpression(initializer('simple')), '/root/leaf');
    for (const name of ['emptySeed', 'variable', 'replaced']) {
      assert.equal(extractStaticPathExpression(initializer(name)), null);
    }
  });

  it('follows the lambda receiver through Spring path and query methods', () => {
    assert.equal(extractWebClientUriBuilderLambdaPath(initializer('typed')), '/block/leaf');
    assert.equal(extractWebClientUriBuilderLambdaPath(initializer('inferred')), '/single');
    for (const name of ['dynamic', 'replace', 'external', 'empty', 'supplier']) {
      assert.equal(extractWebClientUriBuilderLambdaPath(initializer(name)), null);
    }
  });

  it('replaces preceding OkHttp segments with the complete encoded path', () => {
    assert.equal(extractOkHttpUrlExpression(initializer('replacement')), '/new/leaf');
  });

  // No OkHttp jar exists on the host, so what the client does with a malformed escape was not
  // run. A well-formed escape is kept as written; a `%` that starts no two-digit escape gives no
  // path, which publishes nothing wrong whichever way the client treats it.
  for (const [encodedPath, expected] of [
    ['/a/%41/b', '/a/%41/b/leaf'],
    ['/a/%2f', '/a/%2f/leaf'],
    ['/a/%ZZ', null],
    ['/a/%4', null],
    ['/a/%', null],
  ] as const) {
    it(`reads the OkHttp encoded path ${encodedPath} as ${expected}`, () => {
      const source = `import okhttp3.HttpUrl;
        class C { Object u = new HttpUrl.Builder().scheme("https").host("h")
        .encodedPath("${encodedPath}").addPathSegment("leaf").build(); }`;
      const value = parser
        .parse(source)
        .rootNode.descendantsOfType('variable_declarator')[0]
        ?.childForFieldName('value');
      assert.ok(value);
      assert.equal(extractOkHttpUrlExpression(value), expected);
    });
  }

  it('requires agreement across Spring URI builder returns', () => {
    assert.equal(extractWebClientUriBuilderLambdaPath(initializer('conditional')), null);
    assert.equal(extractWebClientUriBuilderLambdaPath(initializer('changed')), null);
  });

  it('resolves variable segments when their value is supplied by the caller', () => {
    const resolve = (arg: Parser.SyntaxNode) =>
      arg.text === 'suffix' ? 'tail' : extractStaticPathExpression(arg);
    assert.equal(extractStaticPathExpression(initializer('variable'), resolve), '/vars/tail');
    assert.equal(
      extractWebClientUriBuilderLambdaPath(initializer('dynamic'), resolve),
      '/vars/tail',
    );
  });
});

// A path-segment method keeps a slash inside one segment and encodes `/`, `?`, `#` and `%`
// (OkHttp `addPathSegment`, Spring `pathSegment` once `encode()` runs), where the multi-segment
// `addPathSegments` takes its slashes as separators. The source alone does not say whether the
// encoding happens, so a segment with one of those characters gives no path rather than a wrong
// one. javac 21 parses every row; no OkHttp or Spring jar exists on the host, so the encodings
// themselves are documented behaviour of those libraries and were not run.
const ROOT = 'UriComponentsBuilder.fromPath("/root")';
const OK = 'new HttpUrl.Builder().scheme("https").host("h")';
const SEGMENT_ROWS: [
  name: string,
  expression: string,
  resolve: 'spring' | 'okhttp' | 'lambda',
  expected: string | null,
][] = [
  ['a plain Spring segment', `${ROOT}.pathSegment("leaf").build().toUri()`, 'spring', '/root/leaf'],
  [
    'several Spring segments',
    `${ROOT}.pathSegment("a", "b").build().toUri()`,
    'spring',
    '/root/a/b',
  ],
  ['a Spring path with slashes', `${ROOT}.path("/a/b").build().toUri()`, 'spring', '/root/a/b'],
  ['a Spring segment with a slash', `${ROOT}.pathSegment("a/b").build().toUri()`, 'spring', null],
  [
    'a Spring segment with a question mark',
    `${ROOT}.pathSegment("a?b").build().toUri()`,
    'spring',
    null,
  ],
  ['a Spring segment with a hash', `${ROOT}.pathSegment("a#b").build().toUri()`, 'spring', null],
  [
    'a Spring segment with a percent',
    `${ROOT}.pathSegment("a%2Fb").build().toUri()`,
    'spring',
    null,
  ],
  [
    'a Spring segment after a plain one',
    `${ROOT}.pathSegment("ok", "a/b").build().toUri()`,
    'spring',
    null,
  ],
  ['a lambda segment with a slash', 'u -> u.pathSegment("a/b").build()', 'lambda', null],
  ['a plain lambda segment', 'u -> u.pathSegment("leaf").build()', 'lambda', '/leaf'],
  ['a plain OkHttp segment', `${OK}.addPathSegment("leaf").build()`, 'okhttp', '/leaf'],
  ['an OkHttp segment with a slash', `${OK}.addPathSegment("a/b").build()`, 'okhttp', null],
  ['an OkHttp segment with a question mark', `${OK}.addPathSegment("a?b").build()`, 'okhttp', null],
  [
    'an OkHttp encoded segment with a percent',
    `${OK}.addEncodedPathSegment("a%2Fb").build()`,
    'okhttp',
    null,
  ],
  ['OkHttp segments split on slashes', `${OK}.addPathSegments("a/b").build()`, 'okhttp', '/a/b'],
  ['OkHttp segments with a backslash', `${OK}.addPathSegments("a\\\\b").build()`, 'okhttp', null],
  ['OkHttp segments with a hash', `${OK}.addPathSegments("a#b").build()`, 'okhttp', null],
];

const FOLDERS = {
  spring: (node: Parser.SyntaxNode) => extractStaticPathExpression(node),
  okhttp: (node: Parser.SyntaxNode) => extractOkHttpUrlExpression(node),
  lambda: (node: Parser.SyntaxNode) => extractWebClientUriBuilderLambdaPath(node),
};

describe('Java path-segment arguments keep the shape of the request', () => {
  const parseExpression = (expression: string): Parser.SyntaxNode => {
    const tree = parser.parse(`class T { Object x = ${expression}; }`);
    const value = tree.rootNode
      .descendantsOfType('variable_declarator')[0]
      ?.childForFieldName('value');
    if (!value) throw new Error(`Missing expression ${expression}`);
    return value;
  };
  for (const [name, expression, resolve, expected] of SEGMENT_ROWS) {
    it(name, () => {
      const node = parseExpression(expression);
      const folded = FOLDERS[resolve](node);
      assert.equal(folded, expected);
    });
  }
});
