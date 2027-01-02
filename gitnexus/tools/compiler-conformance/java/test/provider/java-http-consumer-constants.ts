import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, beforeEach, afterEach } from 'node:test';
import { compareCodeUnits } from '../../../../../src/lib/utils.js';
import { normalizeConsumerPath } from '../../../../../dist/core/group/extractors/http-route-extractor.js';
import { extractHttpContracts } from '../http-consumer-fixture.js';

describe('Java imperative HTTP consumer constant and concat resolution (#1870)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-java-constants-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('resolves same-class constants, cross-file constants, and constant+variable concats across all 5 clients', async () => {
    const dir = path.join(tmpDir, 'const-consumers');
    fs.mkdirSync(path.join(dir, 'src/main/java/com/example'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'src/main/java/com/example/ApiUrls.java'),
      `package com.example;

public final class ApiUrls {
  public static final String BASE_URL = "https://users.example.com";
  public static final String ORDERS_PATH = "/api/orders";
  public static final String FULL_ORDERS = BASE_URL + ORDERS_PATH;
  public static final String SUBMIT_ORDERS = FULL_ORDERS + "/submit";
  public static final String UNRELATED_CONST = "/api/never-called";
}
`,
    );

    fs.writeFileSync(
      path.join(dir, 'src/main/java/com/example/ConsumerService.java'),
      `package com.example;

import java.net.URI;
import java.net.http.HttpRequest;
import okhttp3.Request;
import org.apache.http.client.methods.HttpGet;
import org.apache.http.client.methods.HttpPost;
import org.springframework.http.HttpMethod;
import org.springframework.web.client.RestTemplate;
import org.springframework.web.reactive.function.client.WebClient;
import static com.example.ApiUrls.BASE_URL;

public class ConsumerService {
  private static final String USERS_PATH = "/api/users";
  private static final String LOCAL_USERS_FULL = BASE_URL + USERS_PATH;

  private final RestTemplate client;
  private final WebClient http;

  public ConsumerService(RestTemplate client, WebClient http) {
    this.client = client;
    this.http = http;
  }

  public void callAll(String id) {
    // Same-class + cross-file constant concat
    client.getForObject(LOCAL_USERS_FULL, String.class);
    // Cross-file constant + dynamic path param
    client.exchange(BASE_URL + "/api/users/" + id, HttpMethod.DELETE, null, String.class);
    // Qualified class constant + numeric literal segment
    http.get().uri(ApiUrls.BASE_URL + "/api/items/" + 42 + "/details").retrieve();
    // Cross-file folded constant on WebClient long form
    http.method(HttpMethod.PUT).uri(ApiUrls.FULL_ORDERS).retrieve();
    // OkHttp constant + dynamic param
    new Request.Builder().url(BASE_URL + "/api/okhttp/" + id + "/status").get().build();
    // Java HttpClient with URI.create(constant + concat)
    HttpRequest.newBuilder().uri(URI.create(ApiUrls.FULL_ORDERS)).POST(HttpRequest.BodyPublishers.noBody()).build();
    // Apache HttpClient constructors with constant and concat
    new HttpGet(BASE_URL + USERS_PATH + "/" + id);
    new HttpPost(ApiUrls.SUBMIT_ORDERS);
  }
}
`,
    );

    const contracts = await extractHttpContracts(dir);
    const consumers = contracts.filter((c) => c.role === 'consumer');
    const keys = new Set(consumers.map((c) => `${c.meta.framework}:${c.contractId}`));

    assert.ok(keys.has('spring-rest-template:http::GET::/api/users'));
    assert.ok(keys.has('spring-rest-template:http::DELETE::/api/users/{param}'));
    assert.ok(keys.has('spring-web-client:http::GET::/api/items/{param}/details'));
    assert.ok(keys.has('spring-web-client:http::PUT::/api/orders'));
    assert.ok(keys.has('okhttp:http::GET::/api/okhttp/{param}/status'));
    assert.ok(keys.has('java-http-client:http::POST::/api/orders'));
    assert.ok(keys.has('apache-http-client:http::GET::/api/users/{param}'));
    assert.ok(keys.has('apache-http-client:http::POST::/api/orders/submit'));

    // Unrelated constant must never emit a contract.
    assert.equal(
      consumers.some((c) => c.contractId.includes('never-called')),
      false,
    );
  });

  it('resolves a constant through a package import, with or without other classes in the package', async () => {
    const consumer = (name: string) => `package com.example.web;
import com.example.paths.*;
import org.springframework.web.client.RestTemplate;
public class ${name} {
  String call(RestTemplate rest) { return rest.getForObject(Paths.ORDERS, String.class); }
}
`;
    for (const sibling of [false, true]) {
      const dir = path.join(tmpDir, `package-import-${sibling}`);
      const write = (rel: string, source: string) => {
        const file = path.join(dir, 'src/main/java/com/example', rel);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, source);
      };
      write(
        'paths/Paths.java',
        'package com.example.paths;\npublic class Paths { public static final String ORDERS = "/api/orders"; }\n',
      );
      write('web/Caller.java', consumer('Caller'));
      // A constant of the package adds its class to the names the caller can use.
      if (sibling)
        write(
          'web/Local.java',
          'package com.example.web;\nclass Local { static final String X = "/x"; }\n',
        );
      const contracts = await extractHttpContracts(dir);
      assert.deepEqual(
        contracts.filter((c) => c.role === 'consumer').map((c) => c.contractId),
        ['http::GET::/api/orders'],
        `sibling: ${sibling}`,
      );
    }
  });

  it('leaves out a call whose class can inherit a type of the imported name', async () => {
    const root = path.join(tmpDir, 'src/main/java/com/example');
    const files = {
      'paths/Paths.java':
        'package com.example.paths;\npublic class Paths { public static final String ORDERS = "/imported"; }\n',
      'web/Base.java':
        'package com.example.web;\nclass Base { static class Paths { static final String ORDERS = "/inherited"; } }\n',
    };
    const caller = (name: string, header: string) => `package com.example.web;
import com.example.paths.*;
import org.springframework.web.client.RestTemplate;
class ${name} ${header} {
  String call(RestTemplate rest) { return rest.getForObject(Paths.ORDERS, String.class); }
}
`;
    for (const [rel, source] of Object.entries({
      ...files,
      'web/Free.java': caller('Free', ''),
      'web/Sub.java': caller('Sub', 'extends Base'),
    })) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), source);
    }
    const consumers = (await extractHttpContracts(tmpDir)).filter((c) => c.role === 'consumer');
    assert.deepEqual(
      consumers.map((c) => [c.contractId, path.basename(c.symbolRef.filePath)]),
      [['http::GET::/imported', 'Free.java']],
    );
  });

  it('rejects unsupported runtime expressions and ambiguous partial concats conservatively', async () => {
    const dir = path.join(tmpDir, 'const-negative');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'src/DynamicService.java'),
      `package com.example;

import java.net.URI;
import java.net.http.HttpRequest;
import okhttp3.Request;
import org.apache.http.client.methods.HttpGet;
import org.springframework.web.client.RestTemplate;
import org.springframework.web.reactive.function.client.WebClient;

public class DynamicService {
  private String computeId() { return "1"; }

  public void callDynamic(RestTemplate client, WebClient http, String runtimeUrl, String version) {
    client.getForObject(runtimeUrl, String.class);
    client.getForObject("/api/v" + version, String.class);
    http.get().uri("/api/users/" + computeId()).retrieve();
    new Request.Builder().url(runtimeUrl).build();
    HttpRequest.newBuilder(URI.create(runtimeUrl)).GET().build();
    new HttpGet(runtimeUrl);
    new HttpGet(runtimeUrl + "relative-no-slash");
  }
}
`,
    );

    const contracts = await extractHttpContracts(dir);
    const consumers = contracts.filter((c) => c.role === 'consumer');
    assert.equal(consumers.length, 0);
  });
  // javac: `case x:` accepts a `final` String or `final var` initialised with a constant
  // expression, a `static final` or `final` field, and a concatenation of such constants. It
  // rejects a non-final local, a reassigned local and a `final` one set from a runtime value
  // ("constant string expression required"), so only the first group may be folded.
  it('folds final String locals and fields that hold constant expressions, and no other local', async () => {
    const dir = path.join(tmpDir, 'final-constants');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'src/FinalClient.java'),
      `import org.springframework.web.client.RestTemplate;

class FinalClient {
  final String instancePath = "/api/instance-field/1";
  private final String base = "/api/base";

  void run(RestTemplate restTemplate, boolean other) {
    final String constantPath = "/api/final-users/1";
    final String joined = constantPath + "/details";
    final var finalVar = "/api/final-var/1";
    String dynamicPath = "/api/dynamic-users/99";
    String path = "/api/first";
    if (other) path = "/api/second";
    final String chosen = other ? "/api/chosen-a" : "/api/chosen-b";
    var plainVar = "/api/plain-var/1";
    restTemplate.getForObject(constantPath, String.class);
    restTemplate.getForObject(joined, String.class);
    restTemplate.getForObject(finalVar, String.class);
    restTemplate.getForObject(instancePath, String.class);
    restTemplate.getForObject(base + "/field-concat", String.class);
    restTemplate.getForObject(dynamicPath, String.class);
    restTemplate.getForObject(path, String.class);
    restTemplate.getForObject(chosen, String.class);
    restTemplate.getForObject(plainVar, String.class);
  }
}
`,
    );

    const contracts = await extractHttpContracts(dir);
    const ids = contracts
      .filter((c) => c.role === 'consumer')
      .map((c) => c.contractId)
      .sort(compareCodeUnits);

    assert.deepEqual(ids, [
      'http::GET::/api/base/field-concat',
      'http::GET::/api/final-users/{param}',
      'http::GET::/api/final-users/{param}/details',
      'http::GET::/api/final-var/{param}',
      'http::GET::/api/instance-field/{param}',
    ]);
  });
});

// A simple name resolves to the innermost declaration in scope (JLS 6.4.1, 6.4): a local variable,
// parameter, lambda parameter or catch parameter hides a field of the same name, `this.x` always
// names the field, and a local is in scope only from its declarator on, inside its own block.
// Only a `final` variable of type String with a constant initializer is a constant variable
// (JLS 4.12.4). javac 21 ran every row below, with `RestTemplate.getForObject` printing its URL
// and `case NAME:` accepting exactly the constant variables, and printed the value in `sent`.
// An extractor that cannot prove a name refuses it, so `expected` may omit a URL javac sends
// (marked below) but never names one the program does not send.
interface NameRow {
  name: string;
  members?: string;
  params?: string;
  body: string;
  expected: string[];
  /** What javac's run sends; differs from `expected` only where the extractor must refuse. */
  sent: string[];
}

// `endpoint = x;` assigns the field only when no local, parameter, lambda, catch, pattern or loop
// variable named `endpoint` is in scope at that statement (JLS 6.4.1); `this.endpoint = x;` always
// assigns the field. javac 21 is the oracle: the same statement on a `final` field is rejected
// ("cannot assign a value to final variable") exactly in the rows that write the field, and
// compiles in the rows where a variable hides it. A write to the field makes it no constant.
// A pattern variable is not implicitly final (JEP 394, Java 16; JLS 14.30.1), so a write to one
// compiles (`instanceof final String e` is what javac rejects): javac 21 compiled every row of
// NAME_ROWS, and the pattern rows print the URL noted in `sent`.
const FIELD_MEMBERS = 'static final String BASE = "/api"; String endpoint = BASE + "/field";';
const READ_FIELD = 'restTemplate.getForObject(this.endpoint, String.class);';

const fieldRow = (
  name: string,
  statement: string,
  expected: string[],
  sent: string[],
  params = '',
  nested = '',
): NameRow => ({
  name,
  members: `${FIELD_MEMBERS} ${nested}`,
  params,
  body: `${statement} ${READ_FIELD}`,
  expected,
  sent,
});

const HIDDEN = ['http::GET::/api/field'];
const WRITTEN: string[] = [];
const FIELD_WRITE_ROWS: NameRow[] = [
  fieldRow(
    'a write to a local of the field name leaves the field constant',
    'String endpoint = "/api/a"; endpoint = "/api/b";',
    HIDDEN,
    ['/api/field'],
  ),
  fieldRow(
    'a write to a parameter of the field name leaves the field constant',
    'endpoint = "/api/b";',
    HIDDEN,
    ['/api/field'],
    ', String endpoint',
  ),
  fieldRow(
    'a write to a lambda parameter of the field name leaves the field constant',
    'java.util.function.Function<String, String> f = endpoint -> { endpoint = "/api/b"; return endpoint; };',
    HIDDEN,
    ['/api/field'],
  ),
  fieldRow(
    'a write to a catch parameter of the field name leaves the field constant',
    'try { throw new RuntimeException(); } catch (RuntimeException endpoint) { endpoint = null; }',
    HIDDEN,
    ['/api/field'],
  ),
  fieldRow(
    'a write to a pattern variable of the field name leaves the field constant',
    'Object o = "x"; if (o instanceof String endpoint) { endpoint = "/api/b"; }',
    HIDDEN,
    ['/api/field'],
  ),
  fieldRow(
    'a write to a for variable of the field name leaves the field constant',
    'for (String endpoint = "/api/a"; endpoint.length() < 7; endpoint = endpoint + "x") { }',
    HIDDEN,
    ['/api/field'],
  ),
  fieldRow(
    'a write to an enhanced-for variable of the field name leaves the field constant',
    'for (String endpoint : java.util.List.of("/api/each")) { endpoint = "/api/b"; }',
    HIDDEN,
    ['/api/field'],
  ),
  fieldRow(
    'a write to a local of an inner block leaves the field constant',
    '{ String endpoint = "/api/a"; endpoint = "/api/b"; }',
    HIDDEN,
    ['/api/field'],
  ),
  fieldRow(
    'a write by the simple name with nothing hiding it writes the field',
    'endpoint = "/api/b";',
    WRITTEN,
    ['/api/b'],
  ),
  fieldRow('a compound write by the simple name writes the field', 'endpoint += "/b";', WRITTEN, [
    '/api/field/b',
  ]),
  fieldRow(
    'this.x writes the field although a local hides the simple name',
    'String endpoint = "/api/a"; this.endpoint = "/api/b";',
    WRITTEN,
    ['/api/b'],
  ),
  fieldRow(
    'a pattern variable out of scope does not hide the field',
    'Object o = "x"; if (o instanceof String endpoint) { } endpoint = "/api/b";',
    WRITTEN,
    ['/api/b'],
  ),
  fieldRow(
    'a local declared after the write does not hide the field',
    'endpoint = "/api/b"; String endpoint = "/api/a";',
    WRITTEN,
    ['/api/b'],
  ),
  fieldRow(
    'a local of a closed block does not hide the field',
    '{ String endpoint = "/api/a"; } endpoint = "/api/b";',
    WRITTEN,
    ['/api/b'],
  ),
  fieldRow(
    'a for variable out of scope does not hide the field',
    'for (String endpoint = "/api/a"; endpoint.isEmpty(); ) { } endpoint = "/api/b";',
    WRITTEN,
    ['/api/b'],
  ),
  fieldRow(
    'a catch parameter out of scope does not hide the field',
    'try { } catch (RuntimeException endpoint) { } endpoint = "/api/b";',
    WRITTEN,
    ['/api/b'],
  ),
  fieldRow(
    'a write to a pattern variable in a conjunction leaves the field constant',
    'Object o = "x"; if (o instanceof String endpoint && endpoint.length() > 0) { endpoint = "/api/b"; }',
    HIDDEN,
    ['/api/field'],
  ),
  fieldRow(
    'a pattern variable of a negated condition does not hide the field in the then branch',
    'Object o = "x"; if (!(o instanceof String endpoint)) { endpoint = "/api/b"; }',
    WRITTEN,
    ['/api/field'],
  ),
  fieldRow(
    'a pattern variable of a disjunction does not hide the field in the then branch',
    'Object o = "x"; if (o instanceof String endpoint || o == null) { endpoint = "/api/b"; }',
    WRITTEN,
    ['/api/b'],
  ),
  fieldRow(
    'a loop variable does not hide the field in the iterable expression',
    'for (String endpoint : java.util.List.of(endpoint = "/api/b")) { }',
    WRITTEN,
    ['/api/b'],
  ),
  {
    name: 'a write to a record pattern variable of the field name leaves the field constant',
    members: `${FIELD_MEMBERS} record P(int a, String b) {}`,
    body: `Object o = new P(1, "x"); if (o instanceof P(int a, String endpoint)) { endpoint = "/api/b"; } ${READ_FIELD}`,
    expected: HIDDEN,
    sent: ['/api/field'],
  },
  {
    name: 'a component of a nested record named like the field leaves the field constant',
    members: `${FIELD_MEMBERS} record Q(String endpoint) {}`,
    body: READ_FIELD,
    expected: HIDDEN,
    sent: ['/api/field'],
  },
  {
    name: 'a write to a local of an instance initializer leaves the field constant',
    members: `${FIELD_MEMBERS} { String endpoint = "/api/a"; endpoint = "/api/b"; }`,
    body: READ_FIELD,
    expected: HIDDEN,
    sent: ['/api/field'],
  },
  {
    name: 'a write to a local of a static initializer leaves the field constant',
    members: `${FIELD_MEMBERS} static { String endpoint = "/api/a"; endpoint = "/api/b"; }`,
    body: READ_FIELD,
    expected: HIDDEN,
    sent: ['/api/field'],
  },
  {
    name: 'a write by the simple name in an instance initializer writes the field',
    members: `${FIELD_MEMBERS} { endpoint = "/api/b"; }`,
    body: READ_FIELD,
    expected: WRITTEN,
    sent: ['/api/b'],
  },
  {
    name: 'this.x written in a method does not make a local of that name dynamic',
    members: FIELD_MEMBERS,
    body: 'String endpoint = BASE + "/local"; this.endpoint = "/api/b"; restTemplate.getForObject(endpoint, String.class); restTemplate.getForObject(this.endpoint, String.class);',
    expected: ['http::GET::/api/local'],
    sent: ['/api/local', '/api/b'],
  },
];

// A local declared inside a branch, loop or try block is in scope in that block only, so the
// URL its declarator gives is the URL wherever the block reads it, whether or not the branch
// runs: a call made under a condition is linked. A name that is also used outside the block may
// name a field or another variable there, so the extractor refuses it (never a URL javac does
// not send). javac 21 ran every row with `restTemplate != null` as the true condition.
const BRANCH_MEMBERS = 'static final String BASE = "/api"; String url = BASE + "/field";';
const IN_BRANCH = 'if (restTemplate != null) {';

const BRANCH_LOCAL_ROWS: NameRow[] = [
  {
    name: 'a local of an if block gives its URL in the block',
    members: BRANCH_MEMBERS,
    body: `${IN_BRANCH} String own = BASE + "/branch"; restTemplate.getForObject(own, String.class); }`,
    expected: ['http::GET::/api/branch'],
    sent: ['/api/branch'],
  },
  {
    name: 'a local of a loop body gives its URL in the body',
    members: BRANCH_MEMBERS,
    body: 'for (int i = 0; i < 1; i++) { String own = BASE + "/loop"; restTemplate.getForObject(own, String.class); }',
    expected: ['http::GET::/api/loop'],
    sent: ['/api/loop'],
  },
  {
    name: 'a local of a try block gives its URL in the block',
    members: BRANCH_MEMBERS,
    body: 'try { String own = BASE + "/try"; restTemplate.getForObject(own, String.class); } finally { }',
    expected: ['http::GET::/api/try'],
    sent: ['/api/try'],
  },
  {
    name: 'a local of an if block does not give its URL to the field of that name outside it',
    members: BRANCH_MEMBERS,
    body: `${IN_BRANCH} String url = BASE + "/branch"; } restTemplate.getForObject(url, String.class);`,
    expected: [],
    sent: ['/api/field'],
  },
  {
    name: 'a use before the declaration in the block names the field',
    members: BRANCH_MEMBERS,
    body: `${IN_BRANCH} restTemplate.getForObject(url, String.class); String url = BASE + "/branch"; }`,
    expected: [],
    sent: ['/api/field'],
  },
  {
    name: 'a name declared in two branches gives no URL',
    members: BRANCH_MEMBERS,
    body: `${IN_BRANCH} String own = BASE + "/one"; restTemplate.getForObject(own, String.class); } else { String own = BASE + "/two"; restTemplate.getForObject(own, String.class); }`,
    expected: [],
    sent: ['/api/one'],
  },
  {
    name: 'a field read in the declarator of a branch local is not the local',
    members: BRANCH_MEMBERS,
    body: `${IN_BRANCH} String url = this.url + "/x"; restTemplate.getForObject(url, String.class); }`,
    expected: [],
    sent: ['/api/field/x'],
  },
];

// A local declared in any block is in scope from its declarator to the end of that block (JLS
// 6.4), whatever form the block takes: a bare block, a labeled block, a `synchronized` block, a
// `switch` rule block or group, an anonymous class body. A use after the block names the field,
// and a lambda body is a block of its own. The rows below put the block local and the field under
// one name; javac 21 ran each form with a `RestTemplate.getForObject` that prints its argument:
// the use inside the block printed the local's URL, the use after it the field's URL. The
// extractor keeps one value per name for a method, so a name read outside its block is refused
// (never the local's URL for the field); a name read in its block only is linked.
interface BlockForm {
  name: string;
  open: string;
  close: string;
  /** A lambda body keeps its locals out of the method's map: the field is read after it. */
  isLambdaBody: boolean;
}

const BLOCK_FORMS: BlockForm[] = [
  { name: 'a bare block', open: '{', close: '}', isLambdaBody: false },
  { name: 'a labeled block', open: 'lbl: {', close: '}', isLambdaBody: false },
  { name: 'a synchronized block', open: 'synchronized (this) {', close: '}', isLambdaBody: false },
  {
    name: 'a switch rule block',
    open: 'switch (1) { default -> {',
    close: '} }',
    isLambdaBody: false,
  },
  {
    name: 'a switch group block',
    open: 'switch (1) { case 1: {',
    close: '} }',
    isLambdaBody: false,
  },
  { name: 'a lambda body', open: 'Runnable r = () -> {', close: '}; r.run();', isLambdaBody: true },
];

const FIELD_ID = 'http::GET::/api/field';
const readUrl = (name: string): string => `restTemplate.getForObject(${name}, String.class);`;

const BLOCK_LOCAL_ROWS: NameRow[] = BLOCK_FORMS.flatMap((form): NameRow[] => [
  {
    name: `a local of ${form.name} gives its URL in the block`,
    members: BRANCH_MEMBERS,
    body: `${form.open} String own = BASE + "/block"; ${readUrl('own')} ${form.close}`,
    expected: form.isLambdaBody ? [] : ['http::GET::/api/block'],
    sent: ['/api/block'],
  },
  {
    name: `a local of ${form.name} does not give its URL to the field of that name after it`,
    members: BRANCH_MEMBERS,
    body: `${form.open} String url = BASE + "/block"; ${form.close} ${readUrl('url')}`,
    expected: form.isLambdaBody ? [FIELD_ID] : [],
    sent: ['/api/field'],
  },
  {
    name: `a name read in ${form.name} and after it gives no URL`,
    members: BRANCH_MEMBERS,
    body: `${form.open} String url = BASE + "/block"; ${readUrl('url')} ${form.close} ${readUrl('url')}`,
    expected: form.isLambdaBody ? [FIELD_ID] : [],
    sent: ['/api/block', '/api/field'],
  },
]);

const BLOCK_NAME_ROWS: NameRow[] = [
  ...BLOCK_LOCAL_ROWS,
  {
    name: 'a URI local of a bare block does not give its URL to the URI field after it',
    members: 'static final String BASE = "/api"; URI url = URI.create(BASE + "/field");',
    body: `{ URI url = URI.create(BASE + "/block"); } ${readUrl('url')}`,
    expected: [],
    sent: ['/api/field'],
  },
  {
    name: 'a name declared again in a second block gives no URL',
    members: BRANCH_MEMBERS,
    body: `{ String url = BASE + "/one"; ${readUrl('url')} } { String url = BASE + "/two"; ${readUrl('url')} } ${readUrl('url')}`,
    expected: [],
    sent: ['/api/one', '/api/two', '/api/field'],
  },
  {
    name: 'a local of a block in a constructor does not give its URL to the field of that name after it',
    members: `${BRANCH_MEMBERS} Row(RestTemplate restTemplate) { { String url = BASE + "/block"; } ${readUrl('url')} }`,
    body: '',
    expected: [],
    sent: ['/api/field'],
  },
  {
    name: 'a try-with-resources variable out of scope does not hide the field',
    members: BRANCH_MEMBERS,
    body: `try (java.io.StringReader url = new java.io.StringReader("x")) { } ${readUrl('url')}`,
    expected: [FIELD_ID],
    sent: ['/api/field'],
  },
  {
    name: 'a catch parameter out of scope does not hide the field',
    members: BRANCH_MEMBERS,
    body: `try { } catch (RuntimeException url) { } ${readUrl('url')}`,
    expected: [FIELD_ID],
    sent: ['/api/field'],
  },
  {
    name: 'a field of an anonymous class does not give its URL to the field of that name after it',
    members: BRANCH_MEMBERS,
    body: `new Object() { String url = BASE + "/anon"; }; ${readUrl('url')}`,
    expected: [],
    sent: ['/api/field'],
  },
];

// `this` names the instance of the innermost enclosing class body (JLS 15.8.3): an anonymous class,
// a local or member class, record or enum, and an enum constant body each have their own, while a
// lambda body and the arguments of an anonymous class creation have the enclosing one. `Row.this.x`
// names the field of Row explicitly (JLS 15.8.4), and a simple name reaches the outer field from a
// nested class (JLS 6.4.1) when nothing nearer declares it. javac 21 ran every row twice: with the
// field `final`, it rejects ("cannot assign a value to final variable") exactly the rows that write
// the outer field; the rows that leave it constant compile and send /api/field.
const NESTED_WRITE_ROWS: NameRow[] = [
  fieldRow(
    'an anonymous class initializer writing its own field leaves the outer field constant',
    'new Object() { String endpoint; { this.endpoint = "/api/b"; } };',
    HIDDEN,
    ['/api/field'],
    '',
    '',
  ),
  fieldRow(
    'an anonymous class method writing its own field leaves the outer field constant',
    'new Object() { String endpoint; void set() { this.endpoint = "/api/b"; } }.set();',
    HIDDEN,
    ['/api/field'],
    '',
    '',
  ),
  fieldRow(
    'a local class writing its own field leaves the outer field constant',
    'class Local { String endpoint; void set() { this.endpoint = "/api/b"; } } new Local().set();',
    HIDDEN,
    ['/api/field'],
    '',
    '',
  ),
  fieldRow(
    'a lambda in an anonymous class writing the anonymous class field leaves the outer field constant',
    'new Object() { String endpoint; void set() { Runnable r = () -> { this.endpoint = "/api/b"; }; r.run(); } }.set();',
    HIDDEN,
    ['/api/field'],
    '',
    '',
  ),
  fieldRow(
    'an enum constant body writing its own field leaves the outer field constant',
    'Mode.ON.set();',
    HIDDEN,
    ['/api/field'],
    '',
    'enum Mode { ON { String endpoint; void set() { this.endpoint = "/api/b"; } }; void set() { } }',
  ),
  fieldRow(
    'a local record constructor writing its own field leaves the outer field constant',
    'record Pair(String endpoint) { Pair(String endpoint) { this.endpoint = endpoint; } } new Pair("/api/b");',
    HIDDEN,
    ['/api/field'],
    '',
    '',
  ),
  fieldRow(
    'a member class writing its own field leaves the outer field constant',
    'new Inner().set();',
    HIDDEN,
    ['/api/field'],
    '',
    'class Inner { String endpoint; void set() { this.endpoint = "/api/b"; } }',
  ),
  fieldRow(
    'a member record constructor writing its own field leaves the outer field constant',
    'new Pair("/api/b");',
    HIDDEN,
    ['/api/field'],
    '',
    'record Pair(String endpoint) { Pair(String endpoint) { this.endpoint = endpoint; } }',
  ),
  fieldRow(
    'a member enum writing its own field leaves the outer field constant',
    'Mode.ON.set();',
    HIDDEN,
    ['/api/field'],
    '',
    'enum Mode { ON; String endpoint; void set() { this.endpoint = "/api/b"; } }',
  ),
  fieldRow(
    'a member class naming itself with Inner.this leaves the outer field constant',
    'new Inner().set();',
    HIDDEN,
    ['/api/field'],
    '',
    'class Inner { String endpoint; void set() { Inner.this.endpoint = "/api/b"; } }',
  ),
  fieldRow(
    'a lambda body, where this is the enclosing instance, writes the outer field',
    'Runnable r = () -> { this.endpoint = "/api/b"; }; r.run();',
    WRITTEN,
    ['/api/b'],
    '',
    '',
  ),
  fieldRow(
    'an anonymous class writing Row.this.x writes the outer field',
    'new Object() { void set() { Row.this.endpoint = "/api/b"; } }.set();',
    WRITTEN,
    ['/api/b'],
    '',
    '',
  ),
  fieldRow(
    'an anonymous class creation argument, which is evaluated in the enclosing instance, writes the outer field',
    'new java.io.File(this.endpoint = "/api/b") { };',
    WRITTEN,
    ['/api/b'],
    '',
    '',
  ),
  fieldRow(
    'a member class writing Row.this.x writes the outer field',
    'new Inner().set();',
    WRITTEN,
    ['/api/b'],
    '',
    'class Inner { void set() { Row.this.endpoint = "/api/b"; } }',
  ),
  fieldRow(
    'a member class writing the outer field by its simple name writes the outer field',
    'new Inner().set();',
    WRITTEN,
    ['/api/b'],
    '',
    'class Inner { void set() { endpoint = "/api/b"; } }',
  ),
  fieldRow(
    'a local class writing Row.this.x writes the outer field',
    'class Local { void set() { Row.this.endpoint = "/api/b"; } } new Local().set();',
    WRITTEN,
    ['/api/b'],
    '',
    '',
  ),
  fieldRow(
    'an anonymous class writing the outer field by its simple name writes the outer field',
    'new Object() { void set() { endpoint = "/api/b"; } }.set();',
    WRITTEN,
    ['/api/b'],
    '',
    '',
  ),
];

const NAME_ROWS: NameRow[] = [
  {
    name: 'a final local hides a constant field',
    members: 'static final String PATH = "/api/field";',
    body: 'final String PATH = "/api/local"; restTemplate.getForObject(PATH, String.class);',
    expected: ['http::GET::/api/local'],
    sent: ['/api/local'],
  },
  {
    name: 'a final local with a numeric segment gives a parameterised contract',
    members: 'static final String PATH = "/api/field";',
    body: 'final String PATH = "/api/final-users/1"; restTemplate.getForObject(PATH, String.class);',
    expected: ['http::GET::/api/final-users/{param}'],
    sent: ['/api/final-users/1'],
  },
  {
    name: 'a non-final local hides a constant field',
    members: 'static final String PATH = "/api/field";',
    body: 'String PATH = "/api/plain-local"; restTemplate.getForObject(PATH, String.class);',
    expected: [],
    sent: ['/api/plain-local'],
  },
  {
    name: 'a dynamic local hides a constant field',
    members:
      'static final String PATH = "/api/field"; static String compute() { return "/api/c"; }',
    body: 'String PATH = compute(); restTemplate.getForObject(PATH, String.class);',
    expected: [],
    sent: ['/api/c'],
  },
  {
    name: 'a parameter hides a constant field',
    members: 'static final String PATH = "/api/field";',
    params: ', String PATH',
    body: 'restTemplate.getForObject(PATH, String.class);',
    expected: [],
    sent: ['<argument>'],
  },
  {
    name: 'a lambda parameter hides a constant field',
    members: 'static final String PATH = "/api/field";',
    body: 'java.util.function.Consumer<String> c = PATH -> restTemplate.getForObject(PATH, String.class); c.accept("<argument>");',
    expected: [],
    sent: ['<argument>'],
  },
  {
    name: 'a final local inside a lambda hides a constant field',
    members: 'static final String PATH = "/api/field";',
    body: 'Runnable r = () -> { final String PATH = "/api/lambda-local"; restTemplate.getForObject(PATH, String.class); }; r.run();',
    expected: [], // javac sends /api/lambda-local: refused, not guessed
    sent: ['/api/lambda-local'],
  },
  {
    name: 'a loop variable hides a constant field',
    members: 'static final String PATH = "/api/field";',
    body: 'for (String PATH : java.util.List.of("/api/each")) restTemplate.getForObject(PATH, String.class);',
    expected: [],
    sent: ['/api/each'],
  },
  {
    name: 'a local declared after the use does not hide the field',
    members: 'static final String PATH = "/api/field";',
    body: 'restTemplate.getForObject(PATH, String.class); String PATH = "/api/later";',
    expected: ['http::GET::/api/field'],
    sent: ['/api/field'],
  },
  {
    name: 'a local of a closed block does not hide the field',
    members: 'static final String PATH = "/api/field";',
    body: '{ String PATH = "/api/sibling"; } restTemplate.getForObject(PATH, String.class);',
    expected: ['http::GET::/api/field'],
    sent: ['/api/field'],
  },
  {
    name: 'this.x names a final field',
    members: 'final String fieldUrl = "/api/this-field";',
    body: 'restTemplate.getForObject(this.fieldUrl, String.class);',
    expected: ['http::GET::/api/this-field'],
    sent: ['/api/this-field'],
  },
  {
    name: 'this.x names the field although a local hides the simple name',
    members:
      'final String fieldUrl = "/api/this-field"; static String compute() { return "/api/c"; }',
    body: 'String fieldUrl = compute(); restTemplate.getForObject(this.fieldUrl, String.class); restTemplate.getForObject(fieldUrl, String.class);',
    expected: ['http::GET::/api/this-field'],
    sent: ['/api/this-field', '/api/c'],
  },
  {
    name: 'this.x names a final field inside a lambda',
    members: 'final String fieldUrl = "/api/this-field";',
    body: 'Runnable r = () -> restTemplate.getForObject(this.fieldUrl, String.class); r.run();',
    expected: ['http::GET::/api/this-field'],
    sent: ['/api/this-field'],
  },
  {
    name: 'this.x of a non-final field is not a constant',
    members: 'String mutableUrl = "/api/mutable";',
    body: 'restTemplate.getForObject(this.mutableUrl, String.class);',
    expected: [],
    sent: ['/api/mutable'],
  },
  {
    name: 'this.x of a reassigned field is not a constant',
    members: 'String mutableUrl = "/api/mutable";',
    body: 'mutableUrl = "/api/changed"; restTemplate.getForObject(this.mutableUrl, String.class);',
    expected: [],
    sent: ['/api/changed'],
  },
  {
    name: 'a field reassigned by its simple name is not a constant',
    members: 'static final String BASE = "/api"; String built = BASE + "/x";',
    body: 'built = "/api/other"; restTemplate.getForObject(this.built, String.class); restTemplate.getForObject(built, String.class);',
    expected: [],
    sent: ['/api/other', '/api/other'],
  },
  {
    name: 'this.x of a field set from a runtime value is not a constant',
    members: 'final String computedUrl = compute(); static String compute() { return "/api/c"; }',
    body: 'restTemplate.getForObject(this.computedUrl, String.class);',
    expected: [],
    sent: ['/api/c'],
  },
  {
    name: 'this.x inside an anonymous class names that class, not the outer field',
    members: 'final String fieldUrl = "/api/outer";',
    body: 'new Object() { final String fieldUrl = "/api/anon"; void go() { restTemplate.getForObject(this.fieldUrl, String.class); } }.go();',
    expected: [], // javac sends /api/anon: refused, and never /api/outer
    sent: ['/api/anon'],
  },
  ...FIELD_WRITE_ROWS,
  ...NESTED_WRITE_ROWS,
  ...BRANCH_LOCAL_ROWS,
  ...BLOCK_NAME_ROWS,
];

describe('Java HTTP consumer names follow the scope rules of the language (#1870)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-java-names-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  for (const row of NAME_ROWS) {
    it(row.name, async () => {
      const dir = path.join(tmpDir, 'row');
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'src/Row.java'),
        `import java.net.URI;
import org.springframework.web.client.RestTemplate;

class Row {
  ${row.members ?? ''}

  void run(RestTemplate restTemplate${row.params ?? ''}) {
    ${row.body}
  }
}
`,
      );
      const contracts = await extractHttpContracts(dir);
      const ids = contracts
        .filter((c) => c.role === 'consumer')
        .map((c) => c.contractId)
        .sort(compareCodeUnits);
      assert.deepEqual(ids, row.expected);
      // Never a URL the program does not send: a contract id holds the consumer path the
      // extractor normalises (a numeric segment is `{param}`), so normalise each sent URL the same way.
      const sent = row.sent.map((url) => normalizeConsumerPath(url));
      for (const id of ids) {
        assert.ok(
          sent.includes(id.split('::').at(-1) ?? ''),
          `${id} is not among the URLs javac sent: ${row.sent.join(', ')}`,
        );
      }
    });
  }
});
