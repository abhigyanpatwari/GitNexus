import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SyntaxKind } from 'typescript/unstable/ast';
import { createVirtualFileSystem } from 'typescript/unstable/fs';
import { API } from 'typescript/unstable/sync';
import { checkProjects, readProjects } from '../native/projects.mjs';
import { compilerReport } from '../native/report.mjs';
import {
  callableClassField,
  computedLiteralName,
  diagnosticKey,
  position,
  programDiagnostics,
  relative,
  sourceRange,
} from '../native/typescript.mjs';

export const projects = readProjects(new URL('./fixtures.json', import.meta.url), ['.js']);

function collect(project, { root, files, names }) {
  const { program, checker } = project;
  function address(node) {
    const source = node.getSourceFile();
    return relative(root, source) + '#' + position(source, node.getStart());
  }
  const diagnostics = programDiagnostics(program).map((error) => {
    const source = error.fileName && program.getSourceFile(error.fileName);
    assert.ok(source, error.text);
    return diagnosticKey(root, source, error);
  });

  const definitions = new Map();
  const calls = [];
  const rejected = [];
  function recordCall(node, from) {
    const callee = node.expression;
    const key = callee.argumentExpression ?? callee.name ?? callee;
    const name =
      callee.kind === SyntaxKind.ElementAccessExpression
        ? (computedLiteralName(callee, checker) ?? '[' + key.getText() + ']')
        : key.getText();
    if (!names.has(name)) return;
    const { file, start, end } = sourceRange(root, node);
    const target = checker.getResolvedSignature(node)?.declaration?.resolve(project);
    if (target) {
      calls.push({ file, start, end, name, from, id: address(target) });
      return;
    }
    // A missing signature alone is inconclusive. The checker must reject the
    // member at this exact position, even for nested calls with the same start.
    const diagnostic = diagnosticKey(root, node.getSourceFile(), {
      pos: key.getStart(),
      code: 2339,
    });
    assert.ok(diagnostics.includes(diagnostic), 'Missing checker evidence for ' + diagnostic);
    rejected.push({ file, start, end, name, status: 'rejected' });
  }

  function visit(node, from) {
    const field = callableClassField(node);
    if (
      field ||
      node.kind === SyntaxKind.FunctionDeclaration ||
      node.kind === SyntaxKind.MethodDeclaration
    ) {
      const key = (field ?? node).name;
      const name =
        field && key.kind === SyntaxKind.ComputedPropertyName
          ? (computedLiteralName(key, checker) ?? checker.getSymbolAtLocation(key)?.name)
          : key.getText();
      from = address(node);
      if (names.has(name)) definitions.set(from, { name, at: from });
    }
    if (node.kind === SyntaxKind.CallExpression) recordCall(node, from);
    node.forEachChild((child) => visit(child, from));
  }

  for (const file of files) {
    const source = program.getSourceFile(path.join(root, file));
    assert.ok(source, 'Missing JavaScript source ' + file);
    visit(source);
  }
  const report = compilerReport('TypeScript checkJs', definitions, calls);
  report.sites.push(...rejected);
  return { ...report, diagnostics };
}

export function javascriptReport(fixture) {
  const { root, files } = fixture;
  const config = path.join(root, 'jsconfig.json');
  const inputs = {
    [config]: JSON.stringify({
      files,
      compilerOptions: {
        allowJs: true,
        checkJs: true,
        strict: true,
        noEmit: true,
        target: 'ES2022',
        module: 'ESNext',
        types: [],
      },
    }),
  };
  for (const file of files) {
    const source = path.join(root, file);
    inputs[source] = readFileSync(source, 'utf8');
  }
  const api = new API({ cwd: root, fs: createVirtualFileSystem(inputs) });
  try {
    const project = api.updateSnapshot({ openProjects: [config] }).getProject(config);
    assert.ok(project, 'Failed to open ' + config);
    return collect(project, fixture);
  } finally {
    api.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await checkProjects(projects, javascriptReport);
}
