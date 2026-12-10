import assert from 'node:assert/strict';
import Parser from 'tree-sitter';
import Java from 'tree-sitter-java';
import { it } from 'node:test';
import { JAVA_HTTP_PLUGIN } from '../../../../../dist/core/group/extractors/http-patterns/java.js';

// Standalone JDK fixtures. The clients print requests, while the lookalike methods do nothing.
const integerProgram = `class HttpGet { HttpGet(String url) { System.out.println(url); } }
class Numbers {
  public static void main(String[] args) {
    new HttpGet("/hex/" + 0x10);
    new HttpGet("/decimal/" + 1_000);
    new HttpGet("/long/" + 5L);
    new HttpGet("/signed/" + 0xffffffff);
    new HttpGet("/wide/" + 0x7fff_ffff_ffff_ffffL);
    new HttpGet("/octal/" + 010);
    new HttpGet("/binary/" + 0b101);
    new HttpGet(1 + 2 + "/api");
    new HttpGet(2147483647 + 1 + "/overflow");
    new HttpGet(2147483647 + 1L + "/promoted");
    new HttpGet("/after/" + 1 + 2);
    int number = args.length;
    new HttpGet(number + 2 + "/runtime");
    new HttpGet(5 - 2 + "/subtract");
    new HttpGet("/query?limit=" + number);
  }
}`;

const receiverProgram = `class WebClient {
  String base;
  static WebClient create(String base) { var c = new WebClient(); c.base = base; return c; }
  WebClient get() { return this; }
  void uri(String path) { System.out.println(base + path); }
}
class RestTemplate { void getForObject(String path, Class<?> type) { System.out.println(path); } }
class Request { static class Builder { void url(String path) { System.out.println(path); } } }
enum HttpMethod { GET }
class Fake implements AutoCloseable {
  public void close() {}
  Fake get() { return this; } void uri(String path) {} void url(String path) {}
  void getForObject(String path, Class<?> type) {}
  void exchange(String path, HttpMethod method, Object body, Class<?> type) {}
  Fake method(HttpMethod method) { return this; }
}
class Clients {
  void real(WebClient wc, RestTemplate rt, Request.Builder b) {
    wc.get().uri("/real/web"); rt.getForObject("/real/rest", String.class); b.url("/real/ok");
  }
  void fake(Fake wc, Fake rt, Fake b) {
    wc.get().uri("/fake/web"); rt.getForObject("/fake/rest", String.class); b.url("/fake/ok");
    wc.method(HttpMethod.GET).uri("/fake/method"); rt.exchange("/fake/exchange", HttpMethod.GET, null, String.class);
  }
  void fields() {
    webClient.get().uri("/before");
    { var webClient = new Fake(); webClient.get().uri("/fake/local");
      this.webClient.get().uri("/explicit"); }
    webClient.get().uri("/after");
    webClient.get().uri(1 + 2 + "/api");
  }
  void unrelated() { String webClient; webClient = "other"; }
  void localScopes() {
    for (Fake webClient : new Fake[]{ new Fake() }) webClient.get().uri("/fake/loop");
    for (var webClient = new Fake();;) { webClient.get().uri("/fake/init"); break; }
    java.util.List.of(new Fake()).forEach(webClient -> webClient.get().uri("/fake/lambda"));
    java.util.function.BiConsumer<Fake,Fake> op = (webClient, other) -> webClient.get().uri("/fake/pair");
    op.accept(new Fake(), new Fake());
    try (var webClient = new Fake()) { webClient.get().uri("/fake/resource"); }
    webClient.get().uri("/outside");
  }
  record Holder(WebClient wc) { void send() { this.wc.get().uri("/record"); } }
  static class Other { void ignore(Fake wc) { wc.get().uri("/fake/other"); } }
  final WebClient webClient = WebClient.create("https://host/v1");
  public static void main(String[] args) {
    var c = new Clients(); c.real(WebClient.create(""), new RestTemplate(), new Request.Builder());
    var f = new Fake(); c.fake(f,f,f); c.fields(); c.unrelated(); c.localScopes();
    new Holder(WebClient.create("")).send(); new Other().ignore(f);
  }
}`;

// The Spring URI builders in this fixture are the real spring-web API. The
// client stubs print the path after Spring has built the URI.
const builderProgram = `import java.net.URI;
import java.util.function.Function;
import org.springframework.web.util.DefaultUriBuilderFactory;
import org.springframework.web.util.UriBuilder;
import org.springframework.web.util.UriComponentsBuilder;
class WebClient {
  WebClient get() { return this; }
  void uri(Function<UriBuilder, URI> fn) {
    System.out.println(fn.apply(new DefaultUriBuilderFactory().builder()).getPath());
  }
}
class RestTemplate {
  void getForObject(URI uri, Class<?> type) { System.out.println(uri.getPath()); }
}
class RestTemplateBuilder {
  RestTemplateBuilder configure() { return this; }
  RestTemplate build() { return new RestTemplate(); }
}
class Builders {
  public static void main(String[] args) {
    var client = new RestTemplateBuilder().configure().build();
    URI path = UriComponentsBuilder.fromUri(URI.create("/seed?old=1"))
        .path("/a").pathSegment("b", "c").encode().build().toUri();
    client.getForObject(path, String.class);
    client.getForObject(UriComponentsBuilder.fromUriString("/uri").pathSegment("d").build().toUri(), String.class);
    var wc = new WebClient();
    WebClient web = wc;
    web.get().uri((UriBuilder u) -> { return u.path("/block").pathSegment("tail").queryParam("q", 1).build(); });
    web.get().uri((u) -> u.scheme("https").host("host").port(80).path("/parens").build());
  }
}`;

function consumerPaths(source: string): string[] {
  const parser = new Parser();
  parser.setLanguage(Java);
  return JAVA_HTTP_PLUGIN.scan(parser.parse(source))
    .filter((d) => d.role === 'consumer')
    .map((d) => d.path)
    .sort();
}

it('folds Java integral addition before string concatenation and widens int to long', () => {
  assert.deepEqual(
    consumerPaths(integerProgram),
    [
      '/hex/16',
      '/decimal/1000',
      '/long/5',
      '/signed/-1',
      '/wide/9223372036854775807',
      '/octal/8',
      '/binary/5',
      '3/api',
      '-2147483648/overflow',
      '2147483648/promoted',
      '/after/12',
      '/query?limit=${param}',
    ].sort(),
  );
});

it('binds clients and base URL writes to the visible declaration, including this.field', () => {
  assert.deepEqual(
    consumerPaths(receiverProgram),
    [
      '/real/web',
      '/real/rest',
      '/real/ok',
      'https://host/v1/before',
      'https://host/v1/explicit',
      'https://host/v1/after',
      'https://host/v13/api',
      'https://host/v1/outside',
      '/record',
    ].sort(),
  );
});

it('retains a base on same-value writes and honors an absolute URI after rebinding', () => {
  const source = `import org.springframework.web.util.DefaultUriBuilderFactory;
class WebClient {
  final DefaultUriBuilderFactory uris;
  WebClient(String base) { uris = new DefaultUriBuilderFactory(base); }
  static WebClient create(String base) { return new WebClient(base); }
  static WebClient create() { return new WebClient(""); }
  static class Builder { WebClient build() { return WebClient.create(); } }
  static Builder builder() { return new Builder(); }
  WebClient get() { return this; } void uri(String path) { System.out.println(uris.expand(path)); }
}
class Fake {
  static class Builder { Fake build() { return new Fake(); } }
  static Builder builder() { return new Builder(); }
  Fake get() { return this; } void uri(String path) {}
}
class Request { static class Builder { void url(String path) { System.out.println(path); } } }
class Rebound {
  static final String BASE = "https://host/v1";
  static final String ABSOLUTE = "https://fixed/overrides";
  WebClient wc = ((WebClient.create(BASE)));
  void send() {
    this.wc = WebClient.create(BASE); this.wc.get().uri("/same");
    var local = ((WebClient.create(BASE)));
    local = WebClient.create(BASE); local.get().uri("/local");
    var changing = WebClient.create(BASE);
    changing = WebClient.create("https://host/v2"); changing.get().uri(ABSOLUTE);
    var plain = WebClient.create(); plain.get().uri("/plain");
    WebClient.builder().build().get().uri("/factory");
    var unrelated = Fake.builder().build(); unrelated.get().uri("/fake");
    var builder = new Request.Builder(); builder.url("/ok");
  }
  void other(Fake local) { local.get().uri("/fake/local"); }
  public static void main(String[] args) {
    var client = new Rebound(); client.send(); client.other(new Fake());
  }
}`;
  assert.deepEqual(consumerPaths(source), [
    '/factory',
    '/ok',
    '/plain',
    'https://fixed/overrides',
    'https://host/v1/local',
    'https://host/v1/same',
  ]);
});

it('preserves URI seeds, path segments and typed or inferred builder lambdas', () => {
  assert.deepEqual(consumerPaths(builderProgram), [
    '/block/tail',
    '/parens',
    '/seed/a/b/c',
    '/uri/d',
  ]);
});
