import type Parser from 'tree-sitter';
import { ParseTimeoutError, parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { getJavaParser } from './query.js';
import { JAVA_IDENTIFIER, javaTypeText } from './type-spelling.js';
import { javaRouteStringLiteral } from '../../route-extractors/java-const-resolver.js';
import {
  annotationFileFacts,
  trackAnnotationReads,
  type AnnotationDefinition,
  type AnnotationFileFacts,
  type AnnotationLookup,
} from '../../route-extractors/spring-annotation-project.js';
import {
  resolveSpringAnnotationAlias,
  springAnnotationHomes,
} from '../../route-extractors/spring-shared.js';

export const namedTypes = new Set([
  'class_declaration',
  'interface_declaration',
  'record_declaration',
  'enum_declaration',
  'annotation_type_declaration',
]);

/**
 * The name an identifier spells. javac translates a unicode escape before it lexes (JLS 3.3), so
 * `@\u0047etMapping` is `@GetMapping`.
 */
export function javaIdentifier(text: string): string {
  // Consume pairs first. In a recovered header the second backslash in a
  // string such as "\\u005c" cannot start a Unicode escape (JLS 3.3).
  return text.replace(/\\\\|\\u+([0-9a-fA-F]{4})/g, (escape, hex: string | undefined) =>
    hex === undefined ? escape : String.fromCodePoint(Number.parseInt(hex, 16)),
  );
}

/**
 * The name an annotation is written with, unicode escapes translated. The Java grammar does not
 * lex an escape inside an identifier: it leaves an `ERROR` node and an identifier that holds the
 * rest of the name, so the name is read from the source text between the `@` and the arguments.
 */
export function annotationWrittenName(annotation: Parser.SyntaxNode): string {
  const nameNode = annotation.childForFieldName('name');
  const name = nameNode?.text ?? '';
  const hasError =
    annotation.children.some((child) => child.type === 'ERROR') ||
    (nameNode?.descendantsOfType('ERROR').length ?? 0) > 0;
  if (!hasError) return name;
  const end = annotation.childForFieldName('arguments')?.startIndex ?? annotation.endIndex;
  return javaIdentifier(annotation.text.slice(1, end - annotation.startIndex).trim());
}

/**
 * The name of an annotation member (`path`, `value`), unicode escapes translated. An escape in the
 * key leaves an `ERROR` node inside the pair or just before it, so the key is read from the source
 * text between the start of that node and the value.
 */
export function memberKeyName(key: Parser.SyntaxNode): string {
  const pair = key.parent;
  const value = pair?.childForFieldName('value');
  if (!pair || !value) return key.text;
  const before = pair.previousSibling;
  const escaped = before?.type === 'ERROR' && before.endIndex === pair.startIndex ? before : null;
  if (!escaped && !pair.children.some((child) => child.type === 'ERROR')) return key.text;
  const start = escaped?.startIndex ?? pair.startIndex;
  const text = pair.tree.rootNode.text.slice(start, value.startIndex);
  return javaIdentifier(text.replace(/=\s*$/, '').trim());
}

/** The keyword token of a type declaration (`class`, `interface`, `enum`, `record`, or the one-token annotation form). */
const isDeclarationKeyword = (type: string): boolean =>
  /^@?(class|interface|enum|record)$/.test(type);

/**
 * Whether the header of a declaration (its name, type parameters and supertypes, not its modifiers
 * or body) holds a node the grammar could not lex: it does not lex a unicode escape inside an
 * identifier, so such a name is split into an `ERROR` node and the rest of the identifier.
 */
export function headerHasError(declaration: Parser.SyntaxNode): boolean {
  const body = declaration.childForFieldName('body');
  return declaration.children.some(
    (child) => child.type !== 'modifiers' && child.id !== body?.id && child.hasError,
  );
}

/** The source text of a declaration between its keyword and its body, unicode escapes translated. */
function headerText(declaration: Parser.SyntaxNode): string {
  const keyword = declaration.children.find((child) => isDeclarationKeyword(child.type));
  const body = declaration.childForFieldName('body');
  if (!keyword || !body) return '';
  const start = keyword.endIndex - declaration.startIndex;
  return javaIdentifier(declaration.text.slice(start, body.startIndex - declaration.startIndex));
}

const headerName = new RegExp(String.raw`^\s*(${JAVA_IDENTIFIER})`, 'u');

/** The name a declaration is written with, unicode escapes translated. */
export function declaredName(declaration: Parser.SyntaxNode): string | undefined {
  if (!headerHasError(declaration)) return declaration.childForFieldName('name')?.text;
  return headerName.exec(headerText(declaration))?.[1];
}

/** Reparse an escaped declaration header so Java comments and annotation arguments cannot supply a supertype. */
export function headerSupertypes(declaration: Parser.SyntaxNode): {
  extended: string[][];
  implemented: string[][];
} {
  const out = { extended: [] as string[][], implemented: [] as string[][] };
  const keyword = declaration.children.find((child) => isDeclarationKeyword(child.type));
  if (!keyword) return out;
  let root: Parser.SyntaxNode;
  try {
    root = parseSourceSafe(
      getJavaParser(),
      keyword.text + ' ' + headerText(declaration) + ' {}',
    ).rootNode;
  } catch (error) {
    if (error instanceof ParseTimeoutError) return out;
    throw error;
  }
  const recovered = root.firstNamedChild;
  if (root.hasError || root.namedChildCount !== 1 || recovered?.type !== declaration.type)
    return out;
  for (const child of recovered.namedChildren) {
    if (child.type === 'super_interfaces') collectTypePaths(child, out.implemented);
    if (child.type === 'superclass' || child.type === 'extends_interfaces')
      collectTypePaths(child, out.extended);
  }
  return out;
}

/**
 * What a written type carries besides the names of the types it is made of: type arguments and
 * type-use annotations (with their arguments) name no supertype and no member of one.
 */
const TYPE_DECORATIONS = new Set(['type_arguments', 'annotation', 'marker_annotation']);

/** The segments a type is written with: `a.Outer<X>.Inner` is `['a', 'Outer', 'Inner']`. */
function typePath(node: Parser.SyntaxNode): string[] {
  if (node.type === 'type_identifier') return [node.text];
  if (node.type !== 'scoped_type_identifier' && node.type !== 'generic_type') return [];
  return node.namedChildren.filter((child) => !TYPE_DECORATIONS.has(child.type)).flatMap(typePath);
}

/** Adds the written path of each type at or below `node` to `out`. */
function collectTypePaths(node: Parser.SyntaxNode, out: string[][]): void {
  // `Handler<Api>` implements Handler; the type arguments name no implemented interface.
  if (TYPE_DECORATIONS.has(node.type)) return;
  if (node.type === 'type_identifier' || node.type === 'scoped_type_identifier') {
    out.push(typePath(node));
    return;
  }
  for (const child of node.namedChildren) collectTypePaths(child, out);
}

/** Adds the simple names of the types written at or below `node` to `out`. */
export function collectTypeNames(node: Parser.SyntaxNode, out: string[]): void {
  const paths: string[][] = [];
  collectTypePaths(node, paths);
  for (const path of paths) out.push(path.at(-1) ?? '');
}

/**
 * What the name of an annotation binds to (JLS 6.4.1, 6.5.5):
 * - `spring`: the framework's own annotation type, proven by an import or the written-out package;
 * - `foreign`: another type, so the annotation says nothing about Spring;
 * - `unproven`: nothing in the file binds the name (the file may name the type through its
 *   package, or omit an import), so a reader that wants proof refuses it and one that only wants
 *   to exclude other types reads it as the framework's.
 */
export type AnnotationBinding = 'spring' | 'foreign' | 'unproven';

export type AnnotationBinder = ((annotation: Parser.SyntaxNode) => AnnotationBinding) & {
  isNonMapping?: (annotation: Parser.SyntaxNode) => boolean;
  mappingPaths?: (annotation: Parser.SyntaxNode) => AnnotationDefinition['mappingPaths'];
};

const TYPE_BODIES = new Set(['class_body', 'interface_body', 'enum_body', 'annotation_type_body']);
const SUPERTYPE_CLAUSES = new Set(['superclass', 'super_interfaces', 'extends_interfaces']);

interface Imports {
  /** Simple name to qualified name, for single-type imports. */
  single: Map<string, string>;
  /** Simple name to the qualified members it names, for single static imports (member types too). */
  staticNames: Map<string, string[]>;
  /** Packages and types imported on demand, without `.*`. */
  onDemand: Set<string>;
  /** Types whose static members, member types included, are imported on demand, without `.*`. */
  staticOnDemand: Set<string>;
}

interface ImportDeclaration {
  target: string;
  isStatic: boolean;
  onDemand: boolean;
}

/** Translate escapes before lexing the name. A package can even have an
 * escaped comment delimiter that hid the real end of the declaration. */
function nameDeclaration(node: Parser.SyntaxNode): Parser.SyntaxNode | undefined {
  if (!node.hasError) return node;
  if (!node.text.includes(String.raw`\u`)) return undefined;
  const isPackage = node.type === 'package_declaration';
  const source = isPackage ? node.tree.rootNode.text.slice(node.startIndex) : node.text;
  try {
    const root = parseSourceSafe(getJavaParser(), javaIdentifier(source)).rootNode;
    const recovered = root.firstNamedChild;
    if (recovered?.type !== node.type || recovered.hasError) return undefined;
    if (!isPackage && (root.hasError || root.namedChildCount !== 1)) return undefined;
    return recovered;
  } catch (error) {
    if (error instanceof ParseTimeoutError) return undefined;
    throw error;
  }
}

function declarationTarget(declaration: Parser.SyntaxNode): string | undefined {
  const target = declaration.namedChildren.find(
    (child) => child.type === 'scoped_identifier' || child.type === 'identifier',
  );
  return target && javaTypeText(target);
}

function readImportDeclaration(node: Parser.SyntaxNode): ImportDeclaration | undefined {
  const declaration = nameDeclaration(node);
  if (!declaration) return undefined;
  const target = declarationTarget(declaration);
  if (!target) return undefined;
  return {
    target,
    isStatic: declaration.children.some((child) => child.type === 'static'),
    onDemand: declaration.namedChildren.some((child) => child.type === 'asterisk'),
  };
}

function readImports(root: Parser.SyntaxNode): Imports {
  const imports: Imports = {
    single: new Map(),
    staticNames: new Map(),
    onDemand: new Set(),
    staticOnDemand: new Set(),
  };
  for (const node of root.namedChildren) {
    if (node.type !== 'import_declaration') continue;
    const read = readImportDeclaration(node);
    if (!read) continue;
    const { target, isStatic, onDemand } = read;
    const simple = target.slice(target.lastIndexOf('.') + 1);
    if (onDemand) {
      (isStatic ? imports.staticOnDemand : imports.onDemand).add(target);
    } else if (isStatic) {
      imports.staticNames.set(simple, [...(imports.staticNames.get(simple) ?? []), target]);
    } else {
      imports.single.set(simple, target);
    }
  }
  return imports;
}

/** What a name in scope can stand for: an annotation type, or a type of any kind. */
type Declares = (member: Parser.SyntaxNode, name: string) => boolean;

const declaresAnnotationType: Declares = (member, name) =>
  member.type === 'annotation_type_declaration' && declaredName(member) === name;

const declaresType: Declares = (member, name) =>
  namedTypes.has(member.type) && declaredName(member) === name;

interface Lookup {
  key: string;
  declares: Declares;
}

const ANNOTATION_TYPE: Lookup = { key: 'annotation', declares: declaresAnnotationType };
const ANY_TYPE: Lookup = { key: 'type', declares: declaresType };

const isPrivate = (member: Parser.SyntaxNode): boolean =>
  (member.namedChildren.find((child) => child.type === 'modifiers')?.children ?? []).some(
    (modifier) => modifier.type === 'private',
  );

const bodyMembers = (body: Parser.SyntaxNode): Parser.SyntaxNode[] =>
  body.namedChildren.flatMap((child) =>
    child.type === 'enum_body_declarations' ? child.namedChildren : [child],
  );

/** The member types of a type body that `declares` accepts, without a private one when `inherited`. */
function bodyDeclares(
  body: Parser.SyntaxNode,
  name: string,
  inherited: boolean,
  declares: Declares,
): boolean {
  return bodyMembers(body).some(
    (member) => declares(member, name) && !(inherited && isPrivate(member)),
  );
}

function typeDeclarationsByName(root: Parser.SyntaxNode): Map<string, Parser.SyntaxNode[]> {
  const byName = new Map<string, Parser.SyntaxNode[]>();
  for (const type of root.descendantsOfType([...namedTypes])) {
    const name = declaredName(type);
    if (name) byName.set(name, [...(byName.get(name) ?? []), type]);
  }
  return byName;
}

/** The written paths of the superclass and superinterfaces a type declares. */
function supertypePaths(type: Parser.SyntaxNode): string[][] {
  if (headerHasError(type)) {
    const { extended, implemented } = headerSupertypes(type);
    return [...extended, ...implemented];
  }
  const out: string[][] = [];
  for (const child of type.namedChildren) {
    if (SUPERTYPE_CLAUSES.has(child.type)) collectTypePaths(child, out);
  }
  return out;
}

export function javaAnnotationPackage(root: Parser.SyntaxNode): string {
  const node = root.namedChildren.find((child) => child.type === 'package_declaration');
  const declaration = node && nameDeclaration(node);
  return declaration ? (declarationTarget(declaration) ?? '') : '';
}

// These JDK annotations describe a declaration and carry no Spring request mapping.
const metadataHomes = new Map([
  ['SuppressWarnings', 'java.lang'],
  ['Retention', 'java.lang.annotation'],
  ['Target', 'java.lang.annotation'],
]);

function knownAnnotation(name: string): boolean {
  return (
    metadataHomes.has(name) || !!springAnnotationHomes(name) || !!resolveSpringAnnotationAlias(name)
  );
}

/** Prescreen declaration files without parsing the controllers that only import or use the name. */
export function mayDefineJavaAnnotationMember(source: string): boolean {
  const text = source.includes(String.raw`\u`) ? javaIdentifier(source) : source;
  // A project-local composed mapping can have an arbitrary name.
  if (/@\s*interface\b/.test(text)) return true;
  // Ordinary imports and annotation uses leave the identifier qualified by '.' or '@'.
  // Whitespace and comments around a declaration name do not affect its eligibility.
  for (const match of text.matchAll(
    /(?<![.@\p{ID_Continue}$])[\p{ID_Start}_$][\p{ID_Continue}$]*/gu,
  )) {
    const name = match[0];
    if (
      metadataHomes.has(name) ||
      springAnnotationHomes(name) ||
      (name.endsWith('Mapping') && resolveSpringAnnotationAlias(name))
    )
      return true;
  }
  return false;
}

/** Static value declarations have no effect on a type-name lookup. */
function staticValueNames(member: Parser.SyntaxNode): string[] {
  if (isPrivate(member)) return [];
  const implicit = member.type === 'constant_declaration' || member.type === 'enum_constant';
  const modifiers = member.namedChildren.find((child) => child.type === 'modifiers');
  if (!implicit && !modifiers?.children.some((child) => child.type === 'static')) return [];
  const variables = member.namedChildren.filter((child) => child.type === 'variable_declarator');
  const declarations = ['method_declaration', 'enum_constant'].includes(member.type)
    ? [member]
    : variables;
  return declarations.flatMap((decl) => {
    const name = decl.childForFieldName('name')?.text;
    return name && knownAnnotation(name) ? [name] : [];
  });
}

function classifierImportPackage(
  declaration: Parser.SyntaxNode,
  packageName: string,
  containerAccess?: string | null,
): string | null | undefined {
  const modifiers = declaration.namedChildren.find((child) => child.type === 'modifiers')?.children;
  if (containerAccess === null || modifiers?.some((child) => child.type === 'private')) return null;
  const implicitPublic = ['interface_body', 'annotation_type_body'].includes(
    declaration.parent?.type ?? '',
  );
  return implicitPublic || modifiers?.some((child) => child.type === 'public')
    ? containerAccess
    : packageName;
}

function collectAnnotationMembers(
  owner: Parser.SyntaxNode,
  prefix: string,
  packageName: string,
  out: AnnotationFileFacts['definitions'],
  scope: AnnotationScope,
  containerAccess?: string | null,
): void {
  const name = declaredName(owner);
  if (!name) return;
  const ownerName = prefix ? prefix + '.' + name : name;
  const importPackage = classifierImportPackage(owner, packageName, containerAccess);
  if (knownAnnotation(name) || owner.type === 'annotation_type_declaration') {
    const mappingPaths = scope.declaredMappingPaths(owner);
    out.push({
      name: ownerName,
      kind: 'type',
      ...(mappingPaths !== undefined && { mappingPaths }),
      ...(resolveSpringAnnotationAlias(name) &&
        scope.declarationCannotMap(owner) && { nonMapping: true as const }),
      ...(importPackage !== undefined && { importPackage }),
    });
  }
  const body = owner.childForFieldName('body');
  if (!body) return;
  const children = bodyMembers(body);
  const types = children.filter((child) => namedTypes.has(child.type));
  const typeNames = new Set(types.map(declaredName));
  // An uninspected superclass may introduce a member type in addition to a value.
  if (!owner.hasError && supertypePaths(owner).length === 0) {
    const values = new Set(children.flatMap(staticValueNames));
    for (const value of values) {
      if (!typeNames.has(value)) out.push({ name: ownerName + '.' + value, kind: 'value' });
    }
  }
  for (const member of types)
    collectAnnotationMembers(member, ownerName, packageName, out, scope, importPackage);
}

function javaAnnotationTracker(root: Parser.SyntaxNode, lineOffset: number) {
  return trackAnnotationReads(
    (lookup) => {
      const bind = springAnnotationBinder(root, lookup);
      return (annotation) => {
        bind(annotation);
        if (namedTypes.has(annotation.parent?.parent?.type ?? '')) {
          bind.isNonMapping?.(annotation);
          bind.mappingPaths?.(annotation);
        }
      };
    },
    namedTypes,
    'method_declaration',
    lineOffset,
  );
}

/** Repaired annotations live in a synthetic tree. Retain the original
 * class as their source location for project rescans. */
function recordRecoveredAnnotations(
  owner: Parser.SyntaxNode,
  tracker: ReturnType<typeof javaAnnotationTracker>,
): void {
  const modifiers = owner.namedChildren.find((node) => node.type === 'modifiers');
  const recovered = attachedSpringAnnotations(owner, modifiers) ?? detachedSpringAnnotations(owner);
  for (const annotation of recovered) tracker.record(annotation, owner);
}

export function javaAnnotationFacts(
  root: Parser.SyntaxNode,
  lineOffset?: number,
): AnnotationFileFacts {
  const tracker = lineOffset === undefined ? undefined : javaAnnotationTracker(root, lineOffset);
  const packageName = javaAnnotationPackage(root);
  const definitions: AnnotationFileFacts['definitions'] = [];
  const qualified = (name: string) => (packageName ? packageName + '.' + name : name);
  const scope = new AnnotationScope(root);
  for (const owner of root.namedChildren) {
    if (!namedTypes.has(owner.type)) continue;
    collectAnnotationMembers(owner, packageName, packageName, definitions, scope);
    if (tracker && root.hasError && owner.type === 'class_declaration')
      recordRecoveredAnnotations(owner, tracker);
  }
  const imports = readImports(root);
  const requests = new Set(
    [...imports.staticNames]
      .filter(([name]) => knownAnnotation(name))
      .flatMap(([, targets]) => targets),
  );
  for (const annotation of root.descendantsOfType(['annotation', 'marker_annotation'])) {
    const name = annotationWrittenName(annotation);
    if (
      knownAnnotation(name.slice(name.lastIndexOf('.') + 1)) ||
      namedTypes.has(annotation.parent?.parent?.type ?? '')
    )
      tracker?.record(annotation);
    if (!name.includes('.') && !imports.single.has(name) && knownAnnotation(name))
      requests.add(qualified(name));
  }
  return annotationFileFacts(packageName, definitions, requests, tracker?.reads);
}

/** The Java grammar can detach the enclosing class's entire modifier list when an
 * identifier contains a Unicode escape. Recover just that list to establish whether
 * it could have supplied a Spring request prefix to the independently parsed method. */
interface DetachedHeader {
  readonly owner: number;
  readonly standard: Parser.SyntaxNode[];
}
const detachedByTree = new WeakMap<Parser.Tree, Map<number, DetachedHeader | undefined>>();
const recoveredSpringAnnotations = new WeakSet<Parser.SyntaxNode>();

function detachedHeader(diagnostic: Parser.SyntaxNode): DetachedHeader | undefined {
  let headers = detachedByTree.get(diagnostic.tree);
  if (!headers) {
    headers = new Map();
    detachedByTree.set(diagnostic.tree, headers);
  }
  if (!headers.has(diagnostic.id)) {
    const recovered = readDetachedHeader(diagnostic);
    headers.set(diagnostic.id, recovered);
  }
  return headers.get(diagnostic.id);
}

export function detachedSpringAnnotations(owner: Parser.SyntaxNode): readonly Parser.SyntaxNode[] {
  if (owner.type !== 'class_declaration') return [];
  const previous = owner.previousNamedSibling;
  const error =
    previous?.type === 'expression_statement' ? previous.previousNamedSibling : previous;
  if (error?.type !== 'ERROR' || !error.text.includes(String.raw`\u`)) return [];
  const recovered = detachedHeader(error);
  return recovered?.owner === owner.id ? recovered.standard : [];
}

function readDetachedHeader(diagnostic: Parser.SyntaxNode): DetachedHeader | undefined {
  if (diagnostic.parent?.type !== 'program') return undefined;
  // Recovery can also split the annotation arguments into a sibling expression.
  // Parse both pieces together before accepting the next declaration as the owner.
  const next = diagnostic.nextNamedSibling;
  const argumentsNode = next?.type === 'expression_statement' ? next : undefined;
  const declaration = argumentsNode ? argumentsNode.nextNamedSibling : next;
  if (declaration?.type !== 'class_declaration') return undefined;
  const standard = parseSpringModifiers(
    diagnostic.text + (argumentsNode?.text ?? ''),
    diagnostic.tree.rootNode,
  );
  return standard && { owner: declaration.id, standard };
}

/** A qualifier escape can also leave annotations in a malformed modifier list on the class. */
export function attachedSpringAnnotations(
  declaration: Parser.SyntaxNode,
  modifiers: Parser.SyntaxNode | undefined,
): readonly Parser.SyntaxNode[] | undefined {
  if (
    !declaration.hasError ||
    !modifiers ||
    declaration.type !== 'class_declaration' ||
    declaration.parent?.type !== 'program'
  )
    return undefined;
  const keyword = declaration.children.find((child) => child.type === 'class');
  if (!keyword) return undefined;
  // The grammar can stop the modifiers at the first fragment of the escaped qualifier and put
  // the remainder in an adjacent ERROR. Only inspect the prefix before the actual class token.
  const errors = declaration.namedChildren.filter(
    (child) => child.endIndex <= keyword.startIndex && child.hasError,
  );
  if (!errors.some((child) => child.text.includes(String.raw`\u`))) return undefined;
  const header = declaration.text.slice(0, keyword.startIndex - declaration.startIndex);
  return parseSpringModifiers(header, declaration.tree.rootNode);
}

function parseSpringModifiers(
  text: string,
  original: Parser.SyntaxNode,
): Parser.SyntaxNode[] | undefined {
  const source = javaIdentifier(text) + ' class RouteOwner {}';
  let root: Parser.SyntaxNode;
  try {
    root = parseSourceSafe(getJavaParser(), source).rootNode;
  } catch (error) {
    if (error instanceof ParseTimeoutError) return undefined;
    throw error;
  }
  const [owner, extra] = root.namedChildren;
  if (root.hasError || extra || owner?.childForFieldName('name')?.text !== 'RouteOwner')
    return undefined;
  const standard = detachedSpringMappings(owner, original);
  for (const annotation of standard ?? []) recoveredSpringAnnotations.add(annotation);
  return standard;
}

/** A wildcard supplies a candidate only. The binder checks lexical, explicit
 * and same-package names in the original compilation unit. */
function headerAnnotationName(written: string, imports: Imports, home: string): string | undefined {
  if (written.includes('.')) return written;
  const wildcard = imports.onDemand.has(home) ? home + '.' + written : undefined;
  return imports.single.get(written) ?? wildcard;
}

/** A recovered header proves the prefix only if each annotation is classified. */
function detachedSpringMappings(
  owner: Parser.SyntaxNode,
  original: Parser.SyntaxNode,
): Parser.SyntaxNode[] | undefined {
  const annotations =
    owner.namedChildren.find((node) => node.type === 'modifiers')?.namedChildren ?? [];
  const home = springAnnotationHomes('RequestMapping')?.[0];
  if (!home) return undefined;
  const imports = readImports(original);
  const standard: Parser.SyntaxNode[] = [];
  let hasMapping = false;
  for (const annotation of annotations) {
    const written = annotation.childForFieldName('name')?.text;
    if (!written) return undefined;
    const name = headerAnnotationName(written, imports, home);
    if (name === home + '.RestController') standard.push(annotation);
    else if (name?.endsWith('.RequestMapping')) {
      hasMapping = true;
      if (name === home + '.RequestMapping') standard.push(annotation);
    } else return undefined;
  }
  return hasMapping ? standard : undefined;
}

/**
 * One resolver for the question every Spring route recogniser asks: does this annotation name
 * denote the framework's annotation here? The name binds as javac binds it: a qualified name
 * denotes the framework's type when its qualifier is the framework's package written out and
 * another type when its qualifier is a type of the file or one it imports (Spring declares no
 * nested annotation, so a type as qualifier never reaches it); under any other qualifier it stays
 * foreign when the source root contains that accessible classifier, and otherwise `unproven`. A simple name binds to the innermost type
 * in scope at the annotated declaration, which is a member type of an enclosing type, declared or
 * inherited from a supertype declared in the file, then a top-level type of the file, then a
 * single-type import (a single static import of that name too), then a known sibling declaration
 * in the same package and source root, then the types of an on-demand
 * import. The simple name of a supertype is looked up by the same scope from the supertype
 * clause, so a type nested in an unrelated type is not the supertype; a qualifier that begins with
 * the file's own package leads through the types of the file. A supertype that the file does not
 * declare has members unknown here. A file-only scan cannot see package siblings.
 *
 * The members of the annotated type itself are not in scope for its own annotations (the scope of
 * a member is the body of the class), but they are for the annotations of its members.
 */
export function springAnnotationBinder(
  root: Parser.SyntaxNode,
  project?: AnnotationLookup,
): AnnotationBinder {
  const scope = new AnnotationScope(root, project);
  return Object.assign((annotation: Parser.SyntaxNode) => scope.bind(annotation), {
    isNonMapping: (annotation: Parser.SyntaxNode) => scope.isNonMapping(annotation),
    mappingPaths: (annotation: Parser.SyntaxNode) => scope.mappingPaths(annotation),
  });
}

/** Only marker declarations with fixed literal paths can be read without synthesizing overrides. */
function markerPaths(
  decl: Parser.SyntaxNode,
  mapping: Parser.SyntaxNode,
): readonly string[] | null {
  if (
    decl
      .childForFieldName('body')
      ?.namedChildren.some((node) => node.type === 'annotation_type_element_declaration')
  )
    return null;
  const args = mapping
    .childForFieldName('arguments')
    ?.namedChildren.filter((node) => !node.isExtra);
  if (!args?.length) return [''];
  if (args.length !== 1) return null;
  const key = args[0].childForFieldName('key');
  if (key && !['value', 'path'].includes(memberKeyName(key))) return null;
  const value = args[0].childForFieldName('value') ?? args[0];
  const elements =
    value.type === 'element_value_array_initializer'
      ? value.namedChildren.filter((node) => !node.isExtra)
      : [value];
  const paths = elements.map(javaRouteStringLiteral);
  if (!paths.every((path) => path !== null)) return null;
  return paths.length ? [...new Set(paths)] : [''];
}

// Superclass lookup needs only lexical declarations, never project annotation facts.
const superclassScopes = new WeakMap<Parser.Tree, AnnotationScope>();

export function localSpringSuperclass(type: Parser.SyntaxNode): Parser.SyntaxNode | undefined {
  let scope = superclassScopes.get(type.tree);
  if (!scope) {
    scope = new AnnotationScope(type.tree.rootNode);
    superclassScopes.set(type.tree, scope);
  }
  return scope.localSuperclass(type);
}

class AnnotationScope {
  private imports: Imports | undefined;
  private packageRead = false;
  private unreadable: Parser.SyntaxNode[] | undefined;
  private readableRequestPrefixes?: boolean;
  private packageText: string | undefined;
  private typesByName: Map<string, Parser.SyntaxNode[]> | undefined;
  private readonly bound = new Map<number, AnnotationBinding>();
  private readonly inBody = new Map<string, boolean>();
  private readonly topLevel = new Map<string, Set<string>>();

  constructor(
    private readonly root: Parser.SyntaxNode,
    private readonly project?: AnnotationLookup,
  ) {}

  localSuperclass(type: Parser.SyntaxNode): Parser.SyntaxNode | undefined {
    if (type.type !== 'class_declaration') return undefined;
    const paths: string[][] = [];
    if (headerHasError(type)) {
      paths.push(...headerSupertypes(type).extended);
    } else {
      const clause = type.childForFieldName('superclass');
      if (!clause) return undefined;
      collectTypePaths(clause, paths);
    }
    if (paths.length !== 1) return undefined;
    const matches = this.typesNamed(type, paths[0], new Set());
    // Multiple inheritance paths may lead to the same nested declaration.
    const first = matches[0];
    return first?.type === 'class_declaration' && matches.every((match) => match.id === first.id)
      ? first
      : undefined;
  }

  /** Spring's reflective reader sees only runtime-retained annotations. */
  declaredMappingPaths(decl: Parser.SyntaxNode): AnnotationDefinition['mappingPaths'] {
    if (decl.type !== 'annotation_type_declaration') return undefined;
    const metas =
      decl.namedChildren.find((child) => child.type === 'modifiers')?.namedChildren ?? [];
    const mappings = metas.filter(
      (meta) =>
        annotationWrittenName(meta).split('.').at(-1) === 'RequestMapping' &&
        this.bind(meta) !== 'foreign',
    );
    if (!mappings.length) return undefined;
    if (decl.hasError || mappings.length !== 1 || this.bind(mappings[0]) !== 'spring') return null;
    const retention = metas.find(
      (meta) => annotationWrittenName(meta).split('.').at(-1) === 'Retention',
    );
    // JLS 9.6.4.2 defaults to CLASS. An invisible marker does not mask
    // the interface prefix or turn an otherwise known root into a guess.
    if (!retention) return [];
    if (!this.isJdkMetadata(retention, annotationWrittenName(retention).split('.'))) return null;
    const argument = retention
      .childForFieldName('arguments')
      ?.namedChildren.find((child) => !child.isExtra);
    const value = argument?.childForFieldName('value') ?? argument;
    const policy = value && javaIdentifier(value.text).split('.').at(-1);
    if (policy === 'CLASS' || policy === 'SOURCE') return [];
    return policy === 'RUNTIME' ? markerPaths(decl, mappings[0]) : null;
  }

  mappingPaths(annotation: Parser.SyntaxNode): AnnotationDefinition['mappingPaths'] {
    const written = annotationWrittenName(annotation);
    const path = written.split('.');
    if (springAnnotationHomes(path.at(-1) ?? '') && this.bind(annotation) === 'spring')
      return undefined;
    const local = this.typesNamed(annotation, path, new Set());
    if (local.length) return local.length === 1 ? this.declaredMappingPaths(local[0]) : null;
    return this.project && this.projectMappingPaths(this.project, path, written);
  }

  /** Explicit imports and the current package precede on-demand imports. */
  private projectMappingPaths(
    project: AnnotationLookup,
    path: string[],
    written: string,
  ): AnnotationDefinition['mappingPaths'] {
    const pkg = this.packageName() ?? '';
    const visible = (name: string) => project.hasImportableType(name, pkg);
    this.imports ??= readImports(this.root);
    const { single, staticNames, onDemand, staticOnDemand } = this.imports;
    const imported = single.get(path[0]);
    const target = imported ? [imported, ...path.slice(1)].join('.') : written;
    if (imported || path.length > 1)
      return visible(target) ? project.mappingPaths(target) : undefined;
    const own = pkg ? pkg + '.' + written : written;
    const explicit = staticNames.get(written)?.filter(visible) ?? [];
    if (explicit.length) return explicit.length === 1 ? project.mappingPaths(explicit[0]) : null;
    if (visible(own)) return project.mappingPaths(own);
    const candidates = [...new Set([...onDemand, ...staticOnDemand])]
      .map((base) => base + '.' + written)
      .filter(visible);
    if (candidates.length !== 1) return candidates.length ? null : undefined;
    return project.mappingPaths(candidates[0]);
  }

  /** A local annotation decorated only with non-routing JDK metadata cannot supply a path. */
  isNonMapping(annotation: Parser.SyntaxNode): boolean {
    if (this.root.hasError) return false;
    const path = annotationWrittenName(annotation).split('.');
    if (this.isJdkMetadata(annotation, path)) return true;
    const types = this.typesNamed(annotation, path, new Set());
    const decl = types[0];
    return (
      types.length === 1 &&
      decl.type === 'annotation_type_declaration' &&
      this.declarationCannotMap(decl)
    );
  }

  declarationCannotMap(decl: Parser.SyntaxNode): boolean {
    if (this.root.hasError) return false;
    if (decl.type !== 'annotation_type_declaration') return true;
    const modifiers = decl.namedChildren.find((child) => child.type === 'modifiers');
    const annotations =
      modifiers?.namedChildren.filter(
        (child) => child.type === 'annotation' || child.type === 'marker_annotation',
      ) ?? [];
    return annotations.every((meta) =>
      this.isJdkMetadata(meta, annotationWrittenName(meta).split('.')),
    );
  }

  private isJdkMetadata(annotation: Parser.SyntaxNode, path: string[]): boolean {
    const name = path.at(-1) ?? '';
    const home = metadataHomes.get(name);
    if (!home || this.typesNamed(annotation, path, new Set()).length) return false;
    if (path.length > 1) return path.join('.') === home + '.' + name;
    this.imports ??= readImports(this.root);
    const imports = this.imports;
    const explicit = imports.single.get(name);
    if (explicit) return explicit === home + '.' + name;
    if (imports.staticNames.has(name) || imports.staticOnDemand.size) return false;
    const own = this.packageName();
    if (this.project?.has(own ? own + '.' + name : name)) return false;
    for (const pkg of imports.onDemand)
      if (pkg !== home && this.project?.has(pkg + '.' + name)) return false;
    return home === 'java.lang' || imports.onDemand.has(home);
  }

  bind(annotation: Parser.SyntaxNode): AnnotationBinding {
    let binding = this.bound.get(annotation.id);
    if (binding === undefined) {
      const written = annotationWrittenName(annotation);
      const dot = written.lastIndexOf('.');
      const name = written.slice(dot + 1);
      // An annotation the route extractors never recognise by name (`@Override`) is not asked about.
      if (
        springAnnotationHomes(name) === undefined &&
        resolveSpringAnnotationAlias(name) === undefined
      )
        return 'unproven';
      // A broken declaration, import, or qualifier can change the binding of later names.
      if (
        !recoveredSpringAnnotations.has(annotation) &&
        this.hasUnreadableEscape(annotation, written, name)
      )
        return 'foreign';
      binding =
        dot < 0
          ? this.bindSimple(annotation, name)
          : this.bindQualified(annotation, written.slice(0, dot), name);
      this.bound.set(annotation.id, binding);
    }
    return binding;
  }

  /** A lost declaration or import can invalidate the file's annotation bindings. A lost
   * foreign HTTP-interface annotation cannot supply a Spring prefix for a separately
   * readable, fully qualified HTTP exchange method. */
  private hasUnreadableEscape(
    annotation: Parser.SyntaxNode,
    written: string,
    name: string,
  ): boolean {
    if (!this.root.hasError) return false;
    this.unreadable ??= this.root
      .descendantsOfType('ERROR')
      .filter(
        (error) =>
          (error.parent?.type === 'program' || TYPE_BODIES.has(error.parent?.type ?? '')) &&
          /\\u+[0-9a-fA-F]{4}/.test(error.text),
      );
    if (!this.unreadable.length) return false;
    const web = springAnnotationHomes('RequestMapping')?.[0];
    if (
      web &&
      springAnnotationHomes(name)?.includes(web) &&
      (written === web + '.' + name || written === name) &&
      annotation.parent?.parent?.type === 'method_declaration'
    ) {
      this.readableRequestPrefixes ??= this.unreadable.every(
        (error) => detachedHeader(error) !== undefined,
      );
      // An escaped class header can coexist with a simple method
      // annotation. Require its binding to be known before admitting it.
      return (
        !this.readableRequestPrefixes ||
        (written === name && this.bindSimple(annotation, name) !== 'spring')
      );
    }
    const service = springAnnotationHomes('HttpExchange')?.[0];
    if (
      !service ||
      !springAnnotationHomes(name)?.includes(service) ||
      written !== service + '.' + name ||
      annotation.parent?.parent?.type !== 'method_declaration'
    )
      return true;
    return this.unreadable.some((error) => {
      if (error.parent?.type !== 'program') return true;
      const qualified = /^@([\w$]+(?:\.[\w$]+)*)\.HttpExchange$/.exec(javaIdentifier(error.text));
      return !qualified || qualified[1] === service;
    });
  }

  private samePackageBinding(name: string): AnnotationBinding | undefined {
    if (!this.project) return undefined;
    const pkg = this.packageName();
    const qualified = pkg ? pkg + '.' + name : name;
    if (!this.project.has(qualified)) return undefined;
    return this.project.canonical(qualified) === qualified ? 'spring' : 'foreign';
  }

  private bindSimple(annotation: Parser.SyntaxNode, name: string): AnnotationBinding {
    if (this.declaredInScope(annotation, name, ANY_TYPE)) return 'foreign';
    this.imports ??= readImports(this.root);
    const imports = this.imports;
    const homes = springAnnotationHomes(name);
    const single = imports.single.get(name);
    if (single !== undefined) {
      if (!homes) return this.project?.isNonMapping(single) ? 'foreign' : 'unproven';
      return homes.includes(single.slice(0, single.lastIndexOf('.'))) ? 'spring' : 'foreign';
    }
    const importedType = this.staticImportNamesType(imports, name);
    if (importedType) return importedType === 'local' || homes ? 'foreign' : 'unproven';
    const sibling = this.samePackageBinding(name);
    if (sibling !== undefined) return sibling;
    return this.onDemandBinding(name, imports);
  }

  private onDemandBinding(name: string, imports: Imports): AnnotationBinding {
    if (this.onDemandDeclares(name, imports, ANNOTATION_TYPE)) return 'foreign';
    const homes = springAnnotationHomes(name);
    const pkg = this.packageName() ?? '';
    for (const target of [...imports.onDemand, ...imports.staticOnDemand]) {
      if (!homes?.includes(target) && this.project?.hasImportableType(target + '.' + name, pkg))
        return 'foreign';
    }
    return homes?.some((home) => imports.onDemand.has(home)) ? 'spring' : 'unproven';
  }

  /**
   * Whether a single static import of `name` imports a member type, which binds the name in a
   * type context; a static field or method of that name binds nothing there. The members of a type
   * of the file are read; for a type the file cannot see into, the import is read as one of a type,
   * so that no route comes from a file in which the annotation may be another type's.
   */
  private staticImportNamesType(
    imports: Imports,
    name: string,
    seen = new Set<number>(),
  ): 'local' | 'unknown' | undefined {
    let unknownOwner = false;
    for (const target of imports.staticNames.get(name) ?? []) {
      const owners = this.typesOfOwnPackage(target.split('.').slice(0, -1), seen);
      if (!owners?.length) {
        if (!this.project?.valueOnly(target)) unknownOwner = true;
      } else if (owners.some((owner) => this.memberTypesNamed(owner, name, seen).length > 0))
        return 'local';
    }
    return unknownOwner ? 'unknown' : undefined;
  }

  private bindQualified(
    annotation: Parser.SyntaxNode,
    qualifier: string,
    name: string,
  ): AnnotationBinding {
    // A type in scope named like the first segment obscures a package of that name (JLS 6.4.2): the
    // name is then a member of that type, which is never the framework's, and a program that
    // writes the framework's package behind such a type does not compile.
    if (this.namesTypeInScope(annotation, qualifier.split('.')[0])) return 'foreign';
    if (springAnnotationHomes(name)?.includes(qualifier)) return 'spring';
    if (this.project?.hasImportableType(qualifier + '.' + name, this.packageName() ?? ''))
      return 'foreign';
    // The file's own package names the types the file declares at its top level, and through them
    // their member types: `@row.Outer.GetMapping` in package `row` names a member of `Outer`.
    const afterPackage = this.afterOwnPackage([...qualifier.split('.'), name]);
    return afterPackage && this.topLevelNames(ANY_TYPE).has(afterPackage[0])
      ? 'foreign'
      : 'unproven';
  }

  /**
   * Whether `name`, the first segment of a qualified name, is a type of the file in scope or a type
   * the file imports. Any other qualifier is a package the file cannot look into: javac would bind
   * the name there, but the file alone does not show that the package exists.
   */
  private namesTypeInScope(annotation: Parser.SyntaxNode, name: string): boolean {
    this.imports ??= readImports(this.root);
    const imports = this.imports;
    return (
      this.declaredInScope(annotation, name, ANY_TYPE) ||
      imports.single.has(name) ||
      this.staticImportNamesType(imports, name) !== undefined ||
      this.onDemandDeclares(name, imports, ANY_TYPE)
    );
  }

  /** Whether a type of the file that `lookup` accepts, named `name`, is in scope for `annotation`. */
  private declaredInScope(annotation: Parser.SyntaxNode, name: string, lookup: Lookup): boolean {
    for (let node = annotation.parent; node; node = node.parent) {
      if (node.type === 'program') return this.topLevelNames(lookup).has(name);
      if (TYPE_BODIES.has(node.type) && this.bodyHas(node, name, lookup)) return true;
    }
    return false;
  }

  /** The names the file declares at its top level that `lookup` accepts, read once. */
  private topLevelNames(lookup: Lookup): Set<string> {
    let names = this.topLevel.get(lookup.key);
    if (!names) {
      names = new Set();
      for (const child of this.root.namedChildren) {
        const name = namedTypes.has(child.type) ? declaredName(child) : undefined;
        if (name && lookup.declares(child, name)) names.add(name);
      }
      this.topLevel.set(lookup.key, names);
    }
    return names;
  }

  private bodyHas(body: Parser.SyntaxNode, name: string, lookup: Lookup): boolean {
    const key = `${lookup.key}:${body.id}:${name}`;
    let found = this.inBody.get(key);
    if (found === undefined) {
      // An anonymous class body has no supertype of the file to read.
      const type = body.parent;
      found =
        type && namedTypes.has(type.type)
          ? this.hasMember(type, name, new Set(), lookup, false)
          : bodyDeclares(body, name, false, lookup.declares);
      this.inBody.set(key, found);
    }
    return found;
  }

  /** Whether the members of a type, declared or inherited from a supertype of the file, include `name`. */
  private hasMember(
    type: Parser.SyntaxNode,
    name: string,
    seen: Set<number>,
    lookup: Lookup,
    inherited: boolean,
  ): boolean {
    if (seen.has(type.id)) return false;
    seen.add(type.id);
    const body = type.childForFieldName('body');
    if (body && bodyDeclares(body, name, inherited, lookup.declares)) return true;
    const supertypes = supertypePaths(type);
    if (supertypes.length === 0) return false;
    return supertypes.some((path) =>
      this.typesNamed(type, path, new Set()).some((declared) =>
        this.hasMember(declared, name, seen, lookup, true),
      ),
    );
  }

  /**
   * The types of the file that a path written in a supertype clause of `from` names. A simple name
   * is looked up by scope (`typesInScope`), so a type nested in an unrelated type is not named by
   * it; a qualified one is the member type of what its qualifier names, so `other.Base` names a
   * type of another package, which has no declaration here, and not a file-local `Base`.
   */
  private typesNamed(
    from: Parser.SyntaxNode,
    path: string[],
    seen: Set<number>,
  ): Parser.SyntaxNode[] {
    const [first, ...rest] = path;
    // A type in scope obscures a package of the same name, even when the
    // rest of the qualified name cannot be resolved in this file (JLS 6.5.2).
    const types = this.typesInScope(from, first, seen);
    if (
      types.length ||
      this.imports?.single.has(first) ||
      (this.imports?.staticNames.has(first) &&
        this.staticImportNamesType(this.imports, first, seen))
    ) {
      return this.memberChain(types, rest, seen, from);
    }
    return this.typesOfOwnPackage(path, seen, from) ?? [];
  }

  /**
   * The types of the file that the simple name `name`, written in a supertype clause of `from`,
   * denotes (JLS 6.4.1, 6.5.5): a member type of an enclosing type, declared or inherited, nearest
   * first, then a single-type import, a top-level type of the file, a statically imported
   * member type, or a member type brought in by an import on demand. A name
   * that leads to a type the file does not declare has no types here.
   */
  private typesInScope(
    from: Parser.SyntaxNode,
    name: string,
    seen: Set<number>,
  ): Parser.SyntaxNode[] {
    for (let node = from.parent; node; node = node.parent) {
      if (!TYPE_BODIES.has(node.type) || !node.parent || !namedTypes.has(node.parent.type))
        continue;
      const found = this.memberTypesNamed(node.parent, name, seen, true);
      if (found.length > 0) return found;
    }
    this.imports ??= readImports(this.root);
    const imports = this.imports;
    const single = imports.single.get(name);
    if (single) return this.typesOfOwnPackage(single.split('.'), seen) ?? [];
    // A static import of a member type with the same name as a top-level
    // declaration is a compile error (JLS 7.5.3). A valid import here can
    // only add values or methods, even when its owner is in another file.
    const topLevel = (this.declaredTypes().get(name) ?? []).filter(
      (type) => type.parent?.id === this.root.id,
    );
    if (topLevel.length > 0) return topLevel;
    const statics = imports.staticNames.get(name);
    if (statics?.length) {
      return statics.flatMap((target) => this.typesOfOwnPackage(target.split('.'), seen) ?? []);
    }
    return [...imports.onDemand, ...imports.staticOnDemand].flatMap((target) =>
      (this.typesOfOwnPackage(target.split('.'), seen) ?? []).flatMap((type) =>
        this.memberTypesNamed(type, name, seen),
      ),
    );
  }

  /** The types of the file that a path through the file's own package names, if it leads there. */
  private typesOfOwnPackage(
    path: string[],
    seen: Set<number>,
    from?: Parser.SyntaxNode,
  ): Parser.SyntaxNode[] | undefined {
    const [first, ...rest] = this.afterOwnPackage(path) ?? [];
    if (first === undefined) return undefined;
    const tops = (this.declaredTypes().get(first) ?? []).filter(
      (type) => type.parent?.id === this.root.id,
    );
    return this.memberChain(tops, rest, seen, from);
  }

  /** The segments of `path` after the package the file declares, if it leads through that package. */
  private afterOwnPackage(path: string[]): string[] | undefined {
    const own = this.packageName()?.split('.');
    if (!own || path.length <= own.length || !own.every((segment, i) => path[i] === segment)) {
      return undefined;
    }
    return path.slice(own.length);
  }

  private declaredTypes(): Map<string, Parser.SyntaxNode[]> {
    this.typesByName ??= typeDeclarationsByName(this.root);
    return this.typesByName;
  }

  /** The package the file declares, without the unnamed package. */
  private packageName(): string | undefined {
    if (!this.packageRead) {
      this.packageRead = true;
      this.packageText = javaAnnotationPackage(this.root) || undefined;
    }
    return this.packageText;
  }

  /**
   * Whether an `import T.*;` or `import static T.*;` of a type `T` of this file brings in a type
   * that `lookup` accepts, named `name`: a member type of `T`, declared or inherited, that is not private.
   */
  private onDemandDeclares(name: string, imports: Imports, lookup: Lookup): boolean {
    return [...imports.onDemand, ...imports.staticOnDemand].some((target) =>
      (this.typesOfOwnPackage(target.split('.'), new Set()) ?? []).some((type) =>
        this.hasMember(type, name, new Set(), lookup, true),
      ),
    );
  }

  private memberChain(
    types: Parser.SyntaxNode[],
    names: string[],
    seen: Set<number>,
    from?: Parser.SyntaxNode,
  ): Parser.SyntaxNode[] {
    if (!names.length) return types;
    // Private access is shared by the enclosing top-level type and its nest.
    // Import lookups have no enclosing type.
    let nest = from;
    while (nest?.parent && nest.parent.type !== 'program') nest = nest.parent;
    let found = types;
    for (const name of names)
      found = found.flatMap((type) => {
        const sameNest =
          !!nest && nest.startIndex <= type.startIndex && type.endIndex <= nest.endIndex;
        return this.memberTypesNamed(type, name, seen, sameNest);
      });
    return found;
  }

  /**
   * The member types called `name` that a type declares or inherits from a supertype of the file.
   * A private one is left out unless `lexical` says the reference is within the same nest.
   * Private types are never inherited.
   */
  private memberTypesNamed(
    type: Parser.SyntaxNode,
    name: string,
    seen: Set<number>,
    lexical = false,
  ): Parser.SyntaxNode[] {
    if (seen.has(type.id)) return [];
    seen.add(type.id);
    const body = type.childForFieldName('body');
    // A declaration hides inherited types before accessibility is checked (JLS 8.5).
    const declared = body ? bodyMembers(body).filter((member) => declaresType(member, name)) : [];
    const matches = declared.length
      ? declared.filter((member) => lexical || !isPrivate(member))
      : supertypePaths(type).flatMap((path) =>
          this.typesNamed(type, path, seen).flatMap((supertype) =>
            this.memberTypesNamed(supertype, name, seen),
          ),
        );
    // Only a type on the way down is `seen`, so a type reached by two paths is read by both.
    seen.delete(type.id);
    return matches;
  }
}
