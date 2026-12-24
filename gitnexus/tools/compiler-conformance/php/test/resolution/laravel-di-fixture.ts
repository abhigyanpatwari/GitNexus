/** Minimal Laravel DI layout shared by blackbox, warm-cache, and incremental gates. */
export const laravelDiCoreFiles: Record<string, string> = {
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
  }
}`,
  'app/Contracts/Logger.php': '<?php namespace App\\Contracts; interface Logger {}',
  'app/Services/Audit.php':
    '<?php namespace App\\Services; class Audit implements \\App\\Contracts\\Logger {}',
  'app/Services/Debug.php':
    '<?php namespace App\\Services; class Debug implements \\App\\Contracts\\Logger {}',
  'app/Report.php':
    '<?php namespace App; class Report { public function __construct(\\App\\Contracts\\Logger $log) {} }',
};

export const providerRetargetRegister = `<?php
namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class AppServiceProvider extends ServiceProvider {
  public function register(): void {
    $this->app->bind(\\App\\Contracts\\Logger::class, \\App\\Services\\Debug::class);
  }
}`;

export const providerRemoveRegister = `<?php
namespace App\\Providers;
use Illuminate\\Support\\ServiceProvider;
class AppServiceProvider extends ServiceProvider {
  public function register(): void {}
}`;
