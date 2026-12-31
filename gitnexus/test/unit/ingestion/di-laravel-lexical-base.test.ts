import { describe, expect, it } from 'vitest';
import {
  ILLUMINATE_SUPPORT_SERVICE_PROVIDER_FQN,
  providerExtendsIlluminateSupportServiceProvider,
  extractLaravelBindingsFromRegisteredProvider,
} from '../../../src/core/ingestion/languages/php/laravel-bindings.js';
import { getPhpParser } from '../../../src/core/ingestion/languages/php/query.js';
import { parseSourceSafe } from '../../../src/core/tree-sitter/safe-parse.js';

const parse = (source: string) => parseSourceSafe(getPhpParser(), source);

describe('Laravel provider lexical base (#3941)', () => {
  it('requires Illuminate\\Support\\ServiceProvider via import (vendor absent)', () => {
    const source = `<?php namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class AppServiceProvider extends ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
  }
}`;
    expect(
      providerExtendsIlluminateSupportServiceProvider(
        source,
        'App.Providers.AppServiceProvider',
        parse,
      ),
    ).toBe(true);
    expect(
      extractLaravelBindingsFromRegisteredProvider(
        source,
        'app/Providers/AppServiceProvider.php',
        'App.Providers.AppServiceProvider',
        parse,
      ).bindings,
    ).toHaveLength(1);
  });

  it('rejects a same-named unrelated local ServiceProvider base', () => {
    const source = `<?php namespace App\\Providers;
use App\\Support\\ServiceProvider;
class AppServiceProvider extends ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
  }
}`;
    expect(
      providerExtendsIlluminateSupportServiceProvider(
        source,
        'App.Providers.AppServiceProvider',
        parse,
      ),
    ).toBe(false);
    expect(
      extractLaravelBindingsFromRegisteredProvider(
        source,
        'app/Providers/AppServiceProvider.php',
        'App.Providers.AppServiceProvider',
        parse,
      ).bindings,
    ).toEqual([]);
  });

  it('accepts a fully qualified global extends without import', () => {
    const source = `<?php namespace App\\Providers;
class AppServiceProvider extends \\Illuminate\\Support\\ServiceProvider {
  public function register(): void {}
}`;
    expect(
      providerExtendsIlluminateSupportServiceProvider(
        source,
        'App.Providers.AppServiceProvider',
        parse,
      ),
    ).toBe(true);
    expect(ILLUMINATE_SUPPORT_SERVICE_PROVIDER_FQN).toBe('Illuminate.Support.ServiceProvider');
  });

  it('does not leak Illuminate ServiceProvider import from a sibling namespace block', () => {
    const source = `<?php
namespace App\\Other {
  use Illuminate\\Support\\ServiceProvider;
  class OtherProvider extends ServiceProvider {}
}
namespace App\\Providers {
  use App\\Support\\ServiceProvider;
  class AppServiceProvider extends ServiceProvider {
    public function register(): void {
      $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Audit::class);
    }
  }
}`;
    expect(
      providerExtendsIlluminateSupportServiceProvider(
        source,
        'App.Providers.AppServiceProvider',
        parse,
      ),
    ).toBe(false);
    expect(
      extractLaravelBindingsFromRegisteredProvider(
        source,
        'app/Providers/AppServiceProvider.php',
        'App.Providers.AppServiceProvider',
        parse,
      ).bindings,
    ).toEqual([]);
  });
});
