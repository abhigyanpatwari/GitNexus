/**
 * Reader parity for grouped module imports.
 *
 * Finalize may store a module import as groups over the module's files; Swift
 * `import X` is the provider that does, so its pipeline supplies the shapes. Pipeline
 * output alone cannot show that a reader of `ImportVisibility` got the grouped
 * form wrong (a claim's status, for example, is not in the graph), so every
 * reader is asked the same questions twice over ONE finalize result: through
 * the grouped visibility the pipeline built, and through a per-file visibility
 * whose edges are the groups written out. The written-out form is first
 * checked against a run with `GITNEXUS_DISABLE_IMPORT_GROUPS=1`.
 *
 * Parity alone cannot see a reader that is wrong in both forms the same way
 * (a module import taken as evidence for a class named like the module, in
 * a module the importer never imports). Every workspace therefore also holds
 * such an unrelated module, `Other`, and every reader `readerAnswers` asks
 * has a direct check against it, in both forms and with name filters: no
 * answer may come from it (a reader without such a check fails the test).
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  stubEnv,
  restoreEnv,
} from '../../../support/fixtures.js';
import {
  createEagerImportVisibility,
  createGroupedImportVisibility,
  importEdgeFiles,
  type ImportEdge,
  type ImportEntry,
  type ParsedFile,
  type ScopeId,
  type SymbolDefinition,
} from 'gitnexus-shared';
import { createKnowledgeGraph } from '../../../../../dist/core/graph/graph.js';
import { createSemanticModel } from '../../../../../dist/core/ingestion/model/semantic-model.js';
import type { ScopeResolutionIndexes } from '../../../../../dist/core/ingestion/model/scope-resolution-indexes.js';
import { runScopeResolution } from '../../../../../dist/core/ingestion/scope-resolution/pipeline/run.js';
import { swiftScopeResolver } from '../../../../../dist/core/ingestion/languages/swift/scope-resolver.js';
import {
  findClassBindingInScope,
  isClassFileImportGrounded,
  isClassLike,
  isNamespaceNameShadowed,
  lookupNameClaim,
  namespaceImportAllowsMember,
} from '../../../../../dist/core/ingestion/scope-resolution/scope/walkers.js';
import { collectNamespaceTargets } from '../../../../../dist/core/ingestion/scope-resolution/scope/namespace-targets.js';
import { withCachedNameLookups } from '../../../../../dist/core/ingestion/scope-resolution/scope/name-lookup-cache.js';
import {
  namespaceCallReturnType,
  qualifiedYieldAt,
} from '../../../../../dist/core/ingestion/scope-resolution/passes/imported-return-types.js';
import {
  baseRooting,
  namespaceImportTargets,
} from '../../../../../dist/core/ingestion/scope-resolution/passes/receiver-bound-calls.js';
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';
import { prng } from '../../../../../test/helpers/import-visibility-contract.js';
import { compareCodeUnits } from '../../../../../dist/lib/utils.js';

const swiftAvailable = isLanguageAvailable(SupportedLanguages.Swift);
const MODULES = ['M0', 'M1', 'M2', 'M3'];

/** A seeded workspace of directory-named modules and importers that reach
 *  them through the module name: qualified types and calls, awaited calls,
 *  extensions of qualified types, locals shadowing a module name, explicit
 *  `import struct`, and modules with a type named after themselves. */
function workspace(seed: number): Record<string, string> {
  const next = prng(seed);
  const pick = (n: number) => Math.floor(next() * n);
  const files: Record<string, string> = {};
  const types: string[][] = MODULES.map(() => []);
  MODULES.forEach((module, m) => {
    const count = 2 + pick(4);
    for (let f = 0; f < count; f++) {
      const name = `T${m}_${f}`;
      types[m]!.push(name);
      const lines = [
        `public struct ${name} {`,
        '    public init() {}',
        '    public func run() -> Int { 1 }',
        '}',
        `public func make${m}_${f}() -> ${name} { ${name}() }`,
        `public func fetch${m}_${f}() async -> ${name} { ${name}() }`,
      ];
      // A type named after its module makes `import M` bind through this file,
      // also when it is nested in another type.
      if (pick(3) === 0) lines.push(`public enum ${module} { public static let tag = ${f} }`);
      else if (pick(3) === 0)
        lines.push(`public enum Box${m}_${f} { public enum ${module} { case tag } }`);
      files[`${module}/F${f}.swift`] = lines.join('\n') + '\n';
    }
  });
  // An unrelated module no importer imports: a class named after each
  // imported module, and a type named like one of that module's types.
  files['Other/Other.swift'] =
    MODULES.map(
      (module, m) =>
        `public class ${module} {\n    public init() {}\n}\npublic struct ${types[m]![0]!}Twin {}\n`,
    ).join('') + `public struct ${types[0]![0]!} {}\n`;
  const importers = 3 + pick(4);
  for (let i = 0; i < importers; i++) {
    const imported = MODULES.filter(() => pick(2) === 0);
    if (imported.length === 0) imported.push(MODULES[pick(4)]!);
    const lines = imported.map((module) => `import ${module}`);
    const m = MODULES.indexOf(imported[0]!);
    const t = types[m]![pick(types[m]!.length)]!;
    if (pick(3) === 0) lines.push(`import struct ${imported[0]}.${t}`);
    lines.push('', `func use${i}() async -> Int {`);
    lines.push(`    let a: ${imported[0]}.${t} = ${imported[0]}.make${t.slice(1)}()`);
    lines.push(`    let b = await ${imported[0]}.fetch${t.slice(1)}()`);
    if (pick(2) === 0) lines.push(`    let ${imported[imported.length - 1]} = 1`);
    lines.push('    return a.run() + b.run()', '}');
    if (pick(2) === 0) lines.push(`extension ${imported[0]}.${t} {`, '    func extra() {}', '}');
    // A top-level declaration named like an imported module.
    if (pick(4) === 0) lines.push(`let ${imported[imported.length - 1]} = 0`);
    files[`App/Use${i}.swift`] = lines.join('\n') + '\n';
  }
  return files;
}

interface Resolved {
  readonly indexes: ScopeResolutionIndexes;
  readonly parsedFiles: readonly ParsedFile[];
}

function resolve(files: Record<string, string>): Resolved {
  let resolved: Resolved | undefined;
  runScopeResolution(
    {
      graph: createKnowledgeGraph(),
      files: Object.entries(files).map(([path, content]) => ({ path, content })),
      model: createSemanticModel(),
      onResolved: (result) => {
        resolved = { indexes: result.indexes, parsedFiles: result.parsedFiles };
      },
    },
    swiftScopeResolver,
  );
  return resolved!;
}

/** Every scope's imports in statement order, groups as groups. */
function entriesOf(indexes: ScopeResolutionIndexes): Map<ScopeId, readonly ImportEntry[]> {
  const imports = indexes.imports;
  return new Map(
    [...imports.scopes()].map((scope) => [
      scope,
      (imports.statementsAt(scope) ?? []).map(
        (edge): ImportEntry =>
          edge.groupsFiles === true
            ? { via: edge, targetFiles: importEdgeFiles(edge, imports) }
            : edge,
      ),
    ]),
  );
}

/** The same entries with each group written out as its per-file edges. */
function writtenOut(
  entries: ReadonlyMap<ScopeId, readonly ImportEntry[]>,
  indexes: ScopeResolutionIndexes,
): Map<ScopeId, readonly ImportEdge[]> {
  return new Map(
    [...entries].map(([scope, list]) => [
      scope,
      list.flatMap((entry): ImportEdge[] => {
        if (!('targetFiles' in entry)) return [entry];
        const { groupsFiles: _marker, ...statement } = entry.via;
        return entry.targetFiles.map((targetFile) => {
          const targetModuleScope = indexes.moduleScopes.get(targetFile);
          return {
            ...statement,
            targetFile,
            ...(targetModuleScope === undefined ? {} : { targetModuleScope }),
          };
        });
      }),
    ]),
  );
}

/** Shapes the contract allows and the Swift pipeline does not produce, made
 *  from the same entries: name filters on module imports; each module import
 *  re-bound, over the first half of its files, in the importer's first
 *  function scope (a nearer import of the same name); and an unresolved import
 *  under each module import's name. */
function variant(
  kind: 'filters' | 'lexical' | 'unresolved',
  entries: ReadonlyMap<ScopeId, readonly ImportEntry[]>,
  resolved: Resolved,
  typeNames: readonly string[],
): Map<ScopeId, readonly ImportEntry[]> {
  const out = new Map(entries);
  const filtered = (edge: ImportEdge): ImportEdge =>
    edge.kind === 'namespace'
      ? { ...edge, nameFilters: [{ kind: 'hide', names: typeNames.filter((_, i) => i % 2 === 0) }] }
      : edge;
  for (const parsed of resolved.parsedFiles) {
    if (!parsed.filePath.startsWith('App/')) continue;
    const list = entries.get(parsed.moduleScope) ?? [];
    if (kind === 'unresolved') {
      const names = new Set(
        list.map((entry) => ('targetFiles' in entry ? entry.via : entry).localName),
      );
      out.set(parsed.moduleScope, [
        ...list,
        ...[...names].map(
          (localName): ImportEdge => ({
            kind: 'namespace',
            localName,
            targetExportedName: `${localName}.Missing`,
            targetFile: null,
            linkStatus: 'unresolved',
          }),
        ),
      ]);
      continue;
    }
    if (kind === 'filters') {
      out.set(
        parsed.moduleScope,
        list.map((entry) =>
          'targetFiles' in entry ? { ...entry, via: filtered(entry.via) } : filtered(entry),
        ),
      );
      continue;
    }
    const fn = resolved.indexes.scopeTree
      .getChildren(parsed.moduleScope)
      .find((id) => resolved.indexes.scopeTree.getScope(id)?.kind === 'Function');
    if (fn === undefined) continue;
    const namespaces = list.filter(
      (entry) => ('targetFiles' in entry ? entry.via : entry).kind === 'namespace',
    );
    const remaining = new Map<ImportEdge['atRange'], number>();
    for (const entry of namespaces) {
      const range = 'targetFiles' in entry ? entry.via.atRange : entry.atRange;
      const files = 'targetFiles' in entry ? entry.targetFiles.length : 1;
      remaining.set(range, (remaining.get(range) ?? 0) + files);
    }
    for (const [range, files] of remaining) remaining.set(range, Math.ceil(files / 2));
    out.set(
      fn,
      namespaces.flatMap((entry): ImportEntry[] => {
        const range = 'targetFiles' in entry ? entry.via.atRange : entry.atRange;
        const count = remaining.get(range) ?? 0;
        if (count === 0) return [];
        if ('targetFiles' in entry) {
          const targetFiles = entry.targetFiles.slice(0, count);
          remaining.set(range, count - targetFiles.length);
          return [{ via: { ...entry.via }, targetFiles }];
        }
        remaining.set(range, count - 1);
        return [entry];
      }),
    );
  }
  return out;
}

function scopesOf(indexes: ScopeResolutionIndexes, parsed: ParsedFile): ScopeId[] {
  const out: ScopeId[] = [];
  const stack = [parsed.moduleScope];
  while (stack.length > 0) {
    const id = stack.pop()!;
    out.push(id);
    stack.push(...indexes.scopeTree.getChildren(id));
  }
  return out;
}

const files = (edges: readonly ImportEdge[], indexes: ScopeResolutionIndexes) =>
  [...new Set(edges.flatMap((edge) => importEdgeFiles(edge, indexes.imports)))].sort(
    compareCodeUnits,
  );

/** Every reader's answer, without and with the pass's name-lookup cache. */
function answers(indexes: ScopeResolutionIndexes, resolved: Resolved): Record<string, unknown> {
  return {
    uncached: readerAnswers(indexes, resolved),
    cached: withCachedNameLookups(indexes, () => readerAnswers(indexes, resolved)),
  };
}

/** Every reader's answer to every question this workspace can ask. */
function readerAnswers(
  indexes: ScopeResolutionIndexes,
  resolved: Resolved,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const importers = resolved.parsedFiles.filter((p) => p.filePath.startsWith('App/'));
  const classes: SymbolDefinition[] = resolved.parsedFiles
    .flatMap((p) => p.localDefs)
    .filter((def) => isClassLike(def.type));
  const typeNames = [...new Set(classes.map((def) => def.qualifiedName ?? ''))];
  const names = [...MODULES, ...typeNames, 'Missing'];
  for (const parsed of importers) {
    for (const module of MODULES)
      out[`targets ${parsed.filePath} ${module}`] = namespaceImportTargets(
        parsed.moduleScope,
        module,
        indexes,
      );
    for (const scope of scopesOf(indexes, parsed)) {
      const at = `${parsed.filePath} ${scope}`;
      out[`namespaces ${at}`] = [...collectNamespaceTargets(parsed, indexes, { inScope: scope })];
      out[`namespaces/identity ${at}`] = [
        ...collectNamespaceTargets(parsed, indexes, {
          inScope: scope,
          bindingIdentity: (namespace) => namespace.importPath,
        }),
      ];
      for (const name of names) {
        for (const purpose of ['value', 'type'] as const) {
          const claim = lookupNameClaim(scope, name, indexes, { purpose });
          out[`claim/${purpose} ${at} ${name}`] = {
            status: claim.status,
            files: files(claim.imports, indexes),
            bindings: claim.bindings.map((b) => b.def.nodeId).sort(compareCodeUnits),
          };
        }
        out[`shadowed ${at} ${name}`] = isNamespaceNameShadowed(name, scope, indexes);
        out[`rooting ${at} ${name}`] = baseRooting(scope, name, indexes, {});
        for (const def of classes)
          out[`grounded ${at} ${name} ${def.nodeId}`] = isClassFileImportGrounded(
            scope,
            def,
            indexes,
            name,
          );
      }
      for (const module of MODULES) {
        for (const type of typeNames) {
          out[`class ${at} ${module}.${type}`] = findClassBindingInScope(
            scope,
            `${module}.${type}`,
            indexes,
          )?.nodeId;
          out[`member ${at} ${module}.${type}`] = namespaceImportAllowsMember(
            scope,
            module,
            type,
            indexes,
          );
          for (const target of resolved.parsedFiles)
            if (target.filePath.startsWith(`${module}/`))
              out[`member ${at} ${module}.${type} ${target.filePath}`] =
                namespaceImportAllowsMember(
                  scope,
                  module,
                  type,
                  indexes,
                  undefined,
                  target.filePath,
                );
          out[`yield ${at} ${module}.${type}`] = qualifiedYieldAt(
            `${module}.${type}`,
            scope,
            indexes,
          );
          out[`return ${at} ${module}.make${type.slice(1)}`] = namespaceCallReturnType(
            `${module}.make${type.slice(1)}`,
            scope,
            indexes,
          );
        }
      }
    }
  }
  return out;
}

const SEEDS = Array.from({ length: 12 }, (_, i) => 9100 + i);

beforeEach(() => stubEnv('GITNEXUS_DISABLE_IMPORT_GROUPS', ''));
afterEach(() => restoreEnv());

describe.skipIf(!swiftAvailable)('ImportVisibility readers: grouped and per-file answers', () => {
  it.each(SEEDS)(
    'seed %d',
    (seed) => {
      const source = workspace(seed);
      const grouped = resolve(source);
      const eager = writtenOut(entriesOf(grouped.indexes), grouped.indexes);
      // The written-out form is what finalize stores with groups disabled.
      stubEnv('GITNEXUS_DISABLE_IMPORT_GROUPS', '1');
      const flat = resolve(source);
      expect(
        new Map(
          [...flat.indexes.imports.scopes()].map((scope) => [
            scope,
            flat.indexes.imports.edgesAt(scope),
          ]),
        ),
      ).toEqual(eager);
      const perFile = { ...grouped.indexes, imports: createEagerImportVisibility(eager) };
      expect(answers(grouped.indexes, grouped)).toEqual(answers(perFile, grouped));
    },
    120_000,
  );

  it.each(
    SEEDS.flatMap((seed) =>
      (['filters', 'lexical', 'unresolved'] as const).map((kind) => ({ seed, kind })),
    ),
  )(
    'seed $seed, $kind',
    ({ seed, kind }) => {
      const resolved = resolve(workspace(seed));
      const typeNames = resolved.parsedFiles
        .flatMap((p) => p.localDefs)
        .filter((def) => isClassLike(def.type))
        .map((def) => def.qualifiedName ?? '');
      const original = entriesOf(resolved.indexes);
      const entries = variant(kind, original, resolved, typeNames);
      if (kind === 'lexical') {
        const input = writtenOut(original, resolved.indexes);
        const rebound = writtenOut(entries, resolved.indexes);
        for (const parsed of resolved.parsedFiles.filter((file) =>
          file.filePath.startsWith('App/'),
        )) {
          const fn = resolved.indexes.scopeTree
            .getChildren(parsed.moduleScope)
            .find((id) => resolved.indexes.scopeTree.getScope(id)?.kind === 'Function');
          expect(fn).toBeDefined();
          for (const module of MODULES) {
            const targetsAt = (edges: readonly ImportEdge[]) =>
              edges
                .filter((edge) => edge.kind === 'namespace' && edge.localName === module)
                .map((edge) => edge.targetFile);
            const targets = targetsAt(input.get(parsed.moduleScope) ?? []);
            expect(targetsAt(rebound.get(fn!) ?? [])).toEqual(
              targets.slice(0, Math.ceil(targets.length / 2)),
            );
          }
        }
      }
      const groupedForm = { ...resolved.indexes, imports: createGroupedImportVisibility(entries) };
      const perFileForm = {
        ...resolved.indexes,
        imports: createEagerImportVisibility(writtenOut(entries, resolved.indexes)),
      };
      expect(answers(groupedForm, resolved)).toEqual(answers(perFileForm, resolved));
    },
    120_000,
  );

  it.each(SEEDS)(
    'seed %d: no reader answers with a module the importer does not import',
    (seed) => {
      const source = workspace(seed);
      const grouped = resolve(source);
      const perFile = {
        ...grouped.indexes,
        imports: createEagerImportVisibility(
          writtenOut(entriesOf(grouped.indexes), grouped.indexes),
        ),
      };
      const other = (file: string | null | undefined) => file?.startsWith('Other/') === true;
      const otherClasses = grouped.parsedFiles
        .filter((parsed) => other(parsed.filePath))
        .flatMap((parsed) => parsed.localDefs)
        .filter((def) => isClassLike(def.type));
      expect(otherClasses.length).toBeGreaterThanOrEqual(MODULES.length);
      let grounded = 0;
      for (const indexes of [grouped.indexes, perFile]) {
        for (const parsed of grouped.parsedFiles.filter((p) => p.filePath.startsWith('App/'))) {
          for (const scope of scopesOf(indexes, parsed)) {
            for (const def of otherClasses)
              expect(
                isClassFileImportGrounded(scope, def, indexes, def.qualifiedName ?? ''),
                `${parsed.filePath} grounds ${def.nodeId}`,
              ).toBe(false);
            // Positive control: a class declared in a file the import of a
            // module reaches.
            for (const module of MODULES) {
              const targets = new Set(namespaceImportTargets(parsed.moduleScope, module, indexes));
              if (targets.size === 0) continue;
              const inModule = grouped.parsedFiles
                .filter((p) => targets.has(p.filePath))
                .flatMap((p) => p.localDefs)
                .find((def) => isClassLike(def.type));
              if (inModule === undefined) continue;
              expect(
                isClassFileImportGrounded(scope, inModule, indexes, inModule.qualifiedName ?? ''),
              ).toBe(true);
              grounded++;
            }
            for (const module of MODULES) {
              expect(
                namespaceImportTargets(parsed.moduleScope, module, indexes).filter(other),
              ).toEqual([]);
              const claim = lookupNameClaim(scope, module, indexes, { purpose: 'type' });
              expect(files(claim.imports, indexes).filter(other)).toEqual([]);
              for (const def of otherClasses)
                expect(
                  other(
                    findClassBindingInScope(scope, `${module}.${def.qualifiedName}`, indexes)
                      ?.filePath,
                  ),
                ).toBe(false);
            }
            expect(
              [...collectNamespaceTargets(parsed, indexes, { inScope: scope })].filter((target) =>
                JSON.stringify(target).includes('"Other/'),
              ),
            ).toEqual([]);
            // A module the file does not import answers like a name nothing
            // declares: shadowing, and the module-scope readers behind
            // qualified yields and namespace call returns.
            expect(isNamespaceNameShadowed('Other', scope, indexes)).toBe(
              isNamespaceNameShadowed('Missing', scope, indexes),
            );
            for (const def of otherClasses) {
              const type = def.qualifiedName ?? '';
              expect(qualifiedYieldAt(`Other.${type}`, scope, indexes)).toEqual(
                qualifiedYieldAt(`Missing.${type}`, scope, indexes),
              );
              expect(namespaceCallReturnType(`Other.make${type}`, scope, indexes)).toEqual(
                namespaceCallReturnType(`Missing.make${type}`, scope, indexes),
              );
            }
          }
        }
      }
      expect(grounded).toBeGreaterThan(0);
    },
  );

  it.each(SEEDS)(
    'seed %d: every reader is checked directly against the unrelated module',
    (seed) => {
      const resolved = resolve(workspace(seed));
      const other = (file: string | null | undefined) => file?.startsWith('Other/') === true;
      const otherFiles = resolved.parsedFiles.map((p) => p.filePath).filter(other);
      const typeNames = [
        ...new Set(
          resolved.parsedFiles
            .flatMap((p) => p.localDefs)
            .filter((def) => isClassLike(def.type))
            .map((def) => def.qualifiedName ?? ''),
        ),
      ];
      const names = [...MODULES, ...typeNames, 'Other', 'Missing'];
      const original = entriesOf(resolved.indexes);
      // Hide filters make an answer depend on which statement covers a file.
      const filtered = variant('filters', original, resolved, typeNames);
      const forms = [original, filtered].flatMap((entries) => [
        { ...resolved.indexes, imports: createGroupedImportVisibility(entries) },
        {
          ...resolved.indexes,
          imports: createEagerImportVisibility(writtenOut(entries, resolved.indexes)),
        },
      ]);
      type Check = (indexes: ScopeResolutionIndexes, parsed: ParsedFile, scope: ScopeId) => void;
      const intoOther = (value: unknown) => JSON.stringify(value).includes('"Other/');
      // One check per reader `readerAnswers` asks; no import of `App` names
      // `Other`, so no answer may come from it.
      const checks: Record<string, Check> = {
        targets: (indexes, parsed) => {
          for (const module of [...MODULES, 'Other'])
            expect(
              namespaceImportTargets(parsed.moduleScope, module, indexes).filter(other),
            ).toEqual([]);
        },
        namespaces: (indexes, parsed, scope) =>
          expect(intoOther([...collectNamespaceTargets(parsed, indexes, { inScope: scope })])).toBe(
            false,
          ),
        'namespaces/identity': (indexes, parsed, scope) =>
          expect(
            intoOther([
              ...collectNamespaceTargets(parsed, indexes, {
                inScope: scope,
                bindingIdentity: (namespace) => namespace.importPath,
              }),
            ]),
          ).toBe(false),
        'claim/value': (indexes, _parsed, scope) => {
          for (const name of names)
            expect(
              files(lookupNameClaim(scope, name, indexes, { purpose: 'value' }).imports, indexes),
            ).not.toContainEqual(expect.stringMatching(/^Other\//));
        },
        'claim/type': (indexes, _parsed, scope) => {
          for (const name of names)
            expect(
              files(lookupNameClaim(scope, name, indexes, { purpose: 'type' }).imports, indexes),
            ).not.toContainEqual(expect.stringMatching(/^Other\//));
        },
        shadowed: (indexes, _parsed, scope) =>
          expect(isNamespaceNameShadowed('Other', scope, indexes)).toBe(
            isNamespaceNameShadowed('Missing', scope, indexes),
          ),
        // Nothing in `App` declares or imports `Other`: no statement is
        // evidence for it.
        rooting: (indexes, _parsed, scope) =>
          expect(baseRooting(scope, 'Other', indexes, {})).toBe('unbound'),
        grounded: (indexes, _parsed, scope) => {
          for (const def of resolved.parsedFiles
            .filter((p) => other(p.filePath))
            .flatMap((p) => p.localDefs))
            if (isClassLike(def.type))
              for (const name of names)
                expect(isClassFileImportGrounded(scope, def, indexes, name)).toBe(false);
        },
        class: (indexes, _parsed, scope) => {
          for (const module of MODULES)
            for (const type of typeNames)
              expect(
                other(findClassBindingInScope(scope, `${module}.${type}`, indexes)?.filePath),
              ).toBe(false);
        },
        // No statement covers a file of `Other`, so none of its filters
        // applies to it; `Other` itself is imported nowhere.
        member: (indexes, _parsed, scope) => {
          for (const type of typeNames) {
            expect(namespaceImportAllowsMember(scope, 'Other', type, indexes)).toBe(true);
            for (const module of MODULES)
              for (const file of otherFiles)
                expect(
                  namespaceImportAllowsMember(scope, module, type, indexes, undefined, file),
                ).toBe(true);
          }
        },
        yield: (indexes, _parsed, scope) => {
          for (const type of typeNames)
            expect(qualifiedYieldAt(`Other.${type}`, scope, indexes)).toEqual(
              qualifiedYieldAt(`Missing.${type}`, scope, indexes),
            );
        },
        return: (indexes, _parsed, scope) => {
          for (const type of typeNames)
            expect(namespaceCallReturnType(`Other.make${type}`, scope, indexes)).toEqual(
              namespaceCallReturnType(`Missing.make${type}`, scope, indexes),
            );
        },
      };
      // A reader added to `readerAnswers` without a check here fails.
      const readers = new Set(
        Object.keys(readerAnswers(resolved.indexes, resolved)).map((key) =>
          key.slice(0, key.indexOf(' ')),
        ),
      );
      expect(new Set(Object.keys(checks))).toEqual(readers);
      for (const indexes of forms)
        for (const parsed of resolved.parsedFiles.filter((p) => p.filePath.startsWith('App/')))
          for (const scope of scopesOf(indexes, parsed))
            for (const check of Object.values(checks)) check(indexes, parsed, scope);
    },
    240_000,
  );

  it('exercises grouped statements and statements split by a module-named type, top-level or nested', () => {
    let groups = 0;
    let splits = 0;
    let nestedSplits = 0;
    for (const seed of SEEDS) {
      const { indexes } = resolve(workspace(seed));
      for (const scope of indexes.imports.scopes()) {
        const statements = indexes.imports.statementsAt(scope) ?? [];
        const grouping = statements.filter((edge) => edge.groupsFiles === true);
        groups += grouping.length;
        const bound = statements.filter(
          (edge) =>
            edge.groupsFiles !== true &&
            grouping.some((group) => group.atRange === edge.atRange) &&
            edge.targetDefId !== undefined,
        );
        if (bound.length > 0) splits++;
        if (
          bound.some((edge) =>
            (indexes.defs.get(edge.targetDefId!)?.qualifiedName ?? '').includes('.'),
          )
        )
          nestedSplits++;
      }
    }
    expect(groups).toBeGreaterThan(20);
    expect(splits).toBeGreaterThan(3);
    expect(nestedSplits).toBeGreaterThan(0);
  }, 120_000);
});
