import { describe, expect, it, useFixture } from '../../../support/fixtures.js';
import { bundledParseWorker } from '../../../bundled-worker.mjs';

describe('Symfony service aliases and PHP method signatures', () => {
  const result = useFixture(
    'php-symfony-di',
    {
      'config/services.yaml': String.raw`services:
  App\Log\Logger: '@app.audit'
  app.audit:
    class: App\Log\Audit
`,
      'src/Log/Logger.php': String.raw`<?php namespace App\Log; interface Logger {}`,
      'src/Log/Audit.php': String.raw`<?php namespace App\Log; class Audit implements Logger {}`,
      'src/Log/Debug.php': String.raw`<?php namespace App\Log; class Debug implements Logger {}`,
      'src/Other/Logger.php': String.raw`<?php namespace App\Other; interface Logger {}`,
      'src/Imported.php': String.raw`<?php namespace App;
use App\Log\Logger as Log;
class Imported { public function __construct(Log $log) {} }`,
      'src/Other/Reader.php': String.raw`<?php namespace App\Other;
class Reader { public function __construct(Logger $log) {} }`,
      'src/Consumer.php': String.raw`<?php namespace App;
class Consumer {
  public function __construct(?\App\Log\Logger $logger) {}
  public function write(?\App\Log\Logger $logger) {}
}`,
    },
    { workerPoolSize: 1, parseWorkerUrl: bundledParseWorker },
  );

  it('uses the complete type hint to choose the configured provider', () => {
    const { graph } = result();
    const targets = [...graph.iterRelationshipsByType('INJECTS')]
      .filter((edge) => graph.getNode(edge.sourceId)?.properties.name === 'Consumer')
      .map((edge) => graph.getNode(edge.targetId)?.properties.name);
    expect(targets).toEqual(['Audit']);
  });

  it('honours a type import and keeps a namesake interface outside the binding', () => {
    const { graph } = result();
    const edges = [...graph.iterRelationshipsByType('INJECTS')].map((edge) => [
      graph.getNode(edge.sourceId)?.properties.name,
      graph.getNode(edge.targetId)?.properties.name,
    ]);
    expect(edges).toContainEqual(['Imported', 'Audit']);
    expect(edges.some(([source]) => source === 'Reader')).toBe(false);
  });

  it('keeps normalized parameter types for signature matching', () => {
    const methods = result().graph.nodes.filter(
      (node) => node.label === 'Method' && node.properties.filePath === 'src/Consumer.php',
    );
    expect(methods).toHaveLength(2);
    for (const method of methods) expect(method.properties.parameterTypes).toEqual(['Logger']);
  });
});

describe('Symfony container boundaries', () => {
  const app = (root: string, target: string) => ({
    [`${root}/config/services.yaml`]: `services:\n  App\\Logger: '@app.log'\n  app.log:\n    class: App\\${target}\n`,
    [`${root}/Logger.php`]: '<?php namespace App; interface Logger {}',
    [`${root}/FileLog.php`]: '<?php namespace App; class FileLog implements Logger {}',
    [`${root}/DbLog.php`]: '<?php namespace App; class DbLog implements Logger {}',
    [`${root}/Client.php`]:
      '<?php namespace App; class Client { public function __construct(Logger $log) {} }',
  });
  const result = useFixture(
    'php-symfony-projects',
    {
      ...app('admin', 'DbLog'),
      ...app('public', 'FileLog'),
      'admin/vendor-api/composer.json': '{}',
      'admin/vendor-api/Plain.php': '<?php class Plain {}',
      'admin/vendor-api/Reader.php':
        '<?php class Reader { public function __construct(Plain $p) {} }',
      'admin/AbstractLog.php': '<?php namespace App; abstract class AbstractLog {}',
      'admin/Manager.php':
        '<?php namespace App; class Manager { public function __construct(AbstractLog $log) {} }',
    },
    { workerPoolSize: 1, parseWorkerUrl: bundledParseWorker },
  );

  function targets(file: string): string[] {
    const { graph } = result();
    return [...graph.iterRelationshipsByType('INJECTS')]
      .filter((edge) => graph.getNode(edge.sourceId)?.properties.filePath === file)
      .map((edge) => graph.getNode(edge.targetId)!.properties.filePath);
  }

  it("uses each application's own alias for identical interface and service names", () => {
    expect(targets('admin/Client.php')).toEqual(['admin/DbLog.php']);
    expect(targets('public/Client.php')).toEqual(['public/FileLog.php']);
  });

  it('does not apply an enclosing container inside a plain Composer project', () => {
    expect(targets('admin/vendor-api/Reader.php')).toEqual([]);
  });

  it('never injects an abstract class directly', () => {
    expect(targets('admin/Manager.php')).toEqual([]);
  });
});

describe('Symfony service registration', () => {
  const result = useFixture(
    'php-symfony-registration',
    {
      'config/services.yaml': String.raw`imports:
  - { resource: services/logging.yaml }
services:
  _defaults: { autowire: true }
  App\:
    resource: '../src/'
    exclude: ['../src/Entity/', '../src/Legacy/']
  App\Manual: { autowire: false }
`,
      'config/services/logging.yaml': String.raw`services:
  App\Logger: '@App\Audit'
`,
      'config/services/unused.yaml': String.raw`services:
  App\Logger: '@App\Debug'
`,
      'src/Logger.php': '<?php namespace App; interface Logger {}',
      'src/Audit.php': '<?php namespace App; class Audit implements Logger {}',
      'src/Debug.php': '<?php namespace App; class Debug implements Logger {}',
      'src/Report.php':
        '<?php namespace App; class Report { public function __construct(Logger $log) {} }',
      'src/Manual.php':
        '<?php namespace App; class Manual { public function __construct(Audit $log) {} }',
      'src/Entity/Order.php':
        '<?php namespace App\\Entity; class Order { public function __construct(\\App\\Audit $log) {} }',
      'tests/Helper.php':
        '<?php namespace App; class Helper { public function __construct(Audit $log) {} }',
      'src/Sink.php': '<?php namespace App; interface Sink {}',
      'src/Legacy/OldSink.php':
        '<?php namespace App\\Legacy; class OldSink implements \\App\\Sink {}',
      'src/Writer.php':
        '<?php namespace App; class Writer { public function __construct(?Sink $sink = null) {} }',
    },
    { workerPoolSize: 1, parseWorkerUrl: bundledParseWorker },
  );

  it('uses the imported alias without loading a sibling configuration', () => {
    const { graph } = result();
    const targets = [...graph.iterRelationshipsByType('INJECTS')]
      .filter((edge) => graph.getNode(edge.sourceId)?.properties.name === 'Report')
      .map((edge) => graph.getNode(edge.targetId)?.properties.name);
    expect(targets).toEqual(['Audit']);
  });

  it('skips excluded, unregistered and manually wired consumers and excluded subtypes', () => {
    const { graph } = result();
    const sources = [...graph.iterRelationshipsByType('INJECTS')].map(
      (edge) => graph.getNode(edge.sourceId)?.properties.name,
    );
    expect(sources).toEqual(['Report']);
  });
});

describe('Symfony packages in nested manifests', () => {
  const result = useFixture(
    'php-symfony-composer',
    {
      'service/composer.json': '{"require":{"symfony/framework-bundle":"^7.0"}}',
      'service/Dep.php': '<?php namespace App; class Dep {}',
      'service/Client.php':
        '<?php namespace App; class Client { public function __construct(Dep $dep) {} }',
      'other/Item.php': '<?php namespace Other; class Item {}',
      'other/Worker.php':
        '<?php namespace Other; class Worker { public function __construct(Item $item) {} }',
    },
    { workerPoolSize: 1, parseWorkerUrl: bundledParseWorker },
  );

  it('autowires only the project that requires a Symfony container', () => {
    const { graph } = result();
    const edges = [...graph.iterRelationshipsByType('INJECTS')].map((edge) => [
      graph.getNode(edge.sourceId)?.properties.filePath,
      graph.getNode(edge.targetId)?.properties.filePath,
    ]);
    expect(edges).toEqual([['service/Client.php', 'service/Dep.php']]);
  });
});
