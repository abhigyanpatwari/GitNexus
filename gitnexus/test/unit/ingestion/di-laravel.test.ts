import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SupportedLanguages } from 'gitnexus-shared';
import {
  extractLaravelBindingsFromSource,
  finalizeLaravelBindingsAcrossProviders,
  parseRegisteredProvidersFromTree,
} from '../../../src/core/ingestion/languages/php/laravel-bindings.js';
import { getPhpParser } from '../../../src/core/ingestion/languages/php/query.js';
import * as safeParseModule from '../../../src/core/tree-sitter/safe-parse.js';
const { parseSourceSafe, ParseTimeoutError } = safeParseModule;
import {
  createPhpBindingProvider,
  LARAVEL_DI_BOUND_TYPES_PROPERTY,
  LARAVEL_DI_CONSTRUCTOR_ENABLED_PROPERTY,
  LARAVEL_DI_PROVIDER_PROPERTY,
  matchLaravelConstructorInjections,
} from '../../../src/core/ingestion/languages/php/laravel.js';
import { laravelConfigPhase } from '../../../src/core/ingestion/languages/php/laravel-config.js';
import { phpDiResolver } from '../../../src/core/ingestion/languages/php/php-di.js';
import {
  SYMFONY_DI_CONSTRUCTOR_ENABLED_PROPERTY,
  SYMFONY_DI_PROVIDER_PROPERTY,
} from '../../../src/core/ingestion/languages/php/symfony.js';
import { createKnowledgeGraph } from '../../../src/core/graph/graph.js';
import { generateId } from '../../../src/lib/utils.js';
import type {
  PhaseResult,
  PipelineContext,
} from '../../../src/core/ingestion/pipeline-phases/types.js';
import type { ParseOutput } from '../../../src/core/ingestion/pipeline-phases/parse.js';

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

  it('resolves provider base class even with a comment between extends and base name', () => {
    const source = `<?php namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class P extends /* framework base */ ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
  }
}`;
    const { bindings } = extractLaravelBindingsFromSource(
      source,
      'p.php',
      parse,
      'App.Providers.P',
    );
    expect(bindings.map((b) => [b.abstractFqn, b.implementationFqn])).toEqual([
      ['App.Contracts.Logger', 'App.Services.Audit'],
    ]);
  });

  it('ignores opaque keys, factories, and lookalike receivers', () => {
    const source = `<?php namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class P extends ServiceProvider {
  public function register(): void {
    $this->app->bind('opaque', \\App\\Services\\Audit::class);
    $this->app->bind(\\App\\Contracts\\Logger::class, fn () => new \\App\\Services\\Audit());
    $other = new \\stdClass();
    $other->app = $this;
    $other->app->bind(\\App\\Contracts\\Clock::class, \\App\\Services\\SystemClock::class);
    $this->bind(\\App\\Contracts\\Config::class, \\App\\Services\\InlineConfig::class);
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

    const laravel10Config = `<?php
use Illuminate\\Support\\ServiceProvider;
return [
  'providers' => ServiceProvider::defaultProviders()->merge([
    App\\Providers\\AppServiceProvider::class,
    App\\Providers\\EventServiceProvider::class,
  ])->toArray(),
];`;
    expect(parseRegisteredProvidersFromTree(parse(laravel10Config), 'config/app.php')).toEqual([
      'App.Providers.AppServiceProvider',
      'App.Providers.EventServiceProvider',
    ]);

    const duplicateProvidersConfig = `<?php
return [
  'providers' => [
    App\\Providers\\OldProvider::class,
  ],
  'providers' => [
    App\\Providers\\NewProvider::class,
  ],
];`;
    expect(
      parseRegisteredProvidersFromTree(parse(duplicateProvidersConfig), 'config/app.php'),
    ).toEqual(['App.Providers.NewProvider']);

    const unpackedOverrideConfig = `<?php
return [
  'providers' => [
    App\\Providers\\OldProvider::class,
  ],
  ...$overrides,
];`;
    expect(
      parseRegisteredProvidersFromTree(parse(unpackedOverrideConfig), 'config/app.php'),
    ).toEqual([]);

    expect(
      parseRegisteredProvidersFromTree(
        parse('<?php return loadProviders(); return [App\\Providers\\OldProvider::class];'),
        'bootstrap/providers.php',
      ),
    ).toEqual([]);

    expect(
      parseRegisteredProvidersFromTree(
        parse(
          "<?php return loadConfig(); return ['providers' => [App\\Providers\\OldProvider::class]];",
        ),
        'config/app.php',
      ),
    ).toEqual([]);

    expect(
      parseRegisteredProvidersFromTree(
        parse(
          '<?php return [0 => App\\Providers\\OldProvider::class, 0 => App\\Providers\\NewProvider::class];',
        ),
        'bootstrap/providers.php',
      ),
    ).toEqual([]);

    expect(
      parseRegisteredProvidersFromTree(
        parse('<?php return [0 => App\\Providers\\OldProvider::class, 0 => null];'),
        'bootstrap/providers.php',
      ),
    ).toEqual([]);

    expect(
      parseRegisteredProvidersFromTree(
        parse(
          '<?php return [010 => App\\Providers\\OldProvider::class, 8 => App\\Providers\\NewProvider::class];',
        ),
        'bootstrap/providers.php',
      ),
    ).toEqual([]);

    expect(
      parseRegisteredProvidersFromTree(
        parse('<?php return [...$other, App\\Providers\\A::class, 1 => App\\Providers\\B::class];'),
        'bootstrap/providers.php',
      ),
    ).toEqual([]);

    expect(
      parseRegisteredProvidersFromTree(
        parse(
          '<?php return [$key => null, App\\Providers\\A::class, 1 => App\\Providers\\B::class];',
        ),
        'bootstrap/providers.php',
      ),
    ).toEqual([]);

    const quotedKeyConfig = `<?php
return [
  'providers' => [App\\Providers\\RealProvider::class],
  'provi"ders' => [App\\Providers\\DecoyProvider::class],
];`;
    expect(parseRegisteredProvidersFromTree(parse(quotedKeyConfig), 'config/app.php')).toEqual([
      'App.Providers.RealProvider',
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
    const res = extractLaravelBindingsFromSource(
      source,
      'p.php',
      parse,
      'App.Providers.AppServiceProvider',
    );
    expect(res.bindings).toEqual([]);
    expect(res.uncertainAbstracts.has('app.contracts.logger')).toBe(true);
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

  it('carries per-provider competing bindings into uncertainAbstracts for app-level merge', () => {
    const providerA = `<?php namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class ProviderA extends ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
  }
}`;
    const providerB = `<?php namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class ProviderB extends ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Debug::class);
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Trace::class);
  }
}`;
    const extractionA = extractLaravelBindingsFromSource(
      providerA,
      'a.php',
      parse,
      'App.Providers.ProviderA',
    );
    const extractionB = extractLaravelBindingsFromSource(
      providerB,
      'b.php',
      parse,
      'App.Providers.ProviderB',
    );
    expect(extractionB.bindings).toEqual([]);
    expect(extractionB.uncertainAbstracts.has('app.contracts.logger')).toBe(true);
    expect(finalizeLaravelBindingsAcrossProviders([extractionA, extractionB])).toEqual([]);
  });

  it('skips conditional or dynamic provider entries in bootstrap/providers.php and config/app.php', () => {
    expect(
      parseRegisteredProvidersFromTree(
        parse('<?php return [false ? App\\Bad::class : App\\Good::class];'),
        'bootstrap/providers.php',
      ),
    ).toEqual([]);

    expect(
      parseRegisteredProvidersFromTree(
        parse('<?php return [App\\Active::class, false ? App\\Bad::class : App\\Good::class];'),
        'bootstrap/providers.php',
      ),
    ).toEqual(['App.Active']);

    const config = `<?php
return [
  'providers' => [
    App\\Active::class,
    $cond ? App\\Bad::class : App\\Good::class,
  ],
];`;
    expect(parseRegisteredProvidersFromTree(parse(config), 'config/app.php')).toEqual([
      'App.Active',
    ]);
  });

  it('unwraps parenthesized provider entries while still rejecting parenthesized conditionals', () => {
    expect(
      parseRegisteredProvidersFromTree(
        parse('<?php return [(App\\Good::class)];'),
        'bootstrap/providers.php',
      ),
    ).toEqual(['App.Good']);

    expect(
      parseRegisteredProvidersFromTree(
        parse('<?php return [((/* comment */ App\\Good::class))];'),
        'bootstrap/providers.php',
      ),
    ).toEqual(['App.Good']);

    expect(
      parseRegisteredProvidersFromTree(
        parse('<?php return [(false ? App\\Bad::class : App\\Good::class)];'),
        'bootstrap/providers.php',
      ),
    ).toEqual([]);

    expect(
      parseRegisteredProvidersFromTree(
        parse('<?php return ([App\\Good::class]);'),
        'bootstrap/providers.php',
      ),
    ).toEqual(['App.Good']);

    expect(
      parseRegisteredProvidersFromTree(
        parse("<?php return (['providers' => [App\\Good::class]]);"),
        'config/app.php',
      ),
    ).toEqual(['App.Good']);

    const config = `<?php
return [
  'providers' => [
    (App\\Good::class),
    (false ? App\\Bad::class : App\\Other::class),
  ],
];`;
    expect(parseRegisteredProvidersFromTree(parse(config), 'config/app.php')).toEqual(['App.Good']);
  });

  it('ignores decoy register methods and conditional bindings', () => {
    const source = `<?php namespace App\\Providers;
class Decoy {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Clock::class, \\App\\Services\\SystemClock::class);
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
    const res = extractLaravelBindingsFromSource(
      source,
      'app/Providers/AppServiceProvider.php',
      parse,
      'App.Providers.AppServiceProvider',
    );
    expect(res.bindings).toEqual([]);
    expect(res.uncertainAbstracts.has('app.contracts.clock')).toBe(false);
  });

  it('supports relative namespace (namespace\\Impl) in instance() bindings', () => {
    const source = `<?php namespace App;
use Illuminate\\Support\\ServiceProvider;
class AppServiceProvider extends ServiceProvider {
  public function register(): void {
    $this->app->instance(Contracts\\Config::class, new namespace\\Services\\InlineConfig());
  }
}`;
    const { bindings } = extractLaravelBindingsFromSource(
      source,
      'app/AppServiceProvider.php',
      parse,
      'App.AppServiceProvider',
    );
    expect(bindings.map((b) => [b.method, b.abstractFqn, b.implementationFqn])).toEqual([
      ['instance', 'App.Contracts.Config', 'App.Services.InlineConfig'],
    ]);
  });

  it('marks bindings after a conditional throw_expression in register() as uncertain', () => {
    const source = `<?php namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class AppServiceProvider extends ServiceProvider {
  public function register(): void {
    if ($this->app->environment('testing')) {
      throw new \\RuntimeException('skip');
    }
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
  }
}`;
    const res = extractLaravelBindingsFromSource(
      source,
      'app/Providers/AppServiceProvider.php',
      parse,
      'App.Providers.AppServiceProvider',
    );
    expect(res.bindings).toEqual([]);
    expect(res.uncertainAbstracts.has('app.contracts.logger')).toBe(true);
  });

  it('rejects conditional top-level returns in bootstrap/providers.php and config/app.php', () => {
    const condProviders = `<?php
if ($local) {
  return [App\\Providers\\LocalProvider::class];
}
return [App\\Providers\\ProductionProvider::class];`;
    expect(
      parseRegisteredProvidersFromTree(parse(condProviders), 'bootstrap/providers.php'),
    ).toEqual([]);

    const condConfig = `<?php
if ($local) {
  return ['providers' => [App\\Providers\\LocalProvider::class]];
}
return ['providers' => [App\\Providers\\ProductionProvider::class]];`;
    expect(parseRegisteredProvidersFromTree(parse(condConfig), 'config/app.php')).toEqual([]);
  });

  it('marks bindings after an early return in register() as uncertain without poisoning on closure returns', () => {
    const earlyReturnSource = `<?php namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class AppServiceProvider extends ServiceProvider {
  public function register(): void {
    if ($this->app->environment('testing')) {
      return;
    }
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
  }
}`;
    const earlyRes = extractLaravelBindingsFromSource(
      earlyReturnSource,
      'app/Providers/AppServiceProvider.php',
      parse,
      'App.Providers.AppServiceProvider',
    );
    expect(earlyRes.bindings).toEqual([]);
    expect(earlyRes.uncertainAbstracts.has('app.contracts.logger')).toBe(true);

    const closureReturnSource = `<?php namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class ClosureProvider extends ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Cache::class, function () {
      return new \\App\\Services\\ArrayCache();
    });
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
  }
}`;
    const closureRes = extractLaravelBindingsFromSource(
      closureReturnSource,
      'app/Providers/ClosureProvider.php',
      parse,
      'App.Providers.ClosureProvider',
    );
    expect(closureRes.bindings.map((b) => [b.abstractFqn, b.implementationFqn])).toEqual([
      ['App.Contracts.Logger', 'App.Services.Audit'],
    ]);
    expect(closureRes.uncertainAbstracts.has('app.contracts.logger')).toBe(false);
  });

  it('ignores return statements inside helper functions or closures in provider config files', () => {
    const providersPhp = `<?php
function defaults() {
  return [App\\Providers\\DecoyProvider::class];
}
$fn = fn () => [App\\Providers\\OtherDecoy::class];
return [App\\Providers\\RealProvider::class];`;
    expect(
      parseRegisteredProvidersFromTree(parse(providersPhp), 'bootstrap/providers.php'),
    ).toEqual(['App.Providers.RealProvider']);

    const configAppPhp = `<?php
function helperProviders() {
  return ['providers' => [App\\Providers\\DecoyProvider::class]];
}
return [
  'providers' => [
    App\\Providers\\RealProvider::class,
  ],
];`;
    expect(parseRegisteredProvidersFromTree(parse(configAppPhp), 'config/app.php')).toEqual([
      'App.Providers.RealProvider',
    ]);
  });

  it('poisons ::class binding when scoped() targets the same abstract', () => {
    const source = `<?php namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class AppServiceProvider extends ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
    $this->app->scoped(\\App\\Contracts\\Logger::class, \\App\\Services\\Debug::class);
  }
}`;
    const res = extractLaravelBindingsFromSource(
      source,
      'app/Providers/AppServiceProvider.php',
      parse,
      'App.Providers.AppServiceProvider',
    );
    expect(res.bindings).toEqual([]);
    expect(res.uncertainAbstracts.has('app.contracts.logger')).toBe(true);
  });

  it('poisons register() bindings overridden by provider $bindings or $singletons properties', () => {
    const source = `<?php namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class AppServiceProvider extends ServiceProvider {
  public array $bindings = ([
    \\App\\Contracts\\Logger::class => \\App\\Services\\Debug::class,
  ]);
  public $singletons = [
    'App\\\\Contracts\\\\Clock' => \\App\\Services\\OtherClock::class,
  ];
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
    $this->app->singleton(\\App\\Contracts\\Clock::class, \\App\\Services\\SystemClock::class);
    $this->app->bind(\\App\\Contracts\\Config::class, \\App\\Services\\InlineConfig::class);
  }
}`;
    const res = extractLaravelBindingsFromSource(
      source,
      'app/Providers/AppServiceProvider.php',
      parse,
      'App.Providers.AppServiceProvider',
    );
    expect(res.bindings.map((b) => [b.abstractFqn, b.implementationFqn])).toEqual([
      ['App.Contracts.Config', 'App.Services.InlineConfig'],
    ]);
    expect(res.uncertainAbstracts.has('app.contracts.logger')).toBe(true);
    expect(res.uncertainAbstracts.has('app.contracts.clock')).toBe(true);
  });

  it('marks bindings after an immediately invoked closure throw as uncertain', () => {
    const source = `<?php namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class AppServiceProvider extends ServiceProvider {
  public function register(): void {
    (function () {
      throw new \\RuntimeException('abort');
    })();
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
  }
}`;
    const res = extractLaravelBindingsFromSource(
      source,
      'app/Providers/AppServiceProvider.php',
      parse,
      'App.Providers.AppServiceProvider',
    );
    expect(res.bindings).toEqual([]);
    expect(res.uncertainAbstracts.has('app.contracts.logger')).toBe(true);
  });

  it('unwraps parenthesized receiver and arguments in container calls', () => {
    const source = `<?php namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class AppServiceProvider extends ServiceProvider {
  public function register(): void {
    ($this->app)->bind((\\App\\Contracts\\Logger::class), (\\App\\Services\\Audit::class));
    ($this->app)?->bind(\\App\\Contracts\\Clock::class, \\App\\Services\\SystemClock::class);
  }
}`;
    const res = extractLaravelBindingsFromSource(
      source,
      'app/Providers/AppServiceProvider.php',
      parse,
      'App.Providers.AppServiceProvider',
    );
    expect(res.bindings.map((b) => [b.abstractFqn, b.implementationFqn])).toEqual([
      ['App.Contracts.Logger', 'App.Services.Audit'],
    ]);
    expect(res.uncertainAbstracts.has('app.contracts.clock')).toBe(true);
  });

  it('treats bindings after a goto statement in register() as uncertain', () => {
    const source = `<?php namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class AppServiceProvider extends ServiceProvider {
  public function register(): void {
    goto done;
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
    done:
  }
}`;
    const res = extractLaravelBindingsFromSource(
      source,
      'app/Providers/AppServiceProvider.php',
      parse,
      'App.Providers.AppServiceProvider',
    );
    expect(res.bindings).toEqual([]);
    expect(res.uncertainAbstracts.has('app.contracts.logger')).toBe(true);
  });

  it('marks bindings as uncertain when overridden by a nullsafe container call', () => {
    const source = `<?php namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class AppServiceProvider extends ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
    $this->app?->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Debug::class);
  }
}`;
    const res = extractLaravelBindingsFromSource(
      source,
      'app/Providers/AppServiceProvider.php',
      parse,
      'App.Providers.AppServiceProvider',
    );
    expect(res.bindings).toEqual([]);
    expect(res.uncertainAbstracts.has('app.contracts.logger')).toBe(true);
  });

  it('marks registrations inside immediately invoked closures in register() as uncertain', () => {
    const source = `<?php namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class AppServiceProvider extends ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
    (function () {
      $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Debug::class);
    })();
  }
}`;
    const res = extractLaravelBindingsFromSource(
      source,
      'app/Providers/AppServiceProvider.php',
      parse,
      'App.Providers.AppServiceProvider',
    );
    expect(res.bindings).toEqual([]);
    expect(res.uncertainAbstracts.has('app.contracts.logger')).toBe(true);
  });

  it('treats bindings inside nullsafe call arguments as uncertain', () => {
    const source = `<?php namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class AppServiceProvider extends ServiceProvider {
  public function register(): void {
    $hook?->notify($this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class));
    $hook?->getNotifier()->notify($this->app->bind(\\App\\Contracts\\Clock::class, \\App\\Services\\SystemClock::class));
  }
}`;
    const res = extractLaravelBindingsFromSource(
      source,
      'app/Providers/AppServiceProvider.php',
      parse,
      'App.Providers.AppServiceProvider',
    );
    expect(res.bindings).toEqual([]);
    expect(res.uncertainAbstracts.has('app.contracts.logger')).toBe(true);
    expect(res.uncertainAbstracts.has('app.contracts.clock')).toBe(true);
  });

  it('poisons ::class binding when a string-literal FQCN registration targets the same abstract', () => {
    const source = `<?php namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class AppServiceProvider extends ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
    $this->app->bind('App\\\\Contracts\\\\Logger', \\App\\Services\\Debug::class);
    $this->app->bind(\\App\\Contracts\\Clock::class, \\App\\Services\\SystemClock::class);
    $this->app->bind("\\x41pp\\\\Contracts\\\\Clock", \\App\\Services\\OtherClock::class);
  }
}`;
    const res = extractLaravelBindingsFromSource(
      source,
      'app/Providers/AppServiceProvider.php',
      parse,
      'App.Providers.AppServiceProvider',
    );
    expect(res.bindings).toEqual([]);
    expect(res.uncertainAbstracts.has('app.contracts.logger')).toBe(true);
    expect(res.uncertainAbstracts.has('app.contracts.clock')).toBe(true);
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

  it('matches PHP container methods case-insensitively while keeping $this->app case-sensitive', () => {
    const source = `<?php namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class AppServiceProvider extends ServiceProvider {
  public function register(): void {
    $this->app->BIND(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
    $this->app->Singleton(\\App\\Contracts\\Clock::class, \\App\\Services\\SystemClock::class);
    $this->app->INSTANCE(\\App\\Contracts\\Config::class, new \\App\\Services\\InlineConfig());
    $this->APP->bind(\\App\\Contracts\\Ignored::class, \\App\\Services\\IgnoredImpl::class);
  }
}`;
    const { bindings } = extractLaravelBindingsFromSource(
      source,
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

  it('treats non-::class class constant access concrete bindings as opaque and poisons competing bindings', () => {
    const source = `<?php namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class AppServiceProvider extends ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::SERVICE_CLASS);
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Debug::class);
  }
}`;
    const res = extractLaravelBindingsFromSource(
      source,
      'app/Providers/AppServiceProvider.php',
      parse,
      'App.Providers.AppServiceProvider',
    );
    expect(res.bindings).toEqual([]);
    expect(res.uncertainAbstracts.has('app.contracts.logger')).toBe(true);
  });

  it('supports in-order and out-of-order named PHP arguments on container calls', () => {
    const source = `<?php namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class AppServiceProvider extends ServiceProvider {
  public function register(): void {
    $this->app->bind(abstract: \\App\\Contracts\\Logger::class, concrete: \\App\\Services\\Audit::class, shared: true);
    $this->app->singleton(concrete: \\App\\Services\\SystemClock::class, abstract: \\App\\Contracts\\Clock::class);
    $this->app->instance(instance: new \\App\\Services\\InlineConfig(), abstract: \\App\\Contracts\\Config::class);
  }
}`;
    const { bindings } = extractLaravelBindingsFromSource(
      source,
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

  it('rejects duplicate, unknown, variadic-unpacked, and first-class-callable arguments', () => {
    const source = `<?php namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class AppServiceProvider extends ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
    $this->app->bind(\\App\\Contracts\\Logger::class, bogus: \\App\\Services\\Debug::class);
    $this->app->bind(\\App\\Contracts\\Config::class, \\App\\Services\\InlineConfig::class, bogus: true);
    $this->app->bind(\\App\\Contracts\\Clock::class, concrete: \\App\\Services\\SystemClock::class, concrete: \\App\\Services\\OtherClock::class);
    $this->app->bind(\\App\\Contracts\\Cache::class, ...$args);
    $this->app->bind(...$args);
    $this->app->bind(...);
  }
}`;
    const res = extractLaravelBindingsFromSource(
      source,
      'app/Providers/AppServiceProvider.php',
      parse,
      'App.Providers.AppServiceProvider',
    );
    expect(res.bindings).toEqual([]);
    expect(res.uncertainAbstracts.has('app.contracts.logger')).toBe(true);
    expect(res.uncertainAbstracts.has('app.contracts.config')).toBe(true);
    expect(res.uncertainAbstracts.has('app.contracts.clock')).toBe(true);
    expect(res.uncertainAbstracts.has('app.contracts.cache')).toBe(true);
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
    expect(matches.map((m) => m.reason)).toEqual([
      'Laravel DI: constructor autowire App.Contracts.Logger',
    ]);
  });

  it('deduplicates constructor injection matches when both Symfony and Laravel DI are enabled', () => {
    const graph = createKnowledgeGraph();
    const methodId = generateId('Method', 'both-ctor');
    graph.addNode({
      id: methodId,
      label: 'Method',
      properties: {
        name: '__construct',
        filePath: 'app/Report.php',
        language: 'php',
        symfonyParameterTypes: [
          'App.Contracts.Logger',
          'App.Contracts.Logger',
          'App.Contracts.Other',
        ],
        [SYMFONY_DI_CONSTRUCTOR_ENABLED_PROPERTY]: true,
        [LARAVEL_DI_CONSTRUCTOR_ENABLED_PROPERTY]: true,
        [LARAVEL_DI_BOUND_TYPES_PROPERTY]: ['App.Contracts.Logger'],
      },
    });
    const matches = phpDiResolver.matchInjectionSites(graph.getNode(methodId)!);
    expect(matches.map((m) => [m.targetTypeName, m.reason])).toEqual([
      ['App.Contracts.Logger', 'Laravel DI: constructor autowire App.Contracts.Logger'],
      ['App.Contracts.Logger', 'Laravel DI: constructor autowire App.Contracts.Logger'],
      ['App.Contracts.Other', 'Symfony DI: constructor autowire App.Contracts.Other'],
    ]);
  });

  it('records __proto__ binding alias as an own enumerable property without prototype pollution', () => {
    const graph = createKnowledgeGraph();
    const classId = generateId('Class', 'Audit');
    graph.addNode({
      id: classId,
      label: 'Class',
      properties: {
        name: 'Audit',
        qualifiedName: 'App\\Services\\Audit',
        filePath: 'app/Services/Audit.php',
        language: SupportedLanguages.PHP,
      },
    });
    const node = graph.getNode(classId);
    expect(node).toBeDefined();
    if (!node) return;
    const provider = createPhpBindingProvider(node, '__proto__', 'bind');
    expect(provider).not.toBeNull();
    if (!provider) return;
    expect(Object.prototype.hasOwnProperty.call(provider.preferenceByType, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(provider.preferenceByType, '__proto__')?.value).toBe(
      'Laravel container bind __proto__',
    );
    expect(Object.getPrototypeOf(provider.preferenceByType)).toBe(Object.prototype);

    node.properties[LARAVEL_DI_PROVIDER_PROPERTY] = provider;
    node.properties[SYMFONY_DI_PROVIDER_PROPERTY] = {
      names: ['Audit'],
      providedTypeName: 'App.Services.Audit',
      declaredByNodeId: classId,
      preferenceByType: {},
    };
    const merged = phpDiResolver.matchProvider(node);
    expect(merged).not.toBeNull();
    if (!merged) return;
    expect(Object.prototype.hasOwnProperty.call(merged.preferenceByType, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(merged.preferenceByType)).toBe(Object.prototype);
  });
});

describe('Laravel transitive base provider resolution in laravelConfigPhase', () => {
  async function writeRepo(files: Record<string, string>): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'laravel-transitive-'));
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(root, rel);
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, content, 'utf8');
    }
    return root;
  }

  function runDeps(allPaths: string[]): ReadonlyMap<string, PhaseResult<unknown>> {
    const parseResult: PhaseResult<ParseOutput> = {
      phaseName: 'parse',
      durationMs: 0,
      output: {
        allPaths,
        parsedFiles: [],
        fileContents: new Map(),
      } as unknown as ParseOutput,
    };
    return new Map([['parse', parseResult]]);
  }

  function ctxFor(
    graph: ReturnType<typeof createKnowledgeGraph>,
    repoPath: string,
  ): PipelineContext {
    return { repoPath, graph, onProgress: () => {}, pipelineStart: 0 };
  }

  it('extracts bindings for registered providers extending an app-defined BaseServiceProvider', async () => {
    const files = {
      artisan: '',
      'composer.json': JSON.stringify({ require: { 'laravel/framework': '^11.0' } }),
      'bootstrap/providers.php': `<?php return [App\\Providers\\AppServiceProvider::class];`,
      'app/Providers/BaseServiceProvider.php': `<?php
namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
abstract class BaseServiceProvider extends ServiceProvider {}`,
      'app/Providers/AppServiceProvider.php': `<?php
namespace App\\Providers;
class AppServiceProvider extends BaseServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
  }
}`,
    };
    const repoPath = await writeRepo(files);
    try {
      const graph = createKnowledgeGraph();
      const baseId = generateId('Class', 'BaseServiceProvider');
      const appProviderId = generateId('Class', 'AppServiceProvider');
      const auditId = generateId('Class', 'Audit');
      const reportId = generateId('Class', 'Report');
      const ctorId = generateId('Method', 'Report.__construct');
      graph.addNode({
        id: baseId,
        label: 'Class',
        properties: {
          name: 'BaseServiceProvider',
          qualifiedName: 'App\\Providers\\BaseServiceProvider',
          filePath: 'app/Providers/BaseServiceProvider.php',
          language: SupportedLanguages.PHP,
          isAbstract: true,
        },
      });
      graph.addNode({
        id: appProviderId,
        label: 'Class',
        properties: {
          name: 'AppServiceProvider',
          qualifiedName: 'App\\Providers\\AppServiceProvider',
          filePath: 'app/Providers/AppServiceProvider.php',
          language: SupportedLanguages.PHP,
        },
      });
      graph.addNode({
        id: auditId,
        label: 'Class',
        properties: {
          name: 'Audit',
          qualifiedName: 'App\\Services\\Audit',
          filePath: 'app/Services/Audit.php',
          language: SupportedLanguages.PHP,
        },
      });
      graph.addNode({
        id: reportId,
        label: 'Class',
        properties: {
          name: 'Report',
          qualifiedName: 'App\\Report',
          filePath: 'app/Report.php',
          language: SupportedLanguages.PHP,
        },
      });
      graph.addNode({
        id: ctorId,
        label: 'Method',
        properties: {
          name: '__construct',
          filePath: 'app/Report.php',
          language: SupportedLanguages.PHP,
          symfonyParameterTypes: ['App.Contracts.Logger'],
        },
      });
      graph.addRelationship({
        id: generateId('HAS_METHOD', 'Report->ctor'),
        sourceId: reportId,
        targetId: ctorId,
        type: 'HAS_METHOD',
        confidence: 1,
        reason: 'test',
      });

      const allPaths = [...Object.keys(files), 'app/Services/Audit.php', 'app/Report.php'];
      const out = await laravelConfigPhase.execute(ctxFor(graph, repoPath), runDeps(allPaths));
      expect(out).toEqual({ bindingsFound: 1, bindingsApplied: 1 });
      expect(graph.getNode(auditId)?.properties[LARAVEL_DI_PROVIDER_PROPERTY]).toBeDefined();
      expect(graph.getNode(ctorId)?.properties[LARAVEL_DI_CONSTRUCTOR_ENABLED_PROPERTY]).toBe(true);
    } finally {
      await fs.rm(repoPath, { recursive: true, force: true });
    }
  });

  it('rejects provider inheritance cycles, unknown external bases, and cross-app base providers', async () => {
    const files = {
      artisan: '',
      'composer.json': JSON.stringify({ require: { 'laravel/framework': '^11.0' } }),
      'bootstrap/providers.php': `<?php return [
        App\\Providers\\CycleA::class,
        App\\Providers\\ExternalChild::class,
        App\\Providers\\CrossAppChild::class,
      ];`,
      'app/Providers/CycleA.php': `<?php
namespace App\\Providers;
class CycleA extends CycleB {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
  }
}`,
      'app/Providers/CycleB.php': `<?php
namespace App\\Providers;
class CycleB extends CycleA {}`,
      'app/Providers/ExternalChild.php': `<?php
namespace App\\Providers;
class ExternalChild extends \\Vendor\\Unknown\\ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Clock::class, \\App\\Services\\Audit::class);
  }
}`,
      'app/Providers/CrossAppChild.php': `<?php
namespace App\\Providers;
class CrossAppChild extends \\Sub\\Providers\\SubBaseProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Config::class, \\App\\Services\\Audit::class);
  }
}`,
      'sub-app/artisan': '',
      'sub-app/composer.json': JSON.stringify({ require: { 'laravel/framework': '^11.0' } }),
      'sub-app/app/Providers/SubBaseProvider.php': `<?php
namespace Sub\\Providers;
use Illuminate\\Support\\ServiceProvider;
class SubBaseProvider extends ServiceProvider {}`,
    };
    const repoPath = await writeRepo(files);
    try {
      const graph = createKnowledgeGraph();
      const nodes: Array<[string, string, string]> = [
        ['CycleA', 'App\\Providers\\CycleA', 'app/Providers/CycleA.php'],
        ['CycleB', 'App\\Providers\\CycleB', 'app/Providers/CycleB.php'],
        ['ExternalChild', 'App\\Providers\\ExternalChild', 'app/Providers/ExternalChild.php'],
        ['CrossAppChild', 'App\\Providers\\CrossAppChild', 'app/Providers/CrossAppChild.php'],
        [
          'SubBaseProvider',
          'Sub\\Providers\\SubBaseProvider',
          'sub-app/app/Providers/SubBaseProvider.php',
        ],
        ['Audit', 'App\\Services\\Audit', 'app/Services/Audit.php'],
      ];
      for (const [name, qn, filePath] of nodes) {
        graph.addNode({
          id: generateId('Class', `${filePath}:${name}`),
          label: 'Class',
          properties: { name, qualifiedName: qn, filePath, language: SupportedLanguages.PHP },
        });
      }
      const allPaths = [...Object.keys(files), 'app/Services/Audit.php'];
      const out = await laravelConfigPhase.execute(ctxFor(graph, repoPath), runDeps(allPaths));
      expect(out).toEqual({ bindingsFound: 0, bindingsApplied: 0 });
    } finally {
      await fs.rm(repoPath, { recursive: true, force: true });
    }
  });

  it.each([
    ['DUP_GOOD_FIRST', ['good', 'bad'] as const],
    ['DUP_BAD_FIRST', ['bad', 'good'] as const],
  ])(
    'keys provider inheritance memo by file path when duplicate provider FQNs exist (%s)',
    async (_label, order) => {
      const files = {
        artisan: '',
        'composer.json': JSON.stringify({ require: { 'laravel/framework': '^11.0' } }),
        'bootstrap/providers.php': `<?php return [App\\Providers\\DupProvider::class];`,
        'app/Providers/Good.php': `<?php
namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class DupProvider extends ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
  }
}`,
        'app/Providers/Bad.php': `<?php
namespace App\\Providers;
class DupProvider extends \\stdClass {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Clock::class, \\App\\Services\\SystemClock::class);
  }
}`,
      };
      const repoPath = await writeRepo(files);
      try {
        const graph = createKnowledgeGraph();
        for (const kind of order) {
          const filePath = kind === 'good' ? 'app/Providers/Good.php' : 'app/Providers/Bad.php';
          graph.addNode({
            id: generateId('Class', `${filePath}:DupProvider`),
            label: 'Class',
            properties: {
              name: 'DupProvider',
              qualifiedName: 'App\\Providers\\DupProvider',
              filePath,
              language: SupportedLanguages.PHP,
            },
          });
        }
        const auditId = generateId('Class', 'Audit');
        const clockImplId = generateId('Class', 'SystemClock');
        const reportId = generateId('Class', 'Report');
        const reportCtorId = generateId('Method', 'Report.__construct');
        const clockUserId = generateId('Class', 'ClockUser');
        const clockCtorId = generateId('Method', 'ClockUser.__construct');
        graph.addNode({
          id: auditId,
          label: 'Class',
          properties: {
            name: 'Audit',
            qualifiedName: 'App\\Services\\Audit',
            filePath: 'app/Services/Audit.php',
            language: SupportedLanguages.PHP,
          },
        });
        graph.addNode({
          id: clockImplId,
          label: 'Class',
          properties: {
            name: 'SystemClock',
            qualifiedName: 'App\\Services\\SystemClock',
            filePath: 'app/Services/SystemClock.php',
            language: SupportedLanguages.PHP,
          },
        });
        graph.addNode({
          id: reportId,
          label: 'Class',
          properties: {
            name: 'Report',
            qualifiedName: 'App\\Report',
            filePath: 'app/Report.php',
            language: SupportedLanguages.PHP,
          },
        });
        graph.addNode({
          id: reportCtorId,
          label: 'Method',
          properties: {
            name: '__construct',
            filePath: 'app/Report.php',
            language: SupportedLanguages.PHP,
            symfonyParameterTypes: ['App.Contracts.Logger'],
          },
        });
        graph.addRelationship({
          id: generateId('HAS_METHOD', 'Report->ctor'),
          sourceId: reportId,
          targetId: reportCtorId,
          type: 'HAS_METHOD',
          confidence: 1,
          reason: 'test',
        });
        graph.addNode({
          id: clockUserId,
          label: 'Class',
          properties: {
            name: 'ClockUser',
            qualifiedName: 'App\\ClockUser',
            filePath: 'app/ClockUser.php',
            language: SupportedLanguages.PHP,
          },
        });
        graph.addNode({
          id: clockCtorId,
          label: 'Method',
          properties: {
            name: '__construct',
            filePath: 'app/ClockUser.php',
            language: SupportedLanguages.PHP,
            symfonyParameterTypes: ['App.Contracts.Clock'],
          },
        });
        graph.addRelationship({
          id: generateId('HAS_METHOD', 'ClockUser->ctor'),
          sourceId: clockUserId,
          targetId: clockCtorId,
          type: 'HAS_METHOD',
          confidence: 1,
          reason: 'test',
        });

        const allPaths = [
          ...Object.keys(files),
          'app/Services/Audit.php',
          'app/Services/SystemClock.php',
          'app/Report.php',
          'app/ClockUser.php',
        ];
        const out = await laravelConfigPhase.execute(ctxFor(graph, repoPath), runDeps(allPaths));
        expect(out).toEqual({ bindingsFound: 1, bindingsApplied: 1 });
        expect(graph.getNode(auditId)?.properties[LARAVEL_DI_PROVIDER_PROPERTY]).toBeDefined();
        expect(
          graph.getNode(clockImplId)?.properties[LARAVEL_DI_PROVIDER_PROPERTY],
        ).toBeUndefined();
        expect(
          graph.getNode(reportCtorId)?.properties[LARAVEL_DI_CONSTRUCTOR_ENABLED_PROPERTY],
        ).toBe(true);
        expect(
          graph.getNode(clockCtorId)?.properties[LARAVEL_DI_CONSTRUCTOR_ENABLED_PROPERTY],
        ).toBeUndefined();
      } finally {
        await fs.rm(repoPath, { recursive: true, force: true });
      }
    },
  );

  it('inherits parent register() when registered provider omits register(), without merging overridden parents', async () => {
    const files = {
      artisan: '',
      'composer.json': JSON.stringify({ require: { 'laravel/framework': '^11.0' } }),
      'bootstrap/providers.php': `<?php return [
        App\\Providers\\ChildServiceProvider::class,
        App\\Providers\\OverrideProvider::class,
        App\\Providers\\CrossAppChild::class,
      ];`,
      'app/Providers/BaseServiceProvider.php': `<?php
namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
abstract class BaseServiceProvider extends ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
  }
}`,
      'app/Providers/ChildServiceProvider.php': `<?php
namespace App\\Providers;
class ChildServiceProvider extends BaseServiceProvider {}`,
      'app/Providers/OverrideBase.php': `<?php
namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
abstract class OverrideBase extends ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Clock::class, \\App\\Services\\SystemClock::class);
  }
}`,
      'app/Providers/OverrideProvider.php': `<?php
namespace App\\Providers;
class OverrideProvider extends OverrideBase {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Config::class, \\App\\Services\\InlineConfig::class);
  }
}`,
      'app/Providers/CrossAppChild.php': `<?php
namespace App\\Providers;
class CrossAppChild extends \\Sub\\Providers\\SubBaseProvider {}`,
      'sub-app/artisan': '',
      'sub-app/composer.json': JSON.stringify({ require: { 'laravel/framework': '^11.0' } }),
      'sub-app/app/Providers/SubBaseProvider.php': `<?php
namespace Sub\\Providers;
use Illuminate\\Support\\ServiceProvider;
class SubBaseProvider extends ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Cache::class, \\App\\Services\\ArrayCache::class);
  }
}`,
    };
    const repoPath = await writeRepo(files);
    try {
      const graph = createKnowledgeGraph();
      const classDefs: Array<[string, string, string]> = [
        [
          'BaseServiceProvider',
          'App\\Providers\\BaseServiceProvider',
          'app/Providers/BaseServiceProvider.php',
        ],
        [
          'ChildServiceProvider',
          'App\\Providers\\ChildServiceProvider',
          'app/Providers/ChildServiceProvider.php',
        ],
        ['OverrideBase', 'App\\Providers\\OverrideBase', 'app/Providers/OverrideBase.php'],
        [
          'OverrideProvider',
          'App\\Providers\\OverrideProvider',
          'app/Providers/OverrideProvider.php',
        ],
        ['CrossAppChild', 'App\\Providers\\CrossAppChild', 'app/Providers/CrossAppChild.php'],
        [
          'SubBaseProvider',
          'Sub\\Providers\\SubBaseProvider',
          'sub-app/app/Providers/SubBaseProvider.php',
        ],
      ];
      for (const [name, qn, filePath] of classDefs) {
        graph.addNode({
          id: generateId('Class', `${filePath}:${name}`),
          label: 'Class',
          properties: { name, qualifiedName: qn, filePath, language: SupportedLanguages.PHP },
        });
      }
      const auditId = generateId('Class', 'Audit');
      const clockId = generateId('Class', 'SystemClock');
      const configId = generateId('Class', 'InlineConfig');
      const cacheId = generateId('Class', 'ArrayCache');
      for (const [id, name, qn, filePath] of [
        [auditId, 'Audit', 'App\\Services\\Audit', 'app/Services/Audit.php'],
        [clockId, 'SystemClock', 'App\\Services\\SystemClock', 'app/Services/SystemClock.php'],
        [configId, 'InlineConfig', 'App\\Services\\InlineConfig', 'app/Services/InlineConfig.php'],
        [cacheId, 'ArrayCache', 'App\\Services\\ArrayCache', 'app/Services/ArrayCache.php'],
      ] as const) {
        graph.addNode({
          id,
          label: 'Class',
          properties: { name, qualifiedName: qn, filePath, language: SupportedLanguages.PHP },
        });
      }
      const allPaths = [
        ...Object.keys(files),
        'app/Services/Audit.php',
        'app/Services/SystemClock.php',
        'app/Services/InlineConfig.php',
        'app/Services/ArrayCache.php',
      ];
      const out = await laravelConfigPhase.execute(ctxFor(graph, repoPath), runDeps(allPaths));
      expect(out).toEqual({ bindingsFound: 2, bindingsApplied: 2 });
      expect(graph.getNode(auditId)?.properties[LARAVEL_DI_PROVIDER_PROPERTY]).toBeDefined();
      expect(graph.getNode(configId)?.properties[LARAVEL_DI_PROVIDER_PROPERTY]).toBeDefined();
      expect(graph.getNode(clockId)?.properties[LARAVEL_DI_PROVIDER_PROPERTY]).toBeUndefined();
      expect(graph.getNode(cacheId)?.properties[LARAVEL_DI_PROVIDER_PROPERTY]).toBeUndefined();
    } finally {
      await fs.rm(repoPath, { recursive: true, force: true });
    }
  });

  it('includes parent register() bindings when child calls parent::register() unconditionally, and poisons on conditional parent::register()', async () => {
    const files = {
      artisan: '',
      'composer.json': JSON.stringify({ require: { 'laravel/framework': '^11.0' } }),
      'bootstrap/providers.php': `<?php return [
        App\\Providers\\ChildCallingParent::class,
        App\\Providers\\ChildConditionalParent::class,
        App\\Providers\\UnconditionalClockProvider::class,
        App\\Providers\\ChildCallableParent::class,
        App\\Providers\\ChildNullsafeParent::class,
        App\\Providers\\ChildGotoParent::class,
      ];`,
      'app/Providers/ParentWithRegister.php': `<?php
namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
abstract class ParentWithRegister extends ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
  }
}`,
      'app/Providers/ChildCallingParent.php': `<?php
namespace App\\Providers;
class ChildCallingParent extends ParentWithRegister {
  public function register(): void {
    parent::register();
    $this->app->bind(\\App\\Contracts\\Config::class, \\App\\Services\\InlineConfig::class);
  }
}`,
      'app/Providers/CondParent.php': `<?php
namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
abstract class CondParent extends ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Clock::class, \\App\\Services\\SystemClock::class);
  }
}`,
      'app/Providers/ChildConditionalParent.php': `<?php
namespace App\\Providers;
class ChildConditionalParent extends CondParent {
  public function register(): void {
    if ($cond) {
      parent::register();
    }
  }
}`,
      'app/Providers/UnconditionalClockProvider.php': `<?php
namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class UnconditionalClockProvider extends ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Clock::class, \\App\\Services\\SystemClock::class);
  }
}`,
      'app/Providers/CallableParent.php': `<?php
namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
abstract class CallableParent extends ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Cache::class, \\App\\Services\\ArrayCache::class);
  }
}`,
      'app/Providers/ChildCallableParent.php': `<?php
namespace App\\Providers;
class ChildCallableParent extends CallableParent {
  public function register(): void {
    $fn = parent::register(...);
  }
}`,
      'app/Providers/NullsafeParent.php': `<?php
namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
abstract class NullsafeParent extends ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Other::class, \\App\\Services\\OtherImpl::class);
  }
}`,
      'app/Providers/ChildNullsafeParent.php': `<?php
namespace App\\Providers;
class ChildNullsafeParent extends NullsafeParent {
  public function register(): void {
    $hook?->notify(parent::register());
  }
}`,
      'app/Providers/GotoParent.php': `<?php
namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
abstract class GotoParent extends ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Env::class, \\App\\Services\\ProdEnv::class);
  }
}`,
      'app/Providers/ChildGotoParent.php': `<?php
namespace App\\Providers;
class ChildGotoParent extends GotoParent {
  public function register(): void {
    goto done;
    parent::register();
    done:
  }
}`,
    };
    const repoPath = await writeRepo(files);
    try {
      const graph = createKnowledgeGraph();
      for (const [name, qn, filePath] of [
        [
          'ParentWithRegister',
          'App\\Providers\\ParentWithRegister',
          'app/Providers/ParentWithRegister.php',
        ],
        [
          'ChildCallingParent',
          'App\\Providers\\ChildCallingParent',
          'app/Providers/ChildCallingParent.php',
        ],
        ['CondParent', 'App\\Providers\\CondParent', 'app/Providers/CondParent.php'],
        [
          'ChildConditionalParent',
          'App\\Providers\\ChildConditionalParent',
          'app/Providers/ChildConditionalParent.php',
        ],
        [
          'UnconditionalClockProvider',
          'App\\Providers\\UnconditionalClockProvider',
          'app/Providers/UnconditionalClockProvider.php',
        ],
        ['CallableParent', 'App\\Providers\\CallableParent', 'app/Providers/CallableParent.php'],
        [
          'ChildCallableParent',
          'App\\Providers\\ChildCallableParent',
          'app/Providers/ChildCallableParent.php',
        ],
        ['NullsafeParent', 'App\\Providers\\NullsafeParent', 'app/Providers/NullsafeParent.php'],
        [
          'ChildNullsafeParent',
          'App\\Providers\\ChildNullsafeParent',
          'app/Providers/ChildNullsafeParent.php',
        ],
        ['GotoParent', 'App\\Providers\\GotoParent', 'app/Providers/GotoParent.php'],
        ['ChildGotoParent', 'App\\Providers\\ChildGotoParent', 'app/Providers/ChildGotoParent.php'],
      ] as const) {
        graph.addNode({
          id: generateId('Class', `${filePath}:${name}`),
          label: 'Class',
          properties: { name, qualifiedName: qn, filePath, language: SupportedLanguages.PHP },
        });
      }
      const auditId = generateId('Class', 'Audit');
      const configId = generateId('Class', 'InlineConfig');
      const clockId = generateId('Class', 'SystemClock');
      const cacheId = generateId('Class', 'ArrayCache');
      const otherId = generateId('Class', 'OtherImpl');
      const envId = generateId('Class', 'ProdEnv');
      for (const [id, name, qn, filePath] of [
        [auditId, 'Audit', 'App\\Services\\Audit', 'app/Services/Audit.php'],
        [configId, 'InlineConfig', 'App\\Services\\InlineConfig', 'app/Services/InlineConfig.php'],
        [clockId, 'SystemClock', 'App\\Services\\SystemClock', 'app/Services/SystemClock.php'],
        [cacheId, 'ArrayCache', 'App\\Services\\ArrayCache', 'app/Services/ArrayCache.php'],
        [otherId, 'OtherImpl', 'App\\Services\\OtherImpl', 'app/Services/OtherImpl.php'],
        [envId, 'ProdEnv', 'App\\Services\\ProdEnv', 'app/Services/ProdEnv.php'],
      ] as const) {
        graph.addNode({
          id,
          label: 'Class',
          properties: { name, qualifiedName: qn, filePath, language: SupportedLanguages.PHP },
        });
      }
      const allPaths = [
        ...Object.keys(files),
        'app/Services/Audit.php',
        'app/Services/InlineConfig.php',
        'app/Services/SystemClock.php',
        'app/Services/ArrayCache.php',
        'app/Services/OtherImpl.php',
        'app/Services/ProdEnv.php',
      ];
      const out = await laravelConfigPhase.execute(ctxFor(graph, repoPath), runDeps(allPaths));
      expect(out).toEqual({ bindingsFound: 2, bindingsApplied: 2 });
      expect(graph.getNode(auditId)?.properties[LARAVEL_DI_PROVIDER_PROPERTY]).toBeDefined();
      expect(graph.getNode(configId)?.properties[LARAVEL_DI_PROVIDER_PROPERTY]).toBeDefined();
      expect(graph.getNode(clockId)?.properties[LARAVEL_DI_PROVIDER_PROPERTY]).toBeUndefined();
      expect(graph.getNode(cacheId)?.properties[LARAVEL_DI_PROVIDER_PROPERTY]).toBeUndefined();
      expect(graph.getNode(otherId)?.properties[LARAVEL_DI_PROVIDER_PROPERTY]).toBeUndefined();
      expect(graph.getNode(envId)?.properties[LARAVEL_DI_PROVIDER_PROPERTY]).toBeUndefined();
    } finally {
      await fs.rm(repoPath, { recursive: true, force: true });
    }
  });

  it('poisons competing bindings via $bindings/$singletons even when provider omits register() or inherits register()', async () => {
    const files = {
      artisan: '',
      'composer.json': JSON.stringify({ require: { 'laravel/framework': '^11.0' } }),
      'bootstrap/providers.php': `<?php return [
        App\\Providers\\BindingProvider::class,
        App\\Providers\\PropertyOnlyProvider::class,
        App\\Providers\\ChildWithPropertyProvider::class,
      ];`,
      'app/Providers/BindingProvider.php': `<?php
namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class BindingProvider extends ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
    $this->app->bind(\\App\\Contracts\\Clock::class, \\App\\Services\\SystemClock::class);
    $this->app->bind(\\App\\Contracts\\Config::class, \\App\\Services\\InlineConfig::class);
  }
}`,
      'app/Providers/PropertyOnlyProvider.php': `<?php
namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class PropertyOnlyProvider extends ServiceProvider {
  public array $bindings = [
    \\App\\Contracts\\Logger::class => \\App\\Services\\Debug::class,
  ];
}`,
      'app/Providers/BasePropParent.php': `<?php
namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
abstract class BasePropParent extends ServiceProvider {
  public function register(): void {}
}`,
      'app/Providers/ChildWithPropertyProvider.php': `<?php
namespace App\\Providers;
class ChildWithPropertyProvider extends BasePropParent {
  public $singletons = [
    \\App\\Contracts\\Clock::class => \\App\\Services\\OtherClock::class,
  ];
}`,
    };
    const repoPath = await writeRepo(files);
    try {
      const graph = createKnowledgeGraph();
      for (const [name, qn, filePath] of [
        ['BindingProvider', 'App\\Providers\\BindingProvider', 'app/Providers/BindingProvider.php'],
        [
          'PropertyOnlyProvider',
          'App\\Providers\\PropertyOnlyProvider',
          'app/Providers/PropertyOnlyProvider.php',
        ],
        ['BasePropParent', 'App\\Providers\\BasePropParent', 'app/Providers/BasePropParent.php'],
        [
          'ChildWithPropertyProvider',
          'App\\Providers\\ChildWithPropertyProvider',
          'app/Providers/ChildWithPropertyProvider.php',
        ],
      ] as const) {
        graph.addNode({
          id: generateId('Class', `${filePath}:${name}`),
          label: 'Class',
          properties: { name, qualifiedName: qn, filePath, language: SupportedLanguages.PHP },
        });
      }
      const auditId = generateId('Class', 'Audit');
      const clockId = generateId('Class', 'SystemClock');
      const configId = generateId('Class', 'InlineConfig');
      for (const [id, name, qn, filePath] of [
        [auditId, 'Audit', 'App\\Services\\Audit', 'app/Services/Audit.php'],
        [clockId, 'SystemClock', 'App\\Services\\SystemClock', 'app/Services/SystemClock.php'],
        [configId, 'InlineConfig', 'App\\Services\\InlineConfig', 'app/Services/InlineConfig.php'],
      ] as const) {
        graph.addNode({
          id,
          label: 'Class',
          properties: { name, qualifiedName: qn, filePath, language: SupportedLanguages.PHP },
        });
      }
      const allPaths = [
        ...Object.keys(files),
        'app/Services/Audit.php',
        'app/Services/SystemClock.php',
        'app/Services/InlineConfig.php',
      ];
      const out = await laravelConfigPhase.execute(ctxFor(graph, repoPath), runDeps(allPaths));
      expect(out).toEqual({ bindingsFound: 1, bindingsApplied: 1 });
      expect(graph.getNode(configId)?.properties[LARAVEL_DI_PROVIDER_PROPERTY]).toBeDefined();
      expect(graph.getNode(auditId)?.properties[LARAVEL_DI_PROVIDER_PROPERTY]).toBeUndefined();
      expect(graph.getNode(clockId)?.properties[LARAVEL_DI_PROVIDER_PROPERTY]).toBeUndefined();
    } finally {
      await fs.rm(repoPath, { recursive: true, force: true });
    }
  });

  it('skips timed-out provider files without aborting laravelConfigPhase', async () => {
    const files = {
      artisan: '',
      'composer.json': JSON.stringify({ require: { 'laravel/framework': '^11.0' } }),
      'bootstrap/providers.php': `<?php return [
        App\\Providers\\GoodProvider::class,
        App\\Providers\\SlowProvider::class,
      ];`,
      'app/Providers/GoodProvider.php': `<?php
namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class GoodProvider extends ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
  }
}`,
      'app/Providers/SlowProvider.php': `<?php
namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class SlowProvider extends ServiceProvider {
  public function register(): void {
    /* SLOW_TIMEOUT_MARKER */
    $this->app->bind(\\App\\Contracts\\Clock::class, \\App\\Services\\SystemClock::class);
  }
}`,
    };
    const repoPath = await writeRepo(files);
    const spy = vi
      .spyOn(safeParseModule, 'parseSourceSafe')
      .mockImplementation((parser, source, ...rest) => {
        if (source.includes('SLOW_TIMEOUT_MARKER')) {
          throw new ParseTimeoutError(10, 'php');
        }
        return parseSourceSafe(parser, source, ...rest);
      });
    try {
      const graph = createKnowledgeGraph();
      for (const [name, qn, filePath] of [
        ['GoodProvider', 'App\\Providers\\GoodProvider', 'app/Providers/GoodProvider.php'],
        ['SlowProvider', 'App\\Providers\\SlowProvider', 'app/Providers/SlowProvider.php'],
      ] as const) {
        graph.addNode({
          id: generateId('Class', `${filePath}:${name}`),
          label: 'Class',
          properties: { name, qualifiedName: qn, filePath, language: SupportedLanguages.PHP },
        });
      }
      const auditId = generateId('Class', 'Audit');
      const clockId = generateId('Class', 'SystemClock');
      graph.addNode({
        id: auditId,
        label: 'Class',
        properties: {
          name: 'Audit',
          qualifiedName: 'App\\Services\\Audit',
          filePath: 'app/Services/Audit.php',
          language: SupportedLanguages.PHP,
        },
      });
      graph.addNode({
        id: clockId,
        label: 'Class',
        properties: {
          name: 'SystemClock',
          qualifiedName: 'App\\Services\\SystemClock',
          filePath: 'app/Services/SystemClock.php',
          language: SupportedLanguages.PHP,
        },
      });
      const allPaths = [
        ...Object.keys(files),
        'app/Services/Audit.php',
        'app/Services/SystemClock.php',
      ];
      const out = await laravelConfigPhase.execute(ctxFor(graph, repoPath), runDeps(allPaths));
      expect(out).toEqual({ bindingsFound: 1, bindingsApplied: 1 });
      expect(graph.getNode(auditId)?.properties[LARAVEL_DI_PROVIDER_PROPERTY]).toBeDefined();
      expect(graph.getNode(clockId)?.properties[LARAVEL_DI_PROVIDER_PROPERTY]).toBeUndefined();
    } finally {
      spy.mockRestore();
      await fs.rm(repoPath, { recursive: true, force: true });
    }
  });

  it('does not enable constructor injection for unapplied bindings even when the abstract class is a provider', async () => {
    const files = {
      artisan: '',
      'composer.json': JSON.stringify({ require: { 'laravel/framework': '^11.0' } }),
      'bootstrap/providers.php': `<?php return [App\\Providers\\AppServiceProvider::class];`,
      'app/Providers/AppServiceProvider.php': `<?php
namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class AppServiceProvider extends ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Bar::class, \\App\\Services\\Foo::class);
    $this->app->bind(\\App\\Services\\Foo::class, \\Vendor\\MissingSubFoo::class);
  }
}`,
    };
    const repoPath = await writeRepo(files);
    try {
      const graph = createKnowledgeGraph();
      graph.addNode({
        id: generateId('Class', 'AppServiceProvider'),
        label: 'Class',
        properties: {
          name: 'AppServiceProvider',
          qualifiedName: 'App\\Providers\\AppServiceProvider',
          filePath: 'app/Providers/AppServiceProvider.php',
          language: SupportedLanguages.PHP,
        },
      });
      const fooId = generateId('Class', 'Foo');
      graph.addNode({
        id: fooId,
        label: 'Class',
        properties: {
          name: 'Foo',
          qualifiedName: 'App\\Services\\Foo',
          filePath: 'app/Services/Foo.php',
          language: SupportedLanguages.PHP,
        },
      });
      const consumerId = generateId('Class', 'Consumer');
      const consumerCtorId = generateId('Method', 'Consumer.__construct');
      graph.addNode({
        id: consumerId,
        label: 'Class',
        properties: {
          name: 'Consumer',
          qualifiedName: 'App\\Consumer',
          filePath: 'app/Consumer.php',
          language: SupportedLanguages.PHP,
        },
      });
      graph.addNode({
        id: consumerCtorId,
        label: 'Method',
        properties: {
          name: '__construct',
          filePath: 'app/Consumer.php',
          language: SupportedLanguages.PHP,
          symfonyParameterTypes: ['App.Services.Foo'],
        },
      });
      graph.addRelationship({
        id: generateId('HAS_METHOD', 'Consumer->ctor'),
        sourceId: consumerId,
        targetId: consumerCtorId,
        type: 'HAS_METHOD',
        confidence: 1,
        reason: 'test',
      });
      const allPaths = [...Object.keys(files), 'app/Services/Foo.php', 'app/Consumer.php'];
      const out = await laravelConfigPhase.execute(ctxFor(graph, repoPath), runDeps(allPaths));
      expect(out).toEqual({ bindingsFound: 2, bindingsApplied: 1 });
      expect(
        graph.getNode(consumerCtorId)?.properties[LARAVEL_DI_CONSTRUCTOR_ENABLED_PROPERTY],
      ).toBeUndefined();
    } finally {
      await fs.rm(repoPath, { recursive: true, force: true });
    }
  });
});
