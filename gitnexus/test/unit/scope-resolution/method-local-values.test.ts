import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { typescriptProvider } from '../../../src/core/ingestion/languages/typescript.js';
import { extractParsedFile } from '../../../src/core/ingestion/scope-extractor-bridge.js';
import { populateClassOwnedMembers } from '../../../src/core/ingestion/scope-resolution/scope/walkers.js';
import { getRelationships, runPipelineFromRepo } from '../../integration/resolvers/helpers.js';

async function links(files: Record<string, string>): Promise<string[]> {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-method-locals-'));
  try {
    for (const [name, text] of Object.entries(files)) {
      await fs.writeFile(path.join(repo, name), text);
    }
    const result = await runPipelineFromRepo(repo, () => {}, { skipGraphPhases: true });
    return ['CALLS', 'ACCESSES']
      .flatMap((type) =>
        getRelationships(result, type).map(
          (link) => `${type} ${link.source} -> ${link.targetLabel} ${link.targetFilePath}`,
        ),
      )
      .sort();
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
}

const inheritedCalls = {
  TypeScript: {
    'base.ts': 'export class Base {\n  query(sql: string) { return sql; }\n}\n',
    'main.ts':
      'import { Base } from "./base";\n' +
      'export class Runner extends Base {\n' +
      '  clear() { return this.query("DELETE"); }\n' +
      '  views() { const query = "SELECT"; return query; }\n' +
      '}\n',
  },
  JavaScript: {
    'base.js': 'export class Base {\n  query(sql) { return sql; }\n}\n',
    'main.js':
      'import { Base } from "./base.js";\n' +
      'export class Runner extends Base {\n' +
      '  clear() { return this.query("DELETE"); }\n' +
      '  views() { const query = "SELECT"; return query; }\n' +
      '}\n',
  },
  Python: {
    'base.py': 'class Base:\n    def query(self, sql):\n        return sql\n',
    'main.py':
      'from base import Base\n\n' +
      'class Runner(Base):\n' +
      '    def clear(self):\n        return self.query("DELETE")\n' +
      '    def views(self):\n        query = "SELECT"\n        return query\n',
  },
  'C#': {
    'Base.cs':
      'namespace Demo;\npublic class Base { public string query(string sql) { return sql; } }\n',
    'Main.cs':
      'namespace Demo;\n' +
      'public class Runner : Base {\n' +
      '  public string clear() { return this.query("DELETE"); }\n' +
      '  public string views() { var query = "SELECT"; return query; }\n' +
      '}\n',
  },
} satisfies Record<string, Record<string, string>>;

describe('a local variable of a method is not a member of the class', () => {
  it.each(Object.entries(inheritedCalls))(
    '%s: a call reaches the inherited method, not a local of the same name',
    async (_language, files) => {
      const base = Object.keys(files)[0];

      expect((await links(files)).filter((link) => link.startsWith('CALLS clear '))).toEqual([
        `CALLS clear -> Method ${base}`,
      ]);
    },
  );

  it('reads and writes the inherited attribute, not a local of the same name', async () => {
    const found = await links({
      'base.py': 'class Form:\n    def __init__(self):\n        self.fields = {}\n',
      'main.py':
        'from base import Form\n\n' +
        'class Login(Form):\n' +
        '    def show(self):\n        return self.fields\n' +
        '    def reset(self):\n        self.fields = {}\n' +
        '    def names(self):\n        fields = ["user"]\n        return fields\n',
    });

    expect(found.filter((link) => /^ACCESSES (show|reset) /.test(link))).toEqual([
      'ACCESSES reset -> Property base.py',
      'ACCESSES show -> Property base.py',
    ]);
  });

  it('owns a constructor parameter property but not a constructor local', () => {
    const parsed = extractParsedFile(
      typescriptProvider,
      'export class Service {\n' +
        '  constructor(private repo: Repo) { const local = repo; }\n' +
        '}\n',
      'service.ts',
    );
    if (parsed === undefined) throw new Error('scope extraction failed');
    populateClassOwnedMembers(parsed);
    const owned = (name: string) =>
      parsed.localDefs.find((def) => def.nodeId.endsWith(`:${name}`))?.ownerId;

    expect(owned('repo')).toBe(parsed.localDefs.find((def) => def.type === 'Class')?.nodeId);
    expect(owned('local')).toBeUndefined();
  });

  it('keeps the qualified name of a local, so it does not compete with a class of that name', () => {
    const parsed = extractParsedFile(
      typescriptProvider,
      'export class Suite {\n  run() { const TestCase = make(); return TestCase; }\n}\n',
      'suite.ts',
    );
    if (parsed === undefined) throw new Error('scope extraction failed');
    populateClassOwnedMembers(parsed);

    expect(parsed.localDefs.find((def) => def.nodeId.endsWith(':TestCase'))?.qualifiedName).toBe(
      'Suite.TestCase',
    );
  });
});
