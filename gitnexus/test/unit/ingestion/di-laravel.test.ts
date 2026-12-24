import { describe, expect, it } from 'vitest';
import {
  extractLaravelBindingsFromSource,
  finalizeLaravelBindingsAcrossProviders,
  parseRegisteredProvidersFromTree,
} from '../../../src/core/ingestion/languages/php/laravel-bindings.js';
import { getPhpParser } from '../../../src/core/ingestion/languages/php/query.js';
import { parseSourceSafe } from '../../../src/core/tree-sitter/safe-parse.js';
import { matchLaravelConstructorInjections } from '../../../src/core/ingestion/languages/php/laravel.js';
import {
  LARAVEL_DI_BOUND_TYPES_PROPERTY,
  LARAVEL_DI_CONSTRUCTOR_ENABLED_PROPERTY,
} from '../../../src/core/ingestion/languages/php/laravel.js';
import { createKnowledgeGraph } from '../../../src/core/graph/graph.js';
import { generateId } from '../../../src/lib/utils.js';

const parse = (source: string) => parseSourceSafe(getPhpParser(), source);

describe('Laravel binding extraction', () => {
  it('parses registered providers and static bind/singleton/instance pairs', () => {
    const providers = parseRegisteredProvidersFromTree(
      parse('<?php return [App\\Providers\\AppServiceProvider::class];'),
      'bootstrap/providers.php',
    );
    expect(providers).toEqual(['App.Providers.AppServiceProvider']);

    const register = `<?php namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class AppServiceProvider extends ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
    $this->app->singleton(\\App\\Contracts\\Clock::class, \\App\\Services\\SystemClock::class);
    $this->app->instance(\\App\\Contracts\\Config::class, new \\App\\Services\\InlineConfig());
  }
}`;
    const { bindings } = extractLaravelBindingsFromSource(
      register,
      'app/Providers/AppServiceProvider.php',
      parse,
      'App.Providers.AppServiceProvider',
    );
    expect(bindings.map((b) => [b.method, b.abstractFqn, b.implementationFqn])).toEqual(
      expect.arrayContaining([
        ['bind', 'App.Contracts.Logger', 'App.Services.Audit'],
        ['singleton', 'App.Contracts.Clock', 'App.Services.SystemClock'],
        ['instance', 'App.Contracts.Config', 'App.Services.InlineConfig'],
      ]),
    );
    expect(bindings).toHaveLength(3);
  });

  it('ignores opaque keys, factories, and lookalike receivers', () => {
    const source = `<?php namespace App\\Providers;
class P {
  public function register(): void {
    $this->app->bind('opaque', \\App\\Services\\Audit::class);
    $this->app->bind(\\App\\Contracts\\Logger::class, fn () => new \\App\\Services\\Audit());
    $other = new \\stdClass();
    $other->app = $this;
    $other->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Debug::class);
  }
}`;
    expect(
      extractLaravelBindingsFromSource(source, 'p.php', parse, 'App.Providers.P').bindings,
    ).toEqual([]);
  });

  it('reads legacy config/app.php providers with namespace-owned class constants', () => {
    const config = `<?php
return [
  'providers' => [
    App\\Providers\\LegacyServiceProvider::class,
  ],
];`;
    expect(parseRegisteredProvidersFromTree(parse(config), 'config/app.php')).toEqual([
      'App.Providers.LegacyServiceProvider',
    ]);
  });

  it('drops competing unconditional bindings for the same abstract', () => {
    const source = `<?php namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class AppServiceProvider extends ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Debug::class);
  }
}`;
    expect(
      extractLaravelBindingsFromSource(source, 'p.php', parse, 'App.Providers.AppServiceProvider')
        .bindings,
    ).toEqual([]);
  });

  it('P1: suppresses static binding when the same abstract has an opaque registration in another provider', () => {
    const auditOnly = `<?php namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class AuditProvider extends ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
  }
}`;
    const closureProvider = `<?php namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class ClosureProvider extends ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Logger::class, fn () => new \\App\\Services\\Debug());
  }
}`;
    const merged = finalizeLaravelBindingsAcrossProviders([
      extractLaravelBindingsFromSource(auditOnly, 'a.php', parse, 'App.Providers.AuditProvider'),
      extractLaravelBindingsFromSource(
        closureProvider,
        'b.php',
        parse,
        'App.Providers.ClosureProvider',
      ),
    ]);
    expect(merged).toEqual([]);
  });

  it('P1: conditional registration poisons the abstract even when an unconditional static remains', () => {
    const source = `<?php namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class AppServiceProvider extends ServiceProvider {
  public function register(): void {
    if (true) {
      $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Debug::class);
    }
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
  }
}`;
    const { bindings } = extractLaravelBindingsFromSource(
      source,
      'app/Providers/AppServiceProvider.php',
      parse,
      'App.Providers.AppServiceProvider',
    );
    expect(bindings).toEqual([]);
  });

  it('P1: config/app.php providers list ignores aliases and other return-array class constants', () => {
    const config = `<?php
return [
  'aliases' => [
    'Log' => Illuminate\\Support\\Facades\\Log::class,
  ],
  'providers' => [
    App\\Providers\\LegacyServiceProvider::class,
  ],
];`;
    expect(parseRegisteredProvidersFromTree(parse(config), 'config/app.php')).toEqual([
      'App.Providers.LegacyServiceProvider',
    ]);
  });

  it('ignores decoy register methods and conditional bindings', () => {
    const source = `<?php namespace App\\Providers;
class Decoy {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Debug::class);
  }
}
use Illuminate\\Support\\ServiceProvider;
class AppServiceProvider extends ServiceProvider {
  public function register(): void {
    if (true) {
      $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Debug::class);
    }
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
  }
}`;
    const { bindings } = extractLaravelBindingsFromSource(
      source,
      'app/Providers/AppServiceProvider.php',
      parse,
      'App.Providers.AppServiceProvider',
    );
    expect(bindings).toEqual([]);
  });

  it('scopes use imports per PHP namespace block and prevents cross-namespace alias leaks', () => {
    const braced = `<?php
namespace App\\First {
  use Illuminate\\Support\\ServiceProvider;
  use App\\Wrong\\Logger as LogAlias;
  use App\\Wrong\\Impl as ImplAlias;
  class FirstProvider extends ServiceProvider {
    public function register(): void {
      $this->app->bind(LogAlias::class, ImplAlias::class);
    }
  }
}
namespace App\\Second {
  use Illuminate\\Support\\ServiceProvider;
  use App\\Contracts\\Logger as LogAlias;
  use App\\Services\\Audit as ImplAlias;
  class SecondProvider extends ServiceProvider {
    public function register(): void {
      $this->app->bind(LogAlias::class, ImplAlias::class);
    }
  }
}`;
    const second = extractLaravelBindingsFromSource(
      braced,
      'providers.php',
      parse,
      'App.Second.SecondProvider',
    );
    expect(second.bindings).toEqual([
      {
        abstractFqn: 'App.Contracts.Logger',
        implementationFqn: 'App.Services.Audit',
        method: 'bind',
        filePath: 'providers.php',
      },
    ]);

    const unbraced = `<?php
namespace App\\First;
use Illuminate\\Support\\ServiceProvider;
use App\\Wrong\\Logger as LogAlias;
use App\\Wrong\\Impl as ImplAlias;
class FirstProvider extends ServiceProvider {
  public function register(): void {
    $this->app->bind(LogAlias::class, ImplAlias::class);
  }
}

namespace App\\Second;
use Illuminate\\Support\\ServiceProvider;
use App\\Contracts\\Logger as LogAlias;
class SecondProvider extends ServiceProvider {
  public function register(): void {
    $this->app->bind(LogAlias::class, LocalImpl::class);
  }
}`;
    const unbracedSecond = extractLaravelBindingsFromSource(
      unbraced,
      'unbraced.php',
      parse,
      'App.Second.SecondProvider',
    );
    // LogAlias resolves to Second's import, while unimported LocalImpl stays in App.Second (not App.Wrong).
    expect(unbracedSecond.bindings).toEqual([
      {
        abstractFqn: 'App.Contracts.Logger',
        implementationFqn: 'App.Second.LocalImpl',
        method: 'bind',
        filePath: 'unbraced.php',
      },
    ]);

    const providersConfig = `<?php
namespace Config\\One {
  use App\\Providers\\WrongProvider as P;
}
namespace Config\\Two {
  use App\\Providers\\RealProvider as P;
  return [P::class];
}`;
    expect(
      parseRegisteredProvidersFromTree(parse(providersConfig), 'bootstrap/providers.php'),
    ).toEqual(['App.Providers.RealProvider']);
  });

  it('treats bindings inside for, foreach, while, do-while, try, ternary, and short-circuit RHS as uncertain', () => {
    const loopCases: Array<[string, string]> = [
      [
        'for',
        'for ($i = 0; $i < 1; $i++) { $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Debug::class); }',
      ],
      [
        'foreach',
        'foreach ($items as $item) { $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Debug::class); }',
      ],
      [
        'while',
        'while ($cond) { $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Debug::class); }',
      ],
      [
        'do-while',
        'do { $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Debug::class); } while ($cond);',
      ],
      [
        'try',
        'try { $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Debug::class); } catch (\\Throwable $e) {}',
      ],
      [
        'ternary',
        '$cond ? $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Debug::class) : null;',
      ],
      [
        'short-circuit',
        '$cond && $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Debug::class);',
      ],
      [
        'null-coalesce-assign',
        '$cached ??= $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Debug::class);',
      ],
    ];
    for (const [, stmt] of loopCases) {
      const source = `<?php namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class AppServiceProvider extends ServiceProvider {
  public function register(): void {
    ${stmt}
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
    $this->app->singleton(\\App\\Contracts\\Clock::class, \\App\\Services\\SystemClock::class);
  }
}`;
      const res = extractLaravelBindingsFromSource(
        source,
        'app/Providers/AppServiceProvider.php',
        parse,
        'App.Providers.AppServiceProvider',
      );
      expect(res.uncertainAbstracts.has('app.contracts.logger')).toBe(true);
      expect(res.bindings.map((b) => [b.abstractFqn, b.implementationFqn])).toEqual([
        ['App.Contracts.Clock', 'App.Services.SystemClock'],
      ]);
    }
  });

  it('ignores registrations inside uninvoked closures, arrow functions, nested functions, and anonymous classes', () => {
    const source = `<?php namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class AppServiceProvider extends ServiceProvider {
  public function register(): void {
    $fn = function () {
      $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Debug::class);
    };
    $this->helper(fn () => $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Debug::class));
    function innerHelper() {
      $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Debug::class);
    }
    $anon = new class {
      public function register(): void {
        $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Debug::class);
      }
    };
    $this->app->bind(\\App\\Contracts\\Cache::class, function () {
      $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Debug::class);
      return new \\App\\Services\\ArrayCache();
    });
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
  }

  public function boot(): void {
    $helper = new class {
      public function register(): void {
        $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Debug::class);
      }
    };
  }
}`;
    const res = extractLaravelBindingsFromSource(
      source,
      'app/Providers/AppServiceProvider.php',
      parse,
      'App.Providers.AppServiceProvider',
    );
    expect(res.uncertainAbstracts.has('app.contracts.cache')).toBe(true);
    expect(res.uncertainAbstracts.has('app.contracts.logger')).toBe(false);
    expect(res.bindings.map((b) => [b.abstractFqn, b.implementationFqn])).toEqual([
      ['App.Contracts.Logger', 'App.Services.Audit'],
    ]);
  });
});

describe('Laravel constructor matches', () => {
  it('emits only constructor parameters with explicit container bindings', () => {
    const graph = createKnowledgeGraph();
    const methodId = generateId('Method', 'ctor');
    graph.addNode({
      id: methodId,
      label: 'Method',
      properties: {
        name: '__construct',
        filePath: 'app/Report.php',
        language: 'php',
        symfonyParameterTypes: ['App.Contracts.Logger', 'App.Contracts.Other'],
        [LARAVEL_DI_CONSTRUCTOR_ENABLED_PROPERTY]: true,
        [LARAVEL_DI_BOUND_TYPES_PROPERTY]: ['App.Contracts.Logger'],
      },
    });
    const matches = matchLaravelConstructorInjections(graph.getNode(methodId)!);
    expect(matches.map((m) => m.targetTypeName)).toEqual(['App.Contracts.Logger']);
  });
});
