/**
 * Unit tests for Symfony / PHP DI (#1857):
 * - constructor autowiring → INJECTS edges
 * - services.yaml alias preference when multiple implementers exist
 * - YAML alias parser helpers
 */
import { describe, expect, it } from 'vitest';
import { createKnowledgeGraph } from '../../../src/core/graph/graph.js';
import { diPhase } from '../../../src/core/ingestion/pipeline-phases/di.js';
import {
  SYMFONY_DI_CONSTRUCTOR_ENABLED_PROPERTY,
  SYMFONY_DI_PROVIDER_PROPERTY,
  normalizeSymfonyInjectionType,
  matchSymfonyConstructorInjections,
  defaultSymfonyProvider,
} from '../../../src/core/ingestion/languages/php/symfony.js';
import {
  classMatchesName,
  extractSymfonyServiceAliases,
  extractSymfonyServiceIdClasses,
  isServicesYaml,
  parseSymfonyServicesYaml,
  resolveSymfonyImplementationName,
  symfonyConfigPhase,
} from '../../../src/core/ingestion/languages/php/symfony-config.js';
import { generateId } from '../../../src/lib/utils.js';
import type { PipelineContext } from '../../../src/core/ingestion/pipeline-phases/types.js';
import type { PhaseResult } from '../../../src/core/ingestion/pipeline-phases/types.js';
import type { KnowledgeGraph } from '../../../src/core/graph/types.js';
import type { GraphNode, NodeLabel } from 'gitnexus-shared';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

function makeCtx(graph: KnowledgeGraph, repoPath = '/tmp/symfony-repo'): PipelineContext {
  return { repoPath, graph, onProgress: () => {}, pipelineStart: 0 };
}

function addNode(
  graph: KnowledgeGraph,
  label: NodeLabel,
  name: string,
  extra: Record<string, unknown> = {},
): string {
  const id = generateId(label, `php:${name}`);
  graph.addNode({
    id,
    label,
    properties: {
      name,
      filePath: `src/${name}.php`,
      language: 'php',
      ...extra,
    },
  });
  return id;
}

function addImplements(graph: KnowledgeGraph, classId: string, ifaceId: string): void {
  graph.addRelationship({
    id: generateId('IMPLEMENTS', `${classId}->${ifaceId}`),
    sourceId: classId,
    targetId: ifaceId,
    type: 'IMPLEMENTS',
    confidence: 1,
    reason: 'test',
  });
}

function addHasMethod(graph: KnowledgeGraph, classId: string, methodId: string): void {
  graph.addRelationship({
    id: generateId('HAS_METHOD', `${classId}->${methodId}`),
    sourceId: classId,
    targetId: methodId,
    type: 'HAS_METHOD',
    confidence: 1,
    reason: 'test',
  });
}

function stampSymfonyProvider(
  graph: KnowledgeGraph,
  classId: string,
  preferenceByType?: Readonly<Record<string, string>>,
): void {
  const node = graph.getNode(classId)!;
  const base = defaultSymfonyProvider(node);
  if (base === null) return;
  node.properties[SYMFONY_DI_PROVIDER_PROPERTY] =
    preferenceByType === undefined ? base : { ...base, preferenceByType };
}

describe('normalizeSymfonyInjectionType', () => {
  it('accepts class / interface names and FQCNs in both forms', () => {
    expect(normalizeSymfonyInjectionType('Logger')).toBe('Logger');
    expect(normalizeSymfonyInjectionType('\\App\\Log\\Logger')).toBe('App.Log.Logger');
    expect(normalizeSymfonyInjectionType('App.Log.Logger')).toBe('App.Log.Logger');
    expect(normalizeSymfonyInjectionType('?FileLogger')).toBe('FileLogger');
  });

  it('peels nullable unions; rejects scalars / multi-class unions', () => {
    expect(normalizeSymfonyInjectionType('string')).toBeNull();
    expect(normalizeSymfonyInjectionType('array')).toBeNull();
    expect(normalizeSymfonyInjectionType('Logger|null')).toBe('Logger');
    expect(normalizeSymfonyInjectionType('Logger|Clock')).toBeNull();
  });
});

describe('matchSymfonyConstructorInjections', () => {
  it.each(['__construct', '__CONSTRUCT'])('emits sites for typed %s parameters', (name) => {
    const node = {
      id: 'Method:__construct',
      label: 'Method',
      properties: {
        name,
        language: 'php',
        filePath: 'src/OrderService.php',
        parameterTypes: ['Logger', 'string'],
      },
    } as GraphNode;
    const matches = matchSymfonyConstructorInjections(node);
    expect(matches).toHaveLength(1);
    expect(matches[0].targetTypeName).toBe('Logger');
    expect(matches[0].cardinality).toBe('single');
  });
});

describe('isServicesYaml', () => {
  it('accepts base and services/ import paths', () => {
    expect(isServicesYaml('config/services.yaml')).toBe(true);
    expect(isServicesYaml('config/services.yml')).toBe(true);
    expect(isServicesYaml('config/services/messenger.yaml')).toBe(true);
  });

  it('scopes env-suffixed paths to the selected environment', () => {
    expect(isServicesYaml('config/services_dev.yaml')).toBe(false);
    expect(isServicesYaml('config/services_dev.yaml', 'dev')).toBe(true);
    expect(isServicesYaml('config/services_test.yaml', 'dev')).toBe(false);
    expect(isServicesYaml('apps/api/config/services_prod.yaml', 'prod')).toBe(true);
  });

  it('rejects unrelated yaml paths', () => {
    expect(isServicesYaml('config/packages/framework.yaml')).toBe(false);
    expect(isServicesYaml('config/routes.yaml')).toBe(false);
    expect(isServicesYaml('src/services.yaml')).toBe(false);
  });
});

describe('classMatchesName', () => {
  it('matches FQCN aliases across backslash and dotted qualifiedNames', () => {
    expect(classMatchesName('FileLogger', 'App\\Log\\FileLogger', 'App\\Log\\FileLogger')).toBe(
      true,
    );
    expect(classMatchesName('FileLogger', 'App.Log.FileLogger', 'App\\Log\\FileLogger')).toBe(true);
    expect(classMatchesName('FileLogger', 'Other\\FileLogger', 'App\\Log\\FileLogger')).toBe(false);
  });

  it('allows unqualified wanted to match a qualified node short name', () => {
    expect(classMatchesName('FileLogger', 'App\\Log\\FileLogger', 'FileLogger')).toBe(true);
  });

  it('can match more than one class for an unqualified short name', () => {
    expect(classMatchesName('FileLogger', 'App\\Log\\FileLogger', 'FileLogger')).toBe(true);
    expect(classMatchesName('FileLogger', 'Other\\FileLogger', 'FileLogger')).toBe(true);
  });
});

describe('extractSymfonyServiceAliases / parseSymfonyServicesYaml', () => {
  it('parses string and mapping alias forms', () => {
    const yaml = `
services:
  _defaults:
    autowire: true
  App\\Log\\Logger: '@App\\Log\\FileLogger'
  App\\Other\\Clock:
    alias: App\\Other\\SystemClock
`;
    const aliases = parseSymfonyServicesYaml(yaml, 'config/services.yaml');
    expect(aliases).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          interfaceName: 'App\\Log\\Logger',
          implementationName: 'App\\Log\\FileLogger',
        }),
        expect.objectContaining({
          interfaceName: 'App\\Other\\Clock',
          implementationName: 'App\\Other\\SystemClock',
        }),
      ]),
    );
  });

  it('extracts from a services object directly', () => {
    const aliases = extractSymfonyServiceAliases(
      {
        'App\\Log\\Logger': '@App\\Log\\FileLogger',
      },
      'config/services.yaml',
    );
    expect(aliases).toHaveLength(1);
    expect(aliases[0].implementationName).toBe('App\\Log\\FileLogger');
  });

  it('keeps aliases when the file uses Symfony YAML tags', () => {
    const yaml = String.raw`
services:
  App\Log\Logger: !custom { alias: App\Log\FileLogger }
  app.handlers:
    class: App\Handler\Composite
    arguments:
      $handlers: !tagged_iterator app.handler
`;
    const aliases = parseSymfonyServicesYaml(yaml, 'config/services.yaml');
    expect(aliases).toEqual([
      expect.objectContaining({
        interfaceName: 'App\\Log\\Logger',
        implementationName: 'App\\Log\\FileLogger',
      }),
    ]);
  });

  it('resolves custom service IDs to their declared class', () => {
    const services = {
      'app.file_logger': { class: 'App\\Log\\FileLogger' },
      'App\\Log\\Logger': '@app.file_logger',
    };
    const idToClass = extractSymfonyServiceIdClasses(services);
    expect(idToClass.get('app.file_logger')).toBe('App\\Log\\FileLogger');
    expect(resolveSymfonyImplementationName('app.file_logger', idToClass)).toBe(
      'App\\Log\\FileLogger',
    );
    const aliases = extractSymfonyServiceAliases(services, 'config/services.yaml');
    expect(aliases[0].implementationName).toBe('app.file_logger');
    expect(resolveSymfonyImplementationName(aliases[0].implementationName, idToClass)).toBe(
      'App\\Log\\FileLogger',
    );
  });
});

describe('di phase — Symfony constructor autowiring (#1857)', () => {
  it('emits INJECTS from OrderService to FileLogger when Logger has one implementer', async () => {
    const graph = createKnowledgeGraph();
    const orderId = addNode(graph, 'Class', 'OrderService');
    const loggerId = addNode(graph, 'Interface', 'Logger', {
      qualifiedName: 'App\\Log\\Logger',
    });
    const fileLoggerId = addNode(graph, 'Class', 'FileLogger', {
      qualifiedName: 'App\\Log\\FileLogger',
    });
    addImplements(graph, fileLoggerId, loggerId);
    stampSymfonyProvider(graph, fileLoggerId);

    const ctorId = addNode(graph, 'Method', 'OrderService.__construct', {
      name: '__construct',
      parameterTypes: ['Logger'],
      parameterCount: 1,
      filePath: 'src/OrderService.php',
      [SYMFONY_DI_CONSTRUCTOR_ENABLED_PROPERTY]: true,
    });
    addHasMethod(graph, orderId, ctorId);

    const output = await diPhase.execute(makeCtx(graph), new Map());
    expect(output.injectsEdges).toBeGreaterThanOrEqual(1);

    const injects = [...graph.iterRelationshipsByType('INJECTS')];
    expect(injects.some((e) => e.sourceId === orderId && e.targetId === fileLoggerId)).toBe(true);
  });

  it.each(['constructor', 'toString', '__proto__'])(
    'ignores inherited preferences for %s',
    async (typeName) => {
      const graph = createKnowledgeGraph();
      const consumer = addNode(graph, 'Class', 'Consumer');
      const target = addNode(graph, 'Interface', typeName);
      const left = addNode(graph, 'Class', 'Left');
      const right = addNode(graph, 'Class', 'Right');
      addImplements(graph, left, target);
      addImplements(graph, right, target);
      stampSymfonyProvider(graph, left, { Other: 'only for Other' });
      stampSymfonyProvider(graph, right);
      const ctor = addNode(graph, 'Method', 'Consumer.__construct', {
        name: '__construct',
        parameterTypes: [typeName],
        [SYMFONY_DI_CONSTRUCTOR_ENABLED_PROPERTY]: true,
      });
      addHasMethod(graph, consumer, ctor);
      const result = await diPhase.execute(makeCtx(graph), new Map());
      expect(result.ambiguousInjections).toBe(1);
      expect(result.injectsEdges).toBe(2);
    },
  );

  it('emits no INJECTS for plain PHP without Symfony metadata', async () => {
    const graph = createKnowledgeGraph();
    const orderId = addNode(graph, 'Class', 'OrderService');
    const loggerId = addNode(graph, 'Interface', 'Logger', {
      qualifiedName: 'App\\Log\\Logger',
    });
    const fileLoggerId = addNode(graph, 'Class', 'FileLogger', {
      qualifiedName: 'App\\Log\\FileLogger',
    });
    addImplements(graph, fileLoggerId, loggerId);

    const ctorId = addNode(graph, 'Method', 'OrderService.__construct', {
      name: '__construct',
      parameterTypes: ['Logger'],
      parameterCount: 1,
      filePath: 'src/OrderService.php',
    });
    addHasMethod(graph, orderId, ctorId);

    const output = await diPhase.execute(makeCtx(graph), new Map());
    expect(output.injectsEdges).toBe(0);
  });

  it.each(['App\\Log\\Logger', 'Logger'])('applies %s to an unqualified type', async (alias) => {
    const graph = createKnowledgeGraph();
    const orderId = addNode(graph, 'Class', 'OrderService');
    const loggerId = addNode(graph, 'Interface', 'Logger', {
      qualifiedName: 'App\\Log\\Logger',
    });
    const fileLoggerId = addNode(graph, 'Class', 'FileLogger', {
      qualifiedName: 'App\\Log\\FileLogger',
    });
    const syslogId = addNode(graph, 'Class', 'SyslogLogger', {
      qualifiedName: 'App\\Log\\SyslogLogger',
    });
    addImplements(graph, fileLoggerId, loggerId);
    addImplements(graph, syslogId, loggerId);
    stampSymfonyProvider(graph, syslogId);
    stampSymfonyProvider(graph, fileLoggerId, {
      [alias]: `Symfony services.yaml alias ${alias} → App\\Log\\FileLogger`,
    });

    const ctorId = addNode(graph, 'Method', 'OrderService.__construct', {
      name: '__construct',
      parameterTypes: ['Logger'],
      parameterCount: 1,
      filePath: 'src/OrderService.php',
      [SYMFONY_DI_CONSTRUCTOR_ENABLED_PROPERTY]: true,
    });
    addHasMethod(graph, orderId, ctorId);

    await diPhase.execute(makeCtx(graph), new Map());

    const injects = [...graph.iterRelationshipsByType('INJECTS')].filter(
      (e) => e.sourceId === orderId,
    );
    const preferred = injects.filter((e) => e.targetId === fileLoggerId);
    expect(preferred).toHaveLength(1);
    expect(preferred[0].confidence).toBeGreaterThanOrEqual(0.9);
    expect(preferred[0].reason).toMatch(/services\.yaml alias/i);
  });

  it('does not apply Other\\Logger preference to a resolved App\\Log\\Logger injection', async () => {
    const graph = createKnowledgeGraph();
    const orderId = addNode(graph, 'Class', 'OrderService');
    const appLoggerId = addNode(graph, 'Interface', 'Logger', {
      qualifiedName: 'App\\Log\\Logger',
    });
    const fileLoggerId = addNode(graph, 'Class', 'FileLogger', {
      qualifiedName: 'App\\Log\\FileLogger',
    });
    const otherImplId = addNode(graph, 'Class', 'OtherFileLogger', {
      qualifiedName: 'Other\\FileLogger',
    });
    addImplements(graph, fileLoggerId, appLoggerId);
    addImplements(graph, otherImplId, appLoggerId);
    stampSymfonyProvider(graph, fileLoggerId);
    stampSymfonyProvider(graph, otherImplId, {
      'Other\\Logger': 'Symfony services.yaml alias Other\\Logger → Other\\FileLogger',
    });

    const ctorId = addNode(graph, 'Method', 'OrderService.__construct', {
      name: '__construct',
      parameterTypes: ['Logger'],
      parameterCount: 1,
      filePath: 'src/OrderService.php',
      [SYMFONY_DI_CONSTRUCTOR_ENABLED_PROPERTY]: true,
    });
    addHasMethod(graph, orderId, ctorId);

    await diPhase.execute(makeCtx(graph), new Map());
    const injects = [...graph.iterRelationshipsByType('INJECTS')].filter(
      (e) => e.sourceId === orderId,
    );
    expect(injects.some((e) => e.targetId === otherImplId && e.confidence >= 0.9)).toBe(false);
  });

  it.each(['App\\Log\\Logger', 'Logger'])('ignores %s for Other\\Logger', async (alias) => {
    const graph = createKnowledgeGraph();
    const orderId = addNode(graph, 'Class', 'OrderService');
    const otherLoggerId = addNode(graph, 'Interface', 'OtherLogger', {
      name: 'Logger',
      qualifiedName: 'Other\\Logger',
      filePath: 'src/Other/Logger.php',
    });
    const appLoggerId = addNode(graph, 'Interface', 'AppLogger', {
      name: 'Logger',
      qualifiedName: 'App\\Log\\Logger',
      filePath: 'src/App/Log/Logger.php',
    });
    const fileLoggerId = addNode(graph, 'Class', 'FileLogger', {
      qualifiedName: 'App\\Log\\FileLogger',
    });
    const otherImplId = addNode(graph, 'Class', 'OtherFileLogger', {
      qualifiedName: 'Other\\FileLogger',
    });
    addImplements(graph, fileLoggerId, appLoggerId);
    addImplements(graph, fileLoggerId, otherLoggerId);
    addImplements(graph, otherImplId, otherLoggerId);
    stampSymfonyProvider(graph, otherImplId);
    stampSymfonyProvider(graph, fileLoggerId, {
      [alias]: `Symfony services.yaml alias ${alias} → App\\Log\\FileLogger`,
    });

    const ctorId = addNode(graph, 'Method', 'OrderService.__construct', {
      name: '__construct',
      parameterTypes: ['Other\\Logger'],
      parameterCount: 1,
      filePath: 'src/OrderService.php',
      [SYMFONY_DI_CONSTRUCTOR_ENABLED_PROPERTY]: true,
    });
    addHasMethod(graph, orderId, ctorId);

    await diPhase.execute(makeCtx(graph), new Map());
    const injects = [...graph.iterRelationshipsByType('INJECTS')].filter(
      (e) => e.sourceId === orderId,
    );
    expect(injects.some((e) => e.targetId === fileLoggerId && e.confidence >= 0.9)).toBe(false);
    expect(injects.filter((e) => e.confidence >= 0.9)).toHaveLength(0);
  });

  it('resolves FQCN constructor type hints via qualifiedName index', async () => {
    const graph = createKnowledgeGraph();
    const orderId = addNode(graph, 'Class', 'OrderService');
    const loggerId = addNode(graph, 'Interface', 'Logger', {
      qualifiedName: 'App\\Log\\Logger',
    });
    const fileLoggerId = addNode(graph, 'Class', 'FileLogger', {
      qualifiedName: 'App\\Log\\FileLogger',
    });
    addImplements(graph, fileLoggerId, loggerId);
    stampSymfonyProvider(graph, fileLoggerId);

    const ctorId = addNode(graph, 'Method', 'OrderService.__construct', {
      name: '__construct',
      parameterTypes: ['\\App\\Log\\Logger'],
      parameterCount: 1,
      filePath: 'src/OrderService.php',
      [SYMFONY_DI_CONSTRUCTOR_ENABLED_PROPERTY]: true,
    });
    addHasMethod(graph, orderId, ctorId);

    await diPhase.execute(makeCtx(graph), new Map());
    const injects = [...graph.iterRelationshipsByType('INJECTS')];
    expect(injects.some((e) => e.sourceId === orderId && e.targetId === fileLoggerId)).toBe(true);
  });

  it('resolves PHP type hints case-insensitively', async () => {
    const graph = createKnowledgeGraph();
    const orderId = addNode(graph, 'Class', 'OrderService');
    const loggerId = addNode(graph, 'Interface', 'Logger', {
      qualifiedName: 'App\\Log\\Logger',
    });
    const fileLoggerId = addNode(graph, 'Class', 'FileLogger', {
      qualifiedName: 'App\\Log\\FileLogger',
    });
    addImplements(graph, fileLoggerId, loggerId);
    stampSymfonyProvider(graph, fileLoggerId);

    const ctorId = addNode(graph, 'Method', 'OrderService.__construct', {
      name: '__construct',
      parameterTypes: ['\\app\\log\\logger'],
      parameterCount: 1,
      filePath: 'src/OrderService.php',
      [SYMFONY_DI_CONSTRUCTOR_ENABLED_PROPERTY]: true,
    });
    addHasMethod(graph, orderId, ctorId);

    await diPhase.execute(makeCtx(graph), new Map());
    const injects = [...graph.iterRelationshipsByType('INJECTS')];
    expect(injects.some((e) => e.sourceId === orderId && e.targetId === fileLoggerId)).toBe(true);
  });

  it('enables PHP DI for an uppercase constructor without services.yaml', async () => {
    const repoPath = await fs.mkdtemp(path.join(os.tmpdir(), 'symfony-composer-'));
    await fs.writeFile(
      path.join(repoPath, 'composer.json'),
      JSON.stringify({
        require: { 'symfony/framework-bundle': '^7.0' },
      }),
      'utf8',
    );

    const graph = createKnowledgeGraph();
    const orderId = addNode(graph, 'Class', 'OrderService');
    const ctorId = addNode(graph, 'Method', 'OrderService.__CONSTRUCT', {
      name: '__CONSTRUCT',
      parameterTypes: ['Logger'],
      parameterCount: 1,
      filePath: 'src/OrderService.php',
    });
    addHasMethod(graph, orderId, ctorId);

    const deps = new Map<string, PhaseResult<unknown>>([
      [
        'parse',
        {
          phaseName: 'parse',
          output: { allPaths: ['composer.json', 'src/OrderService.php'] },
          durationMs: 0,
        },
      ],
    ]);

    const output = await symfonyConfigPhase.execute(makeCtx(graph, repoPath), deps);
    expect(output.aliasesFound).toBe(0);
    expect(graph.getNode(ctorId)!.properties[SYMFONY_DI_CONSTRUCTOR_ENABLED_PROPERTY]).toBe(true);
    expect(graph.getNode(orderId)!.properties[SYMFONY_DI_PROVIDER_PROPERTY]).toBeTruthy();

    await fs.rm(repoPath, { recursive: true, force: true });
  });

  it.for(['runtime only', 'oversized', 'external link'])(
    'ignores a Composer manifest with %s',
    async (kind, { skip, onTestFinished }) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'symfony-manifest-'));
      onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
      const repoPath = path.join(root, 'project');
      await fs.mkdir(repoPath);
      const file = path.join(repoPath, 'composer.json');
      const dependency = kind === 'runtime only' ? 'symfony/runtime' : 'symfony/framework-bundle';
      const manifest = JSON.stringify({ require: { [dependency]: '^7.0' } });
      if (kind === 'external link') {
        const external = path.join(root, 'outside.json');
        await fs.writeFile(external, manifest);
        try {
          await fs.symlink(external, file);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EPERM')
            skip('Symlink creation is restricted');
          throw error;
        }
      } else {
        await fs.writeFile(
          file,
          kind === 'oversized' ? manifest.padEnd(2 * 1024 * 1024 + 1) : manifest,
        );
      }

      const graph = createKnowledgeGraph();
      const orderId = addNode(graph, 'Class', 'OrderService');
      const ctorId = addNode(graph, 'Method', 'OrderService.__construct', {
        name: '__construct',
        parameterTypes: ['Logger'],
        parameterCount: 1,
        filePath: 'src/OrderService.php',
      });
      addHasMethod(graph, orderId, ctorId);

      const deps = new Map<string, PhaseResult<unknown>>([
        [
          'parse',
          {
            phaseName: 'parse',
            output: { allPaths: ['composer.json', 'src/OrderService.php'] },
            durationMs: 0,
          },
        ],
      ]);

      const output = await symfonyConfigPhase.execute(makeCtx(graph, repoPath), deps);
      expect(output.aliasesFound).toBe(0);
      expect(
        graph.getNode(ctorId)!.properties[SYMFONY_DI_CONSTRUCTOR_ENABLED_PROPERTY],
      ).toBeUndefined();
      expect(graph.getNode(orderId)!.properties[SYMFONY_DI_PROVIDER_PROPERTY]).toBeUndefined();
    },
  );

  it('skips unqualified aliases that match multiple same-named classes', async () => {
    const repoPath = await fs.mkdtemp(path.join(os.tmpdir(), 'symfony-di-'));
    await fs.mkdir(path.join(repoPath, 'config'), { recursive: true });
    await fs.writeFile(
      path.join(repoPath, 'config', 'services.yaml'),
      `
services:
  App\\Log\\Logger: '@FileLogger'
`,
      'utf8',
    );

    const graph = createKnowledgeGraph();
    const aId = addNode(graph, 'Class', 'FileLogger', {
      qualifiedName: 'App\\Log\\FileLogger',
    });
    const bId = addNode(graph, 'Class', 'FileLoggerB', {
      name: 'FileLogger',
      qualifiedName: 'Other\\FileLogger',
      filePath: 'src/Other/FileLogger.php',
    });

    const deps = new Map<string, PhaseResult<unknown>>([
      [
        'parse',
        {
          phaseName: 'parse',
          output: { allPaths: ['config/services.yaml'] },
          durationMs: 0,
        },
      ],
    ]);

    const output = await symfonyConfigPhase.execute(makeCtx(graph, repoPath), deps);
    expect(output.aliasesFound).toBe(1);
    expect(output.aliasesApplied).toBe(0);
    expect(graph.getNode(aId)!.properties[SYMFONY_DI_PROVIDER_PROPERTY]).toEqual(
      expect.not.objectContaining({ preferenceByType: expect.anything() }),
    );
    expect(graph.getNode(bId)!.properties[SYMFONY_DI_PROVIDER_PROPERTY]).toEqual(
      expect.not.objectContaining({ preferenceByType: expect.anything() }),
    );

    await fs.rm(repoPath, { recursive: true, force: true });
  });

  it('does not apply a Logger alias preference to an unrelated Clock injection', async () => {
    const graph = createKnowledgeGraph();
    const orderId = addNode(graph, 'Class', 'OrderService');
    const loggerId = addNode(graph, 'Interface', 'Logger', {
      qualifiedName: 'App\\Log\\Logger',
    });
    const clockId = addNode(graph, 'Interface', 'Clock', {
      qualifiedName: 'App\\Time\\Clock',
    });
    const fileLoggerId = addNode(graph, 'Class', 'FileLogger', {
      qualifiedName: 'App\\Log\\FileLogger',
    });
    const systemClockId = addNode(graph, 'Class', 'SystemClock', {
      qualifiedName: 'App\\Time\\SystemClock',
    });
    const otherClockId = addNode(graph, 'Class', 'FrozenClock', {
      qualifiedName: 'App\\Time\\FrozenClock',
    });
    addImplements(graph, fileLoggerId, loggerId);
    addImplements(graph, fileLoggerId, clockId);
    addImplements(graph, systemClockId, clockId);
    addImplements(graph, otherClockId, clockId);
    stampSymfonyProvider(graph, systemClockId);
    stampSymfonyProvider(graph, otherClockId);
    stampSymfonyProvider(graph, fileLoggerId, {
      'App\\Log\\Logger': 'Symfony services.yaml alias App\\Log\\Logger → App\\Log\\FileLogger',
    });

    const ctorId = addNode(graph, 'Method', 'OrderService.__construct', {
      name: '__construct',
      parameterTypes: ['Clock'],
      parameterCount: 1,
      filePath: 'src/OrderService.php',
      [SYMFONY_DI_CONSTRUCTOR_ENABLED_PROPERTY]: true,
    });
    addHasMethod(graph, orderId, ctorId);

    await diPhase.execute(makeCtx(graph), new Map());
    const injects = [...graph.iterRelationshipsByType('INJECTS')].filter(
      (e) => e.sourceId === orderId,
    );
    const preferred = injects.filter((e) => e.targetId === fileLoggerId && e.confidence >= 0.9);
    expect(preferred).toHaveLength(0);
  });

  it('resolves YAML backslash aliases against dotted PHP graph FQNs + nullable unions', async () => {
    const repoPath = await fs.mkdtemp(path.join(os.tmpdir(), 'symfony-dot-fqn-'));
    await fs.mkdir(path.join(repoPath, 'config'), { recursive: true });
    await fs.writeFile(
      path.join(repoPath, 'config', 'services.yaml'),
      `
services:
  App\\Log\\Logger: '@App\\Log\\FileLogger'
`,
      'utf8',
    );

    const graph = createKnowledgeGraph();
    const orderId = addNode(graph, 'Class', 'OrderService', {
      qualifiedName: 'App.Service.OrderService',
    });
    const loggerId = addNode(graph, 'Interface', 'Logger', {
      qualifiedName: 'App.Log.Logger',
    });
    const fileLoggerId = addNode(graph, 'Class', 'FileLogger', {
      qualifiedName: 'App.Log.FileLogger',
    });
    const syslogId = addNode(graph, 'Class', 'SyslogLogger', {
      qualifiedName: 'App.Log.SyslogLogger',
    });
    addImplements(graph, fileLoggerId, loggerId);
    addImplements(graph, syslogId, loggerId);

    const ctorId = addNode(graph, 'Method', 'OrderService.__construct', {
      name: '__construct',
      parameterTypes: ['\\App\\Log\\Logger|null'],
      parameterCount: 1,
      filePath: 'src/OrderService.php',
    });
    addHasMethod(graph, orderId, ctorId);

    const deps = new Map<string, PhaseResult<unknown>>([
      [
        'parse',
        {
          phaseName: 'parse',
          output: { allPaths: ['config/services.yaml'] },
          durationMs: 0,
        },
      ],
    ]);

    expect((await symfonyConfigPhase.execute(makeCtx(graph, repoPath), deps)).aliasesApplied).toBe(
      1,
    );
    await diPhase.execute(makeCtx(graph, repoPath), new Map());
    const injects = [...graph.iterRelationshipsByType('INJECTS')].filter(
      (e) => e.sourceId === orderId,
    );
    expect(injects.some((e) => e.targetId === fileLoggerId && e.confidence >= 0.9)).toBe(true);
    expect(injects.some((e) => e.targetId === syslogId && e.confidence >= 0.9)).toBe(false);

    await fs.rm(repoPath, { recursive: true, force: true });
  });

  it.each([
    ['no entry file', undefined, []],
    ['no import', 'services: {}', []],
    ['a nested relative import', 'imports: [{ resource: services/list.yaml }]', ['FileLogger']],
    [
      'a directory glob with an exclusion',
      'imports: [{ resource: services/nested/*.yaml, exclude: services/nested/unused.yaml }]',
      ['FileLogger'],
    ],
    [
      'an override in the importing file',
      "imports: [{ resource: services/list.yaml }]\nservices:\n  App\\Log\\Logger: '@App\\Log\\SyslogLogger'",
      ['SyslogLogger'],
    ],
  ] as const)('loads only active aliases for %s', async (_, entry, expected) => {
    const repoPath = await fs.mkdtemp(path.join(os.tmpdir(), 'symfony-imports-'));
    try {
      const files: Record<string, string> = {
        'config/services/list.yaml': 'imports: [{ resource: nested/log.yaml }]',
        'config/services/nested/log.yaml': "services:\n  App\\Log\\Logger: '@App\\Log\\FileLogger'",
        'config/services/nested/unused.yaml':
          "services:\n  App\\Log\\Logger: '@App\\Log\\SyslogLogger'",
      };
      if (entry !== undefined) files['config/services.yaml'] = entry;
      await fs.mkdir(path.join(repoPath, 'config/services/nested'), { recursive: true });
      for (const [file, content] of Object.entries(files)) {
        await fs.writeFile(path.join(repoPath, file), content);
      }
      const graph = createKnowledgeGraph();
      const names = ['FileLogger', 'SyslogLogger'];
      const ids = names.map((name) =>
        addNode(graph, 'Class', name, { qualifiedName: 'App.Log.' + name }),
      );
      const parse = { phaseName: 'parse', output: { allPaths: Object.keys(files) }, durationMs: 0 };
      const counts = await symfonyConfigPhase.execute(
        makeCtx(graph, repoPath),
        new Map([['parse', parse]]),
      );
      expect(counts.aliasesApplied).toBe(expected.length);
      const selected = names.filter((_, i) => {
        const provider = graph.getNode(ids[i])?.properties[SYMFONY_DI_PROVIDER_PROPERTY] as
          | { preferenceByType?: Record<string, string> }
          | undefined;
        if (entry === undefined) expect(provider).toBeUndefined();
        return provider?.preferenceByType?.['App.Log.Logger'];
      });
      expect(selected).toEqual(expected);
    } finally {
      await fs.rm(repoPath, { recursive: true, force: true });
    }
  });

  it.each([
    ['an empty service list', 'services: {}', false, false],
    ['a different service', 'services:\n  app.other: { class: App\\Other }', false, false],
    ['a manual service', 'services:\n  App\\Worker: ~', true, false],
    [
      'an explicit override',
      'services:\n  _defaults: { autowire: false }\n  App\\Worker: { autowire: true }',
      true,
      true,
    ],
    [
      'a directory exclusion',
      "services:\n  _defaults: { autowire: true }\n  App\\:\n    resource: '../src/'\n    exclude: '../src/{Worker.php,Entity}'",
      false,
      false,
    ],
  ] as const)(
    'respects %s when marking a PHP constructor',
    async (_, yaml, registered, autowired) => {
      const repoPath = await fs.mkdtemp(path.join(os.tmpdir(), 'symfony-registration-'));
      try {
        await fs.mkdir(path.join(repoPath, 'config'));
        await fs.writeFile(path.join(repoPath, 'config/services.yaml'), yaml);
        const graph = createKnowledgeGraph();
        const worker = addNode(graph, 'Class', 'Worker', { qualifiedName: 'App.Worker' });
        const ctor = addNode(graph, 'Method', 'Worker.__construct', {
          name: '__construct',
          filePath: 'src/Worker.php',
          parameterTypes: ['Logger'],
        });
        addHasMethod(graph, worker, ctor);
        const parse = {
          phaseName: 'parse',
          output: { allPaths: ['config/services.yaml'] },
          durationMs: 0,
        };
        await symfonyConfigPhase.execute(makeCtx(graph, repoPath), new Map([['parse', parse]]));
        expect(!!graph.getNode(worker)?.properties[SYMFONY_DI_PROVIDER_PROPERTY]).toBe(registered);
        expect(!!graph.getNode(ctor)?.properties[SYMFONY_DI_CONSTRUCTOR_ENABLED_PROPERTY]).toBe(
          autowired,
        );
      } finally {
        await fs.rm(repoPath, { recursive: true, force: true });
      }
    },
  );

  it('ignores services_dev.yaml unless symfonyEnv=dev', async () => {
    const repoPath = await fs.mkdtemp(path.join(os.tmpdir(), 'symfony-env-'));
    await fs.mkdir(path.join(repoPath, 'config'), { recursive: true });
    await fs.writeFile(path.join(repoPath, 'config', 'services.yaml'), 'services: {}\n', 'utf8');
    await fs.writeFile(
      path.join(repoPath, 'config', 'services_dev.yaml'),
      `
services:
  App\\Log\\Logger: '@App\\Log\\FileLogger'
`,
      'utf8',
    );

    const graph = createKnowledgeGraph();
    addNode(graph, 'Class', 'FileLogger', { qualifiedName: 'App.Log.FileLogger' });
    const deps = new Map<string, PhaseResult<unknown>>([
      [
        'parse',
        {
          phaseName: 'parse',
          output: { allPaths: ['config/services.yaml', 'config/services_dev.yaml'] },
          durationMs: 0,
        },
      ],
    ]);

    expect((await symfonyConfigPhase.execute(makeCtx(graph, repoPath), deps)).aliasesFound).toBe(0);
    expect(
      (
        await symfonyConfigPhase.execute(
          { ...makeCtx(graph, repoPath), options: { symfonyEnv: 'dev' } },
          deps,
        )
      ).aliasesFound,
    ).toBe(1);

    await fs.rm(repoPath, { recursive: true, force: true });
  });

  it('lets services_dev.yaml override base aliases for the same interface', async () => {
    const repoPath = await fs.mkdtemp(path.join(os.tmpdir(), 'symfony-env-override-'));
    await fs.mkdir(path.join(repoPath, 'config'), { recursive: true });
    await fs.writeFile(
      path.join(repoPath, 'config', 'services.yaml'),
      `
services:
  App\\Log\\Logger: '@App\\Log\\FileLogger'
`,
      'utf8',
    );
    await fs.writeFile(
      path.join(repoPath, 'config', 'services_dev.yaml'),
      `
services:
  App\\Log\\Logger: '@App\\Log\\SyslogLogger'
`,
      'utf8',
    );

    const graph = createKnowledgeGraph();
    const orderId = addNode(graph, 'Class', 'OrderService', {
      qualifiedName: 'App.Service.OrderService',
    });
    const loggerId = addNode(graph, 'Interface', 'Logger', {
      qualifiedName: 'App.Log.Logger',
    });
    const fileLoggerId = addNode(graph, 'Class', 'FileLogger', {
      qualifiedName: 'App.Log.FileLogger',
    });
    const syslogId = addNode(graph, 'Class', 'SyslogLogger', {
      qualifiedName: 'App.Log.SyslogLogger',
    });
    addImplements(graph, fileLoggerId, loggerId);
    addImplements(graph, syslogId, loggerId);
    const ctorId = addNode(graph, 'Method', 'OrderService.__construct', {
      name: '__construct',
      parameterTypes: ['Logger'],
      parameterCount: 1,
      filePath: 'src/OrderService.php',
    });
    addHasMethod(graph, orderId, ctorId);

    const deps = new Map<string, PhaseResult<unknown>>([
      [
        'parse',
        {
          phaseName: 'parse',
          output: { allPaths: ['config/services.yaml', 'config/services_dev.yaml'] },
          durationMs: 0,
        },
      ],
    ]);

    const stamped = await symfonyConfigPhase.execute(
      { ...makeCtx(graph, repoPath), options: { symfonyEnv: 'dev' } },
      deps,
    );
    expect(stamped.aliasesFound).toBe(1);
    expect(stamped.aliasesApplied).toBe(1);

    const filePrefs = (
      graph.getNode(fileLoggerId)!.properties[SYMFONY_DI_PROVIDER_PROPERTY] as {
        preferenceByType?: Record<string, string>;
      }
    ).preferenceByType;
    const syslogPrefs = (
      graph.getNode(syslogId)!.properties[SYMFONY_DI_PROVIDER_PROPERTY] as {
        preferenceByType?: Record<string, string>;
      }
    ).preferenceByType;
    expect(filePrefs).toBeUndefined();
    expect(syslogPrefs?.['App.Log.Logger']).toMatch(/SyslogLogger/);

    await diPhase.execute(
      { ...makeCtx(graph, repoPath), options: { symfonyEnv: 'dev' } },
      new Map(),
    );
    const injects = [...graph.iterRelationshipsByType('INJECTS')].filter(
      (e) => e.sourceId === orderId,
    );
    expect(injects.some((e) => e.targetId === syslogId && e.confidence >= 0.9)).toBe(true);
    expect(injects.some((e) => e.targetId === fileLoggerId && e.confidence >= 0.9)).toBe(false);

    await fs.rm(repoPath, { recursive: true, force: true });
  });
});
