import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ParsedFile, ParsedImport, Range, Scope, ScopeId, TypeRef } from 'gitnexus-shared';
import {
  swiftDeclaredAccess,
  swiftPackageDirectory,
  swiftPackageRoots,
} from './declared-access.js';
import { syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import { swiftConditionalLines, swiftInactiveLines } from './conditional-directive-preprocess.js';
import { splitSwiftImport } from './import-decomposer.js';
import { swiftArraySpelling } from './array-spelling.js';
import { canonicalName } from './identifiers.js';
import { swiftModuleKeysOf, swiftModuleSpecOf } from './target-grouping.js';

/** Neither a nominal type name nor a container spelling. An index on a
 * displaced or ambiguous binding cannot fall back to a user declaration. */
export const UNRESOLVED_SWIFT_INDEX = '?';
const FILE_LOCAL_ACCESS = new Set(['fileprivate', 'private']);

// Capture the proven nominal at its annotation. The finalized scope tree can
// rehydrate TypeRefs, so lookup uses source coordinates and the declaration
// scope, not the identity of an in-memory TypeRef or position object.
// A null origin identifies the standard module. A workspace nominal is
// anchored in the scope that declares it.
type ArrayOrigin = ScopeId | null;
const fileOrigins = new WeakMap<ParsedFile, ReadonlyMap<string, ArrayOrigin>>();
const workspaceOrigins = new WeakMap<ScopeResolutionIndexes, ReadonlyMap<string, ArrayOrigin>>();

function originKey(ref: TypeRef): string | undefined {
  const pos = ref.lookupPosition;
  return pos && `${ref.declaredAtScope}\0${pos.startLine}:${pos.startCol}`;
}

export function prepareSwiftArrayOrigins(
  files: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
): void {
  const origins = new Map<string, ArrayOrigin>();
  for (const file of files) {
    for (const [site, scope] of fileOrigins.get(file) ?? []) origins.set(site, scope);
  }
  if (origins.size) workspaceOrigins.set(indexes, origins);
}

export function swiftQualifiedArrayOrigin(
  ref: TypeRef,
  indexes?: ScopeResolutionIndexes,
): string | { spelling: string; scope: ScopeId } | undefined {
  if (!indexes || ref.rawName !== 'Array') return undefined;
  const key = originKey(ref);
  const origin = key === undefined ? undefined : workspaceOrigins.get(indexes)?.get(key);
  if (origin === null)
    return ref.declaredSpelling?.startsWith('Array<') ? 'Swift.Array' : undefined;
  return origin !== undefined && ref.declaredSpelling === 'Array'
    ? { spelling: 'Array', scope: origin }
    : undefined;
}

interface ArrayDeclaration {
  readonly name: 'Array' | 'Swift' | 'Optional';
  readonly kind: 'nominal' | 'alias' | 'subscript';
  readonly access: string;
  readonly scope?: Range;
  readonly line: number;
}

function hasIndexSubscript(node: SyntaxNode): boolean {
  return (
    node.childForFieldName('body')?.namedChildren.some((member) => {
      if (member.type !== 'subscript_declaration') return false;
      const first = member.namedChildren.find((child) => child.type === 'parameter');
      const label = first?.childForFieldName('external_name')?.text;
      return label === undefined || label === '_';
    }) ?? false
  );
}

function declarationName(
  node: SyntaxNode,
  extension: boolean,
): ArrayDeclaration['name'] | undefined {
  const name = canonicalName(node.childForFieldName('name')?.text ?? '');
  if (extension && name === 'Swift.Array') return 'Array';
  if (name === 'Array' || name === 'Swift' || name === 'Optional') return name;
  return undefined;
}

function declarationKind(node: SyntaxNode, extension: boolean): ArrayDeclaration['kind'] {
  if (extension) return 'subscript';
  return node.type === 'typealias_declaration' ? 'alias' : 'nominal';
}

/** Capture declarations that can shadow standard array and optional spellings.
 * Retain the enclosing scope for local/nested declarations. */
export function swiftArrayDeclarations(root: SyntaxNode): ArrayDeclaration[] {
  const declarations: ArrayDeclaration[] = [];
  for (const node of root.descendantsOfType([
    'class_declaration',
    'protocol_declaration',
    'typealias_declaration',
  ])) {
    const extension = node.childForFieldName('declaration_kind')?.type === 'extension';
    const name = declarationName(node, extension);
    if (!name || (extension && !hasIndexSubscript(node))) continue;
    const owner = node.parent;
    declarations.push({
      name,
      kind: declarationKind(node, extension),
      access: swiftDeclaredAccess(node),
      line: node.startPosition.row + 1,
      ...(owner && owner.type !== 'source_file'
        ? { scope: syntheticCapture('', owner, '').range }
        : {}),
    });
  }
  return declarations;
}

export function swiftTestableModules(root: SyntaxNode): string[] {
  return root.namedChildren.flatMap((stmt) => {
    if (stmt.type !== 'import_declaration' || stmt.firstNamedChild?.type !== 'modifiers') return [];
    const match = splitSwiftImport(stmt);
    const module = match?.['@import.source']?.text;
    return module && match?.['@import.testable'] ? [module] : [];
  });
}

function importsName(imp: ParsedImport, name: string): boolean {
  return (
    imp.kind === 'namespace' ||
    ('importedName' in imp && imp.importedName === name) ||
    (imp.kind === 'reexport' && imp.importedName === imp.targetRaw)
  );
}

export function contains(range: Range, pos: TypeRef['lookupPosition']): boolean {
  return (
    !!pos &&
    (pos.startLine > range.startLine ||
      (pos.startLine === range.startLine && pos.startCol >= range.startCol)) &&
    (pos.startLine < range.endLine ||
      (pos.startLine === range.endLine && pos.startCol < range.endCol))
  );
}

interface Candidate {
  readonly file: ParsedFile;
  readonly declaration: ArrayDeclaration;
  readonly moduleKeys: readonly string[];
  readonly conditional: boolean;
  readonly packageDirectory?: string;
  readonly nominalScope?: ScopeId;
}

function applyArrayIdentity(
  ref: TypeRef,
  head: string,
  element: string,
  projection: boolean,
  shadows: readonly Candidate[],
  uncertain: (candidate: Candidate) => boolean,
): TypeRef {
  if (!shadows.length) {
    return projection ? { ...ref, rawName: element, declaredSpelling: element } : ref;
  }
  const nominal = shadows.filter((c) => c.declaration.kind === 'nominal');
  const uniqueArray =
    !projection && head === 'Array' && nominal.length === 1 && !shadows.some(uncertain);
  return { ...ref, declaredSpelling: uniqueArray ? 'Array' : UNRESOLVED_SWIFT_INDEX };
}

function recordArrayOrigin(
  ref: TypeRef,
  updated: TypeRef,
  shadows: readonly Candidate[],
  file: ParsedFile,
  workspaceDeclaresArray: boolean,
  origins: Map<string, ArrayOrigin>,
): void {
  const key = originKey(ref);
  if (!key) return;
  if (workspaceDeclaresArray && !shadows.length) {
    origins.set(key, null);
    return;
  }
  if (updated.declaredSpelling !== 'Array') return;
  const chosen = shadows.find((c) => c.declaration.kind === 'nominal');
  if (chosen?.nominalScope && chosen.file !== file) origins.set(key, chosen.nominalScope);
}

function fileCandidates(
  file: ParsedFile,
  moduleKeys: readonly string[],
  declarations: readonly ArrayDeclaration[],
  source: string,
  packageRoots: ReadonlySet<string>,
): Candidate[] {
  if (!declarations.length) return [];
  const conditional = swiftConditionalLines(source);
  const inactive = swiftInactiveLines(source);
  const arrays = file.localDefs.filter((def) => def.qualifiedName === 'Array');
  const uniqueLine = arrays.length === 1 ? arrays[0]?.declarationRange?.startLine : undefined;
  return declarations
    .filter((decl) => !inactive.has(decl.line))
    .map((declaration) => ({
      file,
      moduleKeys,
      declaration,
      conditional: conditional.has(declaration.line),
      nominalScope:
        declaration.kind === 'nominal' && !declaration.scope && declaration.line === uniqueLine
          ? file.moduleScope
          : undefined,
      packageDirectory:
        declaration.access === 'package'
          ? swiftPackageDirectory(file.filePath, packageRoots)
          : undefined,
    }));
}

function collectArrayWorkspace(
  parsedFiles: readonly ParsedFile[],
  resolutionConfig: unknown,
  fileContents: ReadonlyMap<string, string>,
  packageRoots: ReadonlySet<string>,
) {
  const candidates: Candidate[] = [];
  let incomplete = false;
  let workspaceDeclaresArray = false;
  const filesByModule = new Map<string, ParsedFile[]>();
  for (const file of parsedFiles) {
    const keys = swiftModuleKeysOf(file.filePath, resolutionConfig);
    for (const key of keys) {
      const module = swiftModuleSpecOf(key, resolutionConfig)?.name;
      if (module) {
        const files = filesByModule.get(module) ?? [];
        files.push(file);
        filesByModule.set(module, files);
      }
    }
    const payload = file.captureSideChannel as
      | { arrayDeclarations?: ArrayDeclaration[] }
      | undefined;
    if (!Array.isArray(payload?.arrayDeclarations)) incomplete = true;
    if (payload?.arrayDeclarations) {
      // The global name index can contain even an inactive or out-of-scope Array.
      workspaceDeclaresArray ||= payload.arrayDeclarations.some(
        (d) => d.name === 'Array' && d.kind === 'nominal',
      );
      candidates.push(
        ...fileCandidates(
          file,
          keys,
          payload.arrayDeclarations,
          fileContents.get(file.filePath) ?? '',
          packageRoots,
        ),
      );
    }
  }
  return { candidates, filesByModule, incomplete, workspaceDeclaresArray };
}

/** Resolve named array spellings in the declaration's module and lexical scope
 * before the language-independent index step sees them. */
export function qualifySwiftArrayBindings(
  parsedFiles: ParsedFile[],
  resolutionConfig: unknown,
  fileContents: ReadonlyMap<string, string>,
): void {
  const packageRoots = swiftPackageRoots(fileContents.keys());
  const { candidates, filesByModule, incomplete, workspaceDeclaresArray } = collectArrayWorkspace(
    parsedFiles,
    resolutionConfig,
    fileContents,
    packageRoots,
  );
  for (const [i, file] of parsedFiles.entries()) {
    const origins = new Map<string, ArrayOrigin>();
    const ownKeys = swiftModuleKeysOf(file.filePath, resolutionConfig);
    const ownKeySet = new Set(ownKeys);
    const ownPackage = swiftPackageDirectory(file.filePath, packageRoots);
    const testable = new Set(
      (file.captureSideChannel as { testableModules?: readonly string[] } | undefined)
        ?.testableModules,
    );
    const visibleModules = new Map<string, Set<string>>();
    function imports(name: string): Set<string> {
      let seen = visibleModules.get(name);
      if (seen) return seen;
      seen = new Set<string>();
      const queue = file.parsedImports
        .filter((imp) => importsName(imp, name))
        .map((imp) => imp.targetRaw!);
      for (const key of ownKeys) {
        const module = swiftModuleSpecOf(key, resolutionConfig)?.name;
        if (module) queue.push(module);
      }
      for (const module of queue) {
        if (seen.has(module)) continue;
        seen.add(module);
        for (const imported of filesByModule.get(module) ?? []) {
          for (const imp of imported.parsedImports) {
            if (imp.kind === 'reexport' && importsName(imp, name)) queue.push(imp.targetRaw!);
          }
        }
      }
      visibleModules.set(name, seen);
      return seen;
    }
    function visible(candidate: Candidate, ref: TypeRef): boolean {
      const { declaration, moduleKeys } = candidate;
      if (declaration.scope) {
        return candidate.file === file && contains(declaration.scope, ref.lookupPosition);
      }
      if (candidate.file === file) return true;
      if (FILE_LOCAL_ACCESS.has(declaration.access)) return false;
      if (moduleKeys.some((key) => ownKeySet.has(key))) return true;
      if (
        declaration.access === 'package' &&
        candidate.packageDirectory &&
        ownPackage &&
        candidate.packageDirectory !== ownPackage
      )
        return false;
      return moduleKeys.some((key) => {
        const module = swiftModuleSpecOf(key, resolutionConfig)?.name;
        if (!module) return true;
        if (declaration.access === 'internal' && !testable.has(module)) return false;
        return imports(declaration.name).has(module);
      });
    }
    function missingImport(head: string): boolean {
      return [...imports(head)].some((module) => module !== 'Swift' && !filesByModule.has(module));
    }

    function uncertain(candidate: Candidate): boolean {
      const declaration = candidate.declaration;
      if (candidate.conditional || declaration.kind === 'alias') return true;
      return (
        declaration.access === 'package' &&
        !candidate.moduleKeys.some((key) => ownKeySet.has(key)) &&
        (!candidate.packageDirectory || !ownPackage)
      );
    }

    function refineBinding(ref: TypeRef): TypeRef {
      const written = ref.declaredSpelling;
      if (!written) return ref;
      const projection = ref.rawName === UNRESOLVED_SWIFT_INDEX && written.endsWith('.Element');
      const array = swiftArraySpelling(projection ? written.slice(0, -'.Element'.length) : written);
      if (!array || (!array.arrayHead && !array.optionalHead)) return ref;
      const wrapper = array.optionalHead;
      if (
        incomplete ||
        (wrapper &&
          (missingImport(wrapper) ||
            candidates.some((c) => c.declaration.name === wrapper && visible(c, ref))))
      ) {
        return { ...ref, declaredSpelling: UNRESOLVED_SWIFT_INDEX };
      }
      const head = array.arrayHead;
      if (!head) return ref;
      if (missingImport(head)) return { ...ref, declaredSpelling: UNRESOLVED_SWIFT_INDEX };
      const shadows = candidates.filter(
        (c) =>
          (c.declaration.name === head ||
            (c.declaration.kind === 'subscript' && c.declaration.name === 'Array')) &&
          visible(c, ref),
      );
      const updated = applyArrayIdentity(ref, head, array.element, projection, shadows, uncertain);
      if (!projection && head === 'Array') {
        recordArrayOrigin(ref, updated, shadows, file, workspaceDeclaresArray, origins);
      }
      return updated;
    }

    function refine(scope: Scope): Scope {
      let bindings: Map<string, TypeRef> | undefined;
      for (const [name, ref] of scope.typeBindings) {
        const updated = refineBinding(ref);
        if (updated === ref) continue;
        bindings ??= new Map(scope.typeBindings);
        bindings.set(name, updated);
      }
      return bindings ? { ...scope, typeBindings: bindings } : scope;
    }
    const scopes = file.scopes.map(refine);
    if (scopes.some((scope, index) => scope !== file.scopes[index]))
      parsedFiles[i] = { ...file, scopes };
    if (origins.size) fileOrigins.set(parsedFiles[i], origins);
  }
}
