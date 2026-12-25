import { describe, expect, it } from 'vitest';
import Parser from 'tree-sitter';
import PHP from 'tree-sitter-php';
import { extractLaravelViewCalls } from '../../src/core/ingestion/languages/php/laravel-view-calls.js';
import { staticPhpStringLiteral } from '../../src/core/ingestion/languages/php/static-literal.js';
import type { SyntaxNode } from '../../src/core/ingestion/utils/ast-helpers.js';

const parser = new Parser();
parser.setLanguage(PHP.php_only);

const extract = (source: string) =>
  extractLaravelViewCalls(parser.parse(source)).map(({ viewName, lineNumber, kind }) => ({
    viewName,
    lineNumber,
    kind,
  }));

describe('Laravel view-render call extraction', () => {
  it('finds the helper, facade, response and route forms', () => {
    expect(
      extract(`<?php
class PostController {
    public function show() { return view('posts.show', ['post' => 1]); }
    public function legacy() { return View::make("posts.legacy"); }
    public function missing() { return response()->view('errors.404', [], 404); }
}
Route::view('/welcome', 'welcome');
`),
    ).toEqual([
      { viewName: 'posts.show', lineNumber: 2, kind: 'helper' },
      { viewName: 'posts.legacy', lineNumber: 3, kind: 'facade' },
      { viewName: 'errors.404', lineNumber: 4, kind: 'response' },
      { viewName: 'welcome', lineNumber: 6, kind: 'route' },
    ]);
  });

  it('accepts fully qualified helper and facade names', () => {
    expect(
      extract(`<?php
\\view('a.one');
\\Illuminate\\Support\\Facades\\View::make('a.two');
`).map((c) => c.viewName),
    ).toEqual(['a.one', 'a.two']);
  });

  it('matches names case-insensitively, as PHP does', () => {
    expect(
      extract(`<?php
VIEW('a.one');
view::MAKE('a.two');
ROUTE::View('/x', 'a.three');
Response()->VIEW('a.four');
`).map((c) => c.viewName),
    ).toEqual(['a.one', 'a.two', 'a.three', 'a.four']);
  });

  it('accepts the View and Route facades however they are imported', () => {
    expect(
      extract(`<?php
namespace App\\Http\\Controllers;
use Illuminate\\Support\\Facades\\View;
use Illuminate\\Support\\Facades\\Route as R;
View::make('a.one');
R::view('/x', 'a.two');
`).map((c) => c.viewName),
    ).toEqual(['a.one', 'a.two']);
  });

  it('rejects other classes and functions that share the names', () => {
    expect(
      extract(`<?php
namespace App\\Http\\Controllers;
use App\\Support\\View;
View::make('a.one');
App\\View::make('a.two');
\\App\\Routing\\Route::view('/x', 'a.three');
App\\view('a.four');
App\\response()->view('a.five');
`),
    ).toEqual([]);
  });

  it('takes an unimported short facade name as the global alias only outside a namespace', () => {
    expect(extract(`<?php\nView::make('a.global');\n`).map((c) => c.viewName)).toEqual([
      'a.global',
    ]);
    expect(
      extract(`<?php\nnamespace { Route::view('/x', 'a.braced-global'); }\n`).map(
        (c) => c.viewName,
      ),
    ).toEqual(['a.braced-global']);
    expect(extract(`<?php\nnamespace App;\nView::make('a.one');\n`)).toEqual([]);
    expect(extract(`<?php\nnamespace App { Route::view('/x', 'a.two'); }\n`)).toEqual([]);
  });

  it('resolves fully qualified and relative facade names as PHP does', () => {
    const names = (source: string) => extract(source).map((c) => c.viewName);
    // Fully qualified, inside a namespace: the global alias and the facade.
    expect(
      names(`<?php
namespace App\\Http;
\\View::make('a.one');
\\Illuminate\\Support\\Facades\\Route::view('/x', 'a.two');
`),
    ).toEqual(['a.one', 'a.two']);
    // Relative long name inside a namespace means App\Illuminate\…, not the facade.
    expect(
      names(`<?php
namespace App;
Illuminate\\Support\\Facades\\View::make('a.three');
`),
    ).toEqual([]);
    // In the global namespace the same relative name is the facade.
    expect(names(`<?php\nIlluminate\\Support\\Facades\\View::make('a.four');\n`)).toEqual([
      'a.four',
    ]);
    // A relative name through an imported namespace prefix.
    expect(
      names(`<?php
namespace App;
use Illuminate\\Support\\Facades;
Facades\\View::make('a.five');
`),
    ).toEqual(['a.five']);
  });

  it('scopes use imports to their own namespace block', () => {
    expect(
      extract(`<?php
namespace App\\Web {
    use Illuminate\\Support\\Facades\\View;
    View::make('a.facade');
}
namespace App\\Mail {
    use App\\Mail\\View;
    View::make('a.not-facade');
}
`).map((c) => c.viewName),
    ).toEqual(['a.facade']);
  });

  it('skips view() and response() when the block imports or declares its own', () => {
    expect(
      extract(`<?php
namespace App\\Http;
use function App\\Support\\view;
view('a.imported');
`),
    ).toEqual([]);
    expect(
      extract(`<?php
namespace App\\Http;
view('a.before-use');
use function App\\Support\\view;
view('a.after-use');
`).map((c) => c.viewName),
    ).toEqual(['a.before-use']);
    expect(
      extract(`<?php
namespace App\\Http;
function response() { return new Responder(); }
response()->view('a.declared');
view('a.global-helper');
`).map((c) => c.viewName),
    ).toEqual(['a.global-helper']);
  });

  it('treats conditional namespace-level function definitions as shadowing global helpers', () => {
    expect(
      extract(`<?php
namespace App\\Http;
if (!function_exists('App\\Http\\view')) {
    function view() {}
}
view('a.conditionally-shadowed');
`),
    ).toEqual([]);
    expect(
      extract(`<?php
if (getenv('USE_CUSTOM_VIEW')) {
    function view() {}
}
view('a.global-conditionally-shadowed');
`),
    ).toEqual([]);
    // Class methods named view() must not shadow the namespace-level view() helper.
    expect(
      extract(`<?php
namespace App\\Http;
class Helper {
    public function view() {}
}
view('a.not-shadowed-by-method');
`).map((c) => c.viewName),
    ).toEqual(['a.not-shadowed-by-method']);
  });

  it('names the project functions that could shadow a helper call', () => {
    const shadows = (source: string) =>
      extractLaravelViewCalls(parser.parse(source)).map(({ viewName, shadowedBy }) => ({
        viewName,
        shadowedBy,
      }));
    // Every helper call can be shadowed by a project-declared global `view` /
    // `response`. In a named namespace PHP first tries `App\Http\view`, which
    // another file may declare. Facades and Route::view have no candidate.
    expect(
      shadows(`<?php
namespace App\\Http;
\\view('a.fully-qualified');
View('a.unqualified');
response()->view('a.response');
\\View::make('a.facade');
`),
    ).toEqual([
      { viewName: 'a.fully-qualified', shadowedBy: ['view'] },
      { viewName: 'a.unqualified', shadowedBy: ['App\\Http\\View', 'view'] },
      { viewName: 'a.response', shadowedBy: ['App\\Http\\response', 'response'] },
      { viewName: 'a.facade', shadowedBy: undefined },
    ]);
    // `use function view [as x];` imports the global function by name: only it can shadow.
    expect(
      shadows(
        `<?php\nnamespace App\\Http;\nuse function view;\nuse function view as render;\nview('a.imported');\nrender('a.alias');\n`,
      ),
    ).toEqual([
      { viewName: 'a.imported', shadowedBy: ['view'] },
      { viewName: 'a.alias', shadowedBy: ['view'] },
    ]);
    // Outside a named namespace the unqualified name is already the global function.
    expect(shadows(`<?php\nview('a.global');\n`)).toEqual([
      { viewName: 'a.global', shadowedBy: ['view'] },
    ]);
    expect(shadows(`<?php\nnamespace {\n    view('a.braced-global');\n}\n`)).toEqual([
      { viewName: 'a.braced-global', shadowedBy: ['view'] },
    ]);
    expect(
      shadows(`<?php
namespace App\\One {
    view('a.one');
}
namespace App\\Two {
    view('a.two');
}
`).map((c) => c.shadowedBy?.[0]),
    ).toEqual(['App\\One\\view', 'App\\Two\\view']);
  });

  it('treats an aliased function import as a function, not a class', () => {
    expect(
      extract(`<?php
namespace App\\Http;
use function App\\Support\\render as view;
use function App\\Support\\reply as response;
view('a.aliased');
response()->view('a.aliased-response');
`),
    ).toEqual([]);
  });

  it('follows an alias of the global helpers to Laravel', () => {
    expect(
      extract(`<?php
namespace App\\Http;
use function view as render, response as reply;
use function \\View as Page;
render('a.render');
page('a.page');
reply()->view('a.reply');
App\\render('a.qualified');
view('a.unaliased');
`),
    ).toEqual([
      { viewName: 'a.render', lineNumber: 4, kind: 'helper' },
      { viewName: 'a.page', lineNumber: 5, kind: 'helper' },
      { viewName: 'a.reply', lineNumber: 6, kind: 'response' },
      // Not imported under this name, so still the global helper here.
      { viewName: 'a.unaliased', lineNumber: 8, kind: 'helper' },
    ]);
  });

  it('decodes escaped static view names as PHP does, but not interpolation', () => {
    expect(
      extract(String.raw`<?php
view("admin.users");
view("admin\x2eusers");
view("admin\056users");
view("admin\u{2E}users");
view('admin\x2eusers');
view("admin\q");
view("admin{$sep}users");
view("admin$sep");
`).map((c) => c.viewName),
    ).toEqual(['admin.users', 'admin.users', 'admin.users', 'admin.users']);
  });

  it('skips names built at runtime and package views', () => {
    expect(
      extract(`<?php
view($name);
view("{$prefix}.nav");
view('admin.' . $page);
view('mail::message');
View::make($template);
Route::view('/x', $view);
`),
    ).toEqual([]);
  });

  it('binds a named view argument as PHP does, keeps args bound before trailing unpack, and skips args after unpack', () => {
    // Every entry point names the parameter $view; names are case-sensitive.
    expect(
      extract(`<?php
view(view: 'posts.show');
view(data: [], view: 'posts.second');
Route::view(view: 'a.named', uri: '/x');
Route::view('/y', view: 'a.mixed');
view(VIEW: 'posts.upper');
view(...$args);
view('posts.before_unpack', ...$data);
view(view: 'posts.named_before_unpack', ...$data);
Route::view('/welcome', ...$args);
view(...$args, view: 'posts.after_unpack');
`).map((c) => c.viewName),
    ).toEqual([
      'posts.show',
      'posts.second',
      'a.named',
      'a.mixed',
      'posts.before_unpack',
      'posts.named_before_unpack',
    ]);
  });

  it('ignores look-alike calls that do not render a view', () => {
    expect(
      extract(`<?php
$mailer->view('emails.welcome');
Cache::make('posts.show');
Route::get('/posts', 'posts.index');
preview('posts.show');
`),
    ).toEqual([]);
  });

  it("decodes single-quoted escapes only for \\\\ and \\', even if an escape_sequence node appears", () => {
    const fakeSingleQuoted = {
      type: 'string',
      namedChildren: [
        { type: 'string_content', text: 'admin' },
        { type: 'escape_sequence', text: String.raw`\x2e` },
        { type: 'string_content', text: 'users' },
      ],
    } as unknown as SyntaxNode;
    expect(staticPhpStringLiteral(fakeSingleQuoted)).toBe(String.raw`admin\x2eusers`);

    const fakeDoubleQuotedApostrophe = {
      type: 'encapsed_string',
      namedChildren: [
        { type: 'string_content', text: 'admin' },
        { type: 'escape_sequence', text: String.raw`\'` },
        { type: 'string_content', text: 'users' },
      ],
    } as unknown as SyntaxNode;
    expect(staticPhpStringLiteral(fakeDoubleQuotedApostrophe)).toBe(String.raw`admin\'users`);
  });

  it('finds calls nested in closures and arguments', () => {
    expect(
      extract(`<?php
Route::get('/', function () {
    return view('home');
});
return redirect()->with('html', view('partials.flash')->render());
`).map((c) => c.viewName),
    ).toEqual(['home', 'partials.flash']);
  });
});
