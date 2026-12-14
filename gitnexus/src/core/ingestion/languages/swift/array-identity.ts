import { decodeReceiverChain, encodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import type { SwiftNamedOptionalIndex } from './optional-index.js';
import { isSwiftSdkModule } from './sdk-modules.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ParsedFile, ParsedImport, Range, Scope, ScopeId, TypeRef } from 'gitnexus-shared';
import {
  swiftDeclaredAccess,
  swiftPackageDirectory,
  swiftPackageRoots,
} from './declared-access.js';
import { syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import { swiftBranchLines } from './conditional-directive-preprocess.js';
import { splitSwiftImport } from './import-decomposer.js';
import {
  type SwiftArraySpelling,
  swiftArraySpelling,
  swiftIndexedArraySpelling,
  swiftOptionalSpelling,
  swiftSequenceElement,
} from './array-spelling.js';
import { canonicalName } from './identifiers.js';
import {
  swiftForEachOverload,
  swiftDeclaredSequenceElement,
  type SwiftForEachSignature,
} from './sequence-projections.js';
import { normalizeSwiftTypeName, swiftIndexedTypeName } from './interpret.js';
import { omissible } from './parameter-shape.js';
import { swiftModuleKeysOf, swiftModuleSpecOf, swiftModuleSpecs } from './target-grouping.js';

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
  if (!indexes || (ref.rawName !== 'Array' && ref.rawName !== 'Optional')) return undefined;
  const key = originKey(ref);
  const origin = key === undefined ? undefined : workspaceOrigins.get(indexes)?.get(key);
  if (origin === null)
    return ref.declaredSpelling?.startsWith('Array<') ? 'Swift.Array' : undefined;
  return origin !== undefined && ref.declaredSpelling === ref.rawName
    ? { spelling: ref.rawName, scope: origin }
    : undefined;
}

interface ArrayDeclaration {
  readonly name: 'Array' | 'Swift' | 'Optional' | 'Set' | 'ArraySlice' | 'ContiguousArray';
  readonly kind: 'nominal' | 'alias' | 'subscript' | 'callback';
  readonly callback?: SwiftForEachSignature;
  readonly element?: string;
  readonly access: string;
  readonly scope?: Range;
  readonly privateScopes?: readonly Range[];
  readonly line: number;
}

function unlabeled(parameter: SyntaxNode): boolean {
  const label = parameter.childForFieldName('external_name')?.text;
  return label === undefined || label === '_';
}

/** A single unlabeled index must supply every non-omissible parameter. */
function hasIndexSubscript(member: SyntaxNode): boolean {
  if (member.type !== 'subscript_declaration') return false;
  const parameters = member.namedChildren.filter((child) => child.type === 'parameter');
  const required = parameters.filter((parameter) => !omissible(parameter));
  return required.length === 0
    ? parameters.some(unlabeled)
    : required.length === 1 && unlabeled(required[0]);
}

function subscriptAccess(member: SyntaxNode, extension: SyntaxNode): string {
  const modifiers = member.namedChildren.find((child) => child.type === 'modifiers');
  const access = modifiers?.namedChildren.find(
    (part) => part.type === 'visibility_modifier' && !part.text.includes('('),
  );
  if (access) return access.text;
  const inherited = swiftDeclaredAccess(extension);
  // A private extension defaults its members to file access. An explicit
  // private member is limited to the type and its same-file extensions.
  return inherited === 'private' ? 'fileprivate' : inherited;
}

/** `extension Swift.Array` names the standard type: the compiler keeps the standard
 * subscript for a written `[T]` binding, so only an unqualified name can displace it. */
function declarationName(node: SyntaxNode): ArrayDeclaration['name'] | undefined {
  const name = canonicalName(node.childForFieldName('name')?.text ?? '');
  if (
    name === 'Array' ||
    name === 'Swift' ||
    name === 'Optional' ||
    name === 'Set' ||
    name === 'ArraySlice' ||
    name === 'ContiguousArray'
  )
    return name;
  return undefined;
}

function declarationKind(node: SyntaxNode, extension: boolean): ArrayDeclaration['kind'] {
  if (extension) return 'subscript';
  return node.type === 'typealias_declaration' ? 'alias' : 'nominal';
}

function privateMemberScopes(root: SyntaxNode, name: string): Range[] {
  return root.namedChildren
    .filter((node) => {
      if (node.type !== 'class_declaration') return false;
      const spelling = canonicalName(node.childForFieldName('name')?.text ?? '');
      return spelling === name || spelling === 'Swift.' + name;
    })
    .map((node) => syntheticCapture('', node, '').range);
}

function privateSubscriptVisibility(root: SyntaxNode) {
  const cached = new Map<string, Range[]>();
  return (name: string, access: string, extension: boolean) => {
    if (!extension || access !== 'private') return {};
    let privateScopes = cached.get(name);
    if (!privateScopes) {
      privateScopes = privateMemberScopes(root, name);
      cached.set(name, privateScopes);
    }
    return { privateScopes };
  };
}

function arrayCallbacks(
  node: SyntaxNode,
  privateVisibility: ReturnType<typeof privateSubscriptVisibility>,
): ArrayDeclaration[] {
  const spelling = node.childForFieldName('name')?.text;
  if (spelling !== 'Swift.Array' && declarationName(node) !== 'Array') return [];
  const head = spelling === 'Swift.Array' ? 'Swift' : 'Array';
  const declarations: ArrayDeclaration[] = [];
  for (const method of node.childForFieldName('body')?.namedChildren ?? []) {
    const callback = swiftForEachOverload(node, method);
    if (!callback) continue;
    const access = subscriptAccess(method, node);
    declarations.push({
      name: head,
      kind: 'callback',
      callback,
      access,
      line: method.startPosition.row + 1,
      ...privateVisibility('Array', access, true),
    });
  }
  return declarations;
}

function collectWrapperSites(
  node: SyntaxNode,
  extension: boolean,
  privateVisibility: ReturnType<typeof privateSubscriptVisibility>,
): ArrayDeclaration[] {
  const name = declarationName(node);
  if (!name) return [];
  const element = !extension && name === 'Set' ? swiftDeclaredSequenceElement(node) : undefined;
  const owner = node.parent;
  const sites = extension
    ? (node.childForFieldName('body')?.namedChildren.filter(hasIndexSubscript) ?? [])
    : [node];
  return sites.map((site) => {
    const access = extension ? subscriptAccess(site, node) : swiftDeclaredAccess(node);
    return {
      name,
      kind: declarationKind(node, extension),
      ...(element && { element }),
      access,
      ...privateVisibility(name, access, extension),
      line: site.startPosition.row + 1,
      ...(owner !== null && owner.type !== 'source_file'
        ? { scope: syntheticCapture('', owner, '').range }
        : {}),
    };
  });
}

/** Capture declarations that can shadow standard array and optional spellings.
 * Retain the enclosing scope for local/nested declarations. */
export function swiftArrayDeclarations(root: SyntaxNode): ArrayDeclaration[] {
  const declarations: ArrayDeclaration[] = [];
  const privateVisibility = privateSubscriptVisibility(root);
  for (const node of root.descendantsOfType([
    'class_declaration',
    'protocol_declaration',
    'typealias_declaration',
  ])) {
    const extension = node.childForFieldName('declaration_kind')?.type === 'extension';
    if (extension) declarations.push(...arrayCallbacks(node, privateVisibility));
    declarations.push(...collectWrapperSites(node, extension, privateVisibility));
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
  resolutionConfig: unknown,
): Candidate[] {
  if (!declarations.length) return [];
  const { conditional, inactive } = swiftBranchLines(source);
  const nominalLines = new Map<string, number | undefined>();
  for (const def of file.localDefs) {
    if (def.qualifiedName !== 'Array' && def.qualifiedName !== 'Optional') continue;
    nominalLines.set(
      def.qualifiedName,
      nominalLines.has(def.qualifiedName) ? undefined : def.declarationRange?.startLine,
    );
  }
  return declarations
    .filter((decl) => !inactive.has(decl.line))
    .map((declaration) => ({
      file,
      moduleKeys,
      declaration,
      conditional: conditional.has(declaration.line),
      nominalScope:
        declaration.kind === 'nominal' &&
        !declaration.scope &&
        declaration.line === nominalLines.get(declaration.name)
          ? file.moduleScope
          : undefined,
      packageDirectory:
        declaration.access === 'package'
          ? swiftPackageDirectory(file.filePath, packageRoots, resolutionConfig)
          : undefined,
    }));
}

function moduleFiles(
  filesByModule: Map<string, ParsedFile[]>,
  keys: readonly string[],
  resolutionConfig: unknown,
  file: ParsedFile,
): void {
  for (const key of keys) {
    const module = swiftModuleSpecOf(key, resolutionConfig)?.name;
    if (!module) continue;
    const files = filesByModule.get(module) ?? [];
    files.push(file);
    filesByModule.set(module, files);
  }
}

function collectArrayWorkspace(
  parsedFiles: readonly ParsedFile[],
  resolutionConfig: unknown,
  fileContents: ReadonlyMap<string, string>,
  packageRoots: ReadonlySet<string>,
) {
  const candidates: Candidate[] = [];
  const callbacks: Candidate[] = [];
  const incompleteModuleKeys = new Set<string>();
  let workspaceDeclaresArray = false;
  const filesByModule = new Map<string, ParsedFile[]>();
  for (const file of parsedFiles) {
    const keys = swiftModuleKeysOf(file.filePath, resolutionConfig);
    moduleFiles(filesByModule, keys, resolutionConfig, file);
    const payload = file.captureSideChannel as
      | { arrayDeclarations?: ArrayDeclaration[] }
      | undefined;
    if (!Array.isArray(payload?.arrayDeclarations)) {
      for (const key of keys) incompleteModuleKeys.add(key);
    } else {
      // The global name index can contain even an inactive or out-of-scope Array.
      workspaceDeclaresArray ||= payload.arrayDeclarations.some(
        (d) => d.name === 'Array' && d.kind === 'nominal',
      );
      const declarations = fileCandidates(
        file,
        keys,
        payload.arrayDeclarations,
        fileContents.get(file.filePath) ?? '',
        packageRoots,
        resolutionConfig,
      );
      for (const candidate of declarations) {
        if (candidate.declaration.kind === 'callback') callbacks.push(candidate);
        else candidates.push(candidate);
      }
    }
  }
  return { candidates, callbacks, filesByModule, incompleteModuleKeys, workspaceDeclaresArray };
}

/** What one file sees of the workspace while its array spellings are resolved. */
interface FileView {
  readonly resolutionConfig: unknown;
  readonly filesByModule: ReadonlyMap<string, ParsedFile[]>;
  readonly ownKeys: readonly string[];
  readonly ownKeySet: ReadonlySet<string>;
  readonly ownPackage: string | undefined;
  readonly testable: ReadonlySet<string>;
  readonly visibleModules: Map<string, Set<string>>;
}

function reexportTargets(imported: ParsedFile, name: string): string[] {
  return imported.parsedImports
    .filter((imp) => imp.kind === 'reexport' && importsName(imp, name))
    .map((imp) => imp.targetRaw!);
}

function ownModuleNames(view: FileView): string[] {
  const names: string[] = [];
  for (const key of view.ownKeys) {
    const module = swiftModuleSpecOf(key, view.resolutionConfig)?.name;
    if (module) names.push(module);
  }
  return names;
}

function importedModules(file: ParsedFile, view: FileView, name: string): Set<string> {
  const cached = view.visibleModules.get(name);
  if (cached) return cached;
  const seen = new Set<string>();
  const queue = [
    ...file.parsedImports.filter((imp) => importsName(imp, name)).map((imp) => imp.targetRaw!),
    ...ownModuleNames(view),
  ];
  for (const module of queue) {
    if (seen.has(module)) continue;
    seen.add(module);
    for (const imported of view.filesByModule.get(module) ?? []) {
      queue.push(...reexportTargets(imported, name));
    }
  }
  view.visibleModules.set(name, seen);
  return seen;
}

function packageHidden(view: FileView, candidate: Candidate): boolean {
  return (
    candidate.declaration.access === 'package' &&
    !!candidate.packageDirectory &&
    !!view.ownPackage &&
    candidate.packageDirectory !== view.ownPackage
  );
}

function importedThroughKey(
  file: ParsedFile,
  view: FileView,
  candidate: Candidate,
  key: string,
): boolean {
  const { declaration } = candidate;
  const module = swiftModuleSpecOf(key, view.resolutionConfig)?.name;
  if (!module) return true;
  if (declaration.access === 'internal' && !view.testable.has(module)) return false;
  return importedModules(file, view, declaration.name).has(module);
}

function candidateVisible(
  file: ParsedFile,
  view: FileView,
  candidate: Candidate,
  position: TypeRef['lookupPosition'],
): boolean {
  const { declaration, moduleKeys } = candidate;
  if (declaration.scope) {
    return candidate.file === file && contains(declaration.scope, position);
  }
  if (candidate.file === file)
    return declaration.privateScopes?.some((range) => contains(range, position)) ?? true;
  if (FILE_LOCAL_ACCESS.has(declaration.access)) return false;
  if (moduleKeys.some((key) => view.ownKeySet.has(key))) return true;
  if (packageHidden(view, candidate)) return false;
  return moduleKeys.some((key) => importedThroughKey(file, view, candidate, key));
}

/** Missing declaration facts can hide a public name in any module that file belongs to. */
function incompleteModuleVisible(
  file: ParsedFile,
  view: FileView,
  keys: ReadonlySet<string>,
  names: readonly string[],
): boolean {
  for (const key of keys) {
    if (view.ownKeySet.has(key)) return true;
    const module = swiftModuleSpecOf(key, view.resolutionConfig)?.name;
    if (module && names.some((name) => importedModules(file, view, name).has(module))) return true;
  }
  return false;
}

function missingImport(file: ParsedFile, view: FileView, head: string): boolean {
  return [...importedModules(file, view, head)].some(
    (module) =>
      !view.filesByModule.has(module) &&
      (!isSwiftSdkModule(module) ||
        swiftModuleSpecs(view.resolutionConfig)?.some((spec) => spec.name === module) === true),
  );
}

function uncertainFor(view: FileView): (candidate: Candidate) => boolean {
  return (candidate) => {
    const declaration = candidate.declaration;
    if (candidate.conditional || declaration.kind === 'alias') return true;
    return (
      declaration.access === 'package' &&
      !candidate.moduleKeys.some((key) => view.ownKeySet.has(key)) &&
      (!candidate.packageDirectory || !view.ownPackage)
    );
  };
}

/** An optional spelling that is missing an import or names a visible workspace
 * declaration cannot be trusted. */
function wrapperDisplaced(
  file: ParsedFile,
  view: FileView,
  candidates: readonly Candidate[],
  wrapper: string | undefined,
  ref: TypeRef,
): boolean {
  return (
    !!wrapper &&
    (missingImport(file, view, wrapper) ||
      candidates.some(
        (c) =>
          c.declaration.kind !== 'subscript' &&
          c.declaration.name === wrapper &&
          candidateVisible(file, view, c, ref.lookupPosition),
      ))
  );
}

interface BindingLookup {
  projectedElement(ref: TypeRef, container: string, callback: boolean): TypeRef;
  nominalOptional(
    ref: TypeRef,
    projection: boolean,
    wrapper: string | undefined,
  ): TypeRef | undefined;
  standardWrapper(ref: TypeRef, head: string): boolean;
  refineArray(ref: TypeRef, array: SwiftArraySpelling, projection: boolean): TypeRef;
}

// A written Optional<T> can shadow an outer array just as T? does. Only
// reduce it to the usual receiver name after excluding workspace wrappers.
function optionalValue(ref: TypeRef, written: string, lookup: BindingLookup): TypeRef {
  const value = swiftOptionalSpelling(written);
  const head = value?.optionalHead;
  if (!head) return ref;
  const unwrapped = ref.rawName === UNRESOLVED_SWIFT_INDEX;
  if (!unwrapped) {
    const nominal = lookup.nominalOptional(ref, false, head);
    if (nominal) return nominal;
  }
  if (!lookup.standardWrapper(ref, head))
    return { ...ref, declaredSpelling: UNRESOLVED_SWIFT_INDEX };
  // A successful binding also unwraps generic payloads such as Box<User>.
  if (unwrapped) {
    const rawName = normalizeSwiftTypeName(value.wrapped, { preserveArraySugar: true });
    return { ...ref, rawName, declaredSpelling: value.wrapped };
  }
  const rawName = swiftIndexedTypeName(value.wrapped);
  if (!rawName || swiftOptionalSpelling(value.wrapped)) return ref;
  return { ...ref, rawName, declaredSpelling: value.wrapped + '?' };
}

function refineBinding(ref: TypeRef, lookup: BindingLookup): TypeRef {
  const written = ref.declaredSpelling;
  if (!written) return ref;
  if (ref.rawName === UNRESOLVED_SWIFT_INDEX) {
    if (written.endsWith('.forEach'))
      return lookup.projectedElement(ref, written.slice(0, -'.forEach'.length), true);
    if (written.endsWith('.Element'))
      return lookup.projectedElement(ref, written.slice(0, -'.Element'.length), false);
  }
  const array = swiftIndexedArraySpelling(written);
  return array ? lookup.refineArray(ref, array, false) : optionalValue(ref, written, lookup);
}

function refineScope(scope: Scope, lookup: BindingLookup): Scope {
  let bindings: Map<string, TypeRef> | undefined;
  for (const [name, ref] of scope.typeBindings) {
    const updated = refineBinding(ref, lookup);
    if (updated === ref) continue;
    bindings ??= new Map(scope.typeBindings);
    bindings.set(name, updated);
  }
  return bindings ? { ...scope, typeBindings: bindings } : scope;
}

function fileViewOf(
  file: ParsedFile,
  filesByModule: ReadonlyMap<string, ParsedFile[]>,
  resolutionConfig: unknown,
  packageRoots: ReadonlySet<string>,
): FileView {
  const ownKeys = swiftModuleKeysOf(file.filePath, resolutionConfig);
  return {
    resolutionConfig,
    filesByModule,
    ownKeys,
    ownKeySet: new Set(ownKeys),
    ownPackage: swiftPackageDirectory(file.filePath, packageRoots, resolutionConfig),
    testable: new Set(
      (file.captureSideChannel as { testableModules?: readonly string[] } | undefined)
        ?.testableModules,
    ),
    visibleModules: new Map<string, Set<string>>(),
  };
}

/** Whether an active top-level declaration named `head` (`Array`, or the module name
 * `Swift`) is visible in `file`: an `extension <head>` there then extends that declaration
 * rather than the standard type. A declaration that is inactive, or that no import
 * of the file reaches, does not count. */
export function swiftArrayHeadDeclaredIn(
  parsedFiles: readonly ParsedFile[],
  resolutionConfig: unknown,
  fileContents: ReadonlyMap<string, string>,
): (file: ParsedFile, head: string) => boolean {
  const packageRoots = swiftPackageRoots(fileContents.keys());
  const workspace = collectArrayWorkspace(
    parsedFiles,
    resolutionConfig,
    fileContents,
    packageRoots,
  );
  return qualifiedArrayHeads(workspace, resolutionConfig, packageRoots);
}

function qualifiedArrayHeads(
  { candidates, filesByModule }: ReturnType<typeof collectArrayWorkspace>,
  resolutionConfig: unknown,
  packageRoots: ReadonlySet<string>,
): (file: ParsedFile, head: string) => boolean {
  const views = new Map<string, FileView>();
  return (file, head) => {
    const view =
      views.get(file.filePath) ?? fileViewOf(file, filesByModule, resolutionConfig, packageRoots);
    views.set(file.filePath, view);
    return candidates.some(
      (c) =>
        c.declaration.name === head &&
        c.declaration.kind !== 'subscript' &&
        !c.declaration.scope &&
        candidateVisible(file, view, c, undefined),
    );
  };
}

/** Only a proven nominal Optional can reverse the syntactic refusal of a bare subscript.
 * Keep the original refusal for every other index shape, shadow and missing binding. */
function resolveNominalOptionalIndices(
  file: ParsedFile,
  scopes: readonly Scope[],
  proven: ReadonlySet<TypeRef>,
) {
  const hints = (file.captureSideChannel as { nominalIndices?: readonly SwiftNamedOptionalIndex[] })
    ?.nominalIndices;
  if (!hints?.length || !proven.size) return file.referenceSites;
  const byPosition = new Map(hints.map((site) => [`${site.line}:${site.column}`, site]));
  const byScope = new Map(scopes.map((scope) => [scope.id, scope]));
  return file.referenceSites.map((site) => {
    const hint = byPosition.get(`${site.atRange.startLine}:${site.atRange.startCol}`);
    if (!hint) return site;
    const chain = decodeReceiverChain(site.receiverChain);
    if (
      chain?.baseReceiverName !== hint.name ||
      chain.steps.length !== 1 ||
      chain.steps[0]?.kind !== 'index'
    )
      return site;
    for (
      let scope = byScope.get(site.inScope);
      scope;
      scope = scope.parent ? byScope.get(scope.parent) : undefined
    ) {
      const binding = scope.typeBindings.get(hint.name);
      if (!binding) continue;
      if (!proven.has(binding) || chain.truncated === hint.unwrapsContainer) return site;
      const receiverChain = encodeReceiverChain(chain.baseReceiverName, chain.steps, {
        truncated: hint.unwrapsContainer,
      });
      return receiverChain ? { ...site, receiverChain } : site;
    }
    return site;
  });
}

/** Resolve named array spellings in the declaration's module and lexical scope
 * before the language-independent index step sees them. */
export function qualifySwiftArrayBindings(
  parsedFiles: ParsedFile[],
  resolutionConfig: unknown,
  fileContents: ReadonlyMap<string, string>,
): void {
  const packageRoots = swiftPackageRoots(fileContents.keys());
  const workspace = collectArrayWorkspace(
    parsedFiles,
    resolutionConfig,
    fileContents,
    packageRoots,
  );
  const { candidates, callbacks, filesByModule, incompleteModuleKeys, workspaceDeclaresArray } =
    workspace;
  const declaredIn = qualifiedArrayHeads(workspace, resolutionConfig, packageRoots);
  const overloads = callbacks.filter((c) => !declaredIn(c.file, c.declaration.name));
  for (const [i, file] of parsedFiles.entries()) {
    const origins = new Map<string, ArrayOrigin>();
    const view = fileViewOf(file, filesByModule, resolutionConfig, packageRoots);
    const uncertain = uncertainFor(view);
    const nominalOptionals = new Set<TypeRef>();

    function nominalOptional(
      ref: TypeRef,
      projection: boolean,
      wrapper: string | undefined,
    ): TypeRef | undefined {
      if (projection || wrapper !== 'Optional') return undefined;
      if (missingImport(file, view, 'Optional')) return undefined;
      const visible = candidates.filter(
        (c) =>
          c.declaration.name === 'Optional' &&
          c.declaration.kind !== 'subscript' &&
          candidateVisible(file, view, c, ref.lookupPosition),
      );
      const [candidate] = visible;
      if (visible.length !== 1 || !candidate?.nominalScope || uncertain(candidate))
        return undefined;
      const key = originKey(ref);
      const nominal = { ...ref, rawName: 'Optional', declaredSpelling: 'Optional' };
      if (key) origins.set(key, candidate.nominalScope);
      nominalOptionals.add(nominal);
      return nominal;
    }

    function standardWrapper(ref: TypeRef, head: string): boolean {
      return (
        !incompleteModuleVisible(file, view, incompleteModuleKeys, [head]) &&
        !wrapperDisplaced(file, view, candidates, head, ref)
      );
    }

    function refineArray(ref: TypeRef, array: SwiftArraySpelling, projection: boolean): TypeRef {
      if (!array.arrayHead && !array.optionalHead) return ref;
      const wrapper = array.optionalHead;
      const names = [array.arrayHead, array.arrayHead && 'Array', wrapper].filter(
        (name): name is 'Array' | 'Swift' | 'Optional' => !!name,
      );
      if (incompleteModuleVisible(file, view, incompleteModuleKeys, names))
        return { ...ref, declaredSpelling: UNRESOLVED_SWIFT_INDEX };
      const nominal = nominalOptional(ref, projection, wrapper);
      if (nominal) return nominal;
      if (wrapperDisplaced(file, view, candidates, wrapper, ref)) {
        return { ...ref, declaredSpelling: UNRESOLVED_SWIFT_INDEX };
      }
      const head = array.arrayHead;
      if (!head) return ref;
      if (missingImport(file, view, head))
        return { ...ref, declaredSpelling: UNRESOLVED_SWIFT_INDEX };
      const shadows = candidates.filter(
        (c) =>
          (c.declaration.name === head ||
            (c.declaration.kind === 'subscript' && c.declaration.name === 'Array')) &&
          candidateVisible(file, view, c, ref.lookupPosition),
      );
      const updated = applyArrayIdentity(ref, head, array.element, projection, shadows, uncertain);
      if (!projection && head === 'Array') {
        recordArrayOrigin(ref, updated, shadows, file, workspaceDeclaresArray, origins);
      }
      return updated;
    }

    function callbackType(ref: TypeRef, standard: TypeRef): TypeRef {
      const visible = overloads.filter(
        (c) =>
          (!c.declaration.callback?.element ||
            c.declaration.callback.element === standard.rawName) &&
          candidateVisible(file, view, c, ref.lookupPosition),
      );
      if (!visible.length) return standard;
      const input = visible[0].declaration.callback?.input;
      if (visible.length !== 1 || uncertain(visible[0]) || !input) return ref;
      return input === 'Element' ? standard : { ...ref, rawName: input, declaredSpelling: input };
    }

    function projectSequence(ref: TypeRef, container: string): TypeRef {
      const sequence = swiftSequenceElement(container);
      if (!sequence) return ref;
      if (standardWrapper(ref, sequence.head))
        return { ...ref, rawName: sequence.element, declaredSpelling: sequence.element };
      const nominal = candidates.filter(
        (c) =>
          c.declaration.name === sequence.head &&
          candidateVisible(file, view, c, ref.lookupPosition),
      );
      const element = nominal[0]?.declaration.element;
      if (nominal.length !== 1 || !element || uncertain(nominal[0])) return ref;
      return { ...ref, rawName: element, declaredSpelling: element };
    }

    function projectedElement(ref: TypeRef, container: string, callback: boolean): TypeRef {
      const array = swiftArraySpelling(container);
      if (!array) return projectSequence(ref, container);
      const standard = array.arrayHead
        ? refineArray(ref, array, true)
        : { ...ref, rawName: array.element, declaredSpelling: array.element };
      if (!callback || standard.rawName === UNRESOLVED_SWIFT_INDEX) return standard;
      return callbackType(ref, standard);
    }
    const lookup: BindingLookup = {
      standardWrapper,
      refineArray,
      nominalOptional,
      projectedElement,
    };
    const scopes = file.scopes.map((scope) => refineScope(scope, lookup));
    if (scopes.some((scope, index) => scope !== file.scopes[index])) {
      const referenceSites = resolveNominalOptionalIndices(file, scopes, nominalOptionals);
      parsedFiles[i] = { ...file, scopes, referenceSites };
    }
    if (origins.size) fileOrigins.set(parsedFiles[i], origins);
  }
}
