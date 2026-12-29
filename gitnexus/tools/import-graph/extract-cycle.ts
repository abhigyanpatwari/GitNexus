/** Generate a reviewable cross-file patch. ESLint fixes can only touch the linted file. */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as t from '@babel/types';
import { gitExecutableAbsolute } from '../../src/storage/git.js';
import {
  collectDescendants,
  identifierNames,
  nodeEnd,
  nodeStart,
  nodeText,
  parseTypeScript,
} from '../parse-typescript-source.js';
import { analyse, diskGraph, overlay } from './editor.js';
import { describeCycle, describeEdge, resolveRelative } from './source-import-graph.js';
import { canSkipInitialization, type Edit } from './cycle-fixes.js';

// stripInternal can erase a moved export. Rebuilding a type import can
// also discard a suppression inside its specifier list or before its source.
function hasDirective(statement: t.Statement, rebuiltText = '') {
  const suppression = /@ts-(?:expect-error|ignore)\b/;
  return (
    suppression.test(rebuiltText) ||
    statement.leadingComments?.some(
      ({ value }) => value.includes('@internal') || suppression.test(value),
    )
  );
}

function exportedFunction(statement: t.Statement, name: string) {
  if (!t.isExportNamedDeclaration(statement) || hasDirective(statement)) return false;
  const decl = statement.declaration;
  if (t.isFunctionDeclaration(decl)) return decl.id?.name === name && !!decl.body;
  if (!t.isVariableDeclaration(decl, { kind: 'const' }) || decl.declarations.length !== 1)
    return false;
  const [binding] = decl.declarations;
  return t.isIdentifier(binding.id, { name }) && t.isArrowFunctionExpression(binding.init);
}

/** Reject references to local bindings, including types Babel omits from its binding list. */
function independent(statement: t.Statement, used: Set<string>) {
  const decl = t.isExportNamedDeclaration(statement) ? statement.declaration : statement;
  if (!decl) return false;
  if (
    (t.isTSInterfaceDeclaration(decl) || t.isTSTypeAliasDeclaration(decl)) &&
    used.has(decl.id.name)
  )
    return false;
  return !Object.keys(t.getOuterBindingIdentifiers(decl)).some((id) => used.has(id));
}

function typeName(s: t.ImportDeclaration['specifiers'][number], statement: t.ImportDeclaration) {
  if (!t.isImportSpecifier(s) || !t.isIdentifier(s.imported)) return;
  if (statement.importKind !== 'type' && s.importKind !== 'type') return;
  return s.imported.name === s.local.name ? s.local.name : `${s.imported.name} as ${s.local.name}`;
}

function dependencies(body: t.Statement[], move: t.Statement, text: string, name: string) {
  const nodes = collectDescendants(move);
  if (nodes.some((n) => t.isMetaProperty(n) || t.isImportExpression(n))) return;
  const used = identifierNames(nodes);
  if (['eval', 'require', '__filename', '__dirname'].some((name) => used.has(name))) return;
  const others = body.filter((s) => s !== move && !t.isImportDeclaration(s));
  if (!others.every((s) => independent(s, used))) return;
  const remaining = others.flatMap((statement) => collectDescendants(statement));
  const retained = identifierNames(remaining);
  // A re-export cannot serve direct eval. A local import is read-only, even
  // when a nested function assigns through a pattern or a loop target.
  const writes = remaining.filter(
    (node) =>
      t.isAssignmentExpression(node) || t.isUpdateExpression(node) || t.isForXStatement(node),
  );
  if (retained.has('eval') || Object.hasOwn(t.getAssignmentIdentifiers(writes), name)) return;
  const imports: string[] = [];
  const removals: Edit[] = [];
  for (const statement of body.filter((s) => t.isImportDeclaration(s))) {
    if (!statement.specifiers.length) return;
    const needed = statement.specifiers.filter((s) => used.has(s.local.name));
    if (!needed.length) continue;
    const names = needed.map((s) => typeName(s, statement));
    if (
      !names.every(Boolean) ||
      statement.attributes?.length ||
      hasDirective(statement, nodeText(text, statement))
    )
      return;
    imports.push(`import type { ${names.join(', ')} } from ${nodeText(text, statement.source)};`);
    if (needed.every((s) => retained.has(s.local.name))) continue;
    // Leave a partially used import alone for a human to split.
    if (
      needed.length !== statement.specifiers.length ||
      needed.some((s) => retained.has(s.local.name))
    )
      return;
    const end = nodeEnd(statement);
    const newline = /^\r?\n/.exec(text.slice(end))?.[0] ?? '';
    removals.push({ start: nodeStart(statement), end: end + newline.length, text: '' });
  }
  return { imports, removals, retained };
}

function extract(file: string, text: string, name: string) {
  const { program, comments } = parseTypeScript(file, text, 'module').ast;
  // A directive can cover a single line or a region starting before the export.
  if (comments?.some(({ value }) => value.includes('@ts-nocheck') || /^\s*eslint\b/.test(value)))
    return;
  const move = program.body.find((s) => exportedFunction(s, name));
  if (!move) return;
  const deps = dependencies(program.body, move, text, name);
  if (!deps) return;
  const comment = move.leadingComments?.at(-1);
  const start =
    comment?.type === 'CommentBlock' && comment.value.startsWith('*')
      ? (comment.start ?? nodeStart(move))
      : nodeStart(move);
  const end = nodeEnd(move);
  const shared = file.replace(/\.ts$/, '-shared.ts');
  const specifier = './' + path.posix.basename(shared, '.ts') + '.js';
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const contents = [...deps.imports, text.slice(start, end), ''].join(eol);
  const replacement = deps.retained.has(name)
    ? `import { ${name} } from '${specifier}';${eol}export { ${name} };`
    : `export { ${name} } from '${specifier}';`;
  const edits = [...deps.removals, { start, end, text: replacement }];
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
  }
  return { shared, contents, text, specifier };
}

function propose(
  root: string,
  graph: ReturnType<typeof diskGraph>,
  source: string,
  target: string,
) {
  if (source === target || !/^[\w./-]+\.ts$/.test(target)) return;
  const caller = graph.byFile.get(source);
  const callee = graph.byFile.get(target);
  if (!caller || !callee) return;
  const sites = caller.sites.filter((s) => s.target === target && s.kind === 'static');
  const [site] = sites;
  if (sites.length !== 1 || site.imported?.length !== 1 || !/^[\w./-]+\.js$/.test(site.specifier))
    return;
  if (!canSkipInitialization(graph.byFile, target, { file: source, before: site.start })) return;
  const result = extract(target, callee.text, site.imported[0]);
  if (!result || existsSync(path.join(root, result.shared.replace(/\.ts$/, '.js')))) return;
  if (resolveRelative(root, target, result.specifier, graph.sourceFiles)) return;
  const sourceText =
    caller.text.slice(0, site.start + 1) +
    site.specifier.replace(/\.js$/, '-shared.js') +
    caller.text.slice(site.end - 1);
  return new Map([
    [source, sourceText],
    [target, result.text],
    [result.shared, result.contents],
  ]);
}

/** A new source must not shadow a package entry, JSON file or declaration used elsewhere. */
function keepsTargets(
  graph: ReturnType<typeof diskGraph>,
  changes: ReadonlyMap<string, string>,
  live: ReturnType<typeof overlay>['live'],
) {
  const shared = [...changes.keys()].find((file) => !graph.byFile.has(file));
  if (!shared) return false;
  // Exactly the redirected import and the original module's re-export may point here.
  for (const [file, entry] of live) {
    if (changes.has(file) && entry.unresolvedSpecifiers.length) return false;
    const expected = changes.has(file) && file !== shared ? 1 : 0;
    if (entry.sites.filter((s) => s.target === shared).length !== expected) return false;
  }
  return true;
}

/** Propose one independent extraction at a time. The shared graph checks the full edit. */
export function previewExtraction(
  root: string,
  graph: ReturnType<typeof diskGraph> = diskGraph(root),
): Map<string, string> {
  const before = analyse(root, graph.sourceFiles, graph.byFile);
  if (before.cycleError) throw before.cycleError;
  const cycles = new Set([...before.cycles.keys()].map((cycle) => describeCycle(cycle)));
  const violations = new Set(before.violations.map((edge) => describeEdge(edge)));
  for (const cut of before.extractionCandidates()) {
    if (cut.protected || cut.cycles.every((cycle) => before.cycles.get(cycle)?.edits)) continue;
    const changes = propose(root, graph, cut.source, cut.target);
    if (!changes) continue;
    const { analysis, live } = overlay(root, graph, changes);
    if (analysis.cycleError || analysis.cycles.size >= cycles.size) continue;
    if ([...analysis.cycles.keys()].some((c) => !cycles.has(describeCycle(c)))) continue;
    if (!keepsTargets(graph, changes, live)) continue;
    if (!analysis.violations.some((e) => !violations.has(describeEdge(e)))) return changes;
  }
  return new Map();
}

export function extractionPatch(root: string): string {
  const graph = diskGraph(root);
  const changes = previewExtraction(root, graph);
  if (!changes.size) return '';
  const git = gitExecutableAbsolute();
  if (!git) throw new Error('Generating an import cycle patch requires Git');
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'import-cycle-'));
  try {
    const before = graph.byFile;
    for (const [file, text] of changes) {
      for (const [dir, contents] of [
        ['before', before.get(file)?.text],
        ['after', text],
      ] as const) {
        if (contents === undefined) continue;
        const full = path.join(tmp, dir, 'gitnexus', 'src', file);
        mkdirSync(path.dirname(full), { recursive: true });
        writeFileSync(full, contents);
      }
    }
    const diff = spawnSync(
      git,
      [
        'diff',
        '--no-index',
        '--no-ext-diff',
        '--no-textconv',
        '--no-renames',
        '--no-prefix',
        '--no-color',
        'before',
        'after',
      ],
      {
        cwd: tmp,
        encoding: 'utf8',
      },
    );
    if (diff.status !== 1) throw diff.error ?? new Error(diff.stderr);
    return diff.stdout;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const entry = process.argv[1];
if (
  entry &&
  existsSync(entry) &&
  realpathSync.native(entry) === realpathSync.native(import.meta.filename)
) {
  const patch = extractionPatch(path.resolve(import.meta.dirname, '../../src'));
  if (patch) process.stdout.write(patch);
  else console.error('No independent function to extract from a new cycle.');
}
