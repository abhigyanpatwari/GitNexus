/**
 * A NestJS controller mounted at several paths, through the whole pipeline
 * (#4540).
 *
 * `@Controller(['a', 'b'])` serves every handler of the class under both
 * paths. The unit suites pin what the extractor returns for it; this file pins
 * what reaches the graph: one `Route` node per served URL, each with the
 * `HANDLES_ROUTE` edge of the method that answers it, including a method the
 * controller inherits from a class in another file. One application sets a
 * global prefix, and the controller its root module lists is keyed under the
 * prefix at each of its paths.
 *
 * Every expectation was checked on a running NestJS 12.5.0 application: the
 * listed URLs answer from the named handler, and the absent ones return 404.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runPipelineFromRepo } from '../../src/core/ingestion/pipeline.js';
import type { PipelineResult } from '../../src/types/pipeline.js';

const SOURCES: Record<string, string> = {
  'src/multi.controller.ts': `
    import { Controller, Get } from '@nestjs/common';

    @Controller(['a', 'b'])
    export class MultiController {
      @Get('x') x() { return 'multi.x'; }
      @Get(['y', 'z']) yz() { return 'multi.yz'; }
    }
  `,
  'src/shared/base.ts': `
    import { Get, Post } from '@nestjs/common';

    export class Base {
      @Get('list') list() { return 'base.list'; }
      @Post('make') make() { return 'base.make'; }
    }
  `,
  'src/child.controller.ts': `
    import { Controller, Get } from '@nestjs/common';
    import { Base } from './shared/base';

    @Controller({ path: ['c', 'd'] })
    export class ChildController extends Base {
      @Get('own') own() { return 'child.own'; }
      @Get('list') list() { return 'child.list'; }
    }
  `,
  'src/spellings.controller.ts': `
    import { Controller, Get } from '@nestjs/common';

    @Controller(['e', '/e', 'e/'])
    export class SpellingsController {
      @Get('x') x() { return 'spellings.x'; }
    }
  `,
  'src/empty.controller.ts': `
    import { Controller, Get } from '@nestjs/common';

    @Controller([])
    export class EmptyController {
      @Get('never') never() { return 'empty.never'; }
    }
  `,
  // The one application of the repository: its root module lists this
  // controller and none of the others.
  'src/pets.controller.ts': `
    import { Controller, Get } from '@nestjs/common';
    import { Base } from './shared/base';

    @Controller(['cats', 'dogs'])
    export class PetsController extends Base {
      @Get('own') own() { return 'pets.own'; }
    }
  `,
  'src/main.ts': `
    import { Module } from '@nestjs/common';
    import { NestFactory } from '@nestjs/core';
    import { PetsController } from './pets.controller';

    @Module({ controllers: [PetsController] })
    export class AppModule {}

    async function bootstrap() {
      const app = await NestFactory.create(AppModule);
      app.setGlobalPrefix('api');
      await app.listen(3000);
    }
    bootstrap();
  `,
};

/** A graph property as text; anything that is not a string reads as missing. */
const text = (value: unknown): string => (typeof value === 'string' ? value : 'undefined');

describe('NestJS controllers mounted at several paths', () => {
  let repo: string | undefined;
  /** `METHOD /url` of each Route node, with the `Class.method` of every method that handles it. */
  const handledBy = new Map<string, string[]>();
  const routeCount = new Map<string, number>();

  beforeAll(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-nest-controller-paths-'));
    const root = repo;
    await Promise.all(
      Object.entries(SOURCES).map(async ([file, source]) => {
        await fs.mkdir(path.join(root, path.dirname(file)), { recursive: true });
        await fs.writeFile(path.join(root, file), source);
      }),
    );
    const { graph }: PipelineResult = await runPipelineFromRepo(repo, () => {}, {});

    const ownerOf = new Map<string, string>();
    graph.forEachRelationship((rel) => {
      if (rel.type !== 'HAS_METHOD') return;
      ownerOf.set(rel.targetId, text(graph.getNode(rel.sourceId)?.properties.name));
    });
    const keyOf = new Map<string, string>();
    graph.forEachNode((node) => {
      if (node.label !== 'Route') return;
      const key = `${text(node.properties.method)} ${text(node.properties.name)}`;
      keyOf.set(node.id, key);
      routeCount.set(key, (routeCount.get(key) ?? 0) + 1);
      handledBy.set(key, []);
    });
    graph.forEachRelationship((rel) => {
      const key = keyOf.get(rel.targetId);
      const method = graph.getNode(rel.sourceId);
      if (rel.type !== 'HANDLES_ROUTE' || key === undefined || method?.label !== 'Method') return;
      handledBy.get(key)?.push(`${ownerOf.get(method.id)}.${text(method.properties.name)}`);
    });
  }, 120_000);

  afterAll(async () => {
    if (repo !== undefined) await fs.rm(repo, { recursive: true, force: true });
  });

  it('indexes one route per controller path and method path, each with its handler', () => {
    expect(
      Object.fromEntries([...handledBy].filter(([key]) => /^GET \/[ab]\//.test(key)).sort()),
    ).toEqual({
      'GET /a/x': ['MultiController.x'],
      'GET /a/y': ['MultiController.yz'],
      'GET /a/z': ['MultiController.yz'],
      'GET /b/x': ['MultiController.x'],
      'GET /b/y': ['MultiController.yz'],
      'GET /b/z': ['MultiController.yz'],
    });
  });

  it('mounts a base class of another file under each path, handled by the base method', () => {
    expect(
      Object.fromEntries([...handledBy].filter(([key]) => /\/[cd]\//.test(key)).sort()),
    ).toEqual({
      'GET /c/list': ['ChildController.list'],
      'GET /c/own': ['ChildController.own'],
      'GET /d/list': ['ChildController.list'],
      'GET /d/own': ['ChildController.own'],
      'POST /c/make': ['Base.make'],
      'POST /d/make': ['Base.make'],
    });
  });

  it('keeps one Route node when two entries spell the same path', () => {
    expect(routeCount.get('GET /e/x')).toBe(1);
    expect(handledBy.get('GET /e/x')).toEqual(['SpellingsController.x']);
  });

  it('keys a controller under the global prefix of its application at each path', () => {
    expect(
      Object.fromEntries([...handledBy].filter(([key]) => /\/(cats|dogs)\//.test(key)).sort()),
    ).toEqual({
      'GET /api/cats/list': ['Base.list'],
      'GET /api/cats/own': ['PetsController.own'],
      'GET /api/dogs/list': ['Base.list'],
      'GET /api/dogs/own': ['PetsController.own'],
      'POST /api/cats/make': ['Base.make'],
      'POST /api/dogs/make': ['Base.make'],
    });
  });

  it('mounts nothing for a controller with an empty list of paths', () => {
    expect([...handledBy.keys()].filter((key) => key.includes('never'))).toEqual([]);
  });
});
