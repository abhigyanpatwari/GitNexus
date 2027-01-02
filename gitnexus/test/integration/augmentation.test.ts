/**
 * Integration Tests: Augmentation Engine
 *
 * augment() against a real indexed LadybugDB
 *   - Matching pattern returns non-empty string with callers/callees
 *   - Non-matching pattern returns empty string
 *   - Pattern shorter than 3 chars returns empty string
 */
import { describe, it, expect, vi } from 'vitest';
import path from 'path';
import { withTestLbugDB } from '../helpers/test-indexed-db.js';

// ─── Seed data & FTS indexes for augmentation ────────

const AUGMENT_SEED_DATA = [
  // File nodes
  `CREATE (n:File {id: 'file:auth.ts', name: 'auth.ts', filePath: 'src/auth.ts', content: 'authentication module for user login'})`,
  `CREATE (n:File {id: 'file:utils.ts', name: 'utils.ts', filePath: 'src/utils.ts', content: 'utility functions for hashing'})`,

  // Function nodes
  `CREATE (n:Function {id: 'func:login', name: 'login', filePath: 'src/auth.ts', startLine: 1, endLine: 15, isExported: true, content: 'function login authenticates user credentials', description: 'user login'})`,
  `CREATE (n:Function {id: 'func:validate', name: 'validate', filePath: 'src/auth.ts', startLine: 17, endLine: 25, isExported: true, content: 'function validate checks user input', description: 'input validation'})`,
  `CREATE (n:Function {id: 'func:hash', name: 'hash', filePath: 'src/utils.ts', startLine: 1, endLine: 8, isExported: true, content: 'function hash computes bcrypt hash', description: 'password hashing'})`,
  ...Array.from(
    { length: 5 },
    (_, i) =>
      `CREATE (n:Function {id: 'a:login-${i}', name: 'loginPartial${i}', filePath: 'src/login-partial-${i}.ts', startLine: 1, endLine: 2, isExported: true, content: 'partial login match ${i}', description: 'login partial'})`,
  ),

  `CREATE (n:Function {id: 'func:id$', name: 'id$', filePath: 'src/rx.ts', startLine: 1, endLine: 2, isExported: true, content: '', description: ''})`,
  `CREATE (n:Function {id: 'func:db$Proxy', name: 'db$Proxy', filePath: 'src/rx.ts', startLine: 5, endLine: 6, isExported: true, content: '', description: ''})`,
  `CREATE (n:Function {id: 'func:Credentials$Proxy', name: 'Credentials$Proxy', filePath: 'src/rx.ts', startLine: 3, endLine: 4, isExported: true, content: '', description: ''})`,

  // Class / Method / Interface nodes
  `CREATE (n:Class {id: 'class:AuthService', name: 'AuthService', filePath: 'src/auth.ts', startLine: 30, endLine: 60, isExported: true, content: 'class AuthService handles authentication', description: 'auth service'})`,
  `CREATE (n:Method {id: 'method:AuthService.login', name: 'loginMethod', filePath: 'src/auth.ts', startLine: 35, endLine: 50, isExported: false, content: 'method login in AuthService', description: 'login method'})`,
  `CREATE (n:Interface {id: 'iface:Creds', name: 'Credentials', filePath: 'src/auth.ts', startLine: 1, endLine: 5, isExported: true, content: 'interface Credentials for login authentication', description: 'credentials type'})`,

  // Community & Process nodes
  `CREATE (n:Community {id: 'comm:auth', label: 'Auth', heuristicLabel: 'Authentication', keywords: ['auth'], description: 'Auth cluster', enrichedBy: 'heuristic', cohesion: 0.8, symbolCount: 3})`,
  `CREATE (n:Process {id: 'proc:login-flow', label: 'LoginFlow', heuristicLabel: 'User Login', processType: 'intra_community', stepCount: 2, communities: ['auth'], entryPointId: 'func:login', terminalId: 'func:validate'})`,

  // Relationships
  `MATCH (a:Function), (b:Function) WHERE a.id = 'func:login' AND b.id = 'func:validate'
   CREATE (a)-[:CodeRelation {type: 'CALLS', confidence: 1.0, reason: 'direct', step: 0}]->(b)`,
  `MATCH (a:Function), (b:Function) WHERE a.id = 'func:login' AND b.id = 'func:hash'
   CREATE (a)-[:CodeRelation {type: 'CALLS', confidence: 0.9, reason: 'import-resolved', step: 0}]->(b)`,
  `MATCH (a:Function), (c:Community) WHERE a.id = 'func:login' AND c.id = 'comm:auth'
   CREATE (a)-[:CodeRelation {type: 'MEMBER_OF', confidence: 1.0, reason: '', step: 0}]->(c)`,
  `MATCH (a:Function), (p:Process) WHERE a.id = 'func:login' AND p.id = 'proc:login-flow'
   CREATE (a)-[:CodeRelation {type: 'STEP_IN_PROCESS', confidence: 1.0, reason: '', step: 1}]->(p)`,
  `MATCH (a:Function), (p:Process) WHERE a.id = 'func:validate' AND p.id = 'proc:login-flow'
   CREATE (a)-[:CodeRelation {type: 'STEP_IN_PROCESS', confidence: 1.0, reason: '', step: 2}]->(p)`,
];

const AUGMENT_FTS_INDEXES = [
  { table: 'File', indexName: 'file_fts', columns: ['name', 'content'] },
  { table: 'Function', indexName: 'function_fts', columns: ['name', 'content', 'description'] },
  { table: 'Class', indexName: 'class_fts', columns: ['name', 'content', 'description'] },
  { table: 'Method', indexName: 'method_fts', columns: ['name', 'content', 'description'] },
  { table: 'Interface', indexName: 'interface_fts', columns: ['name', 'content', 'description'] },
];

// Mock repo-manager so augment() finds our test DB
vi.mock('../../src/storage/repo-manager.js', () => ({
  listRegisteredRepos: vi.fn(),
}));

vi.mock('../../src/storage/storage-resolver.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/storage/storage-resolver.js')>();
  return {
    ...actual,
    requireRegisteredStoragePath: vi.fn(
      async (entry: { storagePath: string }) => entry.storagePath,
    ),
  };
});

let augment: (patterns: string | readonly string[], cwd?: string) => Promise<string>;
let augmentNoFts: (pattern: string, cwd?: string) => Promise<string>;

withTestLbugDB(
  'augment',
  (handle) => {
    describe('augment()', () => {
      it('returns non-empty string with relationship info for a matching pattern', async () => {
        const result = await augment('login', handle.dbPath);

        expect(result.length).toBeGreaterThan(0);
        expect(result).toContain('[GitNexus]');
        expect(result).toContain('login');
      });

      // `rg -e login -e hash` searches for both; each pattern gets its own lookup.
      it('returns symbols for every pattern it is given', async () => {
        const result = await augment(['login', 'hash'], handle.dbPath);

        expect(result).toContain('[GitNexus]');
        const lines = result.split('\n');
        expect(lines).toContain('hash (src/utils.ts)');
        expect(lines).toContain('login (src/auth.ts)');
      });

      it('skips patterns shorter than 3 characters in a list', async () => {
        expect(await augment(['ab', 'hash'], handle.dbPath)).toContain('hash (src/utils.ts)');
        expect(await augment(['ab', ''], handle.dbPath)).toBe('');
      });

      it('matches each complete phrase in a multi-pattern search', async () => {
        const lines = (await augment(['login failed', 'hash'], handle.dbPath)).split('\n');
        expect(lines).toContain('hash (src/utils.ts)');
        expect(lines).not.toContain('login (src/auth.ts)');
      });

      it.each([
        ['validate\\(', ['validate']],
        ['validate()', ['validate']],
        [String.raw`\.validate\(`, ['validate']],
        [String.raw`^\s*validate$`, ['validate']],
        [String.raw`\bvalidate\b|\bhash\b`, ['hash', 'validate']],
        [String.raw`\b(?:validate|hash)\b`, ['hash', 'validate']],
        [String.raw`validate\|hash`, ['hash', 'validate']],
        // A name that looks like a regex
        ['id$', ['id$']],
        // The start of such a name
        ['db$', ['db$Proxy']],
        // Names that are too short
        [String.raw`\bid\b`, []],
        ['id|db', []],
        // Parts of a name, and phrases
        ['validate.*', []],
        ['validate[A-Z]', []],
        ['(pre|validate)Input', []],
        ['pre(Input|validate)', []],
        ['hash failed|validate', []],
      ])('reads the names in the regex %s', async (pattern, names) => {
        const lines = (await augment(pattern, handle.dbPath)).split('\n');
        const found = lines.filter((line) => line.endsWith(')') && !line.startsWith(' '));
        expect(found.map((line) => line.split(' ')[0]).sort()).toEqual(names);
      });

      it('reads Credentials$ as a regex although another name contains that text', async () => {
        expect(await augment('Credentials$', handle.dbPath)).toContain('Credentials (src/auth.ts)');
      });

      it('counts a repeated alternative once', async () => {
        const lines = (await augment('validate|validate|validate|hash', handle.dbPath)).split('\n');
        expect(lines.filter((line) => line === 'validate (src/auth.ts)')).toHaveLength(1);
        expect(lines).toContain('hash (src/utils.ts)');
      });

      it('looks up every pattern before more alternatives of the first one', async () => {
        const result = await augment(['validate|hash|login', 'AuthService'], handle.dbPath);
        expect(result).toContain('validate (src/auth.ts)');
        expect(result).toContain('hash (src/utils.ts)');
        expect(result).toContain('AuthService (src/auth.ts)');
      });

      it('returns empty string for a non-matching pattern', async () => {
        const result = await augment('nonexistent_xyz', handle.dbPath);
        expect(result).toBe('');
      });

      it('returns empty string for patterns shorter than 3 characters', async () => {
        const result = await augment('ab', handle.dbPath);
        expect(result).toBe('');
      });

      it('returns empty string for empty pattern', async () => {
        const result = await augment('', handle.dbPath);
        expect(result).toBe('');
      });

      // ─── Unhappy paths ────────────────────────────────────────────────

      it('returns empty string for whitespace-only pattern', async () => {
        const result = await augment('   ', handle.dbPath);
        expect(result).toBe('');
      });

      it('handles special regex characters in pattern without throwing', async () => {
        const result = await augment('func()', handle.dbPath);
        expect(typeof result).toBe('string');
      });

      it('handles very long pattern without throwing', async () => {
        const result = await augment('a'.repeat(500), handle.dbPath);
        expect(typeof result).toBe('string');
      });

      it('handles unicode pattern without throwing', async () => {
        const result = await augment('日本語テスト', handle.dbPath);
        expect(typeof result).toBe('string');
      });

      it('silently degrades when the registered storage path fails validation', async () => {
        const { requireRegisteredStoragePath } =
          await import('../../src/storage/storage-resolver.js');
        const resolverMock = vi.mocked(requireRegisteredStoragePath);
        resolverMock.mockRejectedValueOnce(new Error('foreign storage'));

        const result = await augment('login', handle.dbPath);

        expect(result).toBe('');
      });

      it('falls back to graph names when FTS is available but BM25 returns empty', async () => {
        const bm25 = await import('../../src/core/search/bm25-index.js');
        const spy = vi
          .spyOn(bm25, 'searchFTSFromLbug')
          .mockResolvedValue({ results: [], ftsAvailable: true });
        try {
          // FTS health does not imply its top file results contain the symbol's
          // definition. The graph-name fallback must recover the exact node.
          const result = await augment('login', handle.dbPath);
          expect(result).toContain('[GitNexus]');
          expect(result).toMatch(/^login \(src\/auth\.ts\)$/m);
        } finally {
          spy.mockRestore();
        }
      });

      it('finds an exact-name symbol when FTS ranks only mentioning files', async () => {
        const bm25 = await import('../../src/core/search/bm25-index.js');
        const spy = vi.spyOn(bm25, 'searchFTSFromLbug').mockResolvedValue({
          results: Array.from({ length: 5 }, (_, i) => ({
            filePath: `src/caller-${i}.ts`,
            score: 100 - i,
            rank: i + 1,
            nodeIds: [`file:caller-${i}`],
          })),
          ftsAvailable: true,
        });
        try {
          // Five partial login matches have IDs that sort before func:login, so
          // the five-row fallback only retains the exact node when exact names
          // rank ahead of partial matches.
          const result = await augment('login', handle.dbPath);
          expect(result).toContain('[GitNexus]');
          expect(result).toMatch(/^login \(src\/auth\.ts\)$/m);
        } finally {
          spy.mockRestore();
        }
      });

      describe('root path matching', () => {
        it('matches repo at root level and CWD in sub-directory (repo at /, CWD at /src)', async () => {
          const { listRegisteredRepos } = await import('../../src/storage/repo-manager.js');
          const rootPath = path.resolve('/');

          (listRegisteredRepos as ReturnType<typeof vi.fn>).mockResolvedValue([
            {
              name: handle.repoId,
              path: rootPath,
              storagePath: handle.tmpHandle.dbPath,
              indexedAt: new Date().toISOString(),
              lastCommit: 'abc123',
            },
          ]);

          try {
            const subDir = path.join(rootPath, 'src');
            const result = await augment('login', subDir);
            expect(result.length).toBeGreaterThan(0);
            expect(result).toContain('[GitNexus]');
          } finally {
            (listRegisteredRepos as ReturnType<typeof vi.fn>).mockResolvedValue([
              {
                name: handle.repoId,
                path: handle.dbPath,
                storagePath: handle.tmpHandle.dbPath,
                indexedAt: new Date().toISOString(),
                lastCommit: 'abc123',
              },
            ]);
          }
        });

        it('does not attach a nested registered checkout from a parent cwd (repo at /src, CWD at /)', async () => {
          const { listRegisteredRepos } = await import('../../src/storage/repo-manager.js');
          const rootPath = path.resolve('/');
          const subDir = path.join(rootPath, 'src');

          (listRegisteredRepos as ReturnType<typeof vi.fn>).mockResolvedValue([
            {
              name: handle.repoId,
              path: subDir,
              storagePath: handle.tmpHandle.dbPath,
              indexedAt: new Date().toISOString(),
              lastCommit: 'abc123',
            },
          ]);

          try {
            const result = await augment('login', rootPath);
            expect(result).toBe('');
          } finally {
            (listRegisteredRepos as ReturnType<typeof vi.fn>).mockResolvedValue([
              {
                name: handle.repoId,
                path: handle.dbPath,
                storagePath: handle.tmpHandle.dbPath,
                indexedAt: new Date().toISOString(),
                lastCommit: 'abc123',
              },
            ]);
          }
        });

        if (process.platform === 'win32') {
          it('matches Windows drive-root repo and sub-directory CWD (repo at C:\\, CWD at C:\\src)', async () => {
            const { listRegisteredRepos } = await import('../../src/storage/repo-manager.js');

            (listRegisteredRepos as ReturnType<typeof vi.fn>).mockResolvedValue([
              {
                name: handle.repoId,
                path: 'C:\\',
                storagePath: handle.tmpHandle.dbPath,
                indexedAt: new Date().toISOString(),
                lastCommit: 'abc123',
              },
            ]);

            try {
              const result = await augment('login', 'C:\\src');
              expect(result.length).toBeGreaterThan(0);
            } finally {
              (listRegisteredRepos as ReturnType<typeof vi.fn>).mockResolvedValue([
                {
                  name: handle.repoId,
                  path: handle.dbPath,
                  storagePath: handle.tmpHandle.dbPath,
                  indexedAt: new Date().toISOString(),
                  lastCommit: 'abc123',
                },
              ]);
            }
          });

          it('does not attach a nested Windows checkout from a drive-root cwd (repo at C:\\src, CWD at C:\\)', async () => {
            const { listRegisteredRepos } = await import('../../src/storage/repo-manager.js');

            (listRegisteredRepos as ReturnType<typeof vi.fn>).mockResolvedValue([
              {
                name: handle.repoId,
                path: 'C:\\src',
                storagePath: handle.tmpHandle.dbPath,
                indexedAt: new Date().toISOString(),
                lastCommit: 'abc123',
              },
            ]);

            try {
              const result = await augment('login', 'C:\\');
              expect(result).toBe('');
            } finally {
              (listRegisteredRepos as ReturnType<typeof vi.fn>).mockResolvedValue([
                {
                  name: handle.repoId,
                  path: handle.dbPath,
                  storagePath: handle.tmpHandle.dbPath,
                  indexedAt: new Date().toISOString(),
                  lastCommit: 'abc123',
                },
              ]);
            }
          });
        }
      });
    });
  },
  {
    seed: AUGMENT_SEED_DATA,
    ftsIndexes: AUGMENT_FTS_INDEXES,
    poolAdapter: true,
    afterSetup: async (handle) => {
      // Configure mock to return our test DB so augment() can find it
      const { listRegisteredRepos } = await import('../../src/storage/repo-manager.js');
      (listRegisteredRepos as ReturnType<typeof vi.fn>).mockResolvedValue([
        {
          name: handle.repoId,
          path: handle.dbPath,
          storagePath: handle.tmpHandle.dbPath,
          indexedAt: new Date().toISOString(),
          lastCommit: 'abc123',
        },
      ]);

      // Dynamically import augment after mocks are in place
      const engine = await import('../../src/core/augmentation/engine.js');
      augment = engine.augment;
    },
  },
);

// ─── FTS-unavailable suite: exercises the CONTAINS fallback branch ────────────
//
// No ftsIndexes → searchFTSFromLbug returns ftsAvailable: false → fallback fires.
// Same seed data so 'login' still exists as a graph node.

withTestLbugDB(
  'augment-no-fts',
  (handle) => {
    describe('augment() — FTS indexes unavailable (CONTAINS fallback)', () => {
      it('falls back to CONTAINS query and returns enrichment when FTS is unavailable', async () => {
        const result = await augmentNoFts('login', handle.dbPath);

        expect(result.length).toBeGreaterThan(0);
        expect(result).toContain('[GitNexus]');
      });

      it("returns empty string for whitespace-only pattern (CONTAINS '' guard)", async () => {
        const result = await augmentNoFts('    ', handle.dbPath);
        expect(result).toBe('');
      });

      it('does not suggest a symbol matching only the first word in a phrase', async () => {
        expect(await augmentNoFts('login attempt failed', handle.dbPath)).toBe('');
      });

      it('returns empty string when no nodes match the CONTAINS query', async () => {
        const result = await augmentNoFts('nxyz_notfound', handle.dbPath);
        expect(result).toBe('');
      });

      it('returns empty string when fallback CONTAINS query throws', async () => {
        const poolAdapter = await import('../../src/core/lbug/pool-adapter.js');
        const spy = vi
          .spyOn(poolAdapter, 'executeQuery')
          .mockRejectedValue(new Error('simulated DB error'));
        try {
          const result = await augmentNoFts('login', handle.dbPath);
          expect(result).toBe('');
        } finally {
          spy.mockRestore();
        }
      });
    });
  },
  {
    seed: AUGMENT_SEED_DATA,
    // Intentionally no ftsIndexes — forces searchFTSFromLbug to return ftsAvailable: false
    poolAdapter: true,
    afterSetup: async (handle) => {
      const { listRegisteredRepos } = await import('../../src/storage/repo-manager.js');
      (listRegisteredRepos as ReturnType<typeof vi.fn>).mockResolvedValue([
        {
          name: handle.repoId,
          path: handle.dbPath,
          storagePath: handle.tmpHandle.dbPath,
          indexedAt: new Date().toISOString(),
          lastCommit: 'abc123',
        },
      ]);

      const engine = await import('../../src/core/augmentation/engine.js');
      augmentNoFts = engine.augment;
    },
  },
);
