import type { ParsedFile, ParsedImport, Range, Scope, TypeRef } from 'gitnexus-shared';
import { swiftDeclaredAccess, swiftPackageDirectory } from './declared-access.js';
import { syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import { swiftConditionalLines, swiftInactiveLines } from './conditional-directive-preprocess.js';
import { splitSwiftImport } from './import-decomposer.js';
import { canonicalName } from './identifiers.js';
import { swiftModuleKeysOf, swiftModuleSpecOf } from './target-grouping.js';

/** Neither a nominal type name nor a container spelling. An index on a
 * displaced or ambiguous binding cannot fall back to a user declaration. */
export const UNRESOLVED_SWIFT_INDEX = '?';

interface ArrayDeclaration {
  readonly name: 'Array' | 'Swift';
  readonly kind: 'nominal' | 'alias' | 'subscript';
  readonly access: string;
  readonly scope?: Range;
  readonly line: number;
}

/** Capture possible shadows of the two names used to spell a standard array.
 * Retain the enclosing scope for local/nested declarations. */
export function swiftArrayDeclarations(root: SyntaxNode): ArrayDeclaration[] {
  const declarations: ArrayDeclaration[] = [];
  for (const node of root.descendantsOfType([
    'class_declaration',
    'protocol_declaration',
    'typealias_declaration',
  ])) {
    const nameNode = node.childForFieldName('name');
    if (!nameNode) continue;
    const name = canonicalName(nameNode.text);
    const extension = node.childForFieldName('declaration_kind')?.type === 'extension';
    if (name !== 'Array' && name !== 'Swift' && !(extension && name === 'Swift.Array')) continue;
    if (
      extension &&
      !node.childForFieldName('body')?.namedChildren.some((member) => {
        if (member.type !== 'subscript_declaration') return false;
        const first = member.namedChildren.find((child) => child.type === 'parameter');
        const label = first?.childForFieldName('external_name')?.text;
        return label === undefined || label === '_';
      })
    )
      continue;
    const owner = node.parent;
    declarations.push({
      name: name === 'Swift' ? 'Swift' : 'Array',
      kind: extension ? 'subscript' : node.type === 'typealias_declaration' ? 'alias' : 'nominal',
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

/** Resolve named array spellings in the declaration's module and lexical scope
 * before the language-independent index step sees them. */
export function qualifySwiftArrayBindings(
  parsedFiles: ParsedFile[],
  resolutionConfig: unknown,
  fileContents: ReadonlyMap<string, string>,
): void {
  const candidates: Candidate[] = [];
  let incomplete = false;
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
    if (payload?.arrayDeclarations?.length) {
      const source = fileContents.get(file.filePath) ?? '';
      const conditional = swiftConditionalLines(source);
      const inactive = swiftInactiveLines(source);
      for (const declaration of payload.arrayDeclarations) {
        if (!inactive.has(declaration.line))
          candidates.push({
            file,
            declaration,
            moduleKeys: keys,
            conditional: conditional.has(declaration.line),
            packageDirectory:
              declaration.access === 'package'
                ? swiftPackageDirectory(file.filePath, fileContents)
                : undefined,
          });
      }
    }
  }
  for (const [i, file] of parsedFiles.entries()) {
    const ownKeys = swiftModuleKeysOf(file.filePath, resolutionConfig);
    const ownPackage = swiftPackageDirectory(file.filePath, fileContents);
    const testable = (
      file.captureSideChannel as { testableModules?: readonly string[] } | undefined
    )?.testableModules;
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
      if (['fileprivate', 'private'].includes(declaration.access)) return false;
      if (ownKeys.some((key) => moduleKeys.includes(key))) return true;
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
        if (declaration.access === 'internal' && !testable?.includes(module)) return false;
        return imports(declaration.name).has(module);
      });
    }
    function refine(scope: Scope): Scope {
      let bindings: Map<string, TypeRef> | undefined;
      for (const [name, ref] of scope.typeBindings) {
        const match = /^(Swift\.)?Array<(.+)>([?!]?)$/.exec(ref.declaredSpelling ?? '');
        if (!match) continue;
        const head = match[1] ? 'Swift' : 'Array';
        const shadows = candidates.filter(
          (c) =>
            (c.declaration.name === head || c.declaration.kind === 'subscript') && visible(c, ref),
        );
        // Direct member lookup also reads the written spelling. Preserve it
        // when the parameter already names the standard collection.
        let spelling = match[0];
        if (shadows.length) {
          const nominal = shadows.filter((c) => c.declaration.kind === 'nominal');
          spelling =
            nominal.length === 1 &&
            head === 'Array' &&
            !shadows.some(
              (c) =>
                c.conditional ||
                c.declaration.kind === 'alias' ||
                (c.declaration.access === 'package' &&
                  !ownKeys.some((key) => c.moduleKeys.includes(key)) &&
                  (!c.packageDirectory || !ownPackage)),
            )
              ? 'Array'
              : UNRESOLVED_SWIFT_INDEX;
        }
        if (
          incomplete ||
          [...imports(head)].some((module) => module !== 'Swift' && !filesByModule.has(module))
        )
          spelling = UNRESOLVED_SWIFT_INDEX;
        if (spelling === ref.declaredSpelling) continue;
        bindings ??= new Map(scope.typeBindings);
        bindings.set(name, { ...ref, declaredSpelling: spelling });
      }
      return bindings ? { ...scope, typeBindings: bindings } : scope;
    }
    const scopes = file.scopes.map(refine);
    if (scopes.some((scope, index) => scope !== file.scopes[index]))
      parsedFiles[i] = { ...file, scopes };
  }
}
