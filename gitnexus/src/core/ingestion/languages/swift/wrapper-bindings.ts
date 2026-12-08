import type { ParsedFile, ReferenceSite, SymbolDefinition } from 'gitnexus-shared';
import type { TypeReferenceBinding } from '../../scope-resolution/contract/scope-resolver.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { swiftModuleKeysOf, swiftModuleSpecs } from './target-grouping.js';
import type { SwiftCaptureSideChannel } from './name-facts.js';
import type { WrapperDeclaration, WrapperSite } from './wrapper-facts.js';

interface Declaration extends WrapperDeclaration {
  readonly file: string;
  readonly definition?: SymbolDefinition;
}
type ModuleNames = Map<string, Declaration[]>;
type TypeIndex = Map<string, ModuleNames>;
const fileAccess = new Set(['private', 'fileprivate']);
const at = (range: { startLine: number; startCol: number }) =>
  `${range.startLine}:${range.startCol}`;
const factsOf = (file: ParsedFile) =>
  (file.captureSideChannel as SwiftCaptureSideChannel | undefined)?.wrappers;

function addDeclarations(index: TypeIndex, module: string, file: ParsedFile) {
  const declarations = factsOf(file)?.declarations;
  if (!declarations?.length) return;
  const defs = new Map(
    file.localDefs.flatMap((d) =>
      d.declarationRange ? [[at(d.declarationRange), d] as const] : [],
    ),
  );
  const names = index.get(module) ?? new Map<string, Declaration[]>();
  index.set(module, names);
  for (const declaration of declarations) {
    const list = names.get(declaration.path) ?? [];
    list.push({ ...declaration, file: file.filePath, definition: defs.get(declaration.position) });
    names.set(declaration.path, list);
  }
}

function visible(name: Declaration, file: string, owners: readonly string[]): boolean {
  if (!name.access || !fileAccess.has(name.access)) return true;
  if (name.file !== file) return false;
  const dot = name.path.lastIndexOf('.');
  return name.access === 'fileprivate' || dot < 0 || owners.includes(name.path.slice(0, dot));
}

function lookup(
  names: ModuleNames,
  owners: readonly string[],
  root: string,
  file: string,
): Declaration[] {
  for (const owner of owners) {
    const path = owner ? `${owner}.${root}` : root;
    const matches = names.get(path)?.filter((decl) => visible(decl, file, owners));
    if (matches?.length) return matches;
  }
  return [];
}

const inapplicable = (detail: string): TypeReferenceBinding => ({
  reason: 'type-reference-inapplicable',
  detail,
});

function wrapperBinding(
  fact: WrapperSite,
  file: string,
  names: ModuleNames,
  modules: ReadonlySet<string>,
): TypeReferenceBinding | undefined {
  if (fact.conditional) return inapplicable('wrapper compilation condition unknown');
  const parts = fact.wrapper.split('.');
  const root = parts[0]!;
  if (parts.length > 1 && (parts.length !== 2 || root !== fact.module))
    return inapplicable('non-framework wrapper');
  if (lookup(names, fact.owners, root, file).length || modules.has(fact.module))
    return inapplicable('shadowed framework wrapper');
  if (!fact.imported) return inapplicable('framework wrapper not imported');
  return undefined;
}

export function bindSwiftWrapperReferences(
  files: readonly ParsedFile[],
  _scopes: ScopeResolutionIndexes,
  config: unknown,
): Map<ReferenceSite, TypeReferenceBinding> {
  const bindings = new Map<ReferenceSite, TypeReferenceBinding>();
  if (!files.some((f) => factsOf(f)?.sites.length)) return bindings;
  const index: TypeIndex = new Map();
  const modules = new Set(swiftModuleSpecs(config)?.map((spec) => spec.name));
  for (const file of files) {
    for (const key of swiftModuleKeysOf(file.filePath, config)) addDeclarations(index, key, file);
  }
  for (const file of files) bindFileWrappers(file, index, modules, config, bindings);
  return bindings;
}

function bindFileWrappers(
  file: ParsedFile,
  index: TypeIndex,
  modules: ReadonlySet<string>,
  config: unknown,
  bindings: Map<ReferenceSite, TypeReferenceBinding>,
) {
  const facts = factsOf(file)?.sites;
  if (!facts?.length) return;
  const sites = new Map(
    file.referenceSites.filter((s) => s.kind === 'type-reference').map((s) => [at(s.atRange), s]),
  );
  for (const fact of facts) {
    const site = sites.get(fact.position);
    if (!site) continue;
    for (const key of swiftModuleKeysOf(file.filePath, config)) {
      const decision = wrapperBinding(fact, file.filePath, index.get(key) ?? new Map(), modules);
      if (decision) bindings.set(site, decision);
    }
  }
}
