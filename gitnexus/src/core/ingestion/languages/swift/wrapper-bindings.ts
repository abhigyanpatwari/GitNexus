import { type ParsedFile, type ReferenceSite, type SymbolDefinition } from 'gitnexus-shared';
import type { TypeReferenceBinding } from '../../scope-resolution/contract/scope-resolver.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import { swiftModuleKeysOf, swiftModuleSpecs } from './target-grouping.js';
import type { SwiftCaptureSideChannel } from './name-facts.js';
import type { NominalType } from './wrapper-operand.js';
import type { WrapperDeclaration, WrapperSite } from './wrapper-facts.js';

interface Declaration extends WrapperDeclaration {
  readonly file: string;
  readonly definition?: SymbolDefinition;
  readonly names: ModuleNames;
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
    list.push({
      ...declaration,
      file: file.filePath,
      names,
      definition: defs.get(declaration.position),
    });
    names.set(declaration.path, list);
  }
}

function visible(
  name: Pick<Declaration, 'path' | 'file' | 'access'>,
  file: string,
  owners: readonly string[],
): boolean {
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

const inapplicable = (detail: string): Refusal => ({
  reason: 'type-reference-inapplicable',
  detail,
});

function wrapperBinding(ctx: LookupContext): TypeReferenceBinding | undefined {
  const { site: fact, file, names, imports, imported } = ctx;
  if (fact.conditional) return inapplicable('wrapper compilation condition unknown');
  const parts = fact.wrapper.split('.');
  const root = parts[0];
  if (parts.length > 1 && (parts.length !== 2 || root !== fact.module))
    return inapplicable('non-framework wrapper');
  if (lookup(names, fact.owners, root, file).length || imported.has(fact.module))
    return inapplicable('shadowed framework wrapper');
  if (exportedMatches(ctx, root).length) return inapplicable('competing imported declaration');
  const name = parts.at(-1);
  if (!imports.has(fact.module) && !imports.has(`${fact.module}.${name}`))
    return inapplicable('framework wrapper not imported');
}

interface LookupContext {
  file: string;
  site: WrapperSite;
  names: ModuleNames;
  imports: ReadonlySet<string>;
  imported: ReadonlyMap<string, ModuleNames>;
  scopeSite: ReferenceSite;
  scopes: ScopeResolutionIndexes;
}

type Refusal = Extract<TypeReferenceBinding, { reason: string }>;
interface BoundType {
  declaration?: Declaration;
  identity: string;
}
const unresolved = (detail: string): Refusal => ({ reason: 'type-reference-unresolved', detail });
const builtins = new Set([
  'Bool',
  'String',
  'Character',
  'Int',
  'Int8',
  'Int16',
  'Int32',
  'Int64',
  'UInt',
  'UInt8',
  'UInt16',
  'UInt32',
  'UInt64',
  'Double',
  'Float',
  'Void',
  'Never',
]);
const referenceKinds = new Set(['class', 'actor']);
const metadataAttributes = new Set(['available', 'MainActor']);
const objectWrappers = new Set(['EnvironmentObject', 'ObservedObject', 'StateObject']);
const publicAccess = new Set(['open', 'public']);

function exportedMatches(ctx: LookupContext, root: string): Declaration[] {
  const values: Declaration[] = [];
  for (const [module, names] of ctx.imported) {
    if (!ctx.imports.has(module) && !ctx.imports.has(`${module}.${root}`)) continue;
    values.push(...(names.get(root) ?? []).filter((d) => publicAccess.has(d.access ?? '')));
  }
  return values;
}

function uniqueType(matches: readonly Declaration[]): Declaration | Refusal {
  if (matches.length > 1)
    return {
      reason: 'type-reference-ambiguous',
      detail: 'ambiguous type declaration',
      candidateIds: matches.flatMap((d) => (d.definition ? [d.definition.nodeId] : [])),
    };
  const declaration = matches[0];
  if (!declaration) return unresolved('type declaration not found');
  if (declaration.conditional || !declaration.definition)
    return unresolved('type declaration not proven');
  return declaration;
}

function satisfiesBound(
  name: string,
  generic: Declaration,
  actual: BoundType,
  ctx: LookupContext,
): boolean {
  const definition = actual.declaration?.definition;
  if (!definition) return false;
  const module = generic.names;
  const parts = generic.path.split('.');
  const owners: string[] = [];
  while (parts.length) {
    parts.pop();
    owners.push(parts.join('.'));
  }
  const matches = lookup(module, owners, name, generic.file);
  const bound = uniqueType(matches);
  if ('reason' in bound || !bound.definition) return false;
  if (definition.nodeId === bound.definition.nodeId) return bound.kind === 'class';
  return (
    ctx.scopes.methodDispatch?.mroByOwnerDefId
      .get(definition.nodeId)
      ?.includes(bound.definition.nodeId) ?? false
  );
}

function typeArgumentIds(
  decl: Declaration,
  args: readonly NominalType[],
  ctx: LookupContext,
): string[] | Refusal {
  if (decl.arity !== args.length) return inapplicable('generic argument count mismatch');
  if (decl.constrained) return unresolved('generic requirements not proven');
  const ids: string[] = [];
  for (const [i, arg] of args.entries()) {
    const bound = bindNominal(arg, ctx);
    if ('reason' in bound) return bound;
    const requirement = decl.bounds?.[i];
    if (requirement && !satisfiesBound(requirement, decl, bound, ctx))
      return unresolved('generic requirements not proven');
    ids.push(bound.identity);
  }
  return ids;
}

function bindPath(
  type: NominalType,
  root: Declaration[],
  names: ModuleNames,
  ctx: LookupContext,
): BoundType | Refusal {
  let matches = root;
  let declaration: Declaration | undefined;
  const identities: string[] = [];
  for (const segment of type) {
    if (declaration) {
      matches = (names.get(`${declaration.path}.${segment.name}`) ?? []).filter(
        (d) =>
          visible(d, ctx.file, ctx.site.owners) &&
          (names === ctx.names || publicAccess.has(d.access ?? '')),
      );
    }
    const selected = uniqueType(matches);
    if ('reason' in selected) return selected;
    const args = typeArgumentIds(selected, segment.args, ctx);
    if (!Array.isArray(args)) return args;
    identities.push(JSON.stringify([selected.definition.nodeId, args]));
    declaration = selected;
  }
  return { declaration, identity: JSON.stringify(identities) };
}

function bindNominal(type: NominalType, ctx: LookupContext): BoundType | Refusal {
  const root = type[0];
  const local = lookup(ctx.names, ctx.site.owners, root.name, ctx.file);
  if (local.length) return bindPath(type, local, ctx.names, ctx);
  const next = type[1];
  if (
    root.name === 'Swift' &&
    type.length === 2 &&
    next &&
    !root.args.length &&
    !next.args.length &&
    builtins.has(next.name)
  ) {
    return { identity: `Swift.${next.name}` };
  }
  const module = ctx.imported.get(root.name);
  if (
    module &&
    next &&
    !root.args.length &&
    (ctx.imports.has(root.name) || ctx.imports.has(`${root.name}.${next.name}`))
  ) {
    const declarations = (module.get(next.name) ?? []).filter((d) =>
      publicAccess.has(d.access ?? ''),
    );
    return bindPath(type.slice(1), declarations, module, ctx);
  }
  const exported = exportedMatches(ctx, root.name);
  if (exported.length) {
    const source = [...ctx.imported.values()].find((m) => m.get(root.name)?.includes(exported[0]));
    return bindPath(type, exported, source, ctx);
  }
  if (type.length === 1 && !root.args.length && builtins.has(root.name))
    return { identity: `Swift.${root.name}` };
  return unresolved('type declaration not found');
}

// A metatype operand is an expression. A value with the same spelling
// can win there even though it cannot win inside a type annotation.
function valueShadowsMetatype(ctx: LookupContext): boolean {
  const root = ctx.site.operand?.[0]?.name;
  if (!root || ctx.site.wrapper.split('.').at(-1) !== 'Environment') return false;
  const claim = lookupNameClaim(ctx.scopeSite.inScope, root, ctx.scopes, {
    purpose: 'value',
    position: ctx.scopeSite.atRange,
  });
  return claim.bindings.some(
    ({ def }) => VALUE_KINDS.has(def.type) && (claim.scope?.kind !== 'Module' || !def.ownerId),
  );
}
const VALUE_KINDS = new Set(['Property', 'Variable', 'Const', 'Static', 'Parameter', 'Field']);

function sortKeyMatches(sort: readonly string[], decl: Declaration, ctx: LookupContext): boolean {
  const definition = decl.definition;
  if (!definition?.declarationRange) return false;
  const root = sort.slice(0, -1).filter(Boolean);
  if (root.length) {
    const bound = bindNominal(
      root.map((name) => ({ name, args: [] })),
      ctx,
    );
    if ('reason' in bound || bound.declaration?.definition?.nodeId !== definition.nodeId)
      return false;
  }
  const keys = decl.sortKeys?.filter((key) => key.name === sort.at(-1));
  if (keys?.length !== 1) return false;
  const [key] = keys;
  if (decl.names !== ctx.names && !publicAccess.has(key.access ?? '')) return false;
  return visible(
    { path: `${decl.path}.${key.name}`, access: key.access, file: decl.file },
    ctx.file,
    ctx.site.owners,
  );
}

function agreesWithOperand(expected: NominalType, bound: BoundType, ctx: LookupContext): boolean {
  const annotated = bindNominal(expected, ctx);
  return !('reason' in annotated) && annotated.identity === bound.identity;
}

function wrapperArgumentsMatch(
  args: readonly NominalType[] | undefined,
  bound: BoundType,
  ctx: LookupContext,
): boolean {
  return !args?.length || (args.length === 1 && agreesWithOperand(args[0], bound, ctx));
}

const arraySpellings = new Set(['Array', 'Swift.Array']);
function standardArray(spelling: string, ctx: LookupContext): boolean {
  const root = spelling.split('.')[0];
  return (
    arraySpellings.has(spelling) &&
    !lookup(ctx.names, ctx.site.owners, root, ctx.file).length &&
    !exportedMatches(ctx, root).length
  );
}

function isMetadataAttribute(name: string, ctx: LookupContext): boolean {
  if (!metadataAttributes.has(name)) return false;
  return (
    !lookup(ctx.names, ctx.site.owners, name, ctx.file).length && !exportedMatches(ctx, name).length
  );
}

function operandBinding(ctx: LookupContext): TypeReferenceBinding {
  const fact = ctx.site;
  if (fact.detail) return inapplicable(fact.detail);
  if (fact.companions?.some((name) => !isMetadataAttribute(name, ctx)))
    return inapplicable('unproven wrapper composition');
  if (!fact.operand) return unresolved('type declaration not proven');
  if (valueShadowsMetatype(ctx)) return inapplicable('metatype operand names a value');
  if (fact.array && !standardArray(fact.array, ctx))
    return inapplicable('not the standard array type');
  const bound = bindNominal(fact.operand, ctx);
  if ('reason' in bound) return bound;
  if (!bound.declaration?.definition) return unresolved('no indexed type declaration');
  if (fact.annotation && !agreesWithOperand(fact.annotation, bound, ctx))
    return inapplicable('incompatible wrapped value type');
  if (!wrapperArgumentsMatch(fact.specialization, bound, ctx))
    return inapplicable('wrapper generic argument mismatch');
  if (fact.sort && !sortKeyMatches(fact.sort, bound.declaration, ctx))
    return unresolved('query sort key not proven');
  const wrapper = fact.wrapper.split('.').at(-1);
  if (objectWrappers.has(wrapper) && !referenceKinds.has(bound.declaration.kind))
    return inapplicable('object wrapper requires a class');
  return { definition: bound.declaration.definition };
}

interface WrapperWorkspace {
  index: TypeIndex;
  modules: ReadonlyMap<string, ModuleNames>;
  reexports: ReadonlyMap<string, ReadonlySet<string>>;
  scopes: ScopeResolutionIndexes;
  config: unknown;
}

function importedNames(file: ParsedFile, workspace: WrapperWorkspace): Set<string> {
  const imports = new Set(factsOf(file)?.imports);
  // Set iteration visits newly added elements once, including transitive exports.
  for (const name of imports) {
    for (const exposed of workspace.reexports.get(name) ?? []) imports.add(exposed);
  }
  return imports;
}

function bindInModules(
  site: ReferenceSite,
  fact: WrapperSite,
  file: ParsedFile,
  workspace: WrapperWorkspace,
  imports: ReadonlySet<string>,
): TypeReferenceBinding {
  let selected: SymbolDefinition | undefined;
  for (const key of swiftModuleKeysOf(file.filePath, workspace.config)) {
    const names = workspace.index.get(key) ?? new Map<string, Declaration[]>();
    const ctx = {
      names,
      imported: workspace.modules,
      imports,
      file: file.filePath,
      site: fact,
      scopeSite: site,
      scopes: workspace.scopes,
    };
    const decision = wrapperBinding(ctx) ?? operandBinding(ctx);
    if ('reason' in decision) return decision;
    if (selected && selected.nodeId !== decision.definition.nodeId)
      return unresolved('binding differs between compilation targets');
    selected = decision.definition;
  }
  return selected ? { definition: selected } : unresolved('compilation target unknown');
}

function wrapperWorkspace(
  files: readonly ParsedFile[],
  scopes: ScopeResolutionIndexes,
  config: unknown,
): WrapperWorkspace {
  const index: TypeIndex = new Map();
  const specs = new Map(
    swiftModuleSpecs(config)
      ?.filter((s) => s.importable)
      .map((s) => [s.key, s.name]),
  );
  const reexports = new Map<string, Set<string>>();
  for (const file of files) {
    for (const key of swiftModuleKeysOf(file.filePath, config)) {
      addDeclarations(index, key, file);
      const module = specs.get(key);
      if (!module) continue;
      const exposed = reexports.get(module) ?? new Set<string>();
      for (const imp of factsOf(file)?.reexports ?? []) exposed.add(imp);
      reexports.set(module, exposed);
    }
  }
  const modules = new Map(
    [...specs].map(([key, name]) => [name, index.get(key) ?? new Map<string, Declaration[]>()]),
  );
  return { index, modules, reexports, scopes, config };
}

export function bindSwiftWrapperReferences(
  files: readonly ParsedFile[],
  scopes: ScopeResolutionIndexes,
  config: unknown,
): Map<ReferenceSite, TypeReferenceBinding> {
  const bindings = new Map<ReferenceSite, TypeReferenceBinding>();
  if (!files.some((f) => factsOf(f)?.sites.length)) return bindings;
  const workspace = wrapperWorkspace(files, scopes, config);
  for (const file of files) {
    const facts = factsOf(file)?.sites;
    if (!facts?.length) continue;
    const imports = importedNames(file, workspace);
    const sites = new Map(
      file.referenceSites.filter((s) => s.kind === 'type-reference').map((s) => [at(s.atRange), s]),
    );
    for (const fact of facts) {
      const site = sites.get(fact.position);
      if (site) bindings.set(site, bindInModules(site, fact, file, workspace, imports));
    }
  }
  return bindings;
}
