/**
 * End-to-end: `impact` on a Blade view reaches the PHP method that renders it
 * (#1853), through a real index of the `blade-view-app` fixture.
 *
 * The render edge is sourced at the rendering method, so the first hop from
 * `posts/show.blade.php` is `PostController.show` alone, carrying only the
 * route that method handles. The sibling `index` method and its `/posts` route
 * are not reached through it.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  BLADE_VIEW_REFERENCE_REASON,
  BLADE_VIEW_RENDER_REASON,
} from '../../src/core/ingestion/languages/php/query-provider.js';
import * as adapter from '../../src/core/lbug/lbug-adapter.js';
import { runFullAnalysis } from '../../src/core/run-analyze.js';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import { commitAll, initGitRepo } from '../helpers/temp-git-repo.js';
import { createTempDir } from '../helpers/test-db.js';

const FIXTURE = path.resolve(__dirname, '..', 'fixtures', 'blade-view-app');
const CONTROLLER = 'app/Http/Controllers/PostController.php';

interface ImpactItem {
  id: string;
  name: string;
  filePath: string;
  relationType: string;
  routes?: Array<{ url: string; method: string }>;
}

describe('impact on a Blade view reaches the rendering method', () => {
  let temp: Awaited<ReturnType<typeof createTempDir>>;
  let repo: string;
  let backend: LocalBackend;

  beforeAll(async () => {
    temp = await createTempDir();
    const root = await fs.realpath(temp.dbPath);
    const userHome = path.join(root, 'user-home');
    await fs.mkdir(userHome);
    vi.stubEnv('HOME', userHome);
    vi.stubEnv('USERPROFILE', userHome);
    vi.stubEnv('GITNEXUS_HOME', path.join(root, 'home'));
    vi.stubEnv('GITNEXUS_STORAGE_PATH', undefined);
    vi.stubEnv('GITNEXUS_STORAGE_ROOT', undefined);
    vi.stubEnv('GITNEXUS_SHARED_STORE', 'off');
    vi.stubEnv('GITNEXUS_LBUG_EXTENSION_INSTALL', 'load-only');

    repo = path.join(root, 'repo');
    await fs.cp(FIXTURE, repo, { recursive: true });
    await fs.writeFile(path.join(repo, '.gitignore'), '.gitnexus/\n');
    initGitRepo(repo);
    commitAll(repo, 'blade render fixture');
    await runFullAnalysis(repo, { skipAgentsMd: true, skipSkills: true }, { onProgress: () => {} });

    backend = new LocalBackend();
    await backend.init();
  }, 120_000);

  afterAll(async () => {
    await backend?.dispose();
    await adapter.closeLbug();
    vi.unstubAllEnvs();
    await temp?.cleanup();
  });

  const firstHop = async (view: string): Promise<ImpactItem[]> => {
    const result = await backend.callTool('impact', {
      repo,
      target: path.basename(view),
      target_uid: `File:${view}`,
      direction: 'upstream',
    });
    expect(result).not.toHaveProperty('error');
    return (result.byDepth?.['1'] ?? []) as ImpactItem[];
  };

  it('reaches PostController.show, with only its own route, from posts/show', async () => {
    const hop = await firstHop('resources/views/posts/show.blade.php');
    expect(hop.map((item) => `${item.filePath}:${item.name}`)).toEqual([`${CONTROLLER}:show`]);
    expect(hop[0].relationType).toBe('IMPORTS');
    expect(hop[0].routes).toEqual([{ url: '/posts/{id}', method: 'GET' }]);
  });

  it('reaches PostController.index, not show, from posts/index', async () => {
    const hop = await firstHop('resources/views/posts/index.blade.php');
    const fromController = hop.filter((item) => item.filePath === CONTROLLER);
    expect(fromController.map((item) => item.name)).toEqual(['index']);
    expect(fromController[0].routes).toEqual([{ url: '/posts', method: 'GET' }]);
  });

  it('attributes a file-scope Route::view to the routes file', async () => {
    const hop = await firstHop('resources/views/partials/promo.blade.php');
    expect(hop.map((item) => item.filePath)).toContain('routes/web.php');
  });

  /** Rows of a Cypher query over the persisted index, one `a | b | c` string each. */
  const persisted = async (statement: string): Promise<string[]> => {
    const result = await backend.callTool('cypher', { repo, statement });
    expect(result).not.toHaveProperty('error');
    return String(result.markdown ?? '')
      .split('\n')
      .slice(2)
      .map((row) => row.slice(2, -2));
  };

  it('persists the render edge from the method to the view its escaped literal names', async () => {
    // PostController::escaped renders view("posts\x2eempty"), i.e. posts.empty.
    expect(
      await persisted(
        `MATCH (m:Method)-[r:CodeRelation {type: 'IMPORTS', reason: '${BLADE_VIEW_RENDER_REASON}'}]->(v:File {filePath: 'resources/views/posts/empty.blade.php'}) RETURN m.filePath AS source, m.name AS name, v.filePath AS target`,
      ),
    ).toEqual([`${CONTROLLER} | escaped | resources/views/posts/empty.blade.php`]);
  });

  it('persists only the real view edges of posts/show, not the include inside its nowdoc', async () => {
    // components/alert: the <x-alert /> in show's raw PHP, which Blade compiles.
    expect(
      await persisted(
        `MATCH (s:File {filePath: 'resources/views/posts/show.blade.php'})-[r:CodeRelation {type: 'IMPORTS', reason: '${BLADE_VIEW_REFERENCE_REASON}'}]->(t:File) RETURN s.filePath AS source, t.filePath AS target ORDER BY target`,
      ),
    ).toEqual([
      'resources/views/posts/show.blade.php | resources/views/components/alert.blade.php',
      'resources/views/posts/show.blade.php | resources/views/layouts/app.blade.php',
      'resources/views/posts/show.blade.php | resources/views/partials/promo.blade.php',
    ]);
  });
});
