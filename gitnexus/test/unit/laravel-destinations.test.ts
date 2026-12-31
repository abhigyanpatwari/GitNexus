import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createKnowledgeGraph } from '../../src/core/graph/graph.js';
import { laravelDestinationsPhase } from '../../src/core/ingestion/languages/php/laravel-destinations-phase.js';
import type { PhaseResult } from '../../src/core/ingestion/pipeline-phases/types.js';
import {
  extractLaravelDestinationFacts,
  linkLaravelJobHandlers,
} from '../../src/core/ingestion/languages/php/laravel-destinations.js';
import {
  connectionIsProvenAsync,
  parseQueueConfigSource,
  type LaravelQueueAppConfig,
} from '../../src/core/ingestion/languages/php/laravel-queue-config.js';
import {
  normalizeLaravelFqn,
  phpFileInAppRoot,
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
    expect(producers[0]?.address).toBe('.::app.events.ordershipped');
    const listenerFacts = extractLaravelDestinationFacts(
      listener.rootNode,
      'app/Listeners/Notify.php',
      ctx(queue, [providerFqn]),
    );
    expect(listenerFacts.listenerHandles[0]?.classFqn).toBe('App.Listeners.Notify');
    const consumers = providerFacts.sites.filter((s) => s.role === 'consumer');
    expect(consumers).toHaveLength(1);
    expect(consumers[0]?.address).toBe('.::app.events.ordershipped');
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

  it('ignores event() shadowed by a nested named function declaration inside a function', () => {
    const queue = parseQueueConfigSource(
      `<?php return ['default' => 'redis', 'connections' => []];`,
    );
    const namedNs = parsePhp(`
namespace App;
use App\\Events\\OrderShipped;
function setup() {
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
        'app/NestedNamed.php',
        ctx(queue),
      ).sites.filter((s) => s.role === 'producer'),
    ).toHaveLength(0);

    const globalNs = parsePhp(`
function setup() {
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
        'app/NestedGlobal.php',
        ctx(queue),
      ).sites.filter((s) => s.role === 'producer'),
    ).toHaveLength(0);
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
    expect(facts.sites[0]?.address).toBe('.::app.events.ordershipped');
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
use Illuminate\\Contracts\\Queue\\ShouldQueue;
use Illuminate\\Foundation\\Bus\\Dispatchable;
class SendEmail implements ShouldQueue {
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
use Illuminate\\Contracts\\Queue\\ShouldQueue;
use Illuminate\\Foundation\\Bus\\Dispatchable;
class SendEmail implements ShouldQueue {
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
    expect(laravelEventAddress('', 'App.Events.X')).toBe('.::app.events.x');
    expect(laravelEventAddress('apps/billing/', 'App.Events.X')).toBe('apps/billing::app.events.x');
  });

  it('requires proven async connection and treats null and sync drivers as non-async', () => {
    const queue = parseQueueConfigSource(`<?php
$helper = function () {
  return ['default' => 'sync', 'connections' => ['redis' => ['driver' => 'sync']]];
};
return [
  'default' => 'redis',
  'connections' => [
    'redis' => ['driver' => 'redis'],
    'sync_alias' => ['driver' => 'sync'],
    'null_conn' => ['driver' => 'null'],
  ],
];`);
    expect(connectionIsProvenAsync('redis', queue)).toBe(true);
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

  it('treats only Laravel built-in async drivers as proven async and rejects custom or sync/null drivers', () => {
    const cfg = parseQueueConfigSource(`<?php
return [
  'default' => 'redis',
  'connections' => [
    'redis' => ['driver' => 'redis'],
    'sqs' => ['driver' => 'sqs'],
    'database' => ['driver' => 'database'],
    'beanstalkd' => ['driver' => 'beanstalkd'],
    'sync' => ['driver' => 'sync'],
    'null' => ['driver' => 'null'],
    'custom' => ['driver' => 'custom_sync'],
  ],
];`);
    expect(connectionIsProvenAsync('redis', cfg)).toBe(true);
    expect(connectionIsProvenAsync('sqs', cfg)).toBe(true);
    expect(connectionIsProvenAsync('database', cfg)).toBe(true);
    expect(connectionIsProvenAsync('beanstalkd', cfg)).toBe(true);
    expect(connectionIsProvenAsync('sync', cfg)).toBe(false);
    expect(connectionIsProvenAsync('null', cfg)).toBe(false);
    expect(connectionIsProvenAsync('custom', cfg)).toBe(false);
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
      '.::custom.events.ordershipped',
      '.::second.ordershipped',
    ]);
    expect(facts.listenerHandles).toHaveLength(0);
    expect(facts.jobHandlers).toHaveLength(0);
  });

  it('reads providers only from config/app.php providers key and bootstrap/providers.php with imports', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gnx-laravel-providers-'));
    try {
      await fs.mkdir(path.join(tempDir, 'bootstrap'), { recursive: true });
      await fs.mkdir(path.join(tempDir, 'config'), { recursive: true });
      await fs.writeFile(
        path.join(tempDir, 'bootstrap/providers.php'),
        `<?php
use App\\Providers\\BootstrapImportedProvider;
return [
  BootstrapImportedProvider::class,
  App\\Providers\\BootstrapExplicitProvider::class,
];
`,
      );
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
      const fqns = await readRegisteredProviderFqns(
        tempDir,
        '',
        new Set(['bootstrap/providers.php', 'config/app.php']),
      );
      expect([...fqns].sort()).toEqual([
        'app.providers.bootstrapexplicitprovider',
        'app.providers.bootstrapimportedprovider',
        'app.providers.expliciteventserviceprovider',
        'app.providers.importedeventserviceprovider',
      ]);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('uses last providers key on duplicate providers entries in config/app.php', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gnx-laravel-dup-providers-'));
    try {
      await fs.mkdir(path.join(tempDir, 'config'), { recursive: true });
      await fs.writeFile(
        path.join(tempDir, 'config/app.php'),
        `<?php
return [
  'providers' => [App\\Providers\\StaleEventServiceProvider::class],
  'providers' => [App\\Providers\\ActiveEventServiceProvider::class],
];
`,
      );
      const replaced = await readRegisteredProviderFqns(tempDir, '', new Set(['config/app.php']));
      expect([...replaced]).toEqual(['app.providers.activeeventserviceprovider']);

      await fs.writeFile(
        path.join(tempDir, 'config/app.php'),
        `<?php
return [
  'providers' => [App\\Providers\\StaleEventServiceProvider::class],
  'providers' => [],
];
`,
      );
      const cleared = await readRegisteredProviderFqns(tempDir, '', new Set(['config/app.php']));
      expect([...cleared]).toEqual([]);

      await fs.writeFile(
        path.join(tempDir, 'config/app.php'),
        `<?php
return [
  'providers' => [App\\Providers\\StaleEventServiceProvider::class],
  'providers' => $dynamicProviders,
];
`,
      );
      const dynamicOverride = await readRegisteredProviderFqns(
        tempDir,
        '',
        new Set(['config/app.php']),
      );
      expect([...dynamicOverride]).toEqual([]);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('uses last driver value on duplicate driver and connections keys in config/queue.php', () => {
    const overriddenToSync = parseQueueConfigSource(`<?php
return [
  'default' => 'redis',
  'connections' => [
    'redis' => ['driver' => 'redis', 'driver' => 'sync'],
  ],
];`);
    expect(connectionIsProvenAsync('redis', overriddenToSync)).toBe(false);

    const overriddenToRedis = parseQueueConfigSource(`<?php
return [
  'default' => 'redis',
  'connections' => [
    'redis' => ['driver' => 'sync', 'driver' => 'redis'],
  ],
];`);
    expect(connectionIsProvenAsync('redis', overriddenToRedis)).toBe(true);

    const overriddenToDynamic = parseQueueConfigSource(`<?php
return [
  'default' => 'redis',
  'connections' => [
    'redis' => ['driver' => 'redis', 'driver' => $envDriver],
  ],
];`);
    expect(connectionIsProvenAsync('redis', overriddenToDynamic)).toBe(false);

    const overriddenConnections = parseQueueConfigSource(`<?php
return [
  'default' => 'redis',
  'connections' => [
    'sqs' => ['driver' => 'sqs'],
  ],
  'connections' => [
    'redis' => ['driver' => 'redis'],
  ],
];`);
    expect(connectionIsProvenAsync('sqs', overriddenConnections)).toBe(false);
    expect(connectionIsProvenAsync('redis', overriddenConnections)).toBe(true);

    const clearedConnections = parseQueueConfigSource(`<?php
return [
  'default' => 'redis',
  'connections' => [
    'redis' => ['driver' => 'redis'],
  ],
  'connections' => [],
];`);
    expect(connectionIsProvenAsync('redis', clearedConnections)).toBe(false);
  });

  it('skips timed-out provider config, queue config, and phase PHP files on ParseTimeoutError', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gnx-laravel-timeout-'));
    const parser = getPhpParser();
    try {
      await fs.mkdir(path.join(tempDir, 'bootstrap'), { recursive: true });
      await fs.mkdir(path.join(tempDir, 'config'), { recursive: true });
      await fs.mkdir(path.join(tempDir, 'app'), { recursive: true });
      await fs.writeFile(tempDir + '/artisan', '#!/usr/bin/env php\n');
      await fs.writeFile(
        path.join(tempDir, 'composer.json'),
        JSON.stringify({ require: { 'laravel/framework': '^11.0' } }),
      );
      await fs.writeFile(
        path.join(tempDir, 'bootstrap/providers.php'),
        `<?php return [App\\Providers\\EventServiceProvider::class];\n`,
      );
      await fs.writeFile(
        path.join(tempDir, 'config/app.php'),
        `<?php return ['providers' => [App\\Providers\\AppServiceProvider::class]];\n`,
      );
      await fs.writeFile(
        path.join(tempDir, 'config/queue.php'),
        `<?php return ['default' => 'redis', 'connections' => ['redis' => ['driver' => 'redis']]];\n`,
      );
      await fs.writeFile(path.join(tempDir, 'app/Timeout.php'), `<?php\nclass Timeout {}\n`);

      const origParse = parser.parse.bind(parser);
      const spy = vi.spyOn(parser, 'parse').mockImplementation((input, oldTree, options) => {
        const text = typeof input === 'string' ? input : '';
        if (text.includes('EventServiceProvider') || text.includes('Timeout')) {
          return null as unknown as ReturnType<typeof origParse>;
        }
        return origParse(input, oldTree, options);
      });
      try {
        const fqns = await readRegisteredProviderFqns(
          tempDir,
          '',
          new Set(['bootstrap/providers.php', 'config/app.php']),
        );
        expect([...fqns]).toEqual(['app.providers.appserviceprovider']);

        spy.mockImplementationOnce(() => null as unknown as ReturnType<typeof origParse>);
        const qCfg = parseQueueConfigSource(`<?php return ['default' => 'redis'];`);
        expect(qCfg.defaultConnection).toBeNull();
        expect(qCfg.driversByConnection.size).toBe(0);

        const graph = createKnowledgeGraph();
        const allPaths = [
          'artisan',
          'composer.json',
          'bootstrap/providers.php',
          'config/app.php',
          'config/queue.php',
          'app/Timeout.php',
        ];
        for (const p of allPaths) {
          graph.addNode({
            id: `File:${p}`,
            label: 'File',
            properties: { name: path.basename(p), filePath: p },
          });
        }
        const deps = new Map<string, PhaseResult<unknown>>([
          ['parse', { phaseName: 'parse', durationMs: 0, output: { allPaths } }],
          ['scopeResolution', { phaseName: 'scopeResolution', durationMs: 0, output: {} }],
        ]);
        const result = await laravelDestinationsPhase.execute(
          {
            repoPath: tempDir,
            graph,
            pipelineStart: 0,
            onProgress: () => {},
          },
          deps,
        );
        expect(result.sites).toEqual([]);
      } finally {
        spy.mockRestore();
      }
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('propagates inherited handle() for subclass jobs without override and prefers child override', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gnx-laravel-inherit-handle-'));
    try {
      await fs.mkdir(path.join(tempDir, 'config'), { recursive: true });
      await fs.mkdir(path.join(tempDir, 'app/Jobs'), { recursive: true });
      await fs.writeFile(path.join(tempDir, 'artisan'), '');
      await fs.writeFile(
        path.join(tempDir, 'composer.json'),
        JSON.stringify({ require: { 'laravel/framework': '^11.0' } }),
      );
      await fs.writeFile(
        path.join(tempDir, 'config/queue.php'),
        `<?php return ['default' => 'redis', 'connections' => ['redis' => ['driver' => 'redis']]];\n`,
      );
      await fs.writeFile(
        path.join(tempDir, 'app/Jobs/BaseJob.php'),
        `<?php
namespace App\\Jobs;
use Illuminate\\Contracts\\Queue\\ShouldQueue;
class BaseJob implements ShouldQueue {
  public function handle(): void {}
}
`,
      );
      await fs.writeFile(
        path.join(tempDir, 'app/Jobs/ChildJob.php'),
        `<?php
namespace App\\Jobs;
class ChildJob extends BaseJob {}
`,
      );
      await fs.writeFile(
        path.join(tempDir, 'app/Jobs/OverrideJob.php'),
        `<?php
namespace App\\Jobs;
class OverrideJob extends BaseJob {
  public function handle(): void {}
}
`,
      );
      await fs.writeFile(
        path.join(tempDir, 'app/Dispatch.php'),
        `<?php
namespace App;
use App\\Jobs\\ChildJob;
use App\\Jobs\\OverrideJob;
class Dispatch {
  public function run(): void {
    ChildJob::dispatch()->onQueue('Emails');
    OverrideJob::dispatch()->onQueue('Alerts');
  }
}
`,
      );

      const graph = createKnowledgeGraph();
      const allPaths = [
        'artisan',
        'composer.json',
        'config/queue.php',
        'app/Jobs/BaseJob.php',
        'app/Jobs/ChildJob.php',
        'app/Jobs/OverrideJob.php',
        'app/Dispatch.php',
      ];
      for (const p of allPaths) {
        graph.addNode({
          id: `File:${p}`,
          label: 'File',
          properties: { name: path.basename(p), filePath: p },
        });
      }
      const deps = new Map<string, PhaseResult<unknown>>([
        ['parse', { phaseName: 'parse', durationMs: 0, output: { allPaths } }],
        ['scopeResolution', { phaseName: 'scopeResolution', durationMs: 0, output: {} }],
      ]);
      const result = await laravelDestinationsPhase.execute(
        {
          repoPath: tempDir,
          graph,
          pipelineStart: 0,
          onProgress: () => {},
        },
        deps,
      );
      const childConsumer = result.sites.find(
        (s) =>
          s.role === 'consumer' &&
          s.edgeReason === 'laravel-queue:handle:App.Jobs.ChildJob:redis:Emails',
      );
      expect(childConsumer).toBeDefined();
      expect(childConsumer?.filePath).toBe('app/Jobs/BaseJob.php');
      expect(childConsumer?.ownerRange?.startLine).toBe(5);

      const overrideConsumer = result.sites.find(
        (s) =>
          s.role === 'consumer' &&
          s.edgeReason === 'laravel-queue:handle:App.Jobs.OverrideJob:redis:Alerts',
      );
      expect(overrideConsumer).toBeDefined();
      expect(overrideConsumer?.filePath).toBe('app/Jobs/OverrideJob.php');
      expect(overrideConsumer?.ownerRange?.startLine).toBe(4);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('restricts nested Laravel app roots to Laravel directories and excludes nested non-Laravel composer trees', async () => {
    expect(phpFileInAppRoot('packages/billing/app/Dispatch.php', 'packages/billing')).toBe(true);
    expect(phpFileInAppRoot('packages/billing/artisan', 'packages/billing')).toBe(true);
    expect(
      phpFileInAppRoot('packages/billing/plain-nested/app/Dispatch.php', 'packages/billing'),
    ).toBe(false);
    expect(phpFileInAppRoot('packages/billing/vendor/pkg/Foo.php', 'packages/billing')).toBe(false);

    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gnx-laravel-nested-composer-'));
    try {
      await fs.mkdir(path.join(tempDir, 'config'), { recursive: true });
      await fs.mkdir(path.join(tempDir, 'app/Jobs'), { recursive: true });
      await fs.mkdir(path.join(tempDir, 'app/plain-nested'), { recursive: true });
      await fs.writeFile(path.join(tempDir, 'artisan'), '');
      await fs.writeFile(
        path.join(tempDir, 'composer.json'),
        JSON.stringify({ require: { 'laravel/framework': '^11.0' } }),
      );
      await fs.writeFile(
        path.join(tempDir, 'config/queue.php'),
        `<?php return ['default' => 'redis', 'connections' => ['redis' => ['driver' => 'redis']]];\n`,
      );
      await fs.writeFile(
        path.join(tempDir, 'app/Jobs/RealJob.php'),
        `<?php\nnamespace App\\Jobs;\nuse Illuminate\\Contracts\\Queue\\ShouldQueue;\nclass RealJob implements ShouldQueue {\n  public function handle(): void {}\n}\n`,
      );
      await fs.writeFile(
        path.join(tempDir, 'app/plain-nested/composer.json'),
        JSON.stringify({ name: 'plain/nested', require: {} }),
      );
      await fs.writeFile(
        path.join(tempDir, 'app/plain-nested/NestedEvent.php'),
        `<?php\nnamespace App\\Plain;\nclass NestedEvent {\n  public function run(): void {\n    \\event(new \\App\\Events\\IgnoredNested());\n  }\n}\n`,
      );

      const graph = createKnowledgeGraph();
      const allPaths = [
        'artisan',
        'composer.json',
        'config/queue.php',
        'app/Jobs/RealJob.php',
        'app/plain-nested/composer.json',
        'app/plain-nested/NestedEvent.php',
      ];
      for (const p of allPaths) {
        graph.addNode({
          id: `File:${p}`,
          label: 'File',
          properties: { name: path.basename(p), filePath: p },
        });
      }
      const deps = new Map<string, PhaseResult<unknown>>([
        ['parse', { phaseName: 'parse', durationMs: 0, output: { allPaths } }],
        ['scopeResolution', { phaseName: 'scopeResolution', durationMs: 0, output: {} }],
      ]);
      const result = await laravelDestinationsPhase.execute(
        {
          repoPath: tempDir,
          graph,
          pipelineStart: 0,
          onProgress: () => {},
        },
        deps,
      );
      expect(result.sites.some((s) => s.filePath.includes('plain-nested/'))).toBe(false);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('excludes dispatchAfterResponse and afterResponse() chains from async queue publishing', () => {
    const queue = parseQueueConfigSource(`<?php
return ['default' => 'redis', 'connections' => ['redis' => ['driver' => 'redis']]];`);
    const dispatch = parsePhp(`
namespace App;
use App\\Jobs\\SendEmail;
class DispatchAfter {
  public function run(): void {
    SendEmail::dispatchAfterResponse()->onQueue('Emails');
    SendEmail::dispatch()->onQueue('Emails')->afterResponse();
    SendEmail::dispatch()->afterResponse()->onQueue('Emails');
  }
}`);
    const facts = extractLaravelDestinationFacts(
      dispatch.rootNode,
      'app/DispatchAfter.php',
      ctx(queue),
    );
    expect(facts.sites).toHaveLength(0);
  });

  it('does not classify trait-only Queueable + Dispatchable classes without ShouldQueue as queue jobs', () => {
    const queue = parseQueueConfigSource(`<?php
return ['default' => 'redis', 'connections' => ['redis' => ['driver' => 'redis']]];`);
    const job = parsePhp(`
namespace App\\Jobs;
use Illuminate\\Bus\\Queueable;
use Illuminate\\Foundation\\Bus\\Dispatchable;
class SyncAction {
  use Queueable, Dispatchable;
  public function handle(): void {}
}`);
    const jobFacts = extractLaravelDestinationFacts(
      job.rootNode,
      'app/Jobs/SyncAction.php',
      ctx(queue),
    );
    expect(jobFacts.declaredJobFqns).toEqual([]);

    const dispatch = parsePhp(`
namespace App;
use App\\Jobs\\SyncAction;
class DispatchSyncAction {
  public function run(): void {
    SyncAction::dispatch()->onQueue('Emails');
  }
}`);
    const dispatchFacts = extractLaravelDestinationFacts(
      dispatch.rootNode,
      'app/DispatchSyncAction.php',
      ctx(queue, [], '', jobFacts.declaredJobFqns),
    );
    expect(dispatchFacts.sites).toHaveLength(0);
  });

  it('canonicalizes event destination addresses ASCII case-insensitively', () => {
    const queue = parseQueueConfigSource(
      `<?php return ['default' => 'redis', 'connections' => []];`,
    );
    const providerFqn = 'App\\Providers\\EventServiceProvider';
    const dispatch = parsePhp(`
namespace App;
use App\\Events\\ordershipped;
class DispatchLower {
  public function run(): void {
    event(new ordershipped());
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
    const dispatchFacts = extractLaravelDestinationFacts(
      dispatch.rootNode,
      'app/DispatchLower.php',
      ctx(queue, [providerFqn]),
    );
    const providerFacts = extractLaravelDestinationFacts(
      provider.rootNode,
      'app/Providers/EventServiceProvider.php',
      ctx(queue, [providerFqn]),
    );
    expect(dispatchFacts.sites[0]?.address).toBe('.::app.events.ordershipped');
    expect(providerFacts.sites[0]?.address).toBe('.::app.events.ordershipped');
  });

  it('resolves inherited listener handle() along intra-app extends chain', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gnx-laravel-inherit-listener-'));
    try {
      await fs.mkdir(path.join(tempDir, 'bootstrap'), { recursive: true });
      await fs.mkdir(path.join(tempDir, 'app/Providers'), { recursive: true });
      await fs.mkdir(path.join(tempDir, 'app/Listeners'), { recursive: true });
      await fs.writeFile(path.join(tempDir, 'artisan'), '');
      await fs.writeFile(
        path.join(tempDir, 'composer.json'),
        JSON.stringify({ require: { 'laravel/framework': '^11.0' } }),
      );
      await fs.writeFile(
        path.join(tempDir, 'bootstrap/providers.php'),
        `<?php return [App\\Providers\\EventServiceProvider::class];\n`,
      );
      await fs.writeFile(
        path.join(tempDir, 'app/Providers/EventServiceProvider.php'),
        `<?php
namespace App\\Providers;
use App\\Events\\OrderShipped;
use App\\Listeners\\ChildListener;
use Illuminate\\Foundation\\Support\\Providers\\EventServiceProvider as ServiceProvider;
class EventServiceProvider extends ServiceProvider {
  protected $listen = [OrderShipped::class => [ChildListener::class]];
}
`,
      );
      await fs.writeFile(
        path.join(tempDir, 'app/Listeners/BaseListener.php'),
        `<?php
namespace App\\Listeners;
class BaseListener {
  public function handle(): void {}
}
`,
      );
      await fs.writeFile(
        path.join(tempDir, 'app/Listeners/ChildListener.php'),
        `<?php
namespace App\\Listeners;
class ChildListener extends BaseListener {}
`,
      );

      const graph = createKnowledgeGraph();
      const allPaths = [
        'artisan',
        'composer.json',
        'bootstrap/providers.php',
        'app/Providers/EventServiceProvider.php',
        'app/Listeners/BaseListener.php',
        'app/Listeners/ChildListener.php',
      ];
      for (const p of allPaths) {
        graph.addNode({
          id: `File:${p}`,
          label: 'File',
          properties: { name: path.basename(p), filePath: p },
        });
      }
      const deps = new Map<string, PhaseResult<unknown>>([
        ['parse', { phaseName: 'parse', durationMs: 0, output: { allPaths } }],
        ['scopeResolution', { phaseName: 'scopeResolution', durationMs: 0, output: {} }],
      ]);
      const result = await laravelDestinationsPhase.execute(
        {
          repoPath: tempDir,
          graph,
          pipelineStart: 0,
          onProgress: () => {},
        },
        deps,
      );
      const consumer = result.sites.find(
        (s) =>
          s.role === 'consumer' &&
          s.edgeReason === 'laravel-event:listen:App.Listeners.ChildListener',
      );
      expect(consumer).toBeDefined();
      expect(consumer?.filePath).toBe('app/Listeners/BaseListener.php');
      expect(consumer?.ownerRange?.startLine).toBe(4);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('invalidates async driver evidence on trailing array unpacking or dynamic keys in config/queue.php', () => {
    const spreadInDriver = parseQueueConfigSource(`<?php
return [
  'default' => 'redis',
  'connections' => [
    'redis' => ['driver' => 'redis', ...$overrides],
  ],
];`);
    expect(connectionIsProvenAsync('redis', spreadInDriver)).toBe(false);

    const dynKeyInDriver = parseQueueConfigSource(`<?php
return [
  'default' => 'redis',
  'connections' => [
    'redis' => ['driver' => 'redis', $k => 'sync'],
  ],
];`);
    expect(connectionIsProvenAsync('redis', dynKeyInDriver)).toBe(false);

    const spreadInConnections = parseQueueConfigSource(`<?php
return [
  'default' => 'redis',
  'connections' => [
    'redis' => ['driver' => 'redis'],
    ...$extraConnections,
  ],
];`);
    expect(connectionIsProvenAsync('redis', spreadInConnections)).toBe(false);

    const dynKeyInConnections = parseQueueConfigSource(`<?php
return [
  'default' => 'redis',
  'connections' => [
    'redis' => ['driver' => 'redis'],
    $connName => ['driver' => 'sync'],
  ],
];`);
    expect(connectionIsProvenAsync('redis', dynKeyInConnections)).toBe(false);

    const spreadAtRoot = parseQueueConfigSource(`<?php
return [
  'default' => 'redis',
  'connections' => ['redis' => ['driver' => 'redis']],
  ...$overrides,
];`);
    expect(connectionIsProvenAsync('redis', spreadAtRoot)).toBe(false);

    const overriddenAfterSpread = parseQueueConfigSource(`<?php
return [
  'default' => 'redis',
  'connections' => [
    'redis' => [...$defaults, 'driver' => 'redis'],
  ],
];`);
    expect(connectionIsProvenAsync('redis', overriddenAfterSpread)).toBe(true);
  });

  it('extracts providers from Laravel 10 ServiceProvider::defaultProviders()->merge() and array_merge()', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gnx-laravel-default-providers-'));
    try {
      await fs.mkdir(path.join(tempDir, 'config'), { recursive: true });
      await fs.writeFile(
        path.join(tempDir, 'config/app.php'),
        `<?php
use App\\Providers\\ImportedEventServiceProvider;
use Illuminate\\Support\\ServiceProvider;
return [
  'providers' => ServiceProvider::defaultProviders()->merge([
    ImportedEventServiceProvider::class,
    App\\Providers\\ExplicitEventServiceProvider::class,
  ])->toArray(),
];
`,
      );
      const merged = await readRegisteredProviderFqns(tempDir, '', new Set(['config/app.php']));
      expect([...merged].sort()).toEqual([
        'app.providers.expliciteventserviceprovider',
        'app.providers.importedeventserviceprovider',
      ]);

      await fs.writeFile(
        path.join(tempDir, 'config/app.php'),
        `<?php
use App\\Providers\\ImportedEventServiceProvider;
return [
  'providers' => array_merge($base, [ImportedEventServiceProvider::class]),
];
`,
      );
      const arrayMerged = await readRegisteredProviderFqns(
        tempDir,
        '',
        new Set(['config/app.php']),
      );
      expect([...arrayMerged]).toEqual(['app.providers.importedeventserviceprovider']);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('fails closed when an earlier reachable conditional return precedes the top-level return', () => {
    const conditionalReturn = parseQueueConfigSource(`<?php
if ($testing) {
  return ['default' => 'sync'];
}
return ['default' => 'redis', 'connections' => ['redis' => ['driver' => 'redis']]];`);
    expect(connectionIsProvenAsync('redis', conditionalReturn)).toBe(false);

    const helperClosureBeforeReturn = parseQueueConfigSource(`<?php
$helper = function () { return ['default' => 'sync']; };
return ['default' => 'redis', 'connections' => ['redis' => ['driver' => 'redis']]];`);
    expect(connectionIsProvenAsync('redis', helperClosureBeforeReturn)).toBe(true);
  });

  it('uses last entry for duplicate $listen keys in EventServiceProvider', () => {
    const queue = parseQueueConfigSource(
      `<?php return ['default' => 'redis', 'connections' => []];`,
    );
    const providerFqn = 'App\\Providers\\EventServiceProvider';
    const replaced = parsePhp(`
namespace App\\Providers;
use App\\Events\\OrderShipped;
use App\\Listeners\\OldListener;
use App\\Listeners\\NewListener;
class EventServiceProvider extends \\Illuminate\\Foundation\\Support\\Providers\\EventServiceProvider {
  protected $listen = [
    OrderShipped::class => [OldListener::class],
    OrderShipped::class => [NewListener::class],
  ];
}`);
    const replacedFacts = extractLaravelDestinationFacts(
      replaced.rootNode,
      'app/Providers/EventServiceProvider.php',
      ctx(queue, [providerFqn]),
    );
    expect(replacedFacts.sites.map((s) => s.edgeReason)).toEqual([
      'laravel-event:listen:App.Listeners.NewListener',
    ]);

    const cleared = parsePhp(`
namespace App\\Providers;
use App\\Events\\OrderShipped;
use App\\Listeners\\OldListener;
class EventServiceProvider extends \\Illuminate\\Foundation\\Support\\Providers\\EventServiceProvider {
  protected $listen = [
    OrderShipped::class => [OldListener::class],
    OrderShipped::class => [],
  ];
}`);
    expect(
      extractLaravelDestinationFacts(
        cleared.rootNode,
        'app/Providers/EventServiceProvider.php',
        ctx(queue, [providerFqn]),
      ).sites,
    ).toHaveLength(0);

    const dynamicOverwrite = parsePhp(`
namespace App\\Providers;
use App\\Events\\OrderShipped;
use App\\Listeners\\OldListener;
class EventServiceProvider extends \\Illuminate\\Foundation\\Support\\Providers\\EventServiceProvider {
  protected $listen = [
    OrderShipped::class => [OldListener::class],
    OrderShipped::class => $dynamicListeners,
  ];
}`);
    expect(
      extractLaravelDestinationFacts(
        dynamicOverwrite.rootNode,
        'app/Providers/EventServiceProvider.php',
        ctx(queue, [providerFqn]),
      ).sites,
    ).toHaveLength(0);
  });

  it('walks transparent parentheses in fluent dispatch chains for sync overrides and queue renames', () => {
    const queue = parseQueueConfigSource(`<?php
return [
  'default' => 'redis',
  'connections' => [
    'redis' => ['driver' => 'redis'],
    'sync' => ['driver' => 'sync'],
  ],
];`);
    const job = parsePhp(`
namespace App\\Jobs;
use Illuminate\\Bus\\Queueable;
use Illuminate\\Contracts\\Queue\\ShouldQueue;
use Illuminate\\Foundation\\Bus\\Dispatchable;
class SendEmail implements ShouldQueue {
  use Queueable, Dispatchable;
  public function handle(): void {}
}`);
    const jobFacts = extractLaravelDestinationFacts(
      job.rootNode,
      'app/Jobs/SendEmail.php',
      ctx(queue),
    );

    const syncOverride = parsePhp(`
namespace App;
use App\\Jobs\\SendEmail;
class DispatchSyncParen {
  public function run(): void {
    (SendEmail::dispatch()->onQueue('Emails'))->onConnection('sync');
    ((SendEmail::dispatch()->onQueue('Emails')))->onConnection('sync');
  }
}`);
    const syncFacts = extractLaravelDestinationFacts(
      syncOverride.rootNode,
      'app/DispatchSyncParen.php',
      ctx(queue),
    );
    expect(syncFacts.sites).toHaveLength(0);
    expect(linkLaravelJobHandlers(syncFacts.sites, jobFacts.jobHandlers)).toHaveLength(0);

    const queueRename = parsePhp(`
namespace App;
use App\\Jobs\\SendEmail;
class DispatchRenameParen {
  public function run(): void {
    (SendEmail::dispatch()->onQueue('Emails'))->onQueue('Other');
    ((SendEmail::dispatch()->onQueue('Emails')))->onQueue('NestedOther');
    (SendEmail::dispatch())->onQueue('BaseParen');
  }
}`);
    const renameFacts = extractLaravelDestinationFacts(
      queueRename.rootNode,
      'app/DispatchRenameParen.php',
      ctx(queue),
    );
    expect(renameFacts.sites).toHaveLength(3);
    expect(renameFacts.sites.map((s) => s.address)).toEqual(['Other', 'NestedOther', 'BaseParen']);
    const linked = linkLaravelJobHandlers(renameFacts.sites, jobFacts.jobHandlers);
    expect(linked.filter((s) => s.role === 'producer').map((s) => s.address)).toEqual([
      'Other',
      'NestedOther',
      'BaseParen',
    ]);
    expect(linked.filter((s) => s.role === 'consumer').map((s) => s.address)).toEqual([
      'Other',
      'NestedOther',
      'BaseParen',
    ]);
  });
});
