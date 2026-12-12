import type { ParsedFile, ParsedImport, Range, Scope, TypeRef } from 'gitnexus-shared';
import {
  swiftDeclaredAccess,
  swiftPackageDirectory,
  swiftPackageRoots,
} from './declared-access.js';
import { syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import { swiftConditionalLines, swiftInactiveLines } from './conditional-directive-preprocess.js';
import { splitSwiftImport } from './import-decomposer.js';
import { swiftArraySpelling, swiftIndexedArraySpelling } from './array-spelling.js';
import { canonicalName } from './identifiers.js';
import { swiftModuleKeysOf, swiftModuleSpecOf } from './target-grouping.js';

/** Neither a nominal type name nor a container spelling. An index on a
 * displaced or ambiguous binding cannot fall back to a user declaration. */
export const UNRESOLVED_SWIFT_INDEX = '?';
const FILE_LOCAL_ACCESS = new Set(['fileprivate', 'private']);

interface ArrayDeclaration {
  readonly name: 'Array' | 'Swift' | 'Optional';
  readonly kind: 'nominal' | 'alias' | 'subscript';
  readonly access: string;
  readonly scope?: Range;
  readonly privateScopes?: readonly Range[];
  readonly line: number;
}

function omissible(parameter: SyntaxNode): boolean {
  let token = parameter.nextSibling;
  while (token?.type === 'comment' || token?.type === 'multiline_comment')
    token = token.nextSibling;
  return token?.type === '=' || parameter.children.some((part) => part.type === '...');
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
  if (name === 'Array' || name === 'Swift' || name === 'Optional') return name;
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
    const name = declarationName(node);
    if (!name) continue;
    const owner = node.parent;
    const sites = extension
      ? (node.childForFieldName('body')?.namedChildren.filter(hasIndexSubscript) ?? [])
      : [node];
    for (const site of sites) {
      const access = extension ? subscriptAccess(site, node) : swiftDeclaredAccess(node);
      declarations.push({
        name,
        kind: declarationKind(node, extension),
        access,
        ...privateVisibility(name, access, extension),
        line: site.startPosition.row + 1,
        ...(owner !== null && owner.type !== 'source_file'
          ? { scope: syntheticCapture('', owner, '').range }
          : {}),
      });
    }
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

function contains(range: Range, pos: TypeRef['lookupPosition']): boolean {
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
  return declarations
    .filter((decl) => !inactive.has(decl.line))
    .map((declaration) => ({
      file,
      moduleKeys,
      declaration,
      conditional: conditional.has(declaration.line),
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
  const incompleteModuleKeys = new Set<string>();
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
    if (!Array.isArray(payload?.arrayDeclarations)) {
      for (const key of keys) incompleteModuleKeys.add(key);
    } else {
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
  return { candidates, filesByModule, incompleteModuleKeys };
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
  ref: TypeRef,
): boolean {
  const { declaration, moduleKeys } = candidate;
  if (declaration.scope) {
    return candidate.file === file && contains(declaration.scope, ref.lookupPosition);
  }
  if (candidate.file === file)
    return declaration.privateScopes?.some((range) => contains(range, ref.lookupPosition)) ?? true;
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
    (module) => module !== 'Swift' && !view.filesByModule.has(module),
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
        (c) => c.declaration.name === wrapper && candidateVisible(file, view, c, ref),
      ))
  );
}

function refineScope(scope: Scope, refineBinding: (ref: TypeRef) => TypeRef): Scope {
  let bindings: Map<string, TypeRef> | undefined;
  for (const [name, ref] of scope.typeBindings) {
    const updated = refineBinding(ref);
    if (updated === ref) continue;
    bindings ??= new Map(scope.typeBindings);
    bindings.set(name, updated);
  }
  return bindings ? { ...scope, typeBindings: bindings } : scope;
}

/** Resolve named array spellings in the declaration's module and lexical scope
 * before the language-independent index step sees them. */
export function qualifySwiftArrayBindings(
  parsedFiles: ParsedFile[],
  resolutionConfig: unknown,
  fileContents: ReadonlyMap<string, string>,
): void {
  const packageRoots = swiftPackageRoots(fileContents.keys());
  const { candidates, filesByModule, incompleteModuleKeys } = collectArrayWorkspace(
    parsedFiles,
    resolutionConfig,
    fileContents,
    packageRoots,
  );
  for (const [i, file] of parsedFiles.entries()) {
    const ownKeys = swiftModuleKeysOf(file.filePath, resolutionConfig);
    const ownKeySet = new Set(ownKeys);
    const ownPackage = swiftPackageDirectory(file.filePath, packageRoots);
    const testable = new Set(
      (file.captureSideChannel as { testableModules?: readonly string[] } | undefined)
        ?.testableModules,
    );
    const visibleModules = new Map<string, Set<string>>();
    const view: FileView = {
      resolutionConfig,
      filesByModule,
      ownKeys,
      ownKeySet,
      ownPackage,
      testable,
      visibleModules,
    };
    const uncertain = uncertainFor(view);

    function refineBinding(ref: TypeRef): TypeRef {
      const written = ref.declaredSpelling;
      if (!written) return ref;
      const projection = ref.rawName === UNRESOLVED_SWIFT_INDEX && written.endsWith('.Element');
      const array = projection
        ? swiftArraySpelling(written.slice(0, -'.Element'.length))
        : swiftIndexedArraySpelling(written);
      if (!array || (!array.arrayHead && !array.optionalHead)) return ref;
      const wrapper = array.optionalHead;
      const names = [array.arrayHead, array.arrayHead && 'Array', wrapper].filter(
        (name): name is 'Array' | 'Swift' | 'Optional' => !!name,
      );
      if (
        incompleteModuleVisible(file, view, incompleteModuleKeys, names) ||
        wrapperDisplaced(file, view, candidates, wrapper, ref)
      ) {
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
          candidateVisible(file, view, c, ref),
      );
      return applyArrayIdentity(ref, head, array.element, projection, shadows, uncertain);
    }

    const scopes = file.scopes.map((scope) => refineScope(scope, refineBinding));
    if (scopes.some((scope, index) => scope !== file.scopes[index]))
      parsedFiles[i] = { ...file, scopes };
  }
}
