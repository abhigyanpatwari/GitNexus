import { describe, expect, it } from 'vitest';
import Parser from 'tree-sitter';
import PHP from 'tree-sitter-php';
import {
  extractPhpRouterRequireBindings,
  shouldExtractPhpRouterRequireBindings,
} from '../../src/core/ingestion/languages/php/router-require-bindings.js';
import {
  applyPhpRouterRequireContexts,
  resolvePhpRouterRequireBindings,
} from '../../src/core/ingestion/languages/php/router-require-context.js';
import { qualifyStringActionController } from '../../src/core/ingestion/languages/php/route-group.js';
import {
  extractLaravelRoutes,
  type ExtractedRoute,
} from '../../src/core/ingestion/route-extractors/laravel.js';

const parser = new Parser();
parser.setLanguage(PHP.php_only);

const extractBindings = (source: string, filePath: string) => {
  const local = new Parser();
  local.setLanguage(PHP.php_only);
  return extractPhpRouterRequireBindings(local.parse(source), filePath);
};

describe('extractPhpRouterRequireBindings', () => {
  it('captures group require with prefix and namespace', () => {
    const bindings = extractBindings(
      `<?php
$app->router->group([
  'prefix' => 'api',
  'namespace' => 'App\\\\Http\\\\Controllers',
  'middleware' => ['jwt.auth'],
  'as' => 'api',
], function ($router) {
  require __DIR__ . '/../routes/web.php';
});
`,
      'bootstrap/app.php',
    );
    expect(bindings).toEqual([
      expect.objectContaining({
        filePath: 'bootstrap/app.php',
        requiredPath: 'routes/web.php',
        prefix: 'api',
        namespace: 'App\\Http\\Controllers',
        middleware: ['jwt.auth'],
        namePrefix: 'api',
      }),
    ]);
  });

  it('nested bootstrap groups compose outer prefix, middleware, and namespace', () => {
    const bindings = extractBindings(
      `<?php
$app->router->group([
  'prefix' => 'order',
  'middleware' => ['outer'],
  'namespace' => 'App\\\\Http\\\\Controllers',
  'as' => 'order',
], function ($router) {
  $router->group(['prefix' => 'v1', 'namespace' => 'Admin', 'as' => 'v1'], function ($router) {
    require __DIR__ . '/../routes/order.php';
  });
});
`,
      'bootstrap/app.php',
    );
    expect(bindings).toEqual([
      expect.objectContaining({
        requiredPath: 'routes/order.php',
        prefix: 'order/v1',
        namespace: 'App\\Http\\Controllers\\Admin',
        middleware: ['outer'],
        namePrefix: 'order.v1',
      }),
    ]);
  });

  it('extracts group+require from a non-bootstrap host file', () => {
    const bindings = extractBindings(
      `<?php
namespace App\\Providers;
class RouteServiceProvider {
  public function map($router) {
    $router->group(['prefix' => 'api'], function ($router) {
      require __DIR__ . '/../../routes/web.php';
    });
  }
}
`,
      'app/Providers/RouteServiceProvider.php',
    );
    expect(bindings[0]?.requiredPath).toBe('routes/web.php');
    expect(bindings[0]?.prefix).toBe('api');
  });

  it('supports $router->group with include', () => {
    const bindings = extractBindings(
      `<?php
$router->group(['prefix' => 'orders'], function ($router) {
  include __DIR__ . '/../routes/order.php';
});
`,
      'bootstrap/app.php',
    );
    expect(bindings[0]?.requiredPath).toBe('routes/order.php');
  });
});

describe('resolvePhpRouterRequireBindings', () => {
  const files = new Set(['bootstrap/app.php', 'routes/web.php', 'routes/order.php']);

  it('binds only when required path is an indexed route file', () => {
    const bindings = [
      {
        filePath: 'bootstrap/app.php',
        requiredPath: 'routes/order.php',
        prefix: 'orders',
        namespace: 'App\\Http\\Controllers',
        middleware: ['auth'],
        namePrefix: 'orders',
        lineNumber: 1,
        column: 0,
        controller: null,
        namespaceResets: false,
        once: false,
        appliesContext: true,
        unguarded: true,
        deferred: false,
      },
      {
        filePath: 'bootstrap/app.php',
        requiredPath: 'vendor/missing.php',
        prefix: 'x',
        namespace: null,
        middleware: [],
        namePrefix: null,
        lineNumber: 2,
        column: 0,
        controller: null,
        namespaceResets: false,
        once: false,
        appliesContext: true,
        unguarded: true,
        deferred: false,
      },
    ];
    const map = resolvePhpRouterRequireBindings(files, bindings);
    expect(map.get('routes/order.php')).toHaveLength(1);
    expect(map.has('vendor/missing.php')).toBe(false);
  });
});

describe('applyPhpRouterRequireContexts', () => {
  it('preserves Laravel group semantics and controller imports across files and worker order', () => {
    const host = extractBindings(
      `<?php
use App\\Http\\Controllers\\OrderController as Orders;
Route::group(['prefix' => 'api', 'as' => 'api.', 'namespace' => 'Legacy'], function () {
    Route::controller(Orders::class)->middleware('web|auth')->group(function () {
        require __DIR__ . '/../routes/web.php';
    });
});
`,
      'bootstrap/app.php',
    );
    const web = extractBindings(
      `<?php
Route::name('admin.')->prefix('admin')->group(fn () => require __DIR__ . '/orders.php');
`,
      'routes/web.php',
    );
    const routes = extractLaravelRoutes(
      parser.parse(`<?php
Route::get('/orders', 'index')->name('orders');
Route::get('/stats', 'StatsController@show');
Route::get('/ping', fn () => 'pong');
`),
      'routes/orders.php',
    );
    const files = ['bootstrap/app.php', 'routes/web.php', 'routes/orders.php'];
    const merged = applyPhpRouterRequireContexts(routes, files, [...host, ...web]);
    expect(merged).toMatchObject([
      {
        prefix: 'api/admin',
        middleware: ['web|auth'],
        routeName: 'api.admin.orders',
        controllerName: 'OrderController',
        controllerQualifiedName: 'App.Http.Controllers.OrderController',
        methodName: 'index',
      },
      {
        prefix: 'api/admin',
        routeName: null,
        controllerQualifiedName: 'Legacy.StatsController',
        methodName: 'show',
      },
      { routeName: null, controllerName: null, methodName: null },
    ]);
    const copy = structuredClone({ routes, bindings: [...web, ...host] });
    expect(applyPhpRouterRequireContexts(copy.routes, files, copy.bindings)).toEqual(merged);
  });

  it('keeps distinct Laravel and Lumen names for the same prefix and route action', () => {
    const bindings = extractBindings(
      `<?php
Route::group(['as' => 'api'], function () { require 'routes/web.php'; });
$router->group(['as' => 'api'], function () { require 'routes/web.php'; });
`,
      'bootstrap/app.php',
    );
    const routes = extractLaravelRoutes(
      parser.parse(`<?php Route::get('/x', 'OrderController@index')->name('orders');`),
      'routes/web.php',
    );
    const merged = applyPhpRouterRequireContexts(routes, ['routes/web.php'], bindings);
    expect(merged.map((route) => route.routeName)).toEqual(['apiorders', 'api.orders']);
  });

  it('restores a bare action only under a controller group, including Lumen aliases', () => {
    const bindings = extractBindings(
      `<?php
use App\\Api\\HomeController as Home;
require 'routes/web.php';
$router->group(['controller' => home::class], function () { require 'routes/web.php'; });
`,
      'bootstrap/app.php',
    );
    const routes = extractLaravelRoutes(
      parser.parse(`<?php $router->get('/x', ['uses' => 'show']);`),
      'routes/web.php',
    );
    expect(applyPhpRouterRequireContexts(routes, ['routes/web.php'], bindings)).toMatchObject([
      { controllerName: null, methodName: null },
      {
        controllerName: 'HomeController',
        controllerQualifiedName: 'App.Api.HomeController',
        methodName: 'show',
      },
    ]);
  });

  it('merges bootstrap group onto routes from required files', () => {
    const routes: ExtractedRoute[] = [
      {
        filePath: 'routes/order.php',
        httpMethod: 'get',
        routePath: '/x',
        routeName: 'x',
        controllerName: 'OrderController',
        methodName: 'index',
        middleware: [],
        prefix: 'v1',
        lineNumber: 1,
        stringAction: true,
      },
    ];
    const bindings = [
      {
        filePath: 'bootstrap/app.php',
        requiredPath: 'routes/order.php',
        prefix: 'order',
        namespace: 'App\\Http\\Controllers',
        middleware: ['auth'],
        namePrefix: 'order',
        lineNumber: 1,
        column: 0,
        controller: null,
        namespaceResets: false,
        once: false,
        appliesContext: true,
        unguarded: true,
        deferred: false,
      },
    ];
    const merged = applyPhpRouterRequireContexts(
      routes,
      ['routes/order.php', 'bootstrap/app.php'],
      bindings,
    );
    expect(merged[0]).toMatchObject({
      prefix: 'order/v1',
      middleware: ['auth'],
      routeName: 'order.x',
      controllerQualifiedName: 'App.Http.Controllers.OrderController',
    });
  });

  it('composes bootstrap and in-file namespace for string actions only', () => {
    const routes: ExtractedRoute[] = [
      {
        filePath: 'routes/admin.php',
        httpMethod: 'get',
        routePath: '/dash',
        routeName: 'dash',
        controllerName: 'DashController',
        methodName: 'index',
        middleware: [],
        prefix: null,
        lineNumber: 1,
        stringAction: true,
        stringActionGroupNamespace: 'Admin',
      },
      {
        filePath: 'routes/admin.php',
        httpMethod: 'get',
        routePath: '/abs',
        routeName: null,
        controllerName: 'Vendor\\AbsController',
        methodName: 'go',
        middleware: [],
        prefix: null,
        lineNumber: 2,
        stringAction: true,
        stringActionAbsoluteController: true,
        controllerQualifiedName: 'Vendor.AbsController',
      },
    ];
    const bindings = [
      {
        filePath: 'bootstrap/app.php',
        requiredPath: 'routes/admin.php',
        prefix: null,
        namespace: 'App\\Http\\Controllers',
        middleware: [],
        namePrefix: null,
        lineNumber: 1,
        column: 0,
        controller: null,
        namespaceResets: false,
        once: false,
        appliesContext: true,
        unguarded: true,
        deferred: false,
      },
    ];
    const merged = applyPhpRouterRequireContexts(
      routes,
      ['routes/admin.php', 'bootstrap/app.php'],
      bindings,
    );
    expect(merged[0]?.controllerQualifiedName).toBe('App.Http.Controllers.Admin.DashController');
    expect(merged[1]?.controllerQualifiedName).toBe('Vendor.AbsController');
  });

  it('bootstrap namespace does not prefix in-file absolute namespace reset', () => {
    const routes: ExtractedRoute[] = [
      {
        filePath: 'routes/admin.php',
        httpMethod: 'get',
        routePath: '/x',
        routeName: null,
        controllerName: 'UserController',
        methodName: 'index',
        middleware: [],
        prefix: null,
        lineNumber: 1,
        stringAction: true,
        stringActionGroupNamespace: 'Other.Ns',
        stringActionGroupNamespaceResets: true,
      },
    ];
    const bindings = [
      {
        filePath: 'bootstrap/app.php',
        requiredPath: 'routes/admin.php',
        prefix: null,
        namespace: 'App\\Http\\Controllers',
        middleware: [],
        namePrefix: null,
        lineNumber: 1,
        column: 0,
        controller: null,
        namespaceResets: false,
        once: false,
        appliesContext: true,
        unguarded: true,
        deferred: false,
      },
    ];
    const merged = applyPhpRouterRequireContexts(
      routes,
      ['routes/admin.php', 'bootstrap/app.php'],
      bindings,
    );
    expect(merged[0]?.controllerQualifiedName).toBe('Other.Ns.UserController');
  });
});

describe('extractPhpRouterRequireBindings — PHP include semantics', () => {
  it('concatenates require path operands verbatim, as PHP `.` does', () => {
    const bindings = extractBindings(
      `<?php
$app->router->group(['prefix' => 'api'], function ($router) {
  require __DIR__ . '/../routes/web' . '.php';
});
`,
      'bootstrap/app.php',
    );
    expect(bindings.map((b) => b.requiredPath)).toEqual(['routes/web.php']);
  });

  it('visits requires nested under if, loop, and block statements', () => {
    const bindings = extractBindings(
      `<?php
$app->router->group(['prefix' => 'api'], function ($router) {
  if (env('A')) {
    require __DIR__ . '/../routes/a.php';
  } else {
    foreach ([1] as $x) {
      $router->group(['prefix' => 'v1'], function ($router) {
        require __DIR__ . '/../routes/b.php';
      });
    }
  }
});
`,
      'bootstrap/app.php',
    );
    expect(bindings.map((b) => [b.requiredPath, b.prefix])).toEqual([
      ['routes/a.php', 'api'],
      ['routes/b.php', 'api/v1'],
    ]);
  });

  it('does not give the group context to requires in functions or closures it does not run', () => {
    const bindings = extractBindings(
      `<?php
$app->router->group(['prefix' => 'api'], function ($router) {
  function later() { require __DIR__ . '/../routes/a.php'; }
  $cb = function () { require __DIR__ . '/../routes/b.php'; };
});
`,
      'bootstrap/app.php',
    );
    expect(bindings.map((b) => [b.requiredPath, b.appliesContext, b.unguarded])).toEqual([
      ['routes/a.php', false, false],
      ['routes/b.php', false, false],
    ]);
  });

  it('marks require_once and include_once bindings', () => {
    const bindings = extractBindings(
      `<?php
$app->router->group(['prefix' => 'api'], function ($router) {
  require __DIR__ . '/../routes/a.php';
  require_once __DIR__ . '/../routes/b.php';
  include_once __DIR__ . '/../routes/c.php';
});
`,
      'bootstrap/app.php',
    );
    expect(bindings.map((b) => [b.requiredPath, b.once])).toEqual([
      ['routes/a.php', false],
      ['routes/b.php', true],
      ['routes/c.php', true],
    ]);
  });

  it('a require_once of an already-included routes file adds no context', () => {
    const bindings = extractBindings(
      `<?php
$app->router->group(['prefix' => 'first'], function ($router) {
  require_once __DIR__ . '/../routes/order.php';
});
$app->router->group(['prefix' => 'second'], function ($router) {
  require_once __DIR__ . '/../routes/order.php';
});
$app->router->group(['prefix' => 'third'], function ($router) {
  require __DIR__ . '/../routes/order.php';
});
`,
      'bootstrap/app.php',
    );
    const map = resolvePhpRouterRequireBindings(
      new Set(['bootstrap/app.php', 'routes/order.php']),
      bindings,
    );
    expect(map.get('routes/order.php')?.map((ctx) => ctx.prefix)).toEqual(['first', 'third']);
  });

  it('a top-level require counts as already run for a later require_once', () => {
    const bindings = extractBindings(
      `<?php
require __DIR__ . '/../routes/web.php';
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`,
      'bootstrap/app.php',
    );
    const map = resolvePhpRouterRequireBindings(
      new Set(['bootstrap/app.php', 'routes/web.php']),
      bindings,
    );
    expect(map.has('routes/web.php')).toBe(false);
  });

  it('a conditional grouped require_once does not suppress a later require_once', () => {
    const bindings = extractBindings(
      `<?php
$app->router->group(['prefix' => 'maybe'], function ($router) {
  if (env('X')) { require_once __DIR__ . '/../routes/web.php'; }
});
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`,
      'bootstrap/app.php',
    );
    const map = resolvePhpRouterRequireBindings(
      new Set(['bootstrap/app.php', 'routes/web.php']),
      bindings,
    );
    expect(map.get('routes/web.php')?.map((ctx) => ctx.prefix)).toEqual(['maybe', 'api']);
  });

  it('a group under a condition still applies its context', () => {
    const bindings = extractBindings(
      `<?php
if (env('X')) {
  $app->router->group(['prefix' => 'api'], function ($router) {
    require __DIR__ . '/../routes/web.php';
  });
}
`,
      'bootstrap/app.php',
    );
    const map = resolvePhpRouterRequireBindings(
      new Set(['bootstrap/app.php', 'routes/web.php']),
      bindings,
    );
    expect(map.get('routes/web.php')?.map((ctx) => ctx.prefix)).toEqual(['api']);
  });

  it('require_once in unrelated host files does not share include state', () => {
    const hostA = extractBindings(
      `<?php
$app->router->group(['prefix' => 'a'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`,
      'bootstrap/a.php',
    );
    const hostB = extractBindings(
      `<?php
$app->router->group(['prefix' => 'b'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`,
      'bootstrap/b.php',
    );
    const files = new Set(['bootstrap/a.php', 'bootstrap/b.php', 'routes/web.php']);
    const forward = resolvePhpRouterRequireBindings(files, [...hostA, ...hostB]);
    const reversed = resolvePhpRouterRequireBindings(files, [...hostB, ...hostA]);
    expect(forward.get('routes/web.php')?.map((ctx) => ctx.prefix)).toEqual(['a', 'b']);
    expect(reversed).toEqual(forward);
  });

  it('resolves the same contexts whatever order bindings arrive in', () => {
    const bindings = extractBindings(
      `<?php
$app->router->group(['prefix' => 'first'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
$app->router->group(['prefix' => 'second'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`,
      'bootstrap/app.php',
    );
    const files = new Set(['bootstrap/app.php', 'routes/web.php']);
    const forward = resolvePhpRouterRequireBindings(files, bindings);
    const reversed = resolvePhpRouterRequireBindings(files, [...bindings].reverse());
    expect(forward.get('routes/web.php')?.map((ctx) => ctx.prefix)).toEqual(['first']);
    expect(reversed).toEqual(forward);
  });

  it('require_once inside a method group does not suppress a later top-level require_once', () => {
    const bindings = extractBindings(
      `<?php
class Routes {
  public function map($app) {
    $app->router->group(['prefix' => 'inner'], function ($router) {
      require_once __DIR__ . '/../routes/web.php';
    });
  }
}
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`,
      'bootstrap/app.php',
    );
    const map = resolvePhpRouterRequireBindings(
      new Set(['bootstrap/app.php', 'routes/web.php']),
      bindings,
    );
    expect(map.get('routes/web.php')?.map((ctx) => ctx.prefix)).toEqual(['inner', 'api']);
  });

  it('treats require in finally as unguarded', () => {
    const bindings = extractBindings(
      `<?php
$app->router->group(['prefix' => 'api'], function ($router) {
  try {
    // no require
  } finally {
    require_once __DIR__ . '/../routes/web.php';
  }
});
`,
      'bootstrap/app.php',
    );
    expect(bindings).toEqual([
      expect.objectContaining({ prefix: 'api', unguarded: true, once: true }),
    ]);
  });

  it('treats require in finally as unguarded even when the try body may return', () => {
    const bindings = extractBindings(
      `<?php
$app->router->group(['prefix' => 'api'], function ($router) {
  try {
    return;
  } finally {
    require_once __DIR__ . '/../routes/web.php';
  }
});
`,
      'bootstrap/app.php',
    );
    expect(bindings).toEqual([
      expect.objectContaining({ prefix: 'api', unguarded: true, once: true }),
    ]);
    const map = resolvePhpRouterRequireBindings(
      new Set(['bootstrap/app.php', 'routes/web.php']),
      bindings,
    );
    expect(map.get('routes/web.php')?.map((ctx) => ctx.prefix)).toEqual(['api']);
  });

  it('does not treat a require in finally as definite when the try exits', () => {
    const source = `<?php
try {
  exit;
} finally {
  require_once __DIR__ . '/../routes/web.php';
}
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`;
    const bindings = extractBindings(source, 'bootstrap/app.php');
    expect(bindings.some((b) => b.requiredPath === 'routes/web.php')).toBe(false);
    expect(webContexts(source)).toBeUndefined();
  });

  it('a require in a for initializer counts as already run', () => {
    const source = `<?php
for (require_once __DIR__ . '/../routes/web.php'; false;) {}
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`;
    const bindings = extractBindings(source, 'bootstrap/app.php');
    expect(bindings.find((b) => !b.appliesContext)?.unguarded).toBe(true);
    expect(webContexts(source)).toBeUndefined();
  });

  it('runs the whole for initializer in finally even when the loop body is skipped', () => {
    const bindings = extractBindings(
      `<?php
try {
  throw new Error();
} catch (Exception $e) {
  require_once __DIR__ . '/../routes/skip.php';
} finally {
  for ($i = 0, require_once __DIR__ . '/../routes/web.php'; false; $i++) {
    require_once __DIR__ . '/../routes/body.php';
  }
}
`,
      'bootstrap/app.php',
    );
    expect(bindings.map((binding) => [binding.requiredPath, binding.unguarded])).toEqual([
      ['routes/web.php', true],
      ['routes/body.php', false],
    ]);
  });

  it('a conditional exit still leaves the finally require as a possible load', () => {
    const bindings = extractBindings(
      `<?php
try {
  if ($flag) exit;
} finally {
  require_once __DIR__ . '/../routes/web.php';
}
`,
      'bootstrap/app.php',
    );
    expect(bindings).toEqual([
      expect.objectContaining({ requiredPath: 'routes/web.php', unguarded: false }),
    ]);
  });

  it('a later entry still records a require_once the first entry had already loaded', () => {
    const a = extractBindings(
      `<?php
require __DIR__ . '/../routes/web.php';
require __DIR__ . '/../routes/mid.php';
`,
      'bootstrap/a.php',
    );
    const b = extractBindings(
      `<?php
require __DIR__ . '/../routes/mid.php';
`,
      'bootstrap/b.php',
    );
    const mid = extractBindings(
      `<?php
$router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/web.php';
});
`,
      'routes/mid.php',
    );
    const map = resolvePhpRouterRequireBindings(
      new Set(['bootstrap/a.php', 'bootstrap/b.php', 'routes/mid.php', 'routes/web.php']),
      [...a, ...b, ...mid],
    );
    expect(map.get('routes/web.php')?.map((ctx) => ctx.prefix)).toContain('api');
  });

  it('a require passed as a call argument counts as already run', () => {
    const source = `<?php
register(require_once __DIR__ . '/../routes/web.php');
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`;
    const bindings = extractBindings(source, 'bootstrap/app.php');
    expect(bindings.find((b) => !b.appliesContext)?.unguarded).toBe(true);
    expect(webContexts(source)).toBeUndefined();
  });

  it('a cycle of route files still applies the group context', () => {
    const a = extractBindings(
      `<?php
$router->group(['prefix' => 'api'], function ($router) {
  require __DIR__ . '/b.php';
});
`,
      'routes/a.php',
    );
    const b = extractBindings(
      `<?php
require __DIR__ . '/a.php';
`,
      'routes/b.php',
    );
    const map = resolvePhpRouterRequireBindings(new Set(['routes/a.php', 'routes/b.php']), [
      ...a,
      ...b,
    ]);
    expect(map.get('routes/b.php')?.map((ctx) => ctx.prefix)).toEqual(['api']);
  });

  it('a require cycle beside another root is still expanded', () => {
    const entry = extractBindings(
      `<?php
require __DIR__ . '/web.php';
`,
      'routes/a.php',
    );
    const b = extractBindings(
      `<?php
$router->group(['prefix' => 'api'], function ($router) {
  require __DIR__ . '/c.php';
});
`,
      'routes/b.php',
    );
    const c = extractBindings(
      `<?php
require __DIR__ . '/b.php';
`,
      'routes/c.php',
    );
    const map = resolvePhpRouterRequireBindings(
      new Set(['routes/a.php', 'routes/b.php', 'routes/c.php', 'routes/web.php']),
      [...entry, ...b, ...c],
    );
    expect(map.get('routes/c.php')?.map((ctx) => ctx.prefix)).toEqual(['api']);
  });

  it('does not turn every file downstream of a cycle into a separate entry point', () => {
    const b = extractBindings(
      `<?php $router->group(['prefix' => 'api'], function () { require 'routes/c.php'; });`,
      'routes/b.php',
    );
    const c = extractBindings(
      `<?php require_once 'routes/b.php'; require 'routes/a.php';`,
      'routes/c.php',
    );
    const a = extractBindings(`<?php require 'routes/web.php';`, 'routes/a.php');
    const files = ['routes/a.php', 'routes/b.php', 'routes/c.php', 'routes/web.php'];
    const map = resolvePhpRouterRequireBindings(files, [...a, ...b, ...c]);
    expect(map.get('routes/web.php')?.map((ctx) => ctx.prefix)).toEqual(['api']);
    expect(resolvePhpRouterRequireBindings(files, [...c, ...b, ...a])).toEqual(map);
  });

  it('a require in a while condition counts as already run', () => {
    const source = `<?php
while (require_once __DIR__ . '/../routes/web.php') {}
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`;
    const bindings = extractBindings(source, 'bootstrap/app.php');
    expect(bindings.find((b) => !b.appliesContext)?.unguarded).toBe(true);
    expect(webContexts(source)).toBeUndefined();
  });

  it('a require on the left of ?? counts as already run', () => {
    const source = `<?php
$x = (require_once __DIR__ . '/../routes/web.php') ?? $fallback;
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`;
    const bindings = extractBindings(source, 'bootstrap/app.php');
    expect(bindings.find((b) => !b.appliesContext)?.unguarded).toBe(true);
    expect(webContexts(source)).toBeUndefined();
  });

  it('matches an imported group controller alias case-insensitively', () => {
    const bindings = extractBindings(
      `<?php
namespace Two {
  use App\\Two\\Foo;
  $app->router->group(['controller' => foo::class], function ($router) {
    require __DIR__ . '/../routes/web.php';
  });
}
`,
      'bootstrap/app.php',
    );
    expect(bindings[0]?.controller).toBe('App\\Two\\Foo');
  });

  it('qualifies a group controller from the namespace that contains the group', () => {
    const bindings = extractBindings(
      `<?php
namespace One {
  use App\\One\\Foo;
}
namespace Two {
  use App\\Two\\Foo;
  $app->router->group(['controller' => Foo::class], function ($router) {
    require __DIR__ . '/../routes/web.php';
  });
}
`,
      'bootstrap/app.php',
    );
    expect(bindings[0]?.controller).toBe('App\\Two\\Foo');
  });

  it('a deferred require does not inherit the file load context', () => {
    const host = extractBindings(
      `<?php
$router->group(['prefix' => 'api'], function ($router) {
  require __DIR__ . '/b.php';
});
`,
      'routes/a.php',
    );
    const nested = extractBindings(
      `<?php
function later() {
  require __DIR__ . '/web.php';
}
`,
      'routes/b.php',
    );
    const map = resolvePhpRouterRequireBindings(
      new Set(['routes/a.php', 'routes/b.php', 'routes/web.php']),
      [...host, ...nested],
    );
    expect(map.get('routes/web.php')).toBeUndefined();
  });

  it('qualifies a group controller through the host file use import', () => {
    const bindings = extractBindings(
      `<?php
use App\\Http\\Controllers\\HomeController;
$app->router->group(['controller' => HomeController::class, 'prefix' => 'api'], function ($router) {
  require __DIR__ . '/../routes/web.php';
});
`,
      'bootstrap/app.php',
    );
    expect(bindings[0]?.controller).toBe('App\\Http\\Controllers\\HomeController');
  });

  it('a union catch that includes Throwable handles the throw', () => {
    const source = `<?php
try { throw new Exception(); } catch (Throwable|Stringable $e) {}
require __DIR__ . '/../routes/web.php';
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`;
    const bindings = extractBindings(source, 'bootstrap/app.php');
    expect(bindings.find((b) => !b.once && !b.appliesContext)?.unguarded).toBe(true);
    expect(webContexts(source)).toBeUndefined();
  });

  it('a differently cased Throwable catch still handles the throw', () => {
    const source = `<?php
try { throw new Exception(); } catch (throwable $e) {}
require __DIR__ . '/../routes/web.php';
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`;
    const bindings = extractBindings(source, 'bootstrap/app.php');
    expect(bindings.find((b) => !b.once && !b.appliesContext)?.unguarded).toBe(true);
    expect(webContexts(source)).toBeUndefined();
  });

  it('an imported Throwable catch matches a differently cased type', () => {
    const source = `<?php
namespace App;
use Throwable;
try { throw new Exception(); } catch (throwable $e) {}
require __DIR__ . '/../routes/web.php';
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`;
    const bindings = extractBindings(source, 'bootstrap/app.php');
    expect(bindings.find((b) => !b.once && !b.appliesContext)?.unguarded).toBe(true);
    expect(webContexts(source)).toBeUndefined();
  });

  it('does not treat a break inside a loop as guarding a later require in the same block', () => {
    const source = `<?php
$app->router->group(['prefix' => 'api'], function ($router) {
  foreach ([1] as $x) {
    break;
  }
  require __DIR__ . '/../routes/web.php';
});
$app->router->group(['prefix' => 'later'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`;
    const bindings = extractBindings(source, 'bootstrap/app.php');
    expect(
      bindings.find((b) => b.requiredPath === 'routes/web.php' && b.prefix === 'api')?.unguarded,
    ).toBe(true);
    expect(webContexts(source)).toEqual(['api']);
  });

  it('drops a second unguarded require_once of the same file in one host', () => {
    expect(
      webContexts(`<?php
$app->router->group(['prefix' => 'a'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
  require_once __DIR__ . '/../routes/web.php';
});
`),
    ).toEqual(['a']);
  });

  it('matches uppercase router GROUP for extraction gate', () => {
    expect(
      shouldExtractPhpRouterRequireBindings(`<?php
$app->router->GROUP([], function () { require __DIR__ . '/routes/web.php'; });
`),
    ).toBe(true);
  });

  it('matches uppercase REQUIRE inside a group for extraction gate', () => {
    expect(
      shouldExtractPhpRouterRequireBindings(`<?php
$app->router->group([], function () { REQUIRE __DIR__ . '/routes/web.php'; });
`),
    ).toBe(true);
  });

  it('treats require inside do-while body as unguarded', () => {
    const bindings = extractBindings(
      `<?php
$app->router->group(['prefix' => 'first'], function ($router) {
  do {
    require_once __DIR__ . '/../routes/web.php';
  } while (false);
});
$app->router->group(['prefix' => 'second'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`,
      'bootstrap/app.php',
    );
    const map = resolvePhpRouterRequireBindings(
      new Set(['bootstrap/app.php', 'routes/web.php']),
      bindings,
    );
    expect(map.get('routes/web.php')?.map((ctx) => ctx.prefix)).toEqual(['first']);
  });

  it('a require nested in a condition does not count as already run', () => {
    const bindings = extractBindings(
      `<?php
if (env('X')) { require __DIR__ . '/../routes/web.php'; }
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`,
      'bootstrap/app.php',
    );
    const map = resolvePhpRouterRequireBindings(
      new Set(['bootstrap/app.php', 'routes/web.php']),
      bindings,
    );
    expect(map.get('routes/web.php')?.map((ctx) => ctx.prefix)).toEqual([null, 'api']);
  });

  it('a require inside a function does not count as already run', () => {
    const bindings = extractBindings(
      `<?php
function boot() { require __DIR__ . '/../routes/web.php'; }
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`,
      'bootstrap/app.php',
    );
    const map = resolvePhpRouterRequireBindings(
      new Set(['bootstrap/app.php', 'routes/web.php']),
      bindings,
    );
    expect(map.get('routes/web.php')?.map((ctx) => ctx.prefix)).toEqual([null, 'api']);
  });

  const webContexts = (source: string): (string | null)[] | undefined =>
    resolvePhpRouterRequireBindings(
      new Set(['bootstrap/app.php', 'routes/web.php']),
      extractBindings(source, 'bootstrap/app.php'),
    )
      .get('routes/web.php')
      ?.map((ctx) => ctx.prefix);

  it('a require in an if condition counts as already run', () => {
    const source = `<?php
if (require_once __DIR__ . '/../routes/web.php') {}
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`;
    const bindings = extractBindings(source, 'bootstrap/app.php');
    expect(bindings.find((b) => !b.appliesContext)?.unguarded).toBe(true);
    expect(webContexts(source)).toBeUndefined();
  });

  it('a require in an elseif condition does not count as already run', () => {
    const source = `<?php
if ($c) {
} elseif (require_once __DIR__ . '/../routes/web.php') {
}
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`;
    const bindings = extractBindings(source, 'bootstrap/app.php');
    expect(bindings.find((b) => !b.appliesContext)?.unguarded).toBe(false);
    expect(webContexts(source)).toEqual([null, 'api']);
  });

  it('a deferred require does not hide the entry file that loads its host', () => {
    const a = extractBindings(
      `<?php
$router->group(['prefix' => 'api'], function ($router) {
  require __DIR__ . '/b.php';
});
`,
      'routes/a.php',
    );
    const b = extractBindings(
      `<?php
function later() {
  require __DIR__ . '/a.php';
}
`,
      'routes/b.php',
    );
    const map = resolvePhpRouterRequireBindings(new Set(['routes/a.php', 'routes/b.php']), [
      ...a,
      ...b,
    ]);
    expect(b.some((binding) => binding.deferred)).toBe(true);
    expect(map.get('routes/b.php')?.map((ctx) => ctx.prefix)).toEqual(['api']);
  });

  it('a require operand of an eager operator counts as already run', () => {
    const source = `<?php
$x = (require_once __DIR__ . '/../routes/web.php') + 1;
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`;
    const bindings = extractBindings(source, 'bootstrap/app.php');
    expect(bindings.find((b) => !b.appliesContext)?.unguarded).toBe(true);
    expect(webContexts(source)).toBeUndefined();
  });

  it('a require on the left of && counts as already run', () => {
    const source = `<?php
$x = (require_once __DIR__ . '/../routes/web.php') && $on;
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`;
    const bindings = extractBindings(source, 'bootstrap/app.php');
    expect(bindings.find((b) => !b.appliesContext)?.unguarded).toBe(true);
    expect(webContexts(source)).toBeUndefined();
  });

  it('a require assigned to a variable counts as already run', () => {
    const source = `<?php
$x = require_once __DIR__ . '/../routes/web.php';
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`;
    const bindings = extractBindings(source, 'bootstrap/app.php');
    expect(bindings.find((b) => !b.appliesContext)?.unguarded).toBe(true);
    expect(webContexts(source)).toBeUndefined();
  });

  it('a require on the right of && does not count as already run', () => {
    expect(
      webContexts(`<?php
$on && require_once __DIR__ . '/../routes/web.php';
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`),
    ).toEqual([null, 'api']);
  });

  it('a later require_once cannot bypass a bare require after the same early return', () => {
    const source = `<?php
if (!$on) { return; }
require __DIR__ . '/../routes/web.php';
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`;
    const bindings = extractBindings(source, 'bootstrap/app.php');
    expect(bindings.find((b) => !b.once && !b.appliesContext)?.unguarded).toBe(false);
    expect(webContexts(source)).toBeUndefined();
    // An early return from the included file still lets its caller continue.
    const caller = extractBindings(
      `<?php require 'routes/mid.php';
$router->group(['prefix' => 'caller'], function () { require_once 'routes/web.php'; });`,
      'bootstrap/app.php',
    );
    const mid = extractBindings(source, 'routes/mid.php');
    const map = resolvePhpRouterRequireBindings(
      ['routes/mid.php', 'routes/web.php'],
      [...caller, ...mid],
    );
    expect(map.get('routes/web.php')?.map((ctx) => ctx.prefix)).toEqual([null, 'caller']);
  });

  it('a caught try throw does not guard a later unconditional require', () => {
    const source = `<?php
try { throw new Exception(); } catch (Throwable $e) {}
require __DIR__ . '/../routes/web.php';
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`;
    const bindings = extractBindings(source, 'bootstrap/app.php');
    expect(bindings.find((b) => !b.once && !b.appliesContext)?.unguarded).toBe(true);
    expect(webContexts(source)).toBeUndefined();
  });

  it('a throw inside a caught try still guards the rest of that try body', () => {
    const source = `<?php
try {
  if ($x) throw new Exception();
  require __DIR__ . '/../routes/web.php';
} catch (Throwable $e) {}
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`;
    const bindings = extractBindings(source, 'bootstrap/app.php');
    expect(bindings.find((b) => !b.once)?.unguarded).toBe(false);
    expect(webContexts(source)).toEqual([null, 'api']);
  });

  it('an uncaught RuntimeException prevents all subsequent requires', () => {
    const source = `<?php
try { throw new RuntimeException(); } catch (Error $e) {}
require __DIR__ . '/../routes/web.php';
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`;
    const bindings = extractBindings(source, 'bootstrap/app.php');
    expect(bindings).toEqual([]);
    expect(webContexts(source)).toBeUndefined();
  });

  it('distinguishes global types from catch aliases and still visits finally', () => {
    const source = `<?php
namespace App;
use RuntimeException as Failure;
try { throw new Failure(); } catch (\\Error $e) { require 'routes/unreachable.php'; }
finally { require 'routes/finally.php'; }
require 'routes/never.php';
`;
    expect(extractBindings(source, 'bootstrap/app.php').map((b) => b.requiredPath)).toEqual([
      'routes/finally.php',
    ]);
  });

  it('preserves a possible load when a typed catch can handle the exception', () => {
    const bindings = extractBindings(
      `<?php
try { throw new RuntimeException(); } catch (Exception $e) {}
require 'routes/web.php';
`,
      'bootstrap/app.php',
    );
    expect(bindings.map((b) => b.requiredPath)).toEqual(['routes/web.php']);
  });

  it('does not skip an enclosing finally when a return exits a try block', () => {
    const bindings = extractBindings(
      `<?php
try { return; die; } finally { require 'routes/finally.php'; }
require 'routes/unreachable.php';
`,
      'bootstrap/app.php',
    );
    expect(bindings.map((b) => b.requiredPath)).toEqual(['routes/finally.php']);
  });

  it('a return in finally also prevents later loads', () => {
    expect(
      extractBindings(
        `<?php
try { run(); } finally { return; }
require 'routes/web.php';`,
        'bootstrap/app.php',
      ),
    ).toEqual([]);
  });

  it('retains finally when only one branch reaches exit', () => {
    const bindings = extractBindings(
      `<?php
try { if ($done) return; exit; } finally { require 'routes/finally.php'; }
require 'routes/unreachable.php';
`,
      'bootstrap/app.php',
    );
    expect(bindings).toMatchObject([{ requiredPath: 'routes/finally.php', unguarded: false }]);
  });

  it.each(['die;', "die('stop');", 'exit;'])('ignores requires after %s', (exit) => {
    const bindings = extractBindings(
      `<?php ${exit} require 'routes/web.php';`,
      'bootstrap/app.php',
    );
    expect(bindings).toEqual([]);
  });

  it('an unqualified Throwable inside a namespace does not count as caught', () => {
    const source = `<?php
namespace App;
try { throw new \\RuntimeException(); } catch (Throwable $e) {}
require __DIR__ . '/../routes/web.php';
`;
    const bindings = extractBindings(source, 'bootstrap/app.php');
    expect(bindings.find((b) => !b.once)?.unguarded).toBe(false);
  });

  it('an outer Throwable catch covers a throw the inner catch misses', () => {
    const source = `<?php
try {
  try { throw new Exception(); } catch (Error $e) {}
} catch (Throwable $e) {}
require __DIR__ . '/../routes/web.php';
`;
    const bindings = extractBindings(source, 'bootstrap/app.php');
    expect(bindings.find((b) => !b.once)?.unguarded).toBe(true);
  });

  it('forwards a group controller onto the require binding', () => {
    const bindings = extractBindings(
      `<?php
$app->router->group(['controller' => HomeController::class, 'prefix' => 'api'], function ($router) {
  require __DIR__ . '/../routes/web.php';
});
`,
      'bootstrap/app.php',
    );
    expect(bindings[0]?.controller).toBe('HomeController');
  });

  it('does not prepend a group namespace that already qualifies the action ignoring case', () => {
    expect(
      qualifyStringActionController(
        'app\\http\\controllers\\UserController',
        'App\\Http\\Controllers',
        false,
        null,
      ),
    ).toBe('app.http.controllers.UserController');
  });

  it('a require after break in a do-body is not a definite load', () => {
    const source = `<?php
do {
  break;
  require_once __DIR__ . '/../routes/web.php';
} while (0);
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`;
    const bindings = extractBindings(source, 'bootstrap/app.php');
    expect(bindings.find((b) => b.lineNumber === 3)).toBeUndefined();
    expect(webContexts(source)).toEqual(['api']);
  });

  it('break 2 does not hide a require after the outer loop', () => {
    const source = `<?php
foreach ([1] as $i) {
  foreach ([1] as $j) { break 2; }
}
require_once __DIR__ . '/../routes/web.php';
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`;
    const bindings = extractBindings(source, 'bootstrap/app.php');
    expect(bindings.find((b) => !b.appliesContext)?.unguarded).toBe(true);
    expect(webContexts(source)).toBeUndefined();
  });

  it('a require in a ternary condition counts as already run', () => {
    const source = `<?php
$x = (require_once __DIR__ . '/../routes/web.php') ? 1 : 2;
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`;
    const bindings = extractBindings(source, 'bootstrap/app.php');
    expect(bindings.find((b) => !b.appliesContext)?.unguarded).toBe(true);
    expect(webContexts(source)).toBeUndefined();
  });

  it('a require in a ternary branch does not count as already run', () => {
    expect(
      webContexts(`<?php
$x = $on ? require_once __DIR__ . '/../routes/web.php' : 0;
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`),
    ).toEqual([null, 'api']);
  });

  it('a require used as a return value counts as already run', () => {
    const bindings = extractBindings(
      `<?php
return require_once __DIR__ . '/../routes/web.php';
`,
      'bootstrap/app.php',
    );
    expect(bindings).toEqual([
      expect.objectContaining({ requiredPath: 'routes/web.php', unguarded: true }),
    ]);
  });

  it('break 2 does not treat a require in the outer loop as a definite load', () => {
    const source = `<?php
foreach ([1] as $i) {
  foreach ([1] as $j) { break 2; }
  require_once __DIR__ . '/../routes/web.php';
}
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`;
    const bindings = extractBindings(source, 'bootstrap/app.php');
    expect(bindings.find((b) => b.lineNumber === 3)?.unguarded).toBe(false);
    expect(webContexts(source)).toContain('api');
  });

  it('goto does not hide a require at the target label', () => {
    const bindings = extractBindings(
      `<?php
goto done;
done:
require __DIR__ . '/../routes/web.php';
`,
      'bootstrap/app.php',
    );
    expect(bindings.some((b) => b.requiredPath === 'routes/web.php' && b.unguarded)).toBe(true);
  });

  it('a require between a goto and its label is not a definite load', () => {
    const source = `<?php
goto done;
require_once __DIR__ . '/../routes/web.php';
done:
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`;
    const bindings = extractBindings(source, 'bootstrap/app.php');
    expect(bindings.find((b) => !b.appliesContext)?.unguarded).toBe(false);
    expect(webContexts(source)).toEqual([null, 'api']);
  });

  it('an else require is still extracted when the then branch returns', () => {
    const bindings = extractBindings(
      `<?php
if ($c) return;
else require __DIR__ . '/../routes/web.php';
`,
      'bootstrap/app.php',
    );
    expect(bindings).toEqual([
      expect.objectContaining({ requiredPath: 'routes/web.php', unguarded: false }),
    ]);
  });

  it('an imported Throwable catch handles a throw in that namespace', () => {
    const source = `<?php
namespace App;
use Throwable;
try { throw new Exception(); } catch (Throwable $e) {}
require __DIR__ . '/../routes/web.php';
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`;
    const bindings = extractBindings(source, 'bootstrap/app.php');
    expect(bindings.find((b) => !b.once && !b.appliesContext)?.unguarded).toBe(true);
    expect(webContexts(source)).toBeUndefined();
  });

  it('a later unguarded require reuses nested loads from an earlier guarded walk', () => {
    const bootstrap = extractBindings(
      `<?php
if ($c) {
  require_once __DIR__ . '/../routes/mid.php';
}
require __DIR__ . '/../routes/mid.php';
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`,
      'bootstrap/app.php',
    );
    const mid = extractBindings(
      `<?php
require __DIR__ . '/web.php';
`,
      'routes/mid.php',
    );
    const map = resolvePhpRouterRequireBindings(
      new Set(['bootstrap/app.php', 'routes/mid.php', 'routes/web.php']),
      [...bootstrap, ...mid],
    );
    expect(map.get('routes/web.php')?.map((ctx) => ctx.prefix)).toBeUndefined();
  });

  it('cross-host require_once skips after an unguarded load in another host', () => {
    const apiBindings = extractBindings(
      `<?php
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`,
      'routes/api.php',
    );
    const webBindings = extractBindings(
      `<?php
require __DIR__ . '/web.php';
`,
      'routes/web.php',
    );
    const bootstrapBindings = extractBindings(
      `<?php
require __DIR__ . '/../routes/api.php';
$app->router->group(['prefix' => 'v2'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`,
      'bootstrap/app.php',
    );
    const files = new Set(['bootstrap/app.php', 'routes/api.php', 'routes/web.php']);
    const map = resolvePhpRouterRequireBindings(files, [
      ...bootstrapBindings,
      ...apiBindings,
      ...webBindings,
    ]);
    expect(map.get('routes/web.php')?.map((ctx) => ctx.prefix)).toEqual(['api']);
  });

  it('skipping require_once in one entry walk keeps it for another entry', () => {
    const entryA = extractBindings(
      `<?php
require __DIR__ . '/../routes/web.php';
require __DIR__ . '/../routes/mid.php';
`,
      'bootstrap/a.php',
    );
    const entryC = extractBindings(
      `<?php
$app->router->group(['prefix' => 'c'], function ($router) {
  require __DIR__ . '/../routes/mid.php';
});
`,
      'bootstrap/c.php',
    );
    const mid = extractBindings(
      `<?php
$app->router->group(['prefix' => 'mid'], function ($router) {
  require_once __DIR__ . '/web.php';
});
`,
      'routes/mid.php',
    );
    const map = resolvePhpRouterRequireBindings(
      new Set(['bootstrap/a.php', 'bootstrap/c.php', 'routes/mid.php', 'routes/web.php']),
      [...entryA, ...entryC, ...mid],
    );
    expect(map.get('routes/web.php')?.map((ctx) => ctx.prefix)).toEqual([null, 'c/mid']);
  });

  it('a return inside a group closure only guards the rest of that closure', () => {
    expect(
      webContexts(`<?php
$app->router->group(['prefix' => 'first'], function ($router) {
  require __DIR__ . '/../routes/web.php';
  return;
});
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`),
    ).toEqual(['first']);
  });

  it('an unbraced conditional do-body does not count as already run', () => {
    expect(
      webContexts(`<?php
$app->router->group(['prefix' => 'first'], function ($router) {
  do if ($on) require_once __DIR__ . '/../routes/web.php'; while (0);
});
$app->router->group(['prefix' => 'api'], function ($router) {
  require_once __DIR__ . '/../routes/web.php';
});
`),
    ).toEqual(['first', 'api']);
  });

  it('a file required both bare and inside a group keeps both contexts', () => {
    expect(
      webContexts(`<?php
$app->router->group(['prefix' => 'api'], function ($router) {
  require __DIR__ . '/../routes/web.php';
});
require __DIR__ . '/../routes/web.php';
`),
    ).toEqual(['api', null]);
  });

  it('orders same-line requires by column whatever order bindings arrive in', () => {
    const bindings = extractBindings(
      `<?php
$app->router->group(['prefix' => 'api'], function ($router) { require_once __DIR__ . '/../routes/web.php'; }); require_once __DIR__ . '/../routes/web.php';
`,
      'bootstrap/app.php',
    );
    const files = new Set(['bootstrap/app.php', 'routes/web.php']);
    const forward = resolvePhpRouterRequireBindings(files, bindings);
    const reversed = resolvePhpRouterRequireBindings(files, [...bindings].reverse());
    expect(forward.get('routes/web.php')?.map((ctx) => ctx.prefix)).toEqual(['api']);
    expect(reversed).toEqual(forward);
  });

  it('deduplicates identical contexts', () => {
    expect(
      webContexts(`<?php
$app->router->group(['prefix' => 'api'], function ($router) {
  require __DIR__ . '/../routes/web.php';
  require __DIR__ . '/../routes/web.php';
});
`),
    ).toEqual(['api']);
  });

  it('accepts (__DIR__) and lowercase __dir__ in a require path', () => {
    const bindings = extractBindings(
      `<?php
$app->router->group([], function ($router) {
  require (__DIR__) . '/../routes/a.php';
  require __dir__ . '/../routes/b.php';
});
`,
      'bootstrap/app.php',
    );
    expect(bindings.map((b) => b.requiredPath)).toEqual(['routes/a.php', 'routes/b.php']);
  });

  it('folds a parenthesized require path', () => {
    const bindings = extractBindings(
      `<?php
$app->router->group(['prefix' => 'api'], function ($router) {
  require (__DIR__ . '/../routes/web.php');
});
`,
      'bootstrap/app.php',
    );
    expect(bindings.map((b) => b.requiredPath)).toEqual(['routes/web.php']);
  });
});

describe('route files required by other route files', () => {
  const bootstrap = extractBindings(
    `<?php
$app->router->group([
  'prefix' => 'api',
  'namespace' => 'App\\\\Http\\\\Controllers',
  'middleware' => 'jwt',
  'as' => 'api',
], function ($router) {
  require __DIR__ . '/../routes/web.php';
});
`,
    'bootstrap/app.php',
  );
  const web = extractBindings(
    `<?php
$router->group(['prefix' => 'v1', 'namespace' => 'Admin', 'middleware' => 'admin', 'as' => 'v1'], function ($router) {
  require __DIR__ . '/admin.php';
});
`,
    'routes/web.php',
  );
  const files = ['bootstrap/app.php', 'routes/web.php', 'routes/admin.php'];

  it('composes the host route file contexts with the inner group', () => {
    const map = resolvePhpRouterRequireBindings(files, [...web, ...bootstrap]);
    expect(map.get('routes/admin.php')).toEqual([
      {
        receiverKind: 'lumen',
        prefix: 'api/v1',
        namespace: 'App\\Http\\Controllers\\Admin',
        middleware: ['jwt', 'admin'],
        namePrefix: 'api.v1',
        controller: null,
      },
    ]);
  });

  it.each(['require_once', 'require'])(
    'a %s back into a file that is already running adds no context',
    (keyword) => {
      const admin = extractBindings(
        `<?php
${keyword} __DIR__ . '/web.php';
`,
        'routes/admin.php',
      );
      const map = resolvePhpRouterRequireBindings(files, [...bootstrap, ...web, ...admin]);
      expect(map.get('routes/web.php')?.map((ctx) => ctx.prefix)).toEqual(['api']);
      expect(map.get('routes/admin.php')?.map((ctx) => ctx.prefix)).toEqual(['api/v1']);
    },
  );

  it('bounds the contexts a chain of multiplying route files can produce', () => {
    const chain: string[] = ['bootstrap/app.php'];
    const bindings = [];
    for (let i = 0; i < 12; i++) {
      const host = i === 0 ? 'bootstrap/app.php' : `routes/r${i - 1}.php`;
      const target = `routes/r${i}.php`;
      chain.push(target);
      bindings.push(
        ...extractBindings(
          `<?php
$router->group(['prefix' => 'a'], function ($router) { require '${target}'; });
$router->group(['prefix' => 'b'], function ($router) { require '${target}'; });
`,
          host,
        ),
      );
    }
    const map = resolvePhpRouterRequireBindings(chain, bindings);
    const contexts = map.get('routes/r11.php') ?? [];
    const prefixes = contexts.map((ctx) => ctx.prefix);
    // Each hop is required under `a` and under `b`. The walk fills the cap
    // from the `a` side first, but the kept prefixes are still distinct
    // compositions, not 256 copies of one context.
    expect(contexts).toHaveLength(256);
    expect(new Set(prefixes).size).toBe(256);
    expect(prefixes.some((prefix) => prefix?.split('/').includes('b'))).toBe(true);
  });

  it('applies bare and grouped contexts to extracted routes', () => {
    const routesSource = `<?php
$router->get('/orders', ['as' => 'orders', 'uses' => 'OrderController@index']);
`;
    const routes = extractLaravelRoutes(parser.parse(routesSource), 'routes/orders.php');
    const host = extractBindings(
      `<?php
require __DIR__ . '/../routes/orders.php';
$app->router->group(['prefix' => 'api', 'middleware' => 'jwt', 'as' => 'api'], function ($router) {
  require __DIR__ . '/../routes/orders.php';
});
`,
      'bootstrap/app.php',
    );
    const merged = applyPhpRouterRequireContexts(
      routes,
      ['bootstrap/app.php', 'routes/orders.php'],
      host,
    );
    expect(merged.map((r) => [r.prefix, r.middleware, r.routeName])).toEqual([
      [null, [], 'orders'],
      ['api', ['jwt'], 'api.orders'],
    ]);
  });
});

describe('extractPhpRouterRequireBindings — negatives', () => {
  it('ignores the group attributes of an explicitly unrelated router binding', () => {
    const bindings = extractBindings(
      `<?php
$router = new Other\\Client();
$router->group(['prefix' => 'fake'], function () { require 'routes/web.php'; });
`,
      'bootstrap/app.php',
    );
    expect(bindings.some((binding) => binding.appliesContext)).toBe(false);
  });

  it('require of non-routes file inside group does not bind route context', () => {
    const bindings = extractBindings(
      `<?php
$app->router->group(['prefix' => 'api'], function ($router) {
  require __DIR__ . '/../config/helpers.php';
});
`,
      'bootstrap/app.php',
    );
    const map = resolvePhpRouterRequireBindings(
      new Set(['bootstrap/app.php', 'config/helpers.php']),
      bindings,
    );
    expect(map.size).toBe(0);
  });
});
