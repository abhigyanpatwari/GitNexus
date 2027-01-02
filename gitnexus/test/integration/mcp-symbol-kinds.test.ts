/** context and impact name the kind of every symbol, also of a struct, a macro or a union. */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { formatContextResult } from '../../src/cli/eval-server.js';
import { closeLbug } from '../../src/core/lbug/pool-adapter.js';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import { listRegisteredRepos } from '../../src/storage/repo-manager.js';
import { withTestLbugDB } from '../helpers/test-indexed-db.js';

vi.mock('../../src/storage/repo-manager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/storage/repo-manager.js')>()),
  listRegisteredRepos: vi.fn().mockResolvedValue([]),
  cleanupOldKuzuFiles: vi.fn().mockResolvedValue({ found: false, needsReindex: false }),
  findSiblingClones: vi.fn().mockResolvedValue([]),
}));

const node = (label: string, name: string, filePath = 'value.h') =>
  `CREATE (:\`${label}\` {id: '${label}:${filePath}:${name}', name: '${name}', filePath: '${filePath}', startLine: 1, endLine: 2, content: '', description: ''})`;

withTestLbugDB(
  'mcp-symbol-kinds',
  (handle) => {
    let backend: LocalBackend;
    beforeAll(async () => {
      vi.mocked(listRegisteredRepos).mockResolvedValue([
        {
          name: 'test-repo',
          path: '/test/repo',
          storagePath: handle.tmpHandle.dbPath,
          indexedAt: new Date().toISOString(),
          lastCommit: 'abc123',
        },
      ]);
      backend = new LocalBackend();
      await backend.init();
    });
    afterAll(() => closeLbug(handle.dbPath));

    it.each(['Struct', 'Enum', 'Macro', 'Union', 'Trait', 'Typedef', 'Section', 'Function'])(
      'names the kind of a %s',
      async (label) => {
        const name = `Only${label}`;
        const uid = `${label}:value.h:${name}`;

        for (const target of [{ name }, { uid }]) {
          const context = await backend.callTool('context', target);
          expect(context.symbol).toMatchObject({ uid, kind: label });
          expect(formatContextResult(context)).toMatch(new RegExp(`^${label} ${name} `));
        }
        for (const target of [{ target: name }, { target_uid: uid }]) {
          const impact = await backend.callTool('impact', { ...target, direction: 'upstream' });
          expect(impact.target).toMatchObject({ id: uid, type: label });
        }
      },
    );

    it('retains the selected kind when the PDG layer is unavailable', async () => {
      const uid = 'Struct:value.h:Value';
      const impact = await backend.callTool('impact', {
        direction: 'upstream',
        mode: 'pdg',
        target_uid: uid,
      });
      expect(impact.target).toMatchObject({ id: uid, type: 'Struct' });
    });

    it('shows kinds without changing the scores or order of same-name symbols', async () => {
      const expected = [
        expect.objectContaining({ uid: 'Union:main.c:Value', kind: 'Union', score: 0.5 }),
        expect.objectContaining({ uid: 'Struct:value.h:Value', kind: 'Struct', score: 0.5 }),
      ];
      const context = await backend.callTool('context', { name: 'Value' });
      const impact = await backend.callTool('impact', { target: 'Value', direction: 'upstream' });

      for (const result of [context, impact]) {
        expect(result.status).toBe('ambiguous');
        expect(result.candidates).toEqual(expected);
      }
    });
  },
  {
    seed: [
      ...['Struct', 'Enum', 'Macro', 'Union', 'Trait', 'Typedef', 'Section', 'Function'].map(
        (label) => node(label, `Only${label}`),
      ),
      node('Struct', 'Value'),
      node('Union', 'Value', 'main.c'),
    ],
    poolAdapter: true,
  },
);
