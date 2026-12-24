import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  extractLaravelDestinationFacts,
  linkLaravelJobHandlers,
} from '../../src/core/ingestion/languages/php/laravel-destinations.js';
import {
  parseQueueConfigSource,
  type LaravelQueueAppConfig,
} from '../../src/core/ingestion/languages/php/laravel-queue-config.js';
import {
  normalizeLaravelFqn,
  readRegisteredProviderFqns,
} from '../../src/core/ingestion/languages/php/laravel-app-roots.js';
import {
  computePhpNamespaceScopes,
  matchesPhpGlobalFunction,
} from '../../src/core/ingestion/languages/php/laravel-view-calls.js';
import { getPhpParser } from '../../src/core/ingestion/languages/php/query.js';
import { parseSourceSafe } from '../../src/core/tree-sitter/safe-parse.js';
import {
  LARAVEL_EVENT_BROKER,
  laravelEventAddress,
  laravelQueueBroker,
} from '../../src/core/ingestion/frameworks/laravel/destinations.js';
import { destinationNodeKey } from '../../src/core/ingestion/destination-key.js';

function parsePhp(source: string) {
  return parseSourceSafe(getPhpParser(), `<?php\n${source}`);
}

function ctx(
  queueConfig: LaravelQueueAppConfig,
  registered: readonly string[] = [],
  appRoot = '',
  knownJobFqns?: readonly string[],
  declaredFunctions?: readonly string[],
) {
  return {
    appRoot,
    queueConfig,
    registeredProviders: new Set(registered.map((p) => normalizeLaravelFqn(p))),
    ...(knownJobFqns === undefined
      ? {}
      : { knownJobFqns: new Set(knownJobFqns.map((j) => normalizeLaravelFqn(j))) }),
    ...(declaredFunctions === undefined
      ? {}
      : { declaredFunctions: new Set(declaredFunctions.map((f) => f.toLowerCase())) }),
  };
}

describe('Laravel destination extraction', () => {
  it('links unshadowed namespaced event() and registered EventServiceProvider $listen', () => {
    const queue = parseQueueConfigSource(
      `<?php return ['default' => 'redis', 'connections' => []];`,
    );
    const providerFqn = 'App\\Providers\\EventServiceProvider';
    const dispatch = parsePhp(`
namespace App;
use App\\Events\\OrderShipped;
class Dispatch {
  public function run(): void {
    event(new OrderShipped());
  }
}`);
    const provider = parsePhp(`
namespace App\\Providers;
use App\\Events\\OrderShipped;
use App\\Listeners\\Notify;
class EventServiceProvider extends \\Illuminate\\Foundation\\Support\\Providers\\EventServiceProvider {
  protected $listen = [
    OrderShipped::class => [Notify::class],
  ];
}`);
    const listener = parsePhp(`
namespace App\\Listeners;
class Notify {
  public function handle(): void {}
}`);
    const dispatchFacts = extractLaravelDestinationFacts(
      dispatch.rootNode,
      'app/Dispatch.php',
      ctx(queue, [providerFqn]),
    );
    const providerFacts = extractLaravelDestinationFacts(
      provider.rootNode,
      'app/Providers/EventServiceProvider.php',
      ctx(queue, [providerFqn]),
    );
    const producers = dispatchFacts.sites.filter((s) => s.role === 'producer');
    expect(producers).toHaveLength(1);
    expect(producers[0]?.broker).toBe(LARAVEL_EVENT_BROKER);
    expect(producers[0]?.ownerRange?.startLine).toBe(6);
    expect(producers[0]?.address).toBe('.::App.Events.OrderShipped');
    const listenerFacts = extractLaravelDestinationFacts(
      listener.rootNode,
      'app/Listeners/Notify.php',
      ctx(queue, [providerFqn]),
    );
    expect(listenerFacts.listenerHandles[0]?.classFqn).toBe('App.Listeners.Notify');
    const consumers = providerFacts.sites.filter((s) => s.role === 'consumer');
    expect(consumers).toHaveLength(1);
    expect(consumers[0]?.address).toBe('.::App.Events.OrderShipped');
  });

  it('accepts explicit \\event() in a named namespace', () => {
    const queue = parseQueueConfigSource(
      `<?php return ['default' => 'redis', 'connections' => []];`,
    );
    const dispatch = parsePhp(`
namespace App;
use App\\Events\\OrderShipped;
class Dispatch {
  public function run(): void {
    \\event(new OrderShipped());
  }
}`);
    const facts = extractLaravelDestinationFacts(dispatch.rootNode, 'app/Dispatch.php', ctx(queue));
    expect(facts.sites.filter((s) => s.role === 'producer')).toHaveLength(1);
  });

  it('ignores event() shadowed by a block function declaration', () => {
    const queue = parseQueueConfigSource(
      `<?php return ['default' => 'redis', 'connections' => []];`,
    );
    const dispatch = parsePhp(`
namespace App;
use App\\Events\\OrderShipped;
function event($arg) {}
class Dispatch {
  public function run(): void {
    event(new OrderShipped());
  }
}`);
    const facts = extractLaravelDestinationFacts(dispatch.rootNode, 'app/Dispatch.php', ctx(queue));
    expect(facts.sites.filter((s) => s.role === 'producer')).toHaveLength(0);
  });

  it('ignores event() shadowed by a conditional namespace-level function declaration (named and global)', () => {
    const queue = parseQueueConfigSource(
      `<?php return ['default' => 'redis', 'connections' => []];`,
    );
    const namedNs = parsePhp(`
namespace App;
use App\\Events\\OrderShipped;
if (!function_exists('App\\\\event')) {
  function event($arg) {}
}
class Dispatch {
  public function run(): void {
    event(new OrderShipped());
  }
}`);
    expect(
      extractLaravelDestinationFacts(
        namedNs.rootNode,
        'app/NamedCond.php',
        ctx(queue),
      ).sites.filter((s) => s.role === 'producer'),
    ).toHaveLength(0);

    const globalNs = parsePhp(`
if (!function_exists('event')) {
  function event($arg) {}
}
class GlobalDispatch {
  public function run(): void {
    event(new \\App\\Events\\OrderShipped());
    \\event(new \\App\\Events\\OrderShipped());
  }
}`);
    expect(
      extractLaravelDestinationFacts(
        globalNs.rootNode,
        'app/GlobalCond.php',
        ctx(queue),
      ).sites.filter((s) => s.role === 'producer'),
    ).toHaveLength(0);

    const classMethodNotShadow = parsePhp(`
namespace App;
use App\\Events\\OrderShipped;
class Helper {
  public function event($arg) {}
}
class Dispatch {
  public function run(): void {
    event(new OrderShipped());
  }
}`);
    expect(
      extractLaravelDestinationFacts(
        classMethodNotShadow.rootNode,
        'app/MethodNotShadow.php',
        ctx(queue),
      ).sites.filter((s) => s.role === 'producer'),
    ).toHaveLength(1);
  });

  it('respects shadowedBy across namespace blocks and cross-file function declarations', () => {
    const queue = parseQueueConfigSource(
      `<?php return ['default' => 'redis', 'connections' => []];`,
    );
    const dispatch = parsePhp(`
namespace App;
use App\\Events\\OrderShipped;
class Dispatch {
  public function runShadowed(): void {
    event(new OrderShipped());
  }
  public function runExplicit(): void {
    \\event(new OrderShipped());
  }
}`);
    const scopes = computePhpNamespaceScopes(dispatch.rootNode);
    const calls = dispatch.rootNode.descendantsOfType('function_call_expression');
    const unqualFn = calls[0]?.childForFieldName('function') ?? null;
    const qualFn = calls[1]?.childForFieldName('function') ?? null;
    expect(unqualFn).not.toBeNull();
    expect(qualFn).not.toBeNull();
    if (unqualFn !== null && qualFn !== null) {
      expect(matchesPhpGlobalFunction(unqualFn, 'event', scopes, new Set(['app\\event']))).toBe(
        false,
      );
      expect(matchesPhpGlobalFunction(qualFn, 'event', scopes, new Set(['app\\event']))).toBe(true);
    }

    const facts = extractLaravelDestinationFacts(
      dispatch.rootNode,
      'app/Dispatch.php',
      ctx(queue, [], '', undefined, ['app\\event']),
    );
    const producers = facts.sites.filter((s) => s.role === 'producer');
    expect(producers).toHaveLength(1);
    expect(producers[0]?.ownerRange?.startLine).toBe(9);
  });

  it('ignores event() redirected by a function import alias', () => {
    const queue = parseQueueConfigSource(
      `<?php return ['default' => 'redis', 'connections' => []];`,
    );
    const dispatch = parsePhp(`
namespace App;
use App\\Events\\OrderShipped;
use function App\\Support\\notify_event as event;
class Dispatch {
  public function run(): void {
    event(new OrderShipped());
  }
}`);
    const facts = extractLaravelDestinationFacts(dispatch.rootNode, 'app/Dispatch.php', ctx(queue));
    expect(facts.sites.filter((s) => s.role === 'producer')).toHaveLength(0);
  });

  it('ignores explicitly qualified non-global event()', () => {
    const queue = parseQueueConfigSource(
      `<?php return ['default' => 'redis', 'connections' => []];`,
    );
    const dispatch = parsePhp(`
namespace App;
use App\\Events\\OrderShipped;
class Dispatch {
  public function run(): void {
    App\\event(new OrderShipped());
  }
}`);
    const facts = extractLaravelDestinationFacts(dispatch.rootNode, 'app/Dispatch.php', ctx(queue));
    expect(facts.sites.filter((s) => s.role === 'producer')).toHaveLength(0);
  });

  it('rejects bare names, constants, non-::class constants, and self/static/parent in event()', () => {
    const queue = parseQueueConfigSource(
      `<?php return ['default' => 'redis', 'connections' => []];`,
    );
    const dispatch = parsePhp(`
namespace App;
use App\\Events\\OrderShipped;
class Dispatch {
  public function run(): void {
    event(SOME_CONST);
    event(OrderShipped);
    event(OrderShipped::SOME_CONST);
    event(new self());
    event(self::class);
    event(new static());
    event(parent::class);
    event(new class {});
  }
}`);
    const facts = extractLaravelDestinationFacts(dispatch.rootNode, 'app/Dispatch.php', ctx(queue));
    expect(facts.sites).toHaveLength(0);
  });

  it('handles Event::dispatch only when resolved to Illuminate facade with class event', () => {
    const queue = parseQueueConfigSource(
      `<?php return ['default' => 'redis', 'connections' => []];`,
    );
    const dispatch = parsePhp(`
namespace App;
use App\\Events\\OrderShipped;
use Illuminate\\Support\\Facades\\Event;
class Dispatch {
  public function run(): void {
    Event::dispatch(new OrderShipped());
    Event::dispatch('order.shipped');
    \\App\\Support\\Event::dispatch(new OrderShipped());
  }
}`);
    const facts = extractLaravelDestinationFacts(dispatch.rootNode, 'app/Dispatch.php', ctx(queue));
    expect(facts.sites).toHaveLength(1);
    expect(facts.sites[0]?.edgeReason).toBe('laravel-event:facade-dispatch');
    expect(facts.sites[0]?.address).toBe('.::App.Events.OrderShipped');
  });

  it('emits one publish per outer dispatch chain with last-effective onConnection and encoded broker', () => {
    const queue = parseQueueConfigSource(`<?php
return [
  'default' => 'redis',
  'connections' => [
    'redis' => ['driver' => 'redis'],
    'sqs' => ['driver' => 'sqs'],
  ],
];`);
    const dispatch = parsePhp(`
namespace App;
use App\\Jobs\\SendEmail;
class Dispatch {
  public function run(): void {
    SendEmail::dispatch()->onQueue('Emails')->onConnection('sqs');
  }
}`);
    const job = parsePhp(`
namespace App\\Jobs;
use Illuminate\\Bus\\Queueable;
use Illuminate\\Foundation\\Bus\\Dispatchable;
class SendEmail {
  use Queueable, Dispatchable;
  public function handle(): void {}
}`);
    const dispatchFacts = extractLaravelDestinationFacts(
      dispatch.rootNode,
      'app/Dispatch.php',
      ctx(queue),
    );
    const jobFacts = extractLaravelDestinationFacts(
      job.rootNode,
      'app/Jobs/SendEmail.php',
      ctx(queue),
    );
    expect(dispatchFacts.sites.filter((s) => s.role === 'producer')).toHaveLength(1);
    const publish = dispatchFacts.sites[0];
    expect(publish?.broker).toBe(laravelQueueBroker('', 'sqs'));
    expect(publish?.broker).toBe('laravel-queue:["","sqs"]');
    expect(publish?.address).toBe('Emails');
    expect(publish?.ownerRange?.startLine).toBe(6);
    const linked = linkLaravelJobHandlers(
      dispatchFacts.sites,
      jobFacts.jobHandlers,
      new Map([['', new Set(jobFacts.declaredJobFqns)]]),
    );
    expect(
      linked.filter((s) => s.edgeReason === 'laravel-queue:handle:App.Jobs.SendEmail:sqs:Emails'),
    ).toHaveLength(1);
  });

  it('matches job handlers ASCII case-insensitively and classifies queued listeners for events', () => {
    const queue = parseQueueConfigSource(`<?php
return ['default' => 'redis', 'connections' => ['redis' => ['driver' => 'redis']]];`);
    const dispatch = parsePhp(`
namespace App;
use App\\Jobs\\sendemail;
class Dispatch {
  public function run(): void {
    sendemail::dispatch()->onQueue('Emails');
  }
}`);
    const job = parsePhp(`
namespace App\\Jobs;
use Illuminate\\Contracts\\Queue\\ShouldQueue;
class SendEmail implements ShouldQueue {
  public function handle(): void {}
}`);
    const queuedListener = parsePhp(`
namespace App\\Listeners;
use Illuminate\\Contracts\\Queue\\ShouldQueue;
class Notify implements ShouldQueue {
  public function handle(): void {}
}`);
    const dispatchFacts = extractLaravelDestinationFacts(
      dispatch.rootNode,
      'app/Dispatch.php',
      ctx(queue),
    );
    const jobFacts = extractLaravelDestinationFacts(
      job.rootNode,
      'app/Jobs/SendEmail.php',
      ctx(queue),
    );
    const listenerFacts = extractLaravelDestinationFacts(
      queuedListener.rootNode,
      'app/Listeners/Notify.php',
      ctx(queue),
    );
    expect(listenerFacts.listenerHandles).toHaveLength(1);
    expect(listenerFacts.listenerHandles[0]?.classFqn).toBe('App.Listeners.Notify');
    const linked = linkLaravelJobHandlers(
      dispatchFacts.sites,
      jobFacts.jobHandlers,
      new Map([['', new Set(jobFacts.declaredJobFqns)]]),
    );
    expect(
      linked.filter((s) => s.edgeReason === 'laravel-queue:handle:App.Jobs.SendEmail:redis:Emails'),
    ).toHaveLength(1);
  });

  it('rejects non-job class dispatches when verified against declared job classes', () => {
    const queue = parseQueueConfigSource(`<?php
return ['default' => 'redis', 'connections' => ['redis' => ['driver' => 'redis']]];`);
    const dispatch = parsePhp(`
namespace App;
use App\\Foo;
class Dispatch {
  public function run(): void {
    Foo::dispatch()->onQueue('q');
  }
}`);
    const foo = parsePhp(`
namespace App;
class Foo {
  public static function dispatch() { return new self(); }
  public function handle(): void {}
}`);
    const fooFacts = extractLaravelDestinationFacts(foo.rootNode, 'app/Foo.php', ctx(queue));
    expect(fooFacts.declaredJobFqns).toEqual([]);
    const dispatchFacts = extractLaravelDestinationFacts(
      dispatch.rootNode,
      'app/Dispatch.php',
      ctx(queue, [], '', fooFacts.declaredJobFqns),
    );
    expect(dispatchFacts.sites).toHaveLength(0);
    const linked = linkLaravelJobHandlers(
      extractLaravelDestinationFacts(dispatch.rootNode, 'app/Dispatch.php', ctx(queue)).sites,
      fooFacts.jobHandlers,
      new Map([['', new Set(fooFacts.declaredJobFqns)]]),
    );
    expect(linked).toHaveLength(0);
  });

  it('links two queues for the same job to separate handle edges', () => {
    const queue = parseQueueConfigSource(`<?php
return ['default' => 'redis', 'connections' => ['redis' => ['driver' => 'redis']]];`);
    const dispatch = parsePhp(`
namespace App;
use App\\Jobs\\SendEmail;
class Dispatch {
  public function run(): void {
    SendEmail::dispatch()->onQueue('Emails');
    SendEmail::dispatch()->onQueue('Alerts');
  }
}`);
    const job = parsePhp(`
namespace App\\Jobs;
use Illuminate\\Bus\\Queueable;
use Illuminate\\Foundation\\Bus\\Dispatchable;
class SendEmail {
  use Queueable, Dispatchable;
  public function handle(): void {}
}`);
    const dispatchFacts = extractLaravelDestinationFacts(
      dispatch.rootNode,
      'app/Dispatch.php',
      ctx(queue),
    );
    const jobFacts = extractLaravelDestinationFacts(
      job.rootNode,
      'app/Jobs/SendEmail.php',
      ctx(queue),
    );
    expect(dispatchFacts.sites.filter((s) => s.role === 'producer')).toHaveLength(2);
    const linked = linkLaravelJobHandlers(dispatchFacts.sites, jobFacts.jobHandlers);
    expect(
      linked.filter((s) => s.edgeReason.startsWith('laravel-queue:handle:App.Jobs.SendEmail:')),
    ).toHaveLength(2);
  });

  it('uses last literal when all chained onQueue/onConnection calls are valid literals, and invalidates on dynamic/unpacked/mismatched-named calls', () => {
    const queue = parseQueueConfigSource(`<?php
return [
  'default' => 'redis',
  'connections' => [
    'redis' => ['driver' => 'redis'],
    'sqs' => ['driver' => 'sqs'],
  ],
];`);
    const valid = parsePhp(`
namespace App;
use App\\Jobs\\SendEmail;
class Dispatch {
  public function run(): void {
    SendEmail::dispatch()->onQueue('A')->onQueue('B');
    SendEmail::dispatch()->onQueue(queue: 'NamedQ')->onConnection(connection: 'sqs');
  }
}`);
    const validFacts = extractLaravelDestinationFacts(valid.rootNode, 'app/Valid.php', ctx(queue));
    expect(validFacts.sites).toHaveLength(2);
    expect(validFacts.sites[0]?.address).toBe('B');
    expect(validFacts.sites[1]?.address).toBe('NamedQ');
    expect(validFacts.sites[1]?.broker).toBe('laravel-queue:["","sqs"]');

    const invalid = parsePhp(`
namespace App;
use App\\Jobs\\SendEmail;
class DispatchInvalid {
  public function run($dynamic, $args): void {
    SendEmail::dispatch()->onQueue('Emails')->onQueue($dynamic);
    SendEmail::dispatch()->onConnection('redis')->onQueue('Emails')->onConnection($dynamic);
    SendEmail::dispatch()->onQueue('Emails')->onQueue(...$args);
    SendEmail::dispatch()->onQueue('Emails', ...$args);
    SendEmail::dispatch()->onQueue(...);
    SendEmail::dispatch()->onQueue(connection: 'Emails');
    SendEmail::dispatch()->onQueue('Emails')->onConnection(queue: 'sqs');
  }
}`);
    const invalidFacts = extractLaravelDestinationFacts(
      invalid.rootNode,
      'app/Invalid.php',
      ctx(queue),
    );
    expect(invalidFacts.sites).toHaveLength(0);
  });

  it('decodes escaped string literals and rejects NUL/control characters', () => {
    const queue = parseQueueConfigSource(`<?php
return ['default' => 'redis', 'connections' => ['redis' => ['driver' => 'redis']]];`);
    const tree = parsePhp(`
namespace App;
use App\\Jobs\\SendEmail;
class DispatchEscapes {
  public function run(): void {
    SendEmail::dispatch()->onQueue('foo\\'bar');
    SendEmail::dispatch()->onQueue("foo\\0bar");
    SendEmail::dispatch()->onQueue("foo\\nbar");
  }
}`);
    const facts = extractLaravelDestinationFacts(tree.rootNode, 'app/Esc.php', ctx(queue));
    expect(facts.sites).toHaveLength(1);
    expect(facts.sites[0]?.address).toBe("foo'bar");
  });

  it('keeps destinationNodeKey and laravelEventAddress collision-free', () => {
    const b1 = laravelQueueBroker('a', 'b"] x');
    const b2 = laravelQueueBroker('a', 'b');
    expect(destinationNodeKey(b1, 'y')).not.toBe(destinationNodeKey(b2, 'x y'));
    expect(laravelEventAddress('', 'App.Events.X')).toBe('.::App.Events.X');
    expect(laravelEventAddress('apps/billing/', 'App.Events.X')).toBe('apps/billing::App.Events.X');
  });

  it('requires proven async connection and treats null and sync drivers as non-async', () => {
    const queue = parseQueueConfigSource(`<?php
if (false) {
  return ['default' => 'redis', 'connections' => ['redis' => ['driver' => 'redis']]];
}
return [
  'default' => 'redis',
  'connections' => [
    'redis' => ['driver' => 'redis'],
    'sync_alias' => ['driver' => 'sync'],
    'null_conn' => ['driver' => 'null'],
  ],
];`);
    const syncDispatch = parsePhp(`
namespace App;
use App\\Jobs\\SendEmail;
class DispatchSync {
  public function run($job): void {
    SendEmail::dispatch()->onConnection('sync_alias')->onQueue('Emails');
    SendEmail::dispatch()->onConnection('null_conn')->onQueue('Emails');
    SendEmail::dispatchSync()->onQueue('Emails');
    $job->onQueue('Emails');
  }
}`);
    const syncFacts = extractLaravelDestinationFacts(
      syncDispatch.rootNode,
      'app/DispatchSync.php',
      ctx(queue),
    );
    expect(syncFacts.sites).toHaveLength(0);

    const unknownDefault = parseQueueConfigSource(`<?php
return ['default' => 'missing', 'connections' => ['redis' => ['driver' => 'redis']]];`);
    const defaultDispatch = parsePhp(`
namespace App;
use App\\Jobs\\SendEmail;
class DispatchDefault {
  public function run(): void {
    SendEmail::dispatch()->onQueue('Emails');
  }
}`);
    expect(
      extractLaravelDestinationFacts(
        defaultDispatch.rootNode,
        'app/DispatchDefault.php',
        ctx(unknownDefault),
      ).sites,
    ).toHaveLength(0);

    const handleOnly = parsePhp(`
namespace App\\Jobs;
use Illuminate\\Contracts\\Queue\\ShouldQueue;
class OrphanJob implements ShouldQueue {
  public function handle(): void {}
}`);
    const orphanFacts = extractLaravelDestinationFacts(
      handleOnly.rootNode,
      'app/Jobs/OrphanJob.php',
      ctx(queue),
    );
    expect(linkLaravelJobHandlers([], orphanFacts.jobHandlers)).toHaveLength(0);
  });

  it('scopes imports per namespace block and excludes nested anonymous class handle()', () => {
    const queue = parseQueueConfigSource(
      `<?php return ['default' => 'redis', 'connections' => []];`,
    );
    const multiNs = parsePhp(`
namespace First {
  use Custom\\Events\\OrderShipped;
  class A {
    public function run(): void {
      event(new OrderShipped());
    }
  }
}
namespace Second {
  class B {
    public function run(): void {
      event(new OrderShipped());
    }
  }
  class HasAnon {
    public function make() {
      return new class {
        public function handle(): void {}
      };
    }
  }
}`);
    const facts = extractLaravelDestinationFacts(multiNs.rootNode, 'app/Multi.php', ctx(queue));
    expect(facts.sites.map((s) => s.address)).toEqual([
      '.::Custom.Events.OrderShipped',
      '.::Second.OrderShipped',
    ]);
    expect(facts.listenerHandles).toHaveLength(0);
    expect(facts.jobHandlers).toHaveLength(0);
  });

  it('reads providers only from config/app.php providers key and bootstrap/providers.php with imports', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gnx-laravel-providers-'));
    try {
      await fs.mkdir(path.join(tempDir, 'config'), { recursive: true });
      await fs.writeFile(
        path.join(tempDir, 'config/app.php'),
        `<?php
use App\\Providers\\ImportedEventServiceProvider;
return [
  'name' => 'App',
  'aliases' => [
    'Ignored' => App\\Providers\\IgnoredAliasProvider::class,
  ],
  'providers' => [
    ImportedEventServiceProvider::class,
    App\\Providers\\ExplicitEventServiceProvider::class,
  ],
];
`,
      );
      const fqns = await readRegisteredProviderFqns(tempDir, '', new Set(['config/app.php']));
      expect([...fqns].sort()).toEqual([
        'app.providers.expliciteventserviceprovider',
        'app.providers.importedeventserviceprovider',
      ]);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});
