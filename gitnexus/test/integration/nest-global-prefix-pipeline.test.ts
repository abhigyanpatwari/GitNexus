/**
 * End-to-end coverage of the NestJS global prefix.
 *
 * `test/unit/nest-global-prefix.test.ts` pins which prefix the join proves for
 * a route. This file covers what the graph does with it: the `Route` node is
 * keyed by the URL the application serves, its handler edge survives the move,
 * and the consumers of the route stay linked whichever way they spell it. A
 * client that holds the prefix in its base URL (`${API_URL}/cats`, with an
 * `API_URL` that ends in `/api`) is left with `/cats` once the unknown base is
 * stripped, which is the URL the route had before the mount.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { GraphRelationship } from 'gitnexus-shared';
import { runPipelineFromRepo } from '../../src/core/ingestion/pipeline.js';
import type { PipelineResult } from '../../src/types/pipeline.js';

const CONTROLLERS = `import { Controller, Get, Post } from '@nestjs/common';

@Controller('cats')
export class CatsController {
  @Get()
  list() {
    return { items: [] };
  }

  @Post()
  create() {
    return { id: 1 };
  }
}

@Controller('health')
export class HealthController {
  @Get()
  check() {
    return { ok: true };
  }
}

@Controller('legacy')
export class LegacyController {
  @Get('cats')
  cats() {
    return { items: [] };
  }
}
`;

const API_MAIN = `import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { CatsController, HealthController } from './controllers';

@Module({ controllers: [CatsController, HealthController] })
export class ApiModule {}

async function bootstrap() {
  const app = await NestFactory.create(ApiModule);
  app.setGlobalPrefix('api', { exclude: ['health'] });
  await app.listen(3000);
}
bootstrap();
`;

const LEGACY_MAIN = `import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { LegacyController } from './controllers';

@Module({ controllers: [LegacyController] })
export class LegacyModule {}

async function bootstrap() {
  const app = await NestFactory.create(LegacyModule);
  await app.listen(3001);
}
bootstrap();
`;

const consumer = (name: string, url: string) => `const API_URL = process.env.API_URL;

export async function ${name}() {
  const res = await fetch(${url});
  return res.json();
}
`;

const SOURCES: Record<string, string> = {
  'api/src/controllers.ts': CONTROLLERS,
  'api/src/main.ts': API_MAIN,
  'api/src/legacy.ts': LEGACY_MAIN,
  'web/src/full-path.ts': consumer('listCats', `'/api/cats'`),
  'web/src/base-url.ts': consumer('listCatsThroughBase', '`${API_URL}/cats`'),
  'web/src/health.ts': consumer('checkHealth', '`${API_URL}/health`'),
  'web/src/legacy.ts': consumer('listLegacyCats', '`${API_URL}/legacy/cats`'),
};

describe('NestJS global prefix in the graph', () => {
  let repo: string;
  let result: PipelineResult;
  const relationships: GraphRelationship[] = [];

  beforeAll(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-nest-global-prefix-'));
    for (const [file, source] of Object.entries(SOURCES)) {
      await fs.mkdir(path.dirname(path.join(repo, file)), { recursive: true });
      await fs.writeFile(path.join(repo, file), source);
    }
    result = await runPipelineFromRepo(repo, () => {}, {});
    result.graph.forEachRelationship((rel) => void relationships.push(rel));
  }, 120_000);

  afterAll(async () => {
    await fs.rm(repo, { recursive: true, force: true });
  });

  /** `METHOD url` of every Route node. */
  const routes = () => {
    const out: string[] = [];
    result.graph.forEachNode((node) => {
      if (node.label === 'Route') out.push(node.id.replace(/^Route:/, ''));
    });
    return out.sort();
  };

  /** Names of the nodes with an edge of `type` to the route `identity`. */
  const sourcesOf = (type: string, identity: string) =>
    relationships
      .filter((rel) => rel.type === type && rel.targetId === `Route:${identity}`)
      .map((rel) => String(result.graph.getNode(rel.sourceId)?.properties.name))
      .sort();

  it('keys each route by the URL its application serves', () => {
    expect(routes()).toEqual([
      'GET /api/cats',
      // Excluded from the prefix.
      'GET /health',
      // Served by the application that sets none.
      'GET /legacy/cats',
      'POST /api/cats',
    ]);
  });

  it('keeps the handler of a route it moved', () => {
    expect(sourcesOf('HANDLES_ROUTE', 'GET /api/cats')).toEqual(['controllers.ts', 'list']);
    expect(sourcesOf('HANDLES_ROUTE', 'POST /api/cats')).toEqual(['controllers.ts', 'create']);
  });

  it('links a consumer that spells the served URL and one that holds the prefix in its base', () => {
    for (const identity of ['GET /api/cats', 'POST /api/cats']) {
      expect(sourcesOf('FETCHES', identity)).toEqual(['base-url.ts', 'full-path.ts']);
    }
  });

  it('links the consumers of the routes it left in place as before', () => {
    expect(sourcesOf('FETCHES', 'GET /health')).toEqual(['health.ts']);
    expect(sourcesOf('FETCHES', 'GET /legacy/cats')).toEqual(['legacy.ts']);
  });
});

describe('NestJS global prefix beside a route served at the unmounted URL', () => {
  let repo: string;
  let result: PipelineResult;
  const relationships: GraphRelationship[] = [];

  beforeAll(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-nest-global-prefix-served-'));
    const sources: Record<string, string> = {
      ...SOURCES,
      // A second controller the unprefixed application serves at `/cats` itself.
      'api/src/plain-cats.controller.ts': `import { Controller, Get } from '@nestjs/common';

@Controller('cats')
export class PlainCatsController {
  @Get()
  plain() {
    return { items: [] };
  }
}
`,
      'api/src/legacy.ts': LEGACY_MAIN.replace(
        `import { LegacyController } from './controllers';`,
        `import { LegacyController } from './controllers';\nimport { PlainCatsController } from './plain-cats.controller';`,
      ).replace('[LegacyController]', '[LegacyController, PlainCatsController]'),
    };
    for (const [file, source] of Object.entries(sources)) {
      await fs.mkdir(path.dirname(path.join(repo, file)), { recursive: true });
      await fs.writeFile(path.join(repo, file), source);
    }
    result = await runPipelineFromRepo(repo, () => {}, {});
    result.graph.forEachRelationship((rel) => void relationships.push(rel));
  }, 120_000);

  afterAll(async () => {
    await fs.rm(repo, { recursive: true, force: true });
  });

  const consumersOf = (identity: string) =>
    relationships
      .filter((rel) => rel.type === 'FETCHES' && rel.targetId === `Route:${identity}`)
      .map((rel) => String(result.graph.getNode(rel.sourceId)?.properties.name))
      .sort();

  it('gives the URL to the route that is served there', () => {
    // `${API_URL}/cats` reaches `/cats`, which an application now serves: the
    // route under `/api` no longer answers for it.
    expect(consumersOf('GET /cats')).toEqual(['base-url.ts']);
    expect(consumersOf('GET /api/cats')).toEqual(['full-path.ts']);
  });
});
