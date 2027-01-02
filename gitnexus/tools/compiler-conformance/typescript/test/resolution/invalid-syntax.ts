import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import type Parser from 'tree-sitter';
import { API } from 'typescript/sync';
import { typescriptProvider } from '../../../../../dist/core/ingestion/languages/typescript.js';
import { programDiagnostics } from '../../../native/typescript.mjs';

// Tree-sitter accepts some invalid programs, including duplicate declarations.
// Pin its syntax result independently of the compiler diagnostic. Neither case
// should cause the provider to rewrite the source into a different program.
export function assertTypeScriptRejections(
  parser: Parser,
  file: string,
  cases: readonly (readonly [source: string, diagnostic: number, parseError: boolean])[],
) {
  const cwd = mkdtempSync(join(tmpdir(), 'gitnexus-invalid-types-'));
  const config = join(cwd, 'tsconfig.json');
  try {
    const files = cases.map(([source, , parseError], index) => {
      const raw = parser.parse(source);
      assert.equal(raw.rootNode.hasError, parseError, source);
      assert.equal(typescriptProvider.recoverParseTree?.(raw, source), raw, source);
      const name = join(cwd, index + extname(file));
      writeFileSync(name, source);
      return name;
    });
    const compilerOptions = {
      module: 'ESNext',
      moduleResolution: 'bundler',
      moduleDetection: 'force',
      target: 'ESNext',
      jsx: 'preserve',
      types: [],
      noEmit: true,
      skipLibCheck: true,
    };
    writeFileSync(config, JSON.stringify({ files, compilerOptions }));
    const api = new API({ cwd });
    try {
      const project = api.createSnapshot({ openProjects: [config] }).getConfiguredProject(config);
      assert.ok(project);
      const diagnostics = programDiagnostics(project.program);
      for (const [index, [source, expected]] of cases.entries()) {
        const fileName = project.program.getSourceFile(files[index])?.fileName;
        assert.ok(fileName, source);
        assert.ok(
          diagnostics.some((d) => d.fileName === fileName && d.code === expected),
          `Expected TS${expected} for ${source}`,
        );
      }
    } finally {
      api.close();
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
