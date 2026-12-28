import { describe, expect, it, useFixture } from '../../../support/fixtures.js';
import { bundledParseWorker } from '../../../bundled-worker.mjs';

const laravelApp = {
  artisan: '',
  'composer.json': JSON.stringify({ require: { 'laravel/framework': '^11.0' } }),
  'bootstrap/providers.php': `<?php
return [
    App\\Providers\\AppServiceProvider::class,
];`,
  'app/Providers/AppServiceProvider.php': `<?php
namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class AppServiceProvider extends ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
    $this->app->singleton(\\App\\Contracts\\Clock::class, \\App\\Services\\SystemClock::class);
    $this->app->instance(\\App\\Contracts\\Config::class, new \\App\\Services\\InlineConfig());
  }
}`,
};

describe('Laravel static container bindings', () => {
  const result = useFixture(
    'php-laravel-di-bindings',
    {
      ...laravelApp,
      'app/Contracts/Logger.php': '<?php namespace App\\Contracts; interface Logger {}',
      'app/Contracts/Clock.php': '<?php namespace App\\Contracts; interface Clock {}',
      'app/Contracts/Config.php': '<?php namespace App\\Contracts; interface Config {}',
      'app/Services/Audit.php':
        '<?php namespace App\\Services; class Audit implements \\App\\Contracts\\Logger {}',
      'app/Services/SystemClock.php':
        '<?php namespace App\\Services; class SystemClock implements \\App\\Contracts\\Clock {}',
      'app/Services/InlineConfig.php':
        '<?php namespace App\\Services; class InlineConfig implements \\App\\Contracts\\Config {}',
      'app/Report.php':
        '<?php namespace App; class Report { public function __construct(\\App\\Contracts\\Logger $log) {} }',
      'app/ClockUser.php':
        '<?php namespace App; class ClockUser { public function __construct(\\App\\Contracts\\Clock $clock) {} }',
      'app/ConfigUser.php':
        '<?php namespace App; class ConfigUser { public function __construct(\\App\\Contracts\\Config $config) {} }',
    },
    { workerPoolSize: 1, parseWorkerUrl: bundledParseWorker },
  );

  it('resolves bind, singleton, and instance registrations to unique providers', () => {
    const { graph } = result();
    function targets(consumer: string): string[] {
      return [...graph.iterRelationshipsByType('INJECTS')]
        .filter((edge) => graph.getNode(edge.sourceId)?.properties.name === consumer)
        .map((edge) => graph.getNode(edge.targetId)?.properties.name ?? '');
    }
    expect(targets('Report')).toEqual(['Audit']);
    expect(targets('ClockUser')).toEqual(['SystemClock']);
    expect(targets('ConfigUser')).toEqual(['InlineConfig']);
  });

  it('wires bind, singleton, and instance consumers without vendor stubs', () => {
    const { graph } = result();
    function targetsFor(file: string): string[] {
      return [...graph.iterRelationshipsByType('INJECTS')]
        .filter((e) => graph.getNode(e.sourceId)?.properties.filePath === file)
        .map((e) => graph.getNode(e.targetId)?.properties.name ?? '');
    }
    expect(targetsFor('app/Report.php')).toEqual(['Audit']);
    expect(targetsFor('app/ClockUser.php')).toEqual(['SystemClock']);
    expect(targetsFor('app/ConfigUser.php')).toEqual(['InlineConfig']);
  });
});

describe('Laravel provider lexical base without vendor source', () => {
  const result = useFixture(
    'php-laravel-di-lexical-base',
    {
      artisan: '',
      'composer.json': JSON.stringify({ require: { 'laravel/framework': '^11.0' } }),
      'bootstrap/providers.php': `<?php return [App\\Providers\\AppServiceProvider::class];`,
      'app/Providers/AppServiceProvider.php': `<?php
namespace App\\Providers;
use App\\Support\\ServiceProvider;
class AppServiceProvider extends ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
  }
}`,
      'app/Support/ServiceProvider.php': '<?php namespace App\\Support; class ServiceProvider {}',
      'app/Contracts/Logger.php': '<?php namespace App\\Contracts; interface Logger {}',
      'app/Services/Audit.php':
        '<?php namespace App\\Services; class Audit implements \\App\\Contracts\\Logger {}',
      'app/Report.php':
        '<?php namespace App; class Report { public function __construct(\\App\\Contracts\\Logger $log) {} }',
    },
    { workerPoolSize: 1, parseWorkerUrl: bundledParseWorker },
  );

  it('does not treat a local ServiceProvider import as Laravel', () => {
    const { graph } = result();
    const targets = [...graph.iterRelationshipsByType('INJECTS')].map(
      (e) => graph.getNode(e.sourceId)?.properties.name ?? '',
    );
    expect(targets).toEqual([]);
  });
});

describe('Laravel DI negatives and boundaries', () => {
  const result = useFixture(
    'php-laravel-di-negatives',
    {
      ...laravelApp,
      'app/Providers/AppServiceProvider.php': `<?php
namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class AppServiceProvider extends ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
    $this->app->bind('opaque.logger', \\App\\Services\\Debug::class);
    $other = new \\stdClass();
    $other->app = $this;
    $other->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Debug::class);
  }
}`,
      'app/Contracts/Logger.php': '<?php namespace App\\Contracts; interface Logger {}',
      'app/Services/Audit.php':
        '<?php namespace App\\Services; class Audit implements \\App\\Contracts\\Logger {}',
      'app/Services/Debug.php':
        '<?php namespace App\\Services; class Debug implements \\App\\Contracts\\Logger {}',
      'app/Report.php':
        '<?php namespace App; class Report { public function __construct(\\App\\Contracts\\Logger $log) {} }',
      'app/Contracts/Other.php': '<?php namespace App\\Contracts; interface Other {}',
      'app/Services/Lonely.php':
        '<?php namespace App\\Services; class Lonely implements \\App\\Contracts\\Other {}',
      'app/Unmanaged.php':
        '<?php namespace App; class Unmanaged { public function __construct(\\App\\Contracts\\Other $dep) {} }',
      'app/Other/Logger.php': '<?php namespace App\\Other; interface Logger {}',
      'app/Other/Reader.php':
        '<?php namespace App\\Other; class Reader { public function __construct(Logger $log) {} }',
      'plain/vendor-app/composer.json': '{}',
      'plain/vendor-app/Client.php':
        '<?php namespace Plain; class Client { public function __construct(\\App\\Contracts\\Logger $log) {} }',
      'plain/vendor-app/Audit.php': '<?php namespace Plain; class Audit {}',
    },
    { workerPoolSize: 1, parseWorkerUrl: bundledParseWorker },
  );

  function injectSources(): string[] {
    const { graph } = result();
    return [...graph.iterRelationshipsByType('INJECTS')].map(
      (edge) => graph.getNode(edge.sourceId)?.properties.name ?? '',
    );
  }

  it('does not inject through unbound interfaces, nested plain apps, or lookalike receivers', () => {
    expect(injectSources()).toEqual(['Report']);
    expect(
      [...result().graph.iterRelationshipsByType('INJECTS')]
        .filter((edge) => graphName(result, edge.sourceId) === 'Report')
        .map((edge) => graphName(result, edge.targetId)),
    ).toEqual(['Audit']);
    expect(
      [...result().graph.iterRelationshipsByType('INJECTS')].some(
        (edge) => graphName(result, edge.sourceId) === 'Reader',
      ),
    ).toBe(false);
    expect(
      [...result().graph.iterRelationshipsByType('INJECTS')].some(
        (edge) => graphName(result, edge.sourceId) === 'Client',
      ),
    ).toBe(false);
  });
});

function graphName(
  result: () => {
    graph: { getNode: (id: string) => { properties: { name: string } } | undefined };
  },
  id: string,
): string | undefined {
  return result().graph.getNode(id)?.properties.name;
}

describe('Laravel and Symfony containers in one repository', () => {
  const result = useFixture(
    'php-laravel-symfony-coexist',
    {
      ...laravelApp,
      'symfony/composer.json': JSON.stringify({ require: { 'symfony/framework-bundle': '^7.0' } }),
      'symfony/config/services.yaml': `services:
  App\\Log\\Logger: '@app.log'
  app.log:
    class: App\\Log\\FileLog`,
      'symfony/src/Log/Logger.php': '<?php namespace App\\Log; interface Logger {}',
      'symfony/src/Log/FileLog.php': '<?php namespace App\\Log; class FileLog implements Logger {}',
      'symfony/src/Client.php':
        '<?php namespace App; class Client { public function __construct(\\App\\Log\\Logger $log) {} }',
      'app/Contracts/Logger.php': '<?php namespace App\\Contracts; interface Logger {}',
      'app/Services/Audit.php':
        '<?php namespace App\\Services; class Audit implements \\App\\Contracts\\Logger {}',
      'app/Services/SystemClock.php':
        '<?php namespace App\\Services; class SystemClock implements \\App\\Contracts\\Clock {}',
      'app/Services/InlineConfig.php':
        '<?php namespace App\\Services; class InlineConfig implements \\App\\Contracts\\Config {}',
      'app/Contracts/Clock.php': '<?php namespace App\\Contracts; interface Clock {}',
      'app/Contracts/Config.php': '<?php namespace App\\Contracts; interface Config {}',
      'app/Report.php':
        '<?php namespace App; class Report { public function __construct(\\App\\Contracts\\Logger $log) {} }',
    },
    { workerPoolSize: 1, parseWorkerUrl: bundledParseWorker },
  );

  function injectTargets(sourceName: string): string[] {
    const { graph } = result();
    return [...graph.iterRelationshipsByType('INJECTS')]
      .filter((edge) => graph.getNode(edge.sourceId)?.properties.name === sourceName)
      .map((edge) => graph.getNode(edge.targetId)?.properties.name ?? '');
  }

  it('keeps Symfony and Laravel injection scopes independent', () => {
    expect(injectTargets('Report')).toEqual(['Audit']);
    expect(injectTargets('Client')).toEqual(['FileLog']);
  });
});
