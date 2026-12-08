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
