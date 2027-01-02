import { describe, expect, it } from 'vitest';
import Parser from 'tree-sitter';
import PHP from 'tree-sitter-php';
import { extractRouteUriArg } from '../../../src/core/ingestion/route-extractors/laravel.js';
import { PHP_HTTP_PLUGIN } from '../../../src/core/group/extractors/http-patterns/php.js';
import { normalizeConsumerPath } from '../../../src/core/group/extractors/http-route-extractor.js';

const parser = new Parser();
parser.setLanguage(PHP.php_only);

const consumers = (code: string) =>
  PHP_HTTP_PLUGIN.scan(parser.parse(`<?php\n${code}\n`))
    .filter((d) => d.role === 'consumer')
    .map((d) => [d.method, normalizeConsumerPath(d.path)]);

describe('PHP consumers with a double-quoted URL', () => {
  it.each([
    ['Http::get("http://users/api/users");', 'GET', '/api/users'],
    ['$client->post("/api/users");', 'POST', '/api/users'],
    ['$client->delete("/api/users/me");', 'DELETE', '/api/users/me'],
    ["$client->delete('/api/users/me');", 'DELETE', '/api/users/me'],
    ['file_get_contents("http://users/api/users");', 'GET', '/api/users'],
    ['new Request("PUT", "/api/users");', 'PUT', '/api/users'],
    ['$verb = "PUT"; $path = "/api/users"; new Request($verb, $h . $path);', 'PUT', '/api/users'],
    ['new Request("$verb", "/api/users");', '*', '/api/users'],
    ['Http::get("/api/users/$id");', 'GET', '/api/users/{param}'],
    ['Http::get("/api/users/{$id}/posts");', 'GET', '/api/users/{param}/posts'],
    ['Http::get("/api/users/{$user->id}/posts");', 'GET', '/api/users/{param}/posts'],
    ['Http::get("/api/users/{$user[\'id\']}");', 'GET', '/api/users/{param}'],
    ['Http::get("/api/users/${id}");', 'GET', '/api/users/{param}'],
    ['Http::get("http://$host/api/users/$id");', 'GET', '/api/users/{param}'],
    [String.raw`Http::get("/caf\xC3\xA9");`, 'GET', '/café'],
    [String.raw`Http::get("/caf\303\251");`, 'GET', '/café'],
    [String.raw`Http::get("/api/us\x65rs/$id");`, 'GET', '/api/users/{param}'],
    [String.raw`Http::get("/api/us\145rs");`, 'GET', '/api/users'],
    [String.raw`Http::get("/api/us\u{65}rs");`, 'GET', '/api/users'],
    [String.raw`Http::get("/api/\$users");`, 'GET', '/api/$users'],
    ['Http::get("/api/users?page=$page");', 'GET', '/api/users'],
  ])('reads %s', (code, method, path) => {
    expect(consumers(code)).toEqual([[method, path]]);
  });

  it.each([
    'Http::get("{$base}/api/users");',
    '$cache->get("user:$id");',
    'file_get_contents("/etc/$name");',
    'file_get_contents("php://input");',
    'new Request("GET", "$base/api/users");',
    '$path = "/api/users"; $path .= "/me"; new Request("GET", $path);',
    '$path = "/api/users"; if ($me) { $path .= "/me"; } new Request("GET", $path);',
    'Http::get("");',
  ])('skips %s', (code) => {
    expect(consumers(code)).toEqual([]);
  });

  it('uses the same UTF-8 path on both sides of a Laravel route', () => {
    const path = String.raw`"/caf\xC3\xA9"`;
    const tree = parser.parse(`Route::get(${path}, handler);`);
    const args = tree.rootNode.descendantsOfType('arguments')[0];
    const provider = extractRouteUriArg(args);
    expect(provider).toBe('/café');
    expect(consumers(`Http::get(${path});`)).toEqual([['GET', provider]]);
  });

  it.each([
    [String.raw`"/caf\xC3" . "\xA9"`, '/café'],
    [String.raw`"\u{FEFF}/api/account"`, '\uFEFF/api/account'],
    [String.raw`"/api/" . "\u{FEFF}account"`, '/api/\uFEFFaccount'],
  ])('decodes concatenated PHP bytes once in %s', (expr, value) => {
    const tree = parser.parse(`Route::get(${expr},handler);`);
    expect(extractRouteUriArg(tree.rootNode.descendantsOfType('arguments')[0])).toBe(value);
  });
  it.each([
    ['change($other, $path);', []],
    ['if ($ok) change($other, /* url */ ($path));', []],
    ['change(target: $path, copy: $other);', []],
    ['change($path, $other);', [['GET', '/api/users']]],
    ['change(target: $other, copy: $path);', [['GET', '/api/users']]],
    ["change($other, $path); $path='/api/current';", [['GET', '/api/current']]],
    ['$later = change(...);', [['GET', '/api/users']]],
    ['', [['GET', '/api/users']]],
  ] as const)('invalidates only arguments passed by reference in %s', (call, expected) => {
    expect(
      consumers(`$path='/api/users';
$other='other';
${call}
new Request('GET', $path);
function change($copy, /* url */ string &$target) { $target='/api/orders'; }`),
    ).toEqual(expected);
  });

  it.each([
    ["call_user_func_array('change', [&$path]);", []],
    ["call_user_func_array(args: array('target' => &$path), callback: 'change');", []],
    ["call_user_func_array('change', ['copy' => &$other, 'target' => &$path]);", []],
    ["call_user_func_array('change', [$path]);", [['GET', '/api/users']]],
    ["call_user_func_array('change', [&$other, &$path]);", [['GET', '/api/users']]],
    [
      "call_user_func_array('change', ['copy' => &$path, 'target' => &$other]);",
      [['GET', '/api/users']],
    ],
    ["call_user_func('change', $path);", [['GET', '/api/users']]],
  ] as const)(
    'matches callback array references to declared parameters in %s',
    (call, expected) => {
      expect(
        consumers(`$path='/api/users';
function change(&$target, $copy = null) { $target='/api/orders'; }
${call}
new Request('GET', $path);`),
      ).toEqual(expected);
    },
  );

  it.each([
    ['C::change($path);', []],
    ['c::CHANGE(target: $path);', []],
    ['(new C())->update($path);', []],
    ['$c = new C(); $c->update($path);', []],
    ['Other::change($path);', [['GET', '/api/users']]],
    ['$later = C::change(...);', [['GET', '/api/users']]],
    ['$c = new C(); $c = new Other(); $c->update($path);', [['GET', '/api/users']]],
  ] as const)('checks references against the called PHP method in %s', (call, expected) => {
    expect(
      consumers(`$path='/api/users';
class C {
  static function change(&$target) { $target='/api/orders'; }
  function update(&$target) { $target='/api/orders'; }
}
class Other {
  static function change($target) {}
  function update($target) {}
}
${call}
new Request('GET', $path);`),
    ).toEqual(expected);
  });

  it('uses the containing PHP class for self and this reference calls', () => {
    expect(
      consumers(`namespace App;
class C {
  static function change(&$target) { $target='/api/orders'; }
  function update(&$target) { $target='/api/orders'; }
  function send() {
    $path='/api/users';
    self::change($path);
    new Request('GET', $path);
    $path='/api/items';
    $this->update($path);
    new Request('POST', $path);
  }
}`),
    ).toEqual([]);
  });

  it.each([
    [String.raw`use App\C;`, 'C::change($path);', []],
    [String.raw`use App\C as Editor;`, 'EDITOR::change($path);', []],
    [
      String.raw`use App\{C as Editor, function helper};`,
      '$c = new Editor(); $c->update($path);',
      [],
    ],
    [String.raw`use App as Lib;`, String.raw`Lib\C::change($path);`, []],
    [String.raw`use function App\C as Editor;`, 'Editor::change($path);', [['GET', '/api/users']]],
    [String.raw`use App\C;`, 'C::$method($path);', [['GET', '/api/users']]],
    [String.raw`use App\C;`, '$class::change($path);', [['GET', '/api/users']]],
    [
      String.raw`use App\C as Editor;`,
      String.raw`\Editor::change($path);`,
      [['GET', '/api/users']],
    ],
  ] as const)('resolves method reference writes through %s and %s', (imports, call, expected) => {
    expect(
      consumers(`namespace App;
class C {
  static function change(&$target) { $target='/api/orders'; }
  function update(&$target) { $target='/api/orders'; }
}
namespace Client;
${imports}
$path='/api/users';
${call}
new Request('GET', $path);`),
    ).toEqual(expected);
  });

  it('checks imported reference parameters inside a method without touching file locals', () => {
    expect(
      consumers(String.raw`namespace App;
function change(&$path) { $path='/api/orders'; }
namespace Client;
use function App\change as updatePath;
$path='/api/users';
class Api {
  function send() {
    $path='/api/items';
    UPDATEPATH($path);
    new Request('POST', $path);
  }
}
new Request('GET', $path);`),
    ).toEqual([['GET', '/api/users']]);
  });

  it.each([
    "function change(&$path) { $path='/api/orders'; } change($path);",
    "function change(&...$paths) { $paths[1]='/api/orders'; } change($other, $path);",
    "(function (&$url) { $url='/api/orders'; })($path);",
    `function change(&$url) { $url='/api/orders'; }
function refresh() { global $path; change($path); }
refresh();`,
  ])('stops folding a path changed through a reference in %s', (change) => {
    expect(consumers(`$path='/api/users'; ${change} new Request('GET', $path);`)).toEqual([]);
  });

  it.each([
    ['C::change();', []],
    ['C::forward();', []],
    ['(new C())->refresh();', []],
    ['invoke();', []],
    ['Other::change();', [['GET', '/api/users']]],
    ['$later = C::change(...);', [['GET', '/api/users']]],
    ['', [['GET', '/api/users']]],
  ] as const)(
    'checks direct and transitive global writes through methods in %s',
    (call, expected) => {
      expect(
        consumers(`function replacePath() { global $path; $path='/api/orders'; }
class C {
  static function change() { global $path; $path='/api/orders'; }
  static function forward() { replacePath(); }
  function refresh() { self::change(); }
}
class Other { static function change() {} }
function invoke() { C::change(); }
$path='/api/users';
${call}
new Request('GET', $path);`),
      ).toEqual(expected);
    },
  );

  it('keeps a path across an uncalled method declaration until the imported method runs', () => {
    expect(
      consumers(String.raw`namespace App;
$path='/api/users';
class C { static function change() { global $path; $path='/api/orders'; } }
new Request('GET', $path);
namespace Client;
use App\C as Editor;
$path='/api/items';
Editor::change();
new Request('POST', $path);`),
    ).toEqual([['GET', '/api/users']]);
  });

  it('only uses paths assigned after the current global binding', () => {
    expect(
      consumers(`function send() {
  $path='/api/local';
  new Request('GET', $path);
  global $path;
  new Request('POST', $path);
  $path="/api/shared";
  new Request('PUT', $path);
}`),
    ).toEqual([
      ['GET', '/api/local'],
      ['PUT', '/api/shared'],
    ]);
  });

  it.each([
    ['global $path;', []],
    ['global $other, $path;', []],
    ['global $other;', [['GET', '/api/users']]],
    ['function other() { global $path; }', [['GET', '/api/users']]],
  ] as const)('limits global writer effects inside a function with %s', (declaration, expected) => {
    expect(
      consumers(`function changePath() { global $path; $path='/api/orders'; }
function send() {
  ${declaration}
  $path="/api/users";
  if ($ok) { changePath(); new Request('GET', $path); }
}`),
    ).toEqual(expected);
  });

  it.each([
    ["$f='changePath'; $f();", []],
    ["$f='CHANGEPATH'; ($f)();", []],
    ['$f=$external; $f();', []],
    ["$f='changePath'; $f='other'; $f();", [['GET', '/api/users']]],
    ["$f='changePath'; $later=$f(...);", [['GET', '/api/users']]],
  ] as const)('checks variable calls to global writers in %s', (call, expected) => {
    expect(
      consumers(`$path='/api/users';
function changePath() { global $path; $path='/api/orders'; }
function other() {}
${call}
new Request('GET', $path);`),
    ).toEqual(expected);
  });

  it.each([
    ["call_user_func('changePath');", []],
    [String.raw`\call_user_func_array('changePath', []);`, []],
    ["call_user_func_array(args: [], callback: 'changePath');", []],
    ["$f='changePath'; call_user_func($f);", []],
    ['invoke();', []],
    ["call_user_func(function () { global $path; $path='/other'; });", []],
    ["call_user_func('noop');", [['GET', '/api/users']]],
    ['$later=call_user_func(...);', [['GET', '/api/users']]],
  ] as const)('checks callbacks to global writers in %s', (call, expected) => {
    expect(
      consumers(`$path='/api/users';
function changePath() { global $path; $path='/api/orders'; }
function noop() {}
function invoke() { call_user_func('changePath'); }
${call}
new Request('GET', $path);`),
    ).toEqual(expected);
  });

  it('distinguishes the builtin dispatcher from a namespaced function', () => {
    expect(
      consumers(String.raw`namespace Local;
function call_user_func($callback) {}
function changePath() { global $path; $path='/api/orders'; }
$path='/api/users';
call_user_func('Local\\changePath');
new Request('GET', $path);
\call_user_func('Local\\changePath');
new Request('POST', $path);`),
    ).toEqual([['GET', '/api/users']]);
  });

  it.each([
    ['reset();', []],
    ['indirect();', []],
    ['replace($f);', []],
    ["$r='reset'; $r();", []],
    ["$r='replace'; $r($f);", []],
    ["$r='noop'; $r();", [['GET', '/api/users']]],
    ["reset(); $f='noop';", [['GET', '/api/users']]],
    ['unrelated();', [['GET', '/api/users']]],
    ['', [['GET', '/api/users']]],
  ] as const)('checks writes to a callable between assignment and use in %s', (write, expected) => {
    expect(
      consumers(`$path='/api/users';
function changePath() { global $path; $path='/api/orders'; }
function noop() {}
function unrelated() { global $other; $other='changePath'; }
function reset() { global $f; $f='changePath'; }
function indirect() { reset(); }
function replace(&$target) { $target='changePath'; }
$f='noop';
${write}
$f();
new Request('GET', $path);`),
    ).toEqual(expected);
  });

  it.each([
    ['global $other, $path;', []],
    ['global $other;', [['GET', '/api/users']]],
  ] as const)('checks the global names used by a function with %s', (declaration, expected) => {
    expect(
      consumers(`$path='/api/users';
function changePath() { ${declaration} $path='/api/orders'; }
changePath();
new Request('GET', $path);`),
    ).toEqual(expected);
  });
  it.each([
    ['changePath();', []],
    ['if ($ok) { CHANGEPATH(); }', []],
    ['unrelated();', [['GET', '/api/users']]],
  ] as const)('checks calls to previously declared global writers in %s', (call, expected) => {
    expect(
      consumers(`function changePath() { global $path; $path='/api/orders'; }
$path='/api/users';
${call}
new Request('GET', $path);`),
    ).toEqual(expected);
  });
  it.each([
    ['refresh();', []],
    ['if ($ok) { resetPath(); }', []],
    ['unrelated();', [['GET', '/api/users']]],
    ['', [['GET', '/api/users']]],
  ] as const)('follows transitive global writes through call cycles for %s', (call, expected) => {
    expect(
      consumers(`$path='/api/users';
function changePath() { global $path; $path='/api/orders'; }
function resetPath() { if ($retry) refresh(); changePath(); }
function refresh() { resetPath(); }
function unrelated() { $noop = function () { refresh(); }; }
${call}
new Request('GET', $path);`),
    ).toEqual(expected);
  });

  it.each([
    [String.raw`\App\changePath();`, []],
    [String.raw`namespace\changePath();`, []],
    [String.raw`\App\refresh();`, []],
    [String.raw`\Other\changePath();`, [['GET', '/api/users']]],
    [String.raw`\changePath();`, [['GET', '/api/users']]],
  ] as const)('resolves qualified global writers in %s', (call, expected) => {
    expect(
      consumers(String.raw`namespace App;
$path='/api/users';
function changePath() { global $path; $path='/api/orders'; }
function refresh() { \App\changePath(); }
${call}
new Request('GET', $path);`),
    ).toEqual(expected);
  });

  it.each([
    ["(function () { global $path; $path='/api/orders'; })();", []],
    ['((static function () { replacePath(); }))();', []],
    ['(fn() => replacePath())();', []],
    ['$later = replacePath(...);', [['GET', '/api/users']]],
    ["$later = function () { global $path; $path='/api/orders'; };", [['GET', '/api/users']]],
    ["(function () { $path='/api/orders'; })();", [['GET', '/api/users']]],
  ] as const)('checks effects of a closure inside a named writer for %s', (body, expected) => {
    expect(
      consumers(`$path='/api/users';
function replacePath() { global $path; $path='/api/orders'; }
function changePath() { ${body} }
changePath();
new Request('GET', $path);`),
    ).toEqual(expected);
  });

  it.each([
    [String.raw`use function App\changePath as updatePath;`, 'UPDATEPATH();', []],
    [String.raw`use function App\changePath;`, 'changePath();', []],
    [String.raw`use /* writer */ function App\changePath as updatePath;`, 'updatePath();', []],
    [String.raw`use function App\other, App\changePath as updatePath;`, 'updatePath();', []],
    [String.raw`use App\{Thing, function changePath as updatePath};`, 'refresh();', []],
    [String.raw`use function App\{changePath as updatePath};`, 'updatePath();', []],
    [String.raw`use App\changePath as updatePath;`, 'updatePath();', [['GET', '/api/users']]],
    [
      String.raw`use function App\changePath as updatePath;`,
      String.raw`\updatePath();`,
      [['GET', '/api/users']],
    ],
  ] as const)('resolves writer imports in %s followed by %s', (imports, call, expected) => {
    expect(
      consumers(`namespace App;
function changePath() { global $path; $path='/api/orders'; }
namespace Client;
${imports}
function refresh() { updatePath(); }
$path='/api/users';
${call}
new Request('GET', $path);`),
    ).toEqual(expected);
  });

  it('scopes function aliases to one namespace block', () => {
    expect(
      consumers(String.raw`namespace App {
  function changePath() { global $path; $path='/api/orders'; }
}
namespace Client {
  use function App\changePath as updatePath;
  $path='/api/users';
  updatePath();
  new Request('GET', $path);
}
namespace Client {
  $path='/api/products';
  updatePath();
  new Request('POST', $path);
}
namespace { function updatePath() {} }`),
    ).toEqual([['POST', '/api/products']]);
  });

  it('distinguishes same-named functions in braced namespaces', () => {
    expect(
      consumers(String.raw`namespace App {
  function changePath() { global $path; $path='/api/orders'; }
}
namespace Other {
  function changePath() {}
  $path='/api/users';
  changePath();
  new Request('GET', $path);
  \App\changePath();
  new Request('POST', $path);
}`),
    ).toEqual([['GET', '/api/users']]);
  });

  it('keeps the path until a stored closure using it by reference runs', () => {
    expect(
      consumers(`$path='/api/users';
$f=function () use (&$path) { $path='/other'; };
new Request('GET', $path);
($f)();
new Request('POST', $path);`),
    ).toEqual([['GET', '/api/users']]);
  });

  it('ignores writes local to an unrelated callback', () => {
    expect(
      consumers(`$path='/api/users';
if (true) { (function () { global $path; $path='/api/admin'; })(); }
new Request('GET', $path);`),
    ).toEqual([]);
    expect(
      consumers(
        `$path='/api/users'; $f=function () { $path='/wrong'; }; new Request('GET', $path);`,
      ),
    ).toEqual([['GET', '/api/users']]);
    expect(
      consumers(
        `$path='/api/users'; $f=function () use (&$path) { $path='/other'; }; $f(); new Request('GET', $path);`,
      ),
    ).toEqual([]);
  });
});
