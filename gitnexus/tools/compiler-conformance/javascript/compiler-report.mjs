import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SyntaxKind } from 'typescript/ast';
import { createFileSystemWithLib } from 'typescript/fs';
import { API } from 'typescript/sync';
import { graphReport } from '../native/graph.mjs';
import { checkProjects, readProjects } from '../native/projects.mjs';
import { compilerReport } from '../native/report.mjs';
import { comparePublishedCalls } from '../typescript/check.mjs';
import {
  aliasInvocation,
  callableClassField,
  computedLiteralName,
  declarationKey,
  diagnosticKey,
  invocationBase,
  isMemberInvocation,
  position,
  programDiagnostics,
  relative,
  sourceRange,
  startOfDeclaration,
  unwrapExpression,
} from '../native/typescript.mjs';

export const projects = readProjects(new URL('./fixtures.json', import.meta.url), [
  '.js',
  '.jsx',
  '.cjs',
  '.mjs',
]);

function collect(project, { root, files, names }) {
  const { program, checker } = project;
  function address(node) {
    const source = node.getSourceFile();
    return relative(root, source) + '#' + position(source, startOfDeclaration(node));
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
    const callee = unwrapExpression(node.tagName ?? node.tag ?? node.expression);
    const key = callee.argumentExpression ?? callee.name ?? callee;
    const name =
      callee.kind === SyntaxKind.ElementAccessExpression
        ? (computedLiteralName(callee, checker) ?? '[' + key.getText() + ']')
        : (key.text ?? key.getText());
    if (!names.has(name)) return;
    const { file, start, end } = sourceRange(root, node);
    // A JSDoc @import is erased. checkJs can still return its signature after TS1361.
    if (diagnostics.length) {
      const erased = diagnosticKey(root, node.getSourceFile(), {
        pos: invocationBase(callee).getStart(),
        code: 1361,
      });
      if (diagnostics.includes(erased)) {
        rejected.push({ file, start, end, name, status: 'rejected' });
        return;
      }
    }
    const target = checker.getResolvedSignature(node)?.declaration?.resolve(project);
    if (target) {
      const member = isMemberInvocation(node, callee);
      const alias = !member && aliasInvocation(node, project, root);
      calls.push({ file, start, end, name, from, id: address(target), member, alias });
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
      const name = declarationKey((field ?? node).name, checker);
      from = address(node);
      if (names.has(name)) definitions.set(from, { name, at: from });
    } else if (
      node.kind === SyntaxKind.ArrowFunction ||
      node.kind === SyntaxKind.FunctionExpression
    ) {
      // Anonymous bodies have their own caller identity even without an exported name.
      from = address(node);
    }
    if (
      node.kind === SyntaxKind.CallExpression ||
      node.kind === SyntaxKind.JsxOpeningElement ||
      node.kind === SyntaxKind.JsxSelfClosingElement ||
      node.kind === SyntaxKind.TaggedTemplateExpression
    )
      recordCall(node, from);
    node.forEachChild((child) => visit(child, from));
  }

  for (const file of files) {
    const source = program.getSourceFile(path.join(root, file));
    assert.ok(source, 'Missing JavaScript source ' + file);
    visit(source);
  }
  const report = compilerReport('TypeScript checkJs', definitions, calls);
  report.sites.push(...rejected);
  const publishedCalls = calls.map(({ file, start, end, from, id, member, alias }) => ({
    file,
    start,
    end,
    caller: from,
    target: id,
    ...(member && { member }),
    ...(alias && { alias }),
  }));
  return { ...report, diagnostics, publishedCalls };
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
        jsx: 'preserve',
        types: [],
      },
    }),
  };
  for (const file of files) {
    const source = path.join(root, file);
    inputs[source] = readFileSync(source, 'utf8');
  }
  const api = new API({ cwd: root });
  try {
    const snapshot = api.createSnapshot({
      openProjects: [config],
      fileSystem: createFileSystemWithLib(Object.entries(inputs)),
    });
    const project = snapshot.getConfiguredProject(config);
    assert.ok(project, 'Failed to open ' + config);
    return collect(project, fixture);
  } finally {
    api.close();
  }
}

export function javascriptGraphReport(root, names, files) {
  return graphReport(root, names, files, { includeSites: true });
}

export function checkJavaScriptPublications({ publishedCalls }, { edges, freeCallSites }) {
  assert.ok(Array.isArray(freeCallSites), 'Missing JavaScript free-call sites');
  comparePublishedCalls(
    publishedCalls,
    edges.map(({ from, to, site }) => ({ ...site, caller: from, target: to })),
    freeCallSites,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await checkProjects(
    projects,
    javascriptReport,
    javascriptGraphReport,
    checkJavaScriptPublications,
  );
}
