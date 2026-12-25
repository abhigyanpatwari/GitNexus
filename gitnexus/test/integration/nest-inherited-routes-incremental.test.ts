/**
 * Incremental indexing of NestJS routes inherited across files.
 *
 * An inherited route depends on two files: the controller that mounts it and
 * the base class that declares the handler. An incremental write replaces the
 * rows of the files that changed and of the files that import them, so the
 * route has to belong to the controller's file, while its handler edge starts
 * at the base method in the other one. Each stage below edits one side only
 * and compares the stored `Route` rows and their `HANDLES_ROUTE` edges with a
 * forced rebuild of the same tree in a second repository.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { closeLbug, executeQuery, initLbug } from '../../src/core/lbug/lbug-adapter.js';
import { runFullAnalysis } from '../../src/core/run-analyze.js';
import { getStoragePaths } from '../../src/storage/repo-manager.js';
import { commitAll, initGitRepo } from '../helpers/temp-git-repo.js';
import { createTempDir } from '../helpers/test-db.js';

const BASE_FILE = 'src/shared/crud.controller.ts';
const USERS_FILE = 'src/users.controller.ts';
const ORGS_FILE = 'src/orgs.controller.ts';

const BASE_SOURCE = `import { Get } from '@nestjs/common';

export abstract class CrudController {
  @Get()
  findAll() {
    return [];
  }

  @Get(':id')
  findOne() {
    return {};
  }
}
`;
const BASE_WITH_DELETE = BASE_SOURCE.replace('{ Get }', '{ Delete, Get }').replace(
  /}\n$/,
  "\n  @Delete(':id')\n  remove() {\n    return {};\n  }\n}\n",
);
const BASE_RENAMED = BASE_WITH_DELETE.replace('findAll()', 'list()');
const USERS_SOURCE = `import { Controller } from '@nestjs/common';
import { CrudController } from './shared/crud.controller';

@Controller('users')
export class UsersController extends CrudController {}
`;
const USERS_WITHOUT_BASE = `import { Controller } from '@nestjs/common';

@Controller('users')
export class UsersController {}
`;
const ORGS_SOURCE = `import { Controller, Get } from '@nestjs/common';
import { CrudController } from './shared';

@Controller('orgs')
export class OrgsController extends CrudController {
  @Get('mine')
  mine() {
    return [];
  }
}
`;

/** Route ownership and handler stamps followed by the clients that reach each route. */
async function readRoutes(repo: string): Promise<string[]> {
  await initLbug(getStoragePaths(repo).lbugPath, { skipFts: true });
  try {
    const routes = await executeQuery(
      'MATCH (r:Route) RETURN r.id AS id, r.filePath AS filePath, r.handlerSymbolId AS handler ORDER BY id',
    );
    const edges = await executeQuery(
      "MATCH (h)-[e:CodeRelation]->(r:Route) WHERE e.type = 'HANDLES_ROUTE' RETURN r.id AS route, h.id AS source ORDER BY route, source",
    );
    const clients = await executeQuery(
      "MATCH (c:File)-[e:CodeRelation]->(r:Route) WHERE e.type = 'FETCHES' RETURN r.id AS route, c.filePath AS source ORDER BY route, source",
    );
    const handlers = routes.map((row) => {
      const sources = edges
        .filter((edge) => edge.route === row.id)
        .map((edge) => String(edge.source));
      // The stamp on the row and the edge are written separately; a stale one
      // of either kind shows up as a line that differs from the rebuild.
      const stamped = sources.includes(String(row.handler))
        ? ''
        : ` (stamp ${String(row.handler)})`;
      return `${String(row.id)} in ${String(row.filePath)} <- ${sources.join(' + ')}${stamped}`;
    });
    return handlers.concat(clients.map((row) => `${row.source} -> ${row.route}`));
  } finally {
    await closeLbug();
  }
}

/** What a test does to the two copies of its tree, stage after stage. */
interface Stages {
  /** Writes a file in both copies, or deletes it when `source` is null. */
  write(file: string, source: string | null): Promise<void>;
  /** Commits both copies; the first call creates the repositories. */
  commit(message: string): void;
  /** Analyzes the incremental copy for the first time. */
  analyze(): Promise<void>;
  /** Analyzes the incremental copy again, and expects an incremental write. */
  expectIncremental(): Promise<void>;
  /** Rebuilds the other copy and expects both to hold exactly `expected`. */
  expectColdParity(expected: string[]): Promise<void>;
}

/** Runs `run` on two copies of one tree: one analyzed incrementally, one rebuilt at each stage. */
async function withTwoCopies(run: (stages: Stages) => Promise<void>): Promise<void> {
  const temp = await createTempDir();
  try {
    const root = await fs.realpath(temp.dbPath);
    vi.stubEnv('GITNEXUS_HOME', path.join(root, 'home'));
    vi.stubEnv('GITNEXUS_STORAGE_PATH', undefined);
    vi.stubEnv('GITNEXUS_STORAGE_ROOT', undefined);
    vi.stubEnv('GITNEXUS_SHARED_STORE', 'off');
    vi.stubEnv('GITNEXUS_LBUG_EXTENSION_INSTALL', 'load-only');
    const repo = path.join(root, 'incremental');
    const coldRepo = path.join(root, 'cold');
    const targets = [repo, coldRepo];
    const options = { skipAgentsMd: true, skipSkills: true, skipFts: true };
    const callbacks = { onProgress: () => {} };
    let created = false;

    await run({
      async write(file, source) {
        for (const target of targets) {
          const filePath = path.join(target, file);
          if (source === null) {
            await fs.unlink(filePath);
          } else {
            await fs.mkdir(path.dirname(filePath), { recursive: true });
            await fs.writeFile(filePath, source);
          }
        }
      },
      commit(message) {
        for (const target of targets) {
          if (!created) {
            initGitRepo(target);
            execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: target });
          }
          commitAll(target, message);
        }
        created = true;
      },
      async analyze() {
        await runFullAnalysis(repo, options, callbacks);
      },
      async expectIncremental() {
        const analysis = await runFullAnalysis(repo, options, callbacks);
        expect(analysis.incrementalStats).toMatchObject({ writeMode: 'incremental' });
      },
      async expectColdParity(expected) {
        await runFullAnalysis(
          coldRepo,
          { ...options, force: true, useParseCache: false },
          callbacks,
        );
        const cold = await readRoutes(coldRepo);
        expect(cold).toEqual(expected);
        expect(await readRoutes(repo)).toEqual(cold);
      },
    });
  } finally {
    await closeLbug();
    vi.unstubAllEnvs();
    await temp.cleanup();
  }
}

// A route line: the route, the controller file that owns it, the file's own
// edge and the method that handles it.
const route = (id: string, filePath: string, handler: string): string =>
  `Route:${id} in ${filePath} <- File:${filePath} + ${handler}`;
const inBase = (name: string): string => `Method:${BASE_FILE}:CrudController.${name}#0`;
const MINE = `Method:${ORGS_FILE}:OrgsController.mine#0`;

it('keeps inherited NestJS routes equal to a rebuild as either file changes', async () => {
  await withTwoCopies(async ({ write, commit, analyze, expectIncremental, expectColdParity }) => {
    await write('.gitignore', '.gitnexus/\n');
    await write(BASE_FILE, BASE_SOURCE);
    await write('src/shared/index.ts', "export * from './crud.controller';\n");
    await write(USERS_FILE, USERS_SOURCE);
    await write(ORGS_FILE, ORGS_SOURCE);
    commit('controllers that inherit their routes');

    await analyze();
    await expectColdParity([
      route('GET /orgs', ORGS_FILE, inBase('findAll')),
      route('GET /orgs/:id', ORGS_FILE, inBase('findOne')),
      route('GET /orgs/mine', ORGS_FILE, MINE),
      route('GET /users', USERS_FILE, inBase('findAll')),
      route('GET /users/:id', USERS_FILE, inBase('findOne')),
    ]);

    // Only the base class changes; both controllers gain the route.
    await write(BASE_FILE, BASE_WITH_DELETE);
    commit('the base class gains a route');
    await expectIncremental();
    await expectColdParity([
      route('DELETE /orgs/:id', ORGS_FILE, inBase('remove')),
      route('DELETE /users/:id', USERS_FILE, inBase('remove')),
      route('GET /orgs', ORGS_FILE, inBase('findAll')),
      route('GET /orgs/:id', ORGS_FILE, inBase('findOne')),
      route('GET /orgs/mine', ORGS_FILE, MINE),
      route('GET /users', USERS_FILE, inBase('findAll')),
      route('GET /users/:id', USERS_FILE, inBase('findOne')),
    ]);

    // Only the base class changes again: the routes keep their identity and
    // the rows in both controller files take the renamed handler.
    await write(BASE_FILE, BASE_RENAMED);
    commit('a base handler is renamed');
    await expectIncremental();
    await expectColdParity([
      route('DELETE /orgs/:id', ORGS_FILE, inBase('remove')),
      route('DELETE /users/:id', USERS_FILE, inBase('remove')),
      route('GET /orgs', ORGS_FILE, inBase('list')),
      route('GET /orgs/:id', ORGS_FILE, inBase('findOne')),
      route('GET /orgs/mine', ORGS_FILE, MINE),
      route('GET /users', USERS_FILE, inBase('list')),
      route('GET /users/:id', USERS_FILE, inBase('findOne')),
    ]);

    // Only one controller changes, and it no longer imports the base class:
    // nothing in the new graph links the two files any more.
    await write(USERS_FILE, USERS_WITHOUT_BASE);
    commit('a controller stops extending the base class');
    await expectIncremental();
    await expectColdParity([
      route('DELETE /orgs/:id', ORGS_FILE, inBase('remove')),
      route('GET /orgs', ORGS_FILE, inBase('list')),
      route('GET /orgs/:id', ORGS_FILE, inBase('findOne')),
      route('GET /orgs/mine', ORGS_FILE, MINE),
    ]);

    // The other controller is deleted; the base class file is untouched.
    await write(ORGS_FILE, null);
    commit('the other controller is deleted');
    await expectIncremental();
    await expectColdParity([]);
  });
}, 240_000);

it('removes and restores inherited routes through seven re-export files', async () => {
  await withTwoCopies(async ({ write, commit, analyze, expectIncremental, expectColdParity }) => {
    // The controller imports from `./shared`, and seven files re-export the
    // class before the one that declares it: index, then six more.
    const chain = ['index', 'one', 'two', 'three', 'four', 'five', 'six', 'crud.controller'];
    await write('.gitignore', '.gitnexus/\n');
    await write(BASE_FILE, BASE_SOURCE);
    for (const [hop, file] of chain.slice(0, -1).entries()) {
      await write(`src/shared/${file}.ts`, `export * from './${chain[hop + 1]}';\n`);
    }
    await write(ORGS_FILE, ORGS_SOURCE);
    commit('a controller that reaches its base class through barrels');

    const ownRoute = route('GET /orgs/mine', ORGS_FILE, MINE);
    const allRoutes = [
      route('GET /orgs', ORGS_FILE, inBase('findAll')),
      route('GET /orgs/:id', ORGS_FILE, inBase('findOne')),
      ownRoute,
    ];
    await analyze();
    await expectColdParity(allRoutes);

    // The importer walk stops before the controller. Writeback also compares
    // persisted and fresh route owners when inherited routes disappear or return.
    await write(BASE_FILE, BASE_SOURCE.replace('CrudController', 'BaseController'));
    commit('the base class is renamed');
    await expectIncremental();
    await expectColdParity([ownRoute]);

    await write(BASE_FILE, BASE_SOURCE);
    commit('the original base export is restored');
    await expectIncremental();
    await expectColdParity(allRoutes);
  });
}, 240_000);

it('reassigns unchanged route URLs when only the bootstrap version settings change', async () => {
  await withTwoCopies(async ({ write, commit, analyze, expectIncremental, expectColdParity }) => {
    const controller = 'src/cats.controller.ts';
    const main = (options: string) => `
      import { VersioningType } from '@nestjs/common';
      import { NestFactory } from '@nestjs/core';
      import { AppModule } from './app.module';
      async function bootstrap() {
        const app = await NestFactory.create(AppModule);
        app.enableVersioning({ type: VersioningType.URI, ${options} });
        await app.listen(3000);
      }
      bootstrap();
    `;
    const handler = (name: string) => `Method:${controller}:CatsController.${name}#0`;
    await write('.gitignore', '.gitnexus/\n');
    await write(
      controller,
      `
      import { Controller, Get, Version } from '@nestjs/common';
      @Controller('cats')
      export class CatsController {
        @Get() current() {}
        @Version('v1') @Get() legacy() {}
      }
    `,
    );
    await write(
      'src/app.module.ts',
      `
      import { Module } from '@nestjs/common';
      import { CatsController } from './cats.controller';
      @Module({ controllers: [CatsController] })
      export class AppModule {}
    `,
    );
    await write('src/main.ts', main("defaultVersion: '1'"));
    await write('src/first.ts', "fetch('/v1/cats');");
    await write('src/second.ts', "fetch('/vv1/cats');");
    const clients = ['src/first.ts -> Route:GET /v1/cats', 'src/second.ts -> Route:GET /vv1/cats'];
    commit('two versions of the same controller');
    await analyze();
    await expectColdParity([
      route('GET /v1/cats', controller, handler('current')),
      route('GET /vv1/cats', controller, handler('legacy')),
      ...clients,
    ]);

    await write('src/main.ts', main("prefix: false, defaultVersion: 'vv1'"));
    commit('swap the handlers without changing the route ids or controller file');
    await expectIncremental();
    await expectColdParity([
      route('GET /v1/cats', controller, handler('legacy')),
      route('GET /vv1/cats', controller, handler('current')),
      ...clients,
    ]);
  });
}, 120_000);

it('moves a route when only the file that sets the global prefix changes', async () => {
  await withTwoCopies(async ({ write, commit, analyze, expectIncremental, expectColdParity }) => {
    // The prefix lives in the bootstrap file, which no controller imports: the
    // importer walk from `main.ts` never reaches the file that owns the route.
    const CATS_FILE = 'src/cats.controller.ts';
    const main = (configure: string) => `import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
${configure}  await app.listen(3000);
}
bootstrap();
`;
    const moduleListing = (controllers: string) => `import { Module } from '@nestjs/common';
import { CatsController } from './cats.controller';

@Module({ controllers: [${controllers}] })
export class AppModule {}
`;
    const controller = (methods: string) => `import { Controller, Get } from '@nestjs/common';

@Controller('cats')
export class CatsController {
${methods}}
`;
    const LIST = '  @Get()\n  list() {\n    return [];\n  }\n';
    const ONE = "\n  @Get(':id')\n  one() {\n    return {};\n  }\n";
    const handler = (name: string) => `Method:${CATS_FILE}:CatsController.${name}#0`;
    const cats = (...urls: string[]) =>
      urls.map((url) =>
        route(`GET ${url}`, CATS_FILE, handler(url.endsWith(':id') ? 'one' : 'list')),
      );

    await write('.gitignore', '.gitnexus/\n');
    await write('src/main.ts', main("  app.setGlobalPrefix('api');\n"));
    await write('src/app.module.ts', moduleListing('CatsController'));
    await write(CATS_FILE, controller(LIST));
    commit('an application with a global prefix');

    await analyze();
    await expectColdParity(cats('/api/cats'));

    await write('src/main.ts', main("  app.setGlobalPrefix('v2');\n"));
    commit('the prefix changes');
    await expectIncremental();
    await expectColdParity(cats('/v2/cats'));

    // Only the controller changes; its new route takes the prefix as well.
    await write(CATS_FILE, controller(LIST + ONE));
    commit('the controller gains a route');
    await expectIncremental();
    await expectColdParity(cats('/v2/cats', '/v2/cats/:id'));

    await write('src/main.ts', main("  app.setGlobalPrefix('v2', { exclude: ['cats'] });\n"));
    commit('one route is excluded from the prefix');
    await expectIncremental();
    await expectColdParity(cats('/cats', '/v2/cats/:id'));

    // Only the module changes; nothing reaches the controller any more.
    await write('src/app.module.ts', moduleListing(''));
    commit('the module stops listing the controller');
    await expectIncremental();
    await expectColdParity(cats('/cats', '/cats/:id'));

    await write('src/app.module.ts', moduleListing('CatsController'));
    await write('src/main.ts', main(''));
    commit('the controller is listed again, by an application without a prefix');
    await expectIncremental();
    await expectColdParity(cats('/cats', '/cats/:id'));

    await write('src/main.ts', main("  app.setGlobalPrefix('api');\n"));
    commit('the first prefix is restored');
    await expectIncremental();
    await expectColdParity(cats('/api/cats', '/api/cats/:id'));
  });
}, 240_000);
