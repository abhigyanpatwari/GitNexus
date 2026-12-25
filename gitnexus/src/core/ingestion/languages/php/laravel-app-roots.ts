/**
 * Admit Laravel applications by `artisan` + root `composer.json` requiring
 * `laravel/framework`. Skips plain PHP trees and nested non-Laravel composers.
 */
import type { ParsedImport } from 'gitnexus-shared';
import { directoryOf } from '../../scope-resolution/utils/name-fallback-visibility.js';
import { readSafeBounded } from '../../../group/extractors/fs-utils.js';
import { getPhpParser } from './query.js';
import { ParseTimeoutError, parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { logger } from '../../../logger.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { foldPhpStringLiteral } from '../../route-extractors/laravel.js';
import { asciiLowerCase, phpTypeFqn, type PhpNameContext } from './qualified-function.js';
import { splitNamespaceUseDeclaration } from './import-decomposer.js';
import { interpretPhpImport } from './interpret.js';
import { normalizeQualifiedName } from '../../utils/qualified-name.js';

const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
export const LARAVEL_FRAMEWORK_PACKAGE = 'laravel/framework';
const ARTISAN = 'artisan';
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const PHP_CLASS_FQN_STRING_RE =
  /^\\?(?:[A-Za-z_\u0080-\u{10FFFF}][A-Za-z0-9_\u0080-\u{10FFFF}]*\\)*[A-Za-z_\u0080-\u{10FFFF}][A-Za-z0-9_\u0080-\u{10FFFF}]*$/u;

export interface AdmittedLaravelApp {
  readonly root: string;
  /** Normalized provider FQCN keys (`asciiLowerCase(normalizeQualifiedName(...))`). */
  readonly registeredProviders: ReadonlySet<string>;
}

export interface PhpNamespaceImportBlock {
  readonly start: number;
  readonly end: number;
  readonly namespace: string;
  readonly imports: ParsedImport[];
}

export function normalizeLaravelFqn(fqn: string): string {
  return asciiLowerCase(normalizeQualifiedName(fqn.replace(/^\\+/, '')));
}

/** Decode a PHP string literal/concatenation and reject empty or control-character strings. */
export function decodeSafePhpString(node: SyntaxNode | null | undefined): string | null {
  const value = foldPhpStringLiteral(node);
  if (value === null || value === '' || CONTROL_CHAR_RE.test(value)) return null;
  return value;
}

/** Top-level `return [...];` array (skips returns inside `if` branches or closures). */
export function findTopLevelReturnArray(root: SyntaxNode): SyntaxNode | null {
  const findInStatements = (statements: readonly (SyntaxNode | null)[]): SyntaxNode | null => {
    for (const stmt of statements) {
      if (stmt === null) continue;
      if (stmt.type === 'return_statement') {
        return stmt.namedChildren.find((c) => c?.type === 'array_creation_expression') ?? null;
      }
      if (stmt.type === 'namespace_definition') {
        const body = stmt.childForFieldName('body');
        if (body !== null) {
          const found = findInStatements(body.namedChildren);
          if (found !== null) return found;
        }
      }
    }
    return null;
  };
  return findInStatements(root.namedChildren);
}

function appendImportsFromNode(stmt: SyntaxNode, imports: ParsedImport[]): void {
  if (stmt.type !== 'namespace_use_declaration') return;
  for (const match of splitNamespaceUseDeclaration(stmt)) {
    const parsed = interpretPhpImport(match);
    if (parsed) imports.push(parsed);
  }
}

/** Build namespace-scoped import blocks for braced and statement-form PHP files. */
export function computePhpNamespaceImportBlocks(root: SyntaxNode): PhpNamespaceImportBlock[] {
  const blocks: PhpNamespaceImportBlock[] = [];
  let current: PhpNamespaceImportBlock = {
    start: root.startIndex,
    end: root.endIndex,
    namespace: '',
    imports: [],
  };
  blocks.push(current);
  for (const statement of root.namedChildren) {
    if (statement.type !== 'namespace_definition') {
      appendImportsFromNode(statement, current.imports);
      continue;
    }
    const name = statement.childForFieldName('name')?.text.trim() ?? '';
    const body = statement.childForFieldName('body');
    if (body !== null) {
      const block: PhpNamespaceImportBlock = {
        start: body.startIndex,
        end: body.endIndex,
        namespace: name,
        imports: [],
      };
      for (const inner of body.namedChildren) {
        appendImportsFromNode(inner, block.imports);
      }
      blocks.push(block);
    } else {
      current = { ...current, end: statement.startIndex };
      blocks[blocks.length - 1] = current;
      current = {
        start: statement.endIndex,
        end: root.endIndex,
        namespace: name,
        imports: [],
      };
      blocks.push(current);
    }
  }
  return blocks;
}

export function phpNameContextAt(
  node: SyntaxNode,
  blocks: readonly PhpNamespaceImportBlock[],
): PhpNameContext {
  let found: PhpNamespaceImportBlock | undefined;
  for (const block of blocks) {
    if (node.startIndex < block.start || node.startIndex >= block.end) continue;
    if (found === undefined || block.end - block.start < found.end - found.start) found = block;
  }
  const active = found ?? blocks[0];
  return { namespace: active?.namespace ?? '', imports: active?.imports ?? [] };
}

export function resolvePhpTypeName(text: string, ctx: PhpNameContext): string | null {
  const trimmed = text.trim();
  const lower = asciiLowerCase(trimmed);
  if (lower === 'self' || lower === 'static' || lower === 'parent') return null;
  const fqn = phpTypeFqn(trimmed, ctx);
  return fqn ?? null;
}

export function resolvePhpClassConstantFqn(
  node: SyntaxNode | null | undefined,
  ctx: PhpNameContext,
): string | null {
  if (node === null || node === undefined) return null;
  if (node.type === 'class_constant_access_expression') {
    const scope = node.childForFieldName('class') ?? node.namedChildren[0];
    const constName = node.childForFieldName('name') ?? node.namedChildren[1];
    if (scope === null || scope === undefined || constName === null || constName === undefined) {
      return null;
    }
    if (asciiLowerCase(constName.text.trim()) !== 'class') return null;
    if (scope.type === 'qualified_name' || scope.type === 'name') {
      return resolvePhpTypeName(scope.text, ctx);
    }
    return null;
  }
  if (node.type === 'scoped_call_expression') {
    const scope = node.childForFieldName('scope') ?? node.namedChildren[0];
    const constName = node.childForFieldName('name');
    if (scope === null || constName === null) return null;
    if (asciiLowerCase(constName.text.trim()) !== 'class') return null;
    if (scope.type === 'qualified_name' || scope.type === 'name') {
      return resolvePhpTypeName(scope.text, ctx);
    }
  }
  return null;
}

export async function composerRequiresLaravel(repoPath: string, appRoot: string): Promise<boolean> {
  const rel = appRoot === '' ? 'composer.json' : `${appRoot}/composer.json`;
  const raw = await readSafeBounded(repoPath, rel, MAX_CONFIG_BYTES);
  if (raw === null) return false;
  try {
    const json = JSON.parse(raw) as {
      require?: Record<string, string>;
      'require-dev'?: Record<string, string>;
    };
    const packages = { ...json.require, ...json['require-dev'] };
    return Object.prototype.hasOwnProperty.call(packages, LARAVEL_FRAMEWORK_PACKAGE);
  } catch {
    return false;
  }
}

function providerClassFqnsFromArrayNode(
  array: SyntaxNode | null,
  blocks: readonly PhpNamespaceImportBlock[],
): string[] {
  if (array === null || array.type !== 'array_creation_expression') return [];
  const out: string[] = [];
  for (const el of array.namedChildren) {
    if (el === null || el.type !== 'array_element_initializer') continue;
    const keyNode = el.childForFieldName('key');
    const value =
      el.childForFieldName('value') ??
      el.namedChildren.find((c) => c !== null && c !== keyNode && c.type !== 'name');
    if (value === null || value === undefined) continue;
    const ctx = phpNameContextAt(value, blocks);
    const classRef = resolvePhpClassConstantFqn(value, ctx);
    if (classRef !== null) {
      out.push(classRef);
      continue;
    }
    const lit = decodeSafePhpString(value);
    if (lit !== null && PHP_CLASS_FQN_STRING_RE.test(lit)) {
      const stripped = lit.replace(/^\\+/, '');
      const lower = asciiLowerCase(stripped);
      if (lower !== 'self' && lower !== 'static' && lower !== 'parent') {
        out.push(stripped);
      }
    }
  }
  return out;
}

function providersArrayFromConfigApp(rootArray: SyntaxNode): SyntaxNode | null {
  let providersArray: SyntaxNode | null = null;
  for (const el of rootArray.namedChildren) {
    if (el === null || el.type !== 'array_element_initializer') continue;
    const keyNode = el.childForFieldName('key') ?? el.firstNamedChild;
    if (decodeSafePhpString(keyNode) !== 'providers') continue;
    const valueNode =
      el.childForFieldName('value') ?? el.namedChildren.find((c) => c !== null && c !== keyNode);
    providersArray = valueNode?.type === 'array_creation_expression' ? valueNode : null;
  }
  return providersArray;
}

function parsePhpSafeOrNull(source: string, label: string) {
  const php = source.trimStart().startsWith('<?') ? source : `<?php\n${source}`;
  try {
    return parseSourceSafe(getPhpParser(), php, undefined, undefined, label);
  } catch (error) {
    if (!(error instanceof ParseTimeoutError)) throw error;
    logger.warn({ file: label }, 'PHP parse timed out; skipping Laravel provider config');
    return null;
  }
}

export async function readRegisteredProviderFqns(
  repoPath: string,
  appRoot: string,
  admittedPaths: ReadonlySet<string>,
): Promise<Set<string>> {
  const providers = new Set<string>();
  const bootstrapRel = (
    appRoot === '' ? 'bootstrap/providers.php' : `${appRoot}/bootstrap/providers.php`
  ).replaceAll('\\', '/');
  if (admittedPaths.has(bootstrapRel)) {
    const raw = await readSafeBounded(repoPath, bootstrapRel, MAX_CONFIG_BYTES);
    if (raw !== null) {
      const tree = parsePhpSafeOrNull(raw, bootstrapRel);
      if (tree !== null) {
        const blocks = computePhpNamespaceImportBlocks(tree.rootNode);
        const rootArray = findTopLevelReturnArray(tree.rootNode);
        for (const fqn of providerClassFqnsFromArrayNode(rootArray, blocks)) {
          providers.add(normalizeLaravelFqn(fqn));
        }
      }
    }
  }

  const configAppRel = (appRoot === '' ? 'config/app.php' : `${appRoot}/config/app.php`).replaceAll(
    '\\',
    '/',
  );
  if (admittedPaths.has(configAppRel)) {
    const raw = await readSafeBounded(repoPath, configAppRel, MAX_CONFIG_BYTES);
    if (raw !== null) {
      const tree = parsePhpSafeOrNull(raw, configAppRel);
      if (tree !== null) {
        const blocks = computePhpNamespaceImportBlocks(tree.rootNode);
        const rootArray = findTopLevelReturnArray(tree.rootNode);
        const providersArray = rootArray === null ? null : providersArrayFromConfigApp(rootArray);
        for (const fqn of providerClassFqnsFromArrayNode(providersArray, blocks)) {
          providers.add(normalizeLaravelFqn(fqn));
        }
      }
    }
  }

  return providers;
}

export function collectComposerRoots(allPaths: readonly string[]): Set<string> {
  const candidateRoots = new Set<string>();
  for (const rawPath of allPaths) {
    const filePath = rawPath.replaceAll('\\', '/');
    if (filePath === 'composer.json' || filePath.endsWith('/composer.json')) {
      candidateRoots.add(directoryOf(filePath));
    }
  }
  return candidateRoots;
}

export async function discoverAdmittedLaravelApps(
  repoPath: string,
  allPaths: readonly string[],
): Promise<Map<string, AdmittedLaravelApp>> {
  const pathSet = new Set(allPaths.map((p) => p.replaceAll('\\', '/')));
  const candidateRoots = collectComposerRoots(allPaths);
  const admitted = new Map<string, AdmittedLaravelApp>();
  for (const root of candidateRoots) {
    const artisanRel = root === '' ? ARTISAN : `${root}/${ARTISAN}`;
    if (!pathSet.has(artisanRel)) continue;
    if (!(await composerRequiresLaravel(repoPath, root))) continue;
    const registeredProviders = await readRegisteredProviderFqns(repoPath, root, pathSet);
    admitted.set(root, { root, registeredProviders });
  }
  return admitted;
}

const ROOT_LARAVEL_PREFIXES = [
  'app/',
  'bootstrap/',
  'config/',
  'database/',
  'resources/',
  'routes/',
] as const;

export function phpFileInAppRoot(filePath: string, appRoot: string): boolean {
  const normalized = filePath.replaceAll('\\', '/');
  let relative: string;
  if (appRoot === '') {
    relative = normalized;
  } else {
    const normalizedRoot = appRoot.replaceAll('\\', '/').replace(/\/+$/, '');
    if (!normalized.startsWith(`${normalizedRoot}/`)) return false;
    relative = normalized.slice(normalizedRoot.length + 1);
  }
  return (
    ROOT_LARAVEL_PREFIXES.some((prefix) => relative.startsWith(prefix)) || relative === ARTISAN
  );
}
