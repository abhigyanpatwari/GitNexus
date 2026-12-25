import path from 'node:path';
import type Parser from 'tree-sitter';
import { splitRustUseDeclaration } from './import-decomposer.js';
import { rustStringValue } from './string-literal.js';
import {
  canonicalRustIdent,
  cfgOperands,
  cfgPredicate,
  isExcludedRustItem,
  outerAttributes,
  rustAttributesExcludeItem,
  rustVisibilityTokens,
} from './visibility.js';

export interface RustModuleLink {
  readonly module: string;
  readonly file: string;
  readonly inline: boolean;
  /** The out-of-line mod item in its declaring file. */
  readonly declarationStart?: number;
  /** Both conventional paths existed for this one implicit declaration. */
  readonly conflicting?: true;
}

// Built-in attributes cannot expand to new module declarations. cfg is a union:
// visiting both alternatives is conservative; cfg_attr may change a path.
const NON_EXPANDING_ATTRIBUTES = new Set([
  'cfg',
  'path',
  'allow',
  'warn',
  'deny',
  'forbid',
  'expect',
  'doc',
  'test',
  'should_panic',
  'ignore',
  'automatically_derived',
  'macro_export',
  'proc_macro',
  'proc_macro_derive',
  'proc_macro_attribute',
  'inline',
  'cold',
  'no_mangle',
  'export_name',
  'repr',
  'non_exhaustive',
  'must_use',
  'deprecated',
  'no_std',
  'no_main',
  'feature',
  'crate_type',
  'crate_name',
  'recursion_limit',
  'type_length_limit',
]);

const BUILTIN_DERIVES = new Set([
  'Clone',
  'Copy',
  'Debug',
  'Default',
  'Eq',
  'Hash',
  'Ord',
  'PartialEq',
  'PartialOrd',
]);
const EXPRESSION_MACROS = new Set([
  'print',
  'println',
  'eprint',
  'eprintln',
  'assert',
  'assert_eq',
  'assert_ne',
  'debug_assert',
  'debug_assert_eq',
  'debug_assert_ne',
  'vec',
  'format',
  'format_args',
  'write',
  'writeln',
  'panic',
  'todo',
  'unimplemented',
  'unreachable',
  'dbg',
  'matches',
]);

/** Token arguments can contain blocks/modules or further macro expansion.
 * Inspect token nodes, never strings/comments that merely mention those words. */
function hasExpandingArguments(tokens: Parser.SyntaxNode): boolean {
  for (let i = 0; i < tokens.childCount; i++) {
    const child = tokens.child(i)!;
    if (child.type === 'mod' || child.type === '#') return true;
    if (child.type === '!' && tokens.child(i - 1)?.type === 'identifier') return true;
    if (child.type === 'token_tree' && hasExpandingArguments(child)) return true;
  }
  return false;
}

function moduleName(node: Parser.SyntaxNode): string | undefined {
  const name = node.childForFieldName('name')?.text;
  return name === undefined ? undefined : canonicalRustIdent(name);
}

/** Visit every item of a file's modules: its own and its inline `mod` blocks'. */
function forEachModuleItem(
  root: Parser.SyntaxNode,
  visit: (item: Parser.SyntaxNode, module: string, container: Parser.SyntaxNode) => void,
): void {
  const pending = [{ node: root, module: '' }];
  while (pending.length > 0) {
    const { node, module } = pending.pop()!;
    for (const child of node.namedChildren) {
      if (isExcludedRustItem(child)) continue;
      visit(child, module, node);
      if (child.type !== 'mod_item') continue;
      const body = child.childForFieldName('body');
      const name = moduleName(child);
      if (body && name)
        pending.push({ node: body, module: [module, name].filter(Boolean).join('::') });
    }
  }
}

/** Public use evidence from the same AST used for membership. Keeps restricted
 * and private globs distinct without changing the shared import/cache shape. */
export function rustPublicUses(root: Parser.SyntaxNode): ReadonlySet<string> {
  const uses = new Set<string>();
  forEachModuleItem(root, (child, module) => {
    if (
      child.type !== 'use_declaration' ||
      !child.namedChildren.some(
        (part) => part.type === 'visibility_modifier' && part.text === 'pub',
      )
    )
      return;
    for (const capture of splitRustUseDeclaration(child)) {
      uses.add(
        JSON.stringify([
          module,
          capture['@import.source']?.text,
          capture['@import.kind']?.text,
          capture['@import.name']?.text,
        ]),
      );
    }
  });
  return uses;
}

/** The names a module gives its own items and imports, and the paths it globs. */
export interface RustModuleNames {
  readonly names: ReadonlySet<string>;
  readonly globs: readonly string[];
}

/** {@link RustModuleNames} of each module of a file, by inline path (`''`, `a::b`). */
export function rustModuleNames(root: Parser.SyntaxNode): ReadonlyMap<string, RustModuleNames> {
  const modules = new Map<string, { names: Set<string>; globs: string[] }>();
  const of = (module: string) => {
    let own = modules.get(module);
    if (own === undefined) {
      own = { names: new Set(), globs: [] };
      modules.set(module, own);
    }
    return own;
  };
  of('');
  forEachModuleItem(root, (child, module) => {
    const own = of(module);
    const raw = (child.childForFieldName('alias') ?? child.childForFieldName('name'))?.text;
    const name = raw === undefined ? undefined : canonicalRustIdent(raw);
    if (name) own.names.add(name);
    // An empty inline module still answers for its (absent) names.
    if (child.type === 'mod_item' && name && child.childForFieldName('body')) {
      of([module, name].filter(Boolean).join('::'));
    }
    if (child.type !== 'use_declaration') return;
    for (const capture of splitRustUseDeclaration(child)) {
      const imported = capture['@import.name']?.text;
      if (capture['@import.kind']?.text === 'wildcard') {
        own.globs.push(capture['@import.source']?.text ?? '');
      } else if (imported) own.names.add(canonicalRustIdent(imported));
    }
  });
  return modules;
}

/**
 * A glob whose target only Cargo's whole module tree names: the file reads
 * `names` as built-in macros or derives, which holds if that target supplies
 * none of them.
 */
export interface RustGlobCheck {
  /** The glob's path (`self::m`), written in the inline module `module`. */
  readonly path: string;
  readonly module: string;
  readonly names: ReadonlySet<string>;
}

export interface RustModuleDeclaration {
  readonly owner: string;
  readonly name: string;
  readonly inline: boolean;
  /** A null offset means multiple declarations led to the same Cargo link. */
  readonly declarationStart?: number | null;
  /** A single direct cfg predicate, including its outer parentheses. */
  readonly cfg?: string;
  /** File-local body offsets for scanning cfg alternatives. Multiple paths
   * can select one body, and distinct bodies can have the same module name. */
  readonly parentStart?: number;
  readonly bodyStart?: number;
  readonly path?: string;
  readonly resolvedFile?: string;
  readonly conflicting?: true;
}

/** A plain declaration searches the module directory. A path attribute
 * starts at the containing file or the enclosing inline module. */
export function childFiles(
  declaration: RustModuleDeclaration,
  childDir: string,
  attributeDir: string,
): string[] {
  if (declaration.resolvedFile !== undefined) return [declaration.resolvedFile];
  // An absolute attribute on this item or an enclosing inline module
  // cannot select a repository-relative file. Keep the declaration itself.
  if (path.win32.isAbsolute(attributeDir)) return [];
  if (declaration.path !== undefined) {
    if (path.win32.isAbsolute(declaration.path)) return [];
    return [path.posix.join(attributeDir, declaration.path)];
  }
  const dir = path.posix.join(childDir, declaration.name);
  return [`${dir}.rs`, path.posix.join(dir, 'mod.rs')];
}

export function inlineDirectory(
  decl: RustModuleDeclaration,
  at: { readonly childDir: string; readonly attributeDir: string },
): string {
  // Inline items are still in this file. Preserve an unavailable base so
  // their external children cannot fall back to the declaring directory.
  if (path.win32.isAbsolute(at.attributeDir)) return at.attributeDir;
  if (decl.path === undefined) return path.posix.join(at.childDir, decl.name);
  if (path.win32.isAbsolute(decl.path)) return decl.path;
  return path.posix.join(at.attributeDir, decl.path);
}

interface ModulePaths {
  explicit?: string;
  conditional?: string[];
  cfg?: string | null;
}

function addModulePath(
  paths: ModulePaths,
  value: Parser.SyntaxNode | null,
  conditional = false,
): boolean {
  if (!value || value.hasError) return false;
  const spec = rustStringValue(value);
  if (spec === undefined) return false;
  if (conditional) {
    paths.conditional ??= [];
    paths.conditional.push(spec);
  } else if (paths.explicit === undefined) paths.explicit = spec;
  else return false;
  return true;
}

/** Only a predicate known to be true can replace the default file. */
function collectCfgPaths(
  args: Parser.SyntaxNode | null,
  paths: ModulePaths,
  conditional = false,
): boolean {
  if (args === null) return false;
  const [predicate, ...attributes] = cfgOperands(args);
  if (!predicate?.length || attributes.length === 0) return false;
  const enabled = cfgPredicate(predicate);
  if (enabled === false) return true;
  // When selecting this branch removes the item, only the unselected
  // branch can supply a source. Discard sibling paths in either order.
  if (enabled === undefined && rustAttributesExcludeItem(attributes)) return true;
  const uncertain = conditional || enabled === undefined;
  return attributes.every((tokens) => {
    const [name, value, literal] = tokens;
    if (!name) return false;
    const key = canonicalRustIdent(name.text);
    if (key === 'cfg_attr')
      return value?.type === 'token_tree' && collectCfgPaths(value, paths, uncertain);
    if (key === 'cfg')
      return value?.type === 'token_tree' && cfgPredicate(cfgOperands(value)[0] ?? []) !== false;
    if (key === 'path')
      return tokens.length === 3 && value.text === '=' && addModulePath(paths, literal, uncertain);
    return (
      NON_EXPANDING_ATTRIBUTES.has(key) &&
      (value === undefined || value.type === 'token_tree' || value.text === '=')
    );
  });
}

function modulePaths(item: Parser.SyntaxNode): ModulePaths | undefined {
  const paths: ModulePaths = {};
  for (const attr of outerAttributes(item)) {
    const key = canonicalRustIdent(attr.firstNamedChild?.text ?? '');
    if (key === 'path' && !addModulePath(paths, attr.childForFieldName('value'))) return;
    if (key === 'cfg_attr') {
      if (!collectCfgPaths(attr.childForFieldName('arguments'), paths)) return;
      paths.cfg = null;
    } else if (key === 'cfg') {
      const args = attr.childForFieldName('arguments');
      // Multiple gates are a conjunction, not a single invertible predicate.
      paths.cfg = paths.cfg === undefined && args ? rustVisibilityTokens(args) : null;
    }
  }
  return paths;
}

/** The scanner may cover several possible files for an unknown build configuration.
 * Resolution requires a single path, so it skips those ambiguous declarations. */
export function rustModuleDeclarations(
  root: Parser.SyntaxNode,
  { includeConditionalPaths = false } = {},
): readonly RustModuleDeclaration[] {
  const declarations: RustModuleDeclaration[] = [];
  forEachModuleItem(root, (item, owner, container) => {
    if (item.type !== 'mod_item') return;
    const name = moduleName(item);
    if (name === undefined) return;
    const paths = modulePaths(item);
    if (!paths) return;
    const body = item.childForFieldName('body');
    const declaration = {
      owner,
      name,
      inline: body !== null,
      declarationStart: body ? undefined : item.startIndex,
      ...(!body && paths.cfg && { cfg: paths.cfg }),
      ...(includeConditionalPaths && {
        parentStart: container === root ? undefined : container.startIndex,
        bodyStart: body?.startIndex,
      }),
    };
    if (paths.conditional) {
      if (!includeConditionalPaths) return;
      for (const path of paths.conditional) declarations.push({ ...declaration, path });
    }
    declarations.push(
      paths.explicit === undefined ? declaration : { ...declaration, path: paths.explicit },
    );
  });
  return declarations;
}

/** A target or an explicit path may have populated just one spelling. On the
 * discovery pass, batch its sibling with the other missing paths. A conflict
 * observed during the manifest walk already proves E0761 without opening it. */
function existingModules(
  candidates: readonly string[],
  files: ReadonlySet<string>,
  missingFiles?: Set<string>,
  conflictingFiles?: ReadonlySet<string>,
): string[] {
  const existing = candidates.filter((candidate) => files.has(candidate));
  if (!missingFiles || existing.length === candidates.length) return existing;
  if (existing.length === 1 && conflictingFiles?.has(existing[0])) return existing;
  for (const candidate of candidates) {
    if (!files.has(candidate)) missingFiles.add(candidate);
  }
  return [];
}

/** Only an implicit declaration is subject to E0761. */
function moduleConflict(
  existing: readonly string[],
  override: string | undefined,
  conflictingFiles?: ReadonlySet<string>,
): boolean {
  return (
    override === undefined && (existing.length > 1 || conflictingFiles?.has(existing[0]) === true)
  );
}

/** External modules reachable from one source file; undefined is incomplete. */
export function rustModuleFiles(
  root: Parser.SyntaxNode,
  file: string,
  ownsDirectory: boolean,
  files: ReadonlySet<string>,
  {
    missingFiles,
    isCrateRoot = false,
    moduleLinks,
    conflictingFiles,
    globChecks,
  }: {
    readonly missingFiles?: Set<string>;
    readonly isCrateRoot?: boolean;
    readonly moduleLinks?: RustModuleLink[];
    readonly conflictingFiles?: ReadonlySet<string>;
    readonly globChecks?: RustGlobCheck[];
  } = {},
): readonly { file: string; ownsDirectory: boolean }[] | undefined {
  if (root.hasError) return undefined;
  // Built-in spellings are not proof when an import/local macro can shadow
  // them. Cross-file macro_use/macro_export remain unknown attributes below.
  const shadowed = new Set<string>();
  const globs: { node: Parser.SyntaxNode; path: string }[] = [];
  const scan = [root];
  while (scan.length) {
    const node = scan.pop()!;
    if (isExcludedRustItem(node)) continue;
    if (node.type === 'macro_definition' || node.type === 'mod_item') {
      const name = moduleName(node);
      if (name) shadowed.add(name);
      // macro_rules textual scope can extend into child module files. Without
      // expansion/scope receipts, do not assume their same-named calls are std.
      if (node.type === 'macro_definition' && name && EXPRESSION_MACROS.has(name)) return undefined;
    }
    if (node.type === 'use_declaration') {
      for (const capture of splitRustUseDeclaration(node)) {
        if (capture['@import.kind']?.text === 'wildcard')
          globs.push({ node, path: capture['@import.source']?.text ?? '' });
        const name = capture['@import.name']?.text;
        if (name) shadowed.add(canonicalRustIdent(name));
      }
    }
    if (node.type !== 'macro_definition' && node.type !== 'token_tree')
      scan.push(...node.namedChildren);
  }
  const unproven: { path: string; module: string; lexical: boolean }[] = [];
  for (const { node, path: imported } of globs) {
    const parts = imported.split('::').filter(Boolean).map(canonicalRustIdent);
    const head = parts[0] ?? '';
    // Cargo aliases for these names are rejected by the loader. A local
    // module/import can still shadow a standard-library path in this file.
    if (['std', 'core', 'alloc'].includes(head) && !shadowed.has(head)) continue;
    const owner: string[] = [];
    let localModuleScope = true;
    for (let parent = node.parent; parent && parent !== root; parent = parent.parent) {
      if (parent.type === 'mod_item') owner.unshift(moduleName(parent) ?? '');
      if (
        parent.type === 'function_item' ||
        parent.type === 'block' ||
        parent.type === 'closure_expression'
      )
        localModuleScope = false;
    }
    // The common inline unit-test `use super::*` stays within this AST.
    // A file-level super glob has an external parent and remains unknown.
    if (
      localModuleScope &&
      parts.length > 0 &&
      parts.every((part) => part === 'super') &&
      parts.length <= owner.length
    )
      continue;
    // At a Cargo root, bare/self/crate paths to inline modules have the same
    // meaning across editions. Do not extend this assumption to file modules.
    if (isCrateRoot && node.parent === root) {
      if (parts[0] === 'self' || parts[0] === 'crate') parts.shift();
      let body: Parser.SyntaxNode | undefined = root;
      for (const part of parts) {
        body =
          body?.namedChildren
            .find((child) => child.type === 'mod_item' && moduleName(child) === part)
            ?.childForFieldName('body') ?? undefined;
      }
      if (parts.length > 0 && body !== undefined) continue;
    }
    unproven.push({ path: imported, module: owner.join('::'), lexical: !localModuleScope });
  }
  // A name read as built-in despite such a glob is deferred to `globChecks`,
  // proven once the whole module tree is loaded. A glob in a fn body may name
  // a block's own module, which that proof does not see.
  const deferred = new Set<string>();
  const defers = globChecks !== undefined && unproven.every((glob) => !glob.lexical);
  const builtin = (name: string): boolean => {
    if (shadowed.has(name) || (unproven.length > 0 && !defers)) return false;
    if (unproven.length > 0) deferred.add(name);
    return true;
  };
  const fileDir = path.posix.dirname(file);
  const moduleDir =
    ownsDirectory || path.posix.basename(file) === 'mod.rs'
      ? fileDir
      : file.slice(0, -'.rs'.length);
  const pending = [{ node: root, moduleDir, attributeDir: fileDir, module: '', lexical: false }];
  const result: { file: string; ownsDirectory: boolean }[] = [];
  let unresolved = false;
  while (pending.length) {
    const context = pending.pop()!;
    let attributes: Parser.SyntaxNode[] = [];
    for (const node of context.node.namedChildren) {
      if (node.type === 'line_comment' || node.type === 'block_comment') continue;
      if (node.type === 'attribute_item' || node.type === 'inner_attribute_item') {
        const attribute = node.namedChildren[0];
        const name = attribute?.namedChildren[0]?.text;
        if (name === 'derive') {
          const argumentsNode = attribute?.childForFieldName('arguments');
          if (
            !argumentsNode ||
            !builtin('derive') ||
            argumentsNode.namedChildren.length === 0 ||
            argumentsNode.namedChildren.some(
              (item) =>
                item.type !== 'identifier' ||
                !BUILTIN_DERIVES.has(item.text) ||
                !builtin(item.text),
            ) ||
            argumentsNode.children.some(
              (item) =>
                !['(', ')', ',', 'identifier', 'line_comment', 'block_comment'].includes(item.type),
            )
          )
            return undefined;
        } else if (!name || !NON_EXPANDING_ATTRIBUTES.has(name)) return undefined;
        if (node.type === 'attribute_item') attributes.push(node);
        continue;
      }
      const attrs = attributes;
      attributes = [];
      if (isExcludedRustItem(node)) continue;
      // The current scope captures do not carry extern-crate aliases. Do not
      // certify a negative import-root proof from an incomplete namespace view.
      if (node.type === 'extern_crate_declaration' && node.childForFieldName('alias') !== null) {
        return undefined;
      }
      const macro =
        node.type === 'macro_invocation'
          ? node
          : node.type === 'expression_statement' &&
              node.namedChildren[0]?.type === 'macro_invocation'
            ? node.namedChildren[0]
            : undefined;
      if (macro) {
        const name = macro.childForFieldName('macro')?.text;
        const tokens = macro.namedChildren.find((child) => child.type === 'token_tree');
        const parts = (name?.split('::').filter(Boolean) ?? []).map(canonicalRustIdent);
        const standard =
          parts.length === 1 ||
          (parts.length === 2 && ['std', 'core', 'alloc'].includes(parts[0]!));
        if (
          !standard ||
          !EXPRESSION_MACROS.has(parts.at(-1) ?? '') ||
          !parts.every(builtin) ||
          !tokens ||
          hasExpandingArguments(tokens) ||
          context.node.type === 'source_file' ||
          context.node.type === 'declaration_list'
        )
          return undefined;
        continue;
      }
      if (node.type !== 'mod_item') {
        // Items (including external #[path] modules) can also occur in blocks.
        // Inspect them too; a macro expansion there can add shared membership.
        // Macro definitions/token trees and literal contents are not expansions.
        if (
          node.type !== 'macro_definition' &&
          node.type !== 'token_tree' &&
          node.namedChildCount > 0
        ) {
          pending.push({
            ...context,
            node,
            lexical:
              context.lexical ||
              ['function_item', 'closure_expression', 'block'].includes(node.type),
          });
        }
        continue;
      }
      const name = moduleName(node);
      if (!name) return undefined;
      let override: string | undefined;
      for (const attr of attrs) {
        const attribute = attr.namedChildren[0]!;
        if (attribute.namedChildren[0]?.text !== 'path') continue;
        const value = attribute.childForFieldName('value');
        if (!value || override !== undefined) return undefined;
        override = rustStringValue(value);
        if (override === undefined || path.win32.isAbsolute(override) || override.includes('\\'))
          return undefined;
      }
      const body = node.childForFieldName('body');
      const module = [context.module, name].filter(Boolean).join('::');
      if (body) {
        const dir =
          override === undefined
            ? path.posix.join(context.moduleDir, name)
            : path.posix.join(context.attributeDir, override);
        if (!context.lexical) moduleLinks?.push({ module, file, inline: true });
        pending.push({
          node: body,
          moduleDir: dir,
          attributeDir: dir,
          module,
          lexical: context.lexical,
        });
        continue;
      }
      const candidates =
        override !== undefined
          ? [path.posix.normalize(path.posix.join(context.attributeDir, override))]
          : [
              path.posix.join(context.moduleDir, `${name}.rs`),
              path.posix.join(context.moduleDir, name, 'mod.rs'),
            ];
      const existing = existingModules(candidates, files, missingFiles, conflictingFiles);
      if (existing.length === 0) {
        if (!missingFiles) return undefined;
        unresolved = true;
        continue;
      }
      // Union conditional alternatives; shared membership must never be erased.
      // #[path] makes the loaded file own its containing directory, just like
      // a crate root; its children do NOT acquire the file stem as a prefix.
      result.push(...existing.map((file) => ({ file, ownsDirectory: override !== undefined })));
      if (!context.lexical) {
        const conflicting = moduleConflict(existing, override, conflictingFiles);
        for (const file of existing) {
          moduleLinks?.push({
            module,
            file,
            inline: false,
            declarationStart: node.startIndex,
            ...(conflicting && { conflicting }),
          });
        }
      }
    }
  }
  if (unresolved) return undefined;
  if (deferred.size > 0) {
    globChecks?.push(...unproven.map(({ path, module }) => ({ path, module, names: deferred })));
  }
  return result;
}
