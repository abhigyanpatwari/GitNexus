import type { SyntaxNode } from 'tree-sitter';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import type { CypherExecutor } from '../contract-extractor.js';
import type { GroupManifestLink, ContractRole } from '../types.js';
import { getPythonParser } from '../../ingestion/languages/python/query.js';
import { getMaxFileSizeBytes } from '../../ingestion/utils/max-file-size.js';
import {
  ParseTimeoutError,
  parseHadErrors,
  parseSourceSafe,
} from '../../tree-sitter/safe-parse.js';
import {
  shouldIgnorePath,
  loadIgnoreRules,
  isHardcodedIgnoredDirectoryAtPath,
} from '../../../config/ignore-service.js';
import { readSafeBounded } from './fs-utils.js';

import { logger } from '../../logger.js';

interface PythonPackageMeta {
  name: string;
  importName: string;
  groupPath: string;
  repoPath: string;
  workspaceDeps: string[];
}

interface ImportedSymbol {
  importName: string;
  symbolName: string;
}

async function parsePythonManifest(
  repoPath: string,
): Promise<{ name: string; importName: string; deps: string[] } | null> {
  const pyprojectPath = path.join(repoPath, 'pyproject.toml');
  let content: string | null = null;
  try {
    content = await fs.readFile(pyprojectPath, 'utf-8');
  } catch {
    // fall through to setup.py
  }

  if (content) return parsePyproject(content);

  const setupPyPath = path.join(repoPath, 'setup.py');
  try {
    content = await fs.readFile(setupPyPath, 'utf-8');
  } catch {
    return null;
  }
  return parseSetupPy(content, setupPyPath);
}

function parsePyproject(
  content: string,
): { name: string; importName: string; deps: string[] } | null {
  let project;
  try {
    project = parseToml(content).project;
  } catch {
    return null;
  }
  if (
    !project ||
    typeof project !== 'object' ||
    !('name' in project) ||
    typeof project.name !== 'string'
  )
    return null;
  const deps = new Set<string>();
  function collect(list: unknown) {
    if (!Array.isArray(list)) return;
    for (const spec of list) {
      if (typeof spec === 'string') deps.add(extractPepName(spec));
    }
  }
  collect(project.dependencies);
  const optional = project['optional-dependencies'];
  if (optional && typeof optional === 'object') {
    for (const list of Object.values(optional)) collect(list);
  }
  return { name: project.name, importName: toPythonImportName(project.name), deps: [...deps] };
}

function setupNames(root: SyntaxNode): Set<string> {
  const names = new Set(['setup', 'setuptools.setup', 'distutils.core.setup']);
  const modules = new Set(['setuptools', 'distutils.core']);
  for (const node of root.descendantsOfType(['aliased_import', 'dotted_name'])) {
    const imported = node.childForFieldName('name')?.text ?? node.text;
    const alias = node.childForFieldName('alias')?.text ?? imported;
    const from = node.parent?.childForFieldName('module_name')?.text;
    if (
      (node.parent?.type === 'import_statement' && modules.has(imported)) ||
      (from === 'distutils' && imported === 'core')
    )
      names.add(`${alias}.setup`);
    if (from && modules.has(from) && imported === 'setup') names.add(alias);
  }
  return names;
}

const REQUIREMENT_BOUNDARY = /[[><=!~;]/;

function setupLiteralParts(value: SyntaxNode) {
  const pending = [value];
  const parts: SyntaxNode[] = [];
  for (let node = pending.pop(); node; node = pending.pop()) {
    if (node.type === 'comment') continue;
    if (
      node.type === 'concatenated_string' ||
      node.type === 'parenthesized_expression' ||
      (node.type === 'binary_operator' && node.childForFieldName('operator')?.text === '+')
    ) {
      const children = node.namedChildren;
      for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]);
    } else {
      parts.push(node);
    }
  }
  return parts;
}

function setupStringContent(fragment: SyntaxNode) {
  const text = fragment.text;
  let start = 0;
  let value = '';
  // Only remove continuations the Python grammar marked as escapes. A
  // backslash and newline in a raw string are part of the value.
  for (const child of fragment.namedChildren) {
    if (child.type !== 'escape_sequence' || !/^\\\r?\n$/.test(child.text)) continue;
    value += text.slice(start, child.startIndex - fragment.startIndex);
    start = child.endIndex - fragment.startIndex;
  }
  return value + text.slice(start);
}

function setupLiteral(value: SyntaxNode | null | undefined, requirement = false) {
  if (!value) return;
  const parts = setupLiteralParts(value);
  if (parts.some((part) => part.type !== 'string' || !/^[ruf]*['"]/i.test(part.text))) return;
  let text = '';
  for (const fragment of parts.flatMap((part) => part.namedChildren)) {
    if (fragment.type === 'string_content') text += setupStringContent(fragment);
    // An interpolation after a version or extras delimiter cannot change the
    // package name. Never guess a name containing an interpolation.
    if (fragment.type === 'interpolation')
      return requirement && REQUIREMENT_BOUNDARY.test(text) ? text.trim() : undefined;
  }
  return text.trim();
}

function expandedSetupArguments(splat: SyntaxNode, assignments: Map<string, SyntaxNode>) {
  let args = splat.firstNamedChild;
  if (args?.type === 'identifier') args = assignments.get(args.text);
  if (args?.type === 'dictionary') return args.namedChildren;
  if (args?.type === 'call' && args.childForFieldName('function')?.text === 'dict') {
    return args.childForFieldName('arguments')?.namedChildren ?? [];
  }
  return [];
}

type SetupInvocation = { call: SyntaxNode; locals: ReadonlySet<string> };

// An assignment anywhere in the wrapper binds a local name, even when the
// branch that supplied its value isn't known at the setup call.
function wrapperLocals(scope: SyntaxNode) {
  const params = scope.childForFieldName('parameters')?.namedChildren ?? [];
  const locals = new Set(
    params.map((param) => (param.childForFieldName('name') ?? param.firstNamedChild ?? param).text),
  );
  for (const assignment of scope.descendantsOfType(['assignment', 'augmented_assignment'])) {
    const name = assignment.childForFieldName('left');
    if (name?.type !== 'identifier') continue;
    const owner = assignment.closest(['function_definition', 'class_definition', 'lambda']);
    if (owner?.id === scope.id) locals.add(name.text);
  }
  return locals;
}

function listMutation(call: SyntaxNode) {
  if (call.type !== 'call' || call.parent?.type !== 'expression_statement') return;
  const fn = call.childForFieldName('function');
  const receiver = fn?.childForFieldName('object');
  const method = fn?.childForFieldName('attribute')?.text;
  if (receiver?.type !== 'identifier' || !method) return;
  if (['append', 'extend', 'insert', 'clear', 'pop', 'remove'].includes(method))
    return { receiver, method };
}

function collectAssignments(
  statement: SyntaxNode,
  assignments: Map<string, SyntaxNode>,
  locals?: ReadonlySet<string>,
) {
  for (let s = statement.previousNamedSibling; s; s = s.previousNamedSibling) {
    const expr = s.firstNamedChild;
    if (!expr) continue;
    const mutation = listMutation(expr);
    if (!mutation && expr.type !== 'assignment' && expr.type !== 'augmented_assignment') continue;
    // Keep the operation so dependencyItems can inspect the prior list.
    const value = expr.type === 'assignment' ? expr.childForFieldName('right') : expr;
    const name = mutation?.receiver ?? expr.childForFieldName('left');
    if (name?.type !== 'identifier' || !value) continue;
    if (!assignments.has(name.text) && !locals?.has(name.text)) assignments.set(name.text, value);
  }
}

function setupAssignments(setup: SyntaxNode, invocation?: SetupInvocation) {
  const assignments = new Map<string, SyntaxNode>();
  let locals: ReadonlySet<string> | undefined;
  // Walk backwards through the enclosing blocks, including a main guard.
  // Assignments in sibling branches cannot supply a value here.
  let node: SyntaxNode | null = setup;
  while (node) {
    if (invocation && node.type === 'function_definition') {
      // Locals and parameters win. Global names are looked up at the call.
      locals = invocation.locals;
      node = invocation.call;
    }
    if (node.parent?.type === 'module' || node.parent?.type === 'block')
      collectAssignments(node, assignments, locals);
    node = node.parent;
  }
  return assignments;
}

function setupArguments(setup: SyntaxNode, invocation?: SetupInvocation) {
  const assignments = setupAssignments(setup, invocation);
  const values = new Map<string, SyntaxNode>();
  const args = setup.childForFieldName('arguments')?.namedChildren ?? [];
  const expanded = args.flatMap((arg) =>
    arg.type === 'dictionary_splat' ? expandedSetupArguments(arg, assignments) : [arg],
  );
  for (const arg of expanded) {
    const key = arg.childForFieldName('name')?.text ?? setupLiteral(arg.childForFieldName('key'));
    const value = arg.childForFieldName('value');
    if (key && value)
      values.set(key, value.type === 'identifier' ? (assignments.get(value.text) ?? value) : value);
  }
  return values;
}

function* mutationItems(call: SyntaxNode, pending: SyntaxNode[]) {
  const mutation = listMutation(call);
  // clear empties the list. For pop and remove the surviving entries may
  // depend on runtime values, so stop at that mutation.
  if (!mutation || !['append', 'extend', 'insert'].includes(mutation.method)) return;
  pending.push(mutation.receiver);
  const args = call
    .childForFieldName('arguments')
    ?.namedChildren.filter((arg) => arg.type !== 'comment');
  const added = args?.[mutation.method === 'insert' ? 1 : 0];
  if (!added) return;
  if (mutation.method === 'extend') pending.push(added);
  else yield added;
}

function* dependencyItems(
  value: SyntaxNode | undefined,
  invocation?: SetupInvocation,
): Iterable<SyntaxNode> {
  const pending = value ? [value] : [];
  const visited = new Set<number>();
  for (let node = pending.pop(); node; node = pending.pop()) {
    if (visited.has(node.id)) continue;
    visited.add(node.id);
    if (node.type === 'list' || node.type === 'tuple') yield* node.namedChildren;
    else if (node.type === 'call') yield* mutationItems(node, pending);
    else if (node.type === 'identifier') {
      const assigned = setupAssignments(node, invocation).get(node.text);
      if (assigned) pending.push(assigned);
    } else if (
      node.type === 'parenthesized_expression' ||
      ['+', '+='].includes(node.childForFieldName('operator')?.text ?? '')
    ) {
      for (const child of node.namedChildren) pending.push(child);
    }
  }
}

// setup.py often puts the setup call in main() and invokes it from a main
// guard. Only consider a top-level wrapper we actually see being called.
function invokedSetupWrappers(root: SyntaxNode) {
  const definitions = new Map<string, number>();
  const invoked = new Map<number, SyntaxNode>();
  const fields: Record<string, string> = {
    function_definition: 'name',
    call: 'function',
    assignment: 'left',
  };
  for (const node of root.descendantsOfType(Object.keys(fields))) {
    if (node.closest(['class_definition', 'function_definition', 'lambda'])) continue;
    const target = node.childForFieldName(fields[node.type]);
    if (target?.type !== 'identifier') continue;
    if (node.type === 'function_definition') {
      definitions.set(target.text, node.id);
    } else if (node.type === 'assignment') {
      definitions.delete(target.text);
    } else {
      const id = definitions.get(target.text);
      if (id !== undefined && !invoked.has(id)) invoked.set(id, node);
    }
  }
  return invoked;
}

function setupRequirements(value: SyntaxNode | undefined, invocation?: SetupInvocation) {
  const deps = new Set<string>();
  for (const item of dependencyItems(value, invocation)) {
    const spec = setupLiteral(item, true);
    if (spec) deps.add(extractPepName(spec));
  }
  return [...deps];
}

function parseSetupPy(
  content: string,
  file: string,
): { name: string; importName: string; deps: string[] } | null {
  let tree;
  try {
    tree = parseSourceSafe(getPythonParser(), content, undefined, undefined, file);
  } catch (error) {
    if (error instanceof ParseTimeoutError) {
      logger.warn(
        { file, budgetMs: error.budgetMs },
        'Skipping package after setup.py parse timeout',
      );
      return null;
    }
    throw error;
  }
  const names = setupNames(tree.rootNode);
  const wrappers = invokedSetupWrappers(tree.rootNode);
  for (const call of tree.rootNode.descendantsOfType('call')) {
    const fn = call.childForFieldName('function')?.text;
    if (!fn || !names.has(fn)) continue;
    const scope = call.closest(['class_definition', 'function_definition', 'lambda']);
    const site = scope && wrappers.get(scope.id);
    if (scope && !site) continue;
    const invocation = scope && site ? { call: site, locals: wrapperLocals(scope) } : undefined;
    const args = setupArguments(call, invocation);
    const name = setupLiteral(args.get('name'));
    if (!name) continue;
    const deps = setupRequirements(args.get('install_requires'), invocation);
    return { name, importName: toPythonImportName(name), deps };
  }
  return null;
}

function extractPepName(spec: string): string {
  return spec.split(REQUIREMENT_BOUNDARY)[0].trim();
}

function toPythonImportName(name: string): string {
  return name.replace(/-/g, '_');
}

function collectFromImportNames(
  node: {
    namedChildCount: number;
    namedChild(index: number): {
      id: number;
      type: string;
      text: string;
      childForFieldName(name: string): { text: string } | null;
    } | null;
  },
  moduleNodeId: number,
): string[] {
  const symbols: string[] = [];
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (!child || child.id === moduleNodeId) continue;
    if (child.type === 'dotted_name') {
      symbols.push(child.text);
    } else if (child.type === 'aliased_import') {
      const imported = child.childForFieldName('name');
      if (imported) symbols.push(imported.text);
    }
  }
  return symbols;
}

/** Cheap skip before tree-sitter: real `from <mod>` tokens, not `fromage`. */
function hasFromImportToken(content: string): boolean {
  return /(?:^|[\s;])from\s+\S/.test(content);
}

async function scanPythonImports(
  repoPath: string,
  knownPackages: Set<string>,
): Promise<ImportedSymbol[]> {
  const results: ImportedSymbol[] = [];
  const sourceFiles = await findPythonFiles(repoPath);
  const parser = getPythonParser();
  const maxFileSizeBytes = getMaxFileSizeBytes();

  for (const relFile of sourceFiles) {
    const content = await readSafeBounded(repoPath, relFile, maxFileSizeBytes);
    if (content == null || !hasFromImportToken(content)) continue;

    let tree;
    try {
      tree = parseSourceSafe(parser, content, undefined, undefined, relFile);
    } catch (error) {
      if (error instanceof ParseTimeoutError) {
        logger.warn(
          { file: relFile },
          'python-workspace-extractor: parse timed out, skipping file',
        );
        continue;
      }
      throw error;
    }
    const degraded = parseHadErrors(tree);
    const visit = (node: (typeof tree)['rootNode']): void => {
      if (node.type !== 'import_from_statement') {
        for (let i = 0; i < node.namedChildCount; i++) {
          const child = node.namedChild(i);
          if (child) visit(child);
        }
        return;
      }

      // Error recovery can promote unclosed-docstring lookalikes into real
      // import_from_statement nodes. Keep column-0 imports; drop indented ones
      // on a degraded tree so function-local discovery stays on clean parses.
      if (degraded && node.startPosition.column > 0) return;

      const moduleNode = node.childForFieldName('module_name');
      const modulePath = moduleNode?.text;
      if (!modulePath) return;
      const rootModule = modulePath.split('.')[0];
      if (!knownPackages.has(rootModule)) return;

      for (const sym of collectFromImportNames(node, moduleNode.id)) {
        if (isPascalCase(sym)) {
          results.push({ importName: rootModule, symbolName: sym });
        }
      }
    };
    visit(tree.rootNode);
  }

  return results;
}

function isPascalCase(name: string): boolean {
  return /^[A-Z][A-Za-z0-9]*$/.test(name);
}

async function findPythonFiles(repoPath: string): Promise<string[]> {
  const results: string[] = [];
  const ig = await loadIgnoreRules(repoPath);

  async function walk(dir: string, rel: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        const childPath = path.join(dir, entry.name);
        if (shouldIgnorePath(childRel)) continue;
        if (isHardcodedIgnoredDirectoryAtPath(repoPath, childPath)) continue;
        if (ig && ig.ignores(childRel + '/')) continue;
        await walk(childPath, childRel);
      } else if (entry.name.endsWith('.py')) {
        if (shouldIgnorePath(childRel)) continue;
        if (ig && ig.ignores(childRel)) continue;
        results.push(childRel);
      }
    }
  }

  await walk(repoPath, '');
  return results;
}

export interface PythonWorkspaceResult {
  links: GroupManifestLink[];
  discoveredPackages: Map<string, PythonPackageMeta>;
}

export async function extractPythonWorkspaceLinks(
  repos: Record<string, string>,
  repoPaths: Map<string, string>,
  _dbExecutors?: Map<string, CypherExecutor>,
): Promise<PythonWorkspaceResult> {
  const packagesByImportName = new Map<string, PythonPackageMeta>();
  const packagesByGroupPath = new Map<string, PythonPackageMeta>();

  for (const [groupPath] of Object.entries(repos)) {
    const repoPath = repoPaths.get(groupPath);
    if (!repoPath) continue;

    const manifest = await parsePythonManifest(repoPath);
    if (!manifest) continue;

    const meta: PythonPackageMeta = {
      name: manifest.name,
      importName: manifest.importName,
      groupPath,
      repoPath,
      workspaceDeps: manifest.deps,
    };
    const existing = packagesByImportName.get(manifest.importName);
    if (existing) {
      logger.warn(
        `[python-workspace-extractor] duplicate package "${manifest.name}" in "${groupPath}" and "${existing.groupPath}" — skipping "${groupPath}"`,
      );
      continue;
    }
    packagesByImportName.set(manifest.importName, meta);
    packagesByGroupPath.set(groupPath, meta);
  }

  const links: GroupManifestLink[] = [];
  const seen = new Set<string>();

  for (const [, pkg] of packagesByGroupPath) {
    const normalizedDeps = pkg.workspaceDeps.map(toPythonImportName);
    const groupPkgDeps = normalizedDeps.filter((d) => packagesByImportName.has(d));
    if (groupPkgDeps.length === 0) continue;

    const imports = await scanPythonImports(pkg.repoPath, new Set(groupPkgDeps));

    for (const imp of imports) {
      const providerPkg = packagesByImportName.get(imp.importName);
      if (!providerPkg) continue;

      const qualifiedContract = `${providerPkg.name}::${imp.symbolName}`;
      const key = `${pkg.groupPath}→${providerPkg.groupPath}::${qualifiedContract}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const link: GroupManifestLink = {
        from: providerPkg.groupPath,
        to: pkg.groupPath,
        type: 'custom',
        contract: qualifiedContract,
        role: 'provider' as ContractRole,
      };
      links.push(link);
    }
  }

  return { links, discoveredPackages: packagesByGroupPath };
}
