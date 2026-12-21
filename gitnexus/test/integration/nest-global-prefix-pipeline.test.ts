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

const collisionController = (name: string, route: string, label: string) => `
import { Controller, Get, Post } from '@nestjs/common';
@Controller('${route}')
export class ${name} {
  @Get()
  list() { return '${label}-get'; }
  @Post()
  create() { return '${label}-post'; }
}`;

const COLLIDING_APPS: Record<string, string> = {
  'mounted.controller.ts': collisionController('Mounted', 'cats', 'mounted'),
  'ordinary.controller.ts': collisionController('Ordinary', 'api/cats', 'ordinary'),
  'apps.ts': `import { Module } from '@nestjs/common';
import {NestFactory} from '@nestjs/core';
import {Mounted} from './mounted.controller';
import {Ordinary} from './ordinary.controller';
@Module({controllers:[Mounted]}) class MountedRoot {}
@Module({controllers:[Ordinary]}) class OrdinaryRoot {}
export async function first(observe:(server:any)=>Promise<void>){const app=await NestFactory.create(MountedRoot,{logger:false});app.setGlobalPrefix('api');await app.listen(0,'127.0.0.1');try{await observe(app.getHttpServer());}finally{await app.close();}}
export async function second(observe:(server:any)=>Promise<void>){const app=await NestFactory.create(OrdinaryRoot,{logger:false});await app.listen(0,'127.0.0.1');try{await observe(app.getHttpServer());}finally{await app.close();}}`,
  'client.ts': "export function request(options:RequestInit){return fetch('/api/cats',options);}",
  'alias.ts':
    'export function request(base:string,options:RequestInit){return fetch(`${base}/cats`,options);}',
  'wrapper-dynamic.ts': `function forward(url: string, options: RequestInit) { return fetch(url, options); }
    export function load(base: string, options: RequestInit) { return forward(\`\${base}/cats\`, options); }`,
  'post-alias.ts': `const send = fetch; const α = '/api';
    export function load() { return send(\`\${α}/cats\`, { method: 'POST' }); }`,
  'alias-get.ts': 'export function request(base:string){return fetch(`${base}/cats`);}',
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
    await fs.writeFile(
      path.join(repo, 'web/src/unmounted-literal.ts'),
      consumer('literal', `'/cats'`),
    );
    await fs.writeFile(
      path.join(repo, 'web/src/quoted-base.ts'),
      consumer('quoted', "'${API_URL}/cats'"),
    );
    await fs.writeFile(path.join(repo, 'web/src/empty-base.ts'), consumer('empty', "`${''}/cats`"));
    await fs.writeFile(
      path.join(repo, 'web/src/base-wrapper.ts'),
      `
      function send(path: string) { return fetch(path); }
      export function listCats(base: string) { return send(\`\${base}/cats\`); }
    `,
    );
    await fs.writeFile(
      path.join(repo, 'web/src/post-cats.ts'),
      `export function create() { return fetch('/api/cats', { method: 'POST' }); }`,
    );
    await fs.writeFile(
      path.join(repo, 'web/src/constant-empty.ts'),
      "export function missing() { const base = ''; return fetch(`${base}/cats`); }",
    );
    await fs.writeFile(
      path.join(repo, 'web/src/constant-api.ts'),
      "export function list() { const base = '/api'; return fetch(`${base}/cats`); }",
    );
    await fs.writeFile(
      path.join(repo, 'web/src/opaque-method.ts'),
      "export function send(options: RequestInit) { return fetch('/api/cats', options); }",
    );
    await fs.writeFile(
      path.join(repo, 'web/src/foreign-base.ts'),
      "export function list() { const base = 'https://other.invalid/api'; return fetch(`${base}/cats`); }",
    );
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
    expect(sourcesOf('FETCHES', 'GET /api/cats')).toEqual([
      'base-url.ts',
      'base-wrapper.ts',
      'constant-api.ts',
      'full-path.ts',
    ]);
    expect(sourcesOf('FETCHES', 'POST /api/cats')).toEqual(['post-cats.ts']);
  });

  it('leaves a literal request to the unmounted URL unmatched', () => {
    const fetched = relationships.filter(
      (edge) =>
        edge.type === 'FETCHES' &&
        [
          'File:web/src/unmounted-literal.ts',
          'File:web/src/quoted-base.ts',
          'File:web/src/empty-base.ts',
          'File:web/src/constant-empty.ts',
        ].includes(edge.sourceId),
    );
    expect(fetched).toEqual([]);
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

it('keeps ordinary and mounted owners that serve one method/path on different applications', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-nest-shared-route-'));
  try {
    await Promise.all(
      Object.entries(COLLIDING_APPS).map(([name, text]) =>
        fs.writeFile(path.join(repo, name), text),
      ),
    );
    const { graph } = await runPipelineFromRepo(repo, () => {}, {});
    const owners = (kind: string, verb: string) => {
      const out: string[] = [];
      graph.forEachRelationship((edge) => {
        if (edge.type === kind && edge.targetId === `Route:${verb} /api/cats`)
          out.push(edge.sourceId);
      });
      return out.sort();
    };
    for (const [verb, handler] of [
      ['GET', 'list'],
      ['POST', 'create'],
    ]) {
      expect(owners('HANDLES_ROUTE', verb)).toEqual([
        'File:mounted.controller.ts',
        'File:ordinary.controller.ts',
        `Method:mounted.controller.ts:Mounted.${handler}#0`,
        `Method:ordinary.controller.ts:Ordinary.${handler}#0`,
      ]);
    }
    expect(owners('FETCHES', 'GET')).toEqual(['File:alias-get.ts', 'File:client.ts']);
    expect(owners('FETCHES', 'POST')).toEqual(['File:client.ts', 'File:post-alias.ts']);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
}, 120_000);

describe('NestJS URI versioning in the graph', () => {
  let repo: string;
  let result: PipelineResult;
  const relationships: GraphRelationship[] = [];

  beforeAll(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-nest-uri-versioning-'));
    const files: Record<string, string> = {
      'api/src/cats.controller.ts': `import { Controller, Get, Version } from '@nestjs/common';

@Controller({ path: ['cats', 'kittens'], version: '1' })
export class CatsController {
  @Get()
  list() {
    return { items: [] };
  }

  @Version('2')
  @Get()
  listV2() {
    return { items: [], next: null };
  }
}
`,
      'api/src/main.ts': `import { Module, VersioningType } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { CatsController } from './cats.controller';

@Module({ controllers: [CatsController] })
export class AppModule {}

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.setGlobalPrefix('api');
  app.enableVersioning({ type: VersioningType.URI });
  await app.listen(3000);
}
bootstrap();
`,
      'web/src/full-v1.ts': consumer('listV1', `'/api/v1/cats'`),
      'web/src/full-v2.ts': consumer('listV2', `'/api/v2/cats'`),
      'web/src/alias.ts': consumer('listKittens', `'/api/v2/kittens'`),
      'web/src/base.ts': consumer('listThroughBase', '`${API_URL}/cats`'),
      'web/src/unversioned.ts': consumer('unversioned', `'/api/cats'`),
    };
    for (const [file, source] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(repo, file)), { recursive: true });
      await fs.writeFile(path.join(repo, file), source);
    }
    result = await runPipelineFromRepo(repo, () => {}, {});
    result.graph.forEachRelationship((rel) => void relationships.push(rel));
  }, 120_000);

  afterAll(async () => {
    await fs.rm(repo, { recursive: true, force: true });
  });

  const routes = () => {
    const out: string[] = [];
    result.graph.forEachNode((node) => {
      if (node.label === 'Route') out.push(node.id.replace(/^Route:/, ''));
    });
    return out.sort();
  };

  const sourcesOf = (type: string, identity: string) =>
    relationships
      .filter((rel) => rel.type === type && rel.targetId === `Route:${identity}`)
      .map((rel) => String(result.graph.getNode(rel.sourceId)?.properties.name))
      .sort();

  it('keys each version of a path by its own URL, with its own handler', () => {
    expect(routes()).toEqual([
      'GET /api/v1/cats',
      'GET /api/v1/kittens',
      'GET /api/v2/cats',
      'GET /api/v2/kittens',
    ]);
    expect(sourcesOf('HANDLES_ROUTE', 'GET /api/v1/cats')).toEqual(['cats.controller.ts', 'list']);
    expect(sourcesOf('HANDLES_ROUTE', 'GET /api/v2/cats')).toEqual([
      'cats.controller.ts',
      'listV2',
    ]);
    expect(sourcesOf('HANDLES_ROUTE', 'GET /api/v1/kittens')).toEqual([
      'cats.controller.ts',
      'list',
    ]);
    expect(sourcesOf('HANDLES_ROUTE', 'GET /api/v2/kittens')).toEqual([
      'cats.controller.ts',
      'listV2',
    ]);
  });

  it('links a consumer of each version, and one whose base holds the mount to both', () => {
    // `API_URL` can end in `/api/v1` as well as in `/api/v2`.
    expect(sourcesOf('FETCHES', 'GET /api/v1/cats')).toEqual(['base.ts', 'full-v1.ts']);
    expect(sourcesOf('FETCHES', 'GET /api/v2/cats')).toEqual(['base.ts', 'full-v2.ts']);
    expect(sourcesOf('FETCHES', 'GET /api/v2/kittens')).toEqual(['alias.ts']);
  });

  it('leaves a request without the version unmatched', () => {
    const fetched = relationships.filter(
      (edge) => edge.type === 'FETCHES' && edge.sourceId === 'File:web/src/unversioned.ts',
    );
    expect(fetched).toEqual([]);
  });
});
