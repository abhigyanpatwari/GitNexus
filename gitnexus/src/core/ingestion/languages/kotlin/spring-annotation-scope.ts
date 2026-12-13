import type Parser from 'tree-sitter';
import {
  annotationFileFacts,
  trackAnnotationReads,
  type AnnotationFileFacts,
  type AnnotationLookup,
} from '../../route-extractors/spring-annotation-project.js';
import {
  type SpringAnnotationBinding,
  resolveSpringAnnotationAlias,
  springAnnotationHomes,
} from '../../route-extractors/spring-shared.js';
import { unquoteKotlinIdentifier } from '../../route-extractors/kotlin-const-resolver.js';

export type KotlinAnnotationBinding = SpringAnnotationBinding;

function springTarget(target: string, written: string): KotlinAnnotationBinding {
  return target === written ? 'spring' : { springName: target };
}

export type KotlinAnnotationBinder = (annotation: Parser.SyntaxNode) => KotlinAnnotationBinding;

const TYPE_DECLARATIONS = new Set(['class_declaration', 'object_declaration']);
const TYPE_BODIES = new Set(['class_body', 'enum_class_body']);

/**
 * A name as kotlinc compares it: the text between backticks for an escaped identifier
 * (`` `GetMapping` ``, `` `in` ``, `` `my holder` ``), the text itself otherwise. Every name the
 * binder compares goes through here, so a spelling with backticks binds as the plain one does.
 */
const identifierName = (node: Parser.SyntaxNode): string => unquoteKotlinIdentifier(node.text);

/** A dotted name, such as an import target or a package, with each of its segments unescaped. */
const dottedName = (text: string): string => text.split('.').map(unquoteKotlinIdentifier).join('.');

/** The segments an annotation is written with: `@a.Outer.Name(...)` is `['a', 'Outer', 'Name']`. */
function annotationPath(annotation: Parser.SyntaxNode): string[] {
  const direct = annotation.namedChildren.find((child) => child.type === 'user_type');
  const constructed = annotation.namedChildren.find(
    (child) => child.type === 'constructor_invocation',
  );
  const userType = direct ?? constructed?.namedChildren.find((child) => child.type === 'user_type');
  return (userType?.namedChildren ?? [])
    .filter((child) => child.type === 'type_identifier')
    .map(identifierName);
}

const nameOf = (declaration: Parser.SyntaxNode): string | undefined => {
  const identifier = declaration.namedChildren.find((child) => child.type === 'type_identifier');
  return identifier && identifierName(identifier);
};

/** The segments a typealias names as its target: `typealias A = a.b.C<T>` is `['a', 'b', 'C']`. */
const aliasTarget = (alias: Parser.SyntaxNode): string[] =>
  (alias.namedChildren.find((child) => child.type === 'user_type')?.namedChildren ?? [])
    .filter((child) => child.type === 'type_identifier')
    .map(identifierName);

const modifiersOf = (declaration: Parser.SyntaxNode): Parser.SyntaxNode[] =>
  declaration.namedChildren.find((child) => child.type === 'modifiers')?.namedChildren ?? [];

/** What a name in scope can stand for: an annotation class, or a class or object of any kind. */
type Declares = (member: Parser.SyntaxNode, name: string) => boolean;

const declaresType: Declares = (member, name) =>
  TYPE_DECLARATIONS.has(member.type) && nameOf(member) === name;

interface Lookup {
  key: string;
  declares: Declares;
}

const ANY_TYPE: Lookup = { key: 'type', declares: declaresType };
const SUPERTYPE: Lookup = {
  key: 'supertype',
  declares: (member, name) =>
    declaresType(member, name) || (member.type === 'type_alias' && nameOf(member) === name),
};

interface Imports {
  /** The name an import gives (its alias, if it has one) to the qualified name it imports. */
  single: Map<string, string>;
  /** Packages and classes imported with `.*`, without it. */
  star: Set<string>;
}

function readImports(root: Parser.SyntaxNode): Imports {
  const imports: Imports = { single: new Map(), star: new Set() };
  for (const header of root.descendantsOfType('import_header')) {
    const written = header.namedChildren.find((child) => child.type === 'identifier')?.text;
    if (!written) continue;
    const target = dottedName(written);
    if (header.namedChildren.some((child) => child.type === 'wildcard_import')) {
      imports.star.add(target);
      continue;
    }
    const alias = header.namedChildren.find((child) => child.type === 'import_alias');
    const aliasName = alias?.namedChildren.find((child) => child.type === 'type_identifier');
    imports.single.set(
      aliasName ? identifierName(aliasName) : target.slice(target.lastIndexOf('.') + 1),
      target,
    );
  }
  return imports;
}

/** The members of a type body, a companion object's included: its names are in scope there too. */
const bodyMembers = (body: Parser.SyntaxNode): Parser.SyntaxNode[] =>
  body.namedChildren.flatMap((member) =>
    member.type === 'companion_object'
      ? (member.namedChildren.find((child) => child.type === 'class_body')?.namedChildren ?? [])
      : [member],
  );

const isPrivate = (member: Parser.SyntaxNode): boolean =>
  modifiersOf(member).some((modifier) => modifier.text === 'private');

/** The written paths of the supertypes a declaration or an object literal names. */
function supertypePaths(type: Parser.SyntaxNode): string[][] {
  return type.namedChildren
    .filter((child) => child.type === 'delegation_specifier')
    .map((specifier) => {
      const constructed = specifier.namedChildren.find((c) => c.type === 'constructor_invocation');
      const userType = (constructed ?? specifier).namedChildren.find((c) => c.type === 'user_type');
      return (userType?.namedChildren ?? [])
        .filter((child) => child.type === 'type_identifier')
        .map(identifierName);
    })
    .filter((path) => path.length > 0);
}

export function kotlinAnnotationPackage(root: Parser.SyntaxNode): string {
  const header = root.namedChildren.find((child) => child.type === 'package_header');
  const written = header?.namedChildren.find((child) => child.type === 'identifier')?.text;
  return written ? dottedName(written) : '';
}

function lookupGroups(path: string[], imports: Imports, pkg: string): string[][] {
  if (!path.length) return [];
  const [first, ...rest] = path;
  const single = imports.single.get(first);
  if (single) return [[[single, ...rest].join('.')]];
  if (rest.length) {
    const written = path.join('.');
    return pkg ? [[pkg + '.' + written], [written]] : [[written]];
  }
  return [[pkg ? pkg + '.' + first : first], [...imports.star].map((p) => p + '.' + first)];
}

/** Record nested classifiers by their importable name, retaining the declaring scope of aliases. */
function collectKotlinAnnotationDefinitions(
  child: Parser.SyntaxNode,
  imports: Imports,
  pkg: string,
  owners: readonly string[],
  hidden: boolean,
  definitions: AnnotationFileFacts['definitions'],
  requests: Set<string>,
): void {
  const name = nameOf(child) ?? (child.type === 'companion_object' ? 'Companion' : undefined);
  if (!name) return;
  const path = [...owners, name];
  const qualified = (parts: readonly string[]) => [pkg, ...parts].filter(Boolean).join('.');
  const filePrivate = hidden || isPrivate(child);
  if (SUPERTYPE.declares(child, name)) {
    const target = child.type === 'type_alias' ? aliasTarget(child) : undefined;
    const targets = target && [
      ...owners.map((_, i) => [qualified([...owners.slice(0, owners.length - i), ...target])]),
      ...lookupGroups(target, imports, pkg),
    ];
    definitions.push({
      name: qualified(path),
      kind: targets ? 'alias' : 'type',
      ...(targets && { targets }),
      ...(filePrivate && { filePrivate: true }),
    });
    for (const candidate of targets?.flat() ?? []) requests.add(candidate);
  }
  if (!TYPE_DECLARATIONS.has(child.type) && child.type !== 'companion_object') return;
  const body = child.namedChildren.find((member) => TYPE_BODIES.has(member.type));
  for (const member of body?.namedChildren ?? [])
    collectKotlinAnnotationDefinitions(
      member,
      imports,
      pkg,
      path,
      filePrivate,
      definitions,
      requests,
    );
}

export function kotlinAnnotationFacts(
  root: Parser.SyntaxNode,
  lineOffset?: number,
): AnnotationFileFacts {
  const tracker =
    lineOffset === undefined
      ? undefined
      : trackAnnotationReads(
          (lookup) => kotlinAnnotationBinder(root, lookup),
          TYPE_DECLARATIONS,
          'function_declaration',
          lineOffset,
        );
  const packageName = kotlinAnnotationPackage(root);
  const imports = readImports(root);
  const definitions: AnnotationFileFacts['definitions'] = [];
  const requests = new Set<string>();
  for (const child of root.namedChildren)
    collectKotlinAnnotationDefinitions(
      child,
      imports,
      packageName,
      [],
      false,
      definitions,
      requests,
    );
  for (const annotation of root.descendantsOfType('annotation')) {
    const path = annotationPath(annotation);
    const name = path.at(-1) ?? '';
    if (!springAnnotationHomes(name) && !resolveSpringAnnotationAlias(name)) continue;
    tracker?.record(annotation);
    for (const target of lookupGroups(path, imports, packageName).flat()) requests.add(target);
  }
  return annotationFileFacts(packageName, definitions, requests, tracker?.reads);
}

/**
 * One resolver for the question every Kotlin Spring route recogniser asks: does this annotation
 * name denote the framework's annotation here? A name binds as kotlinc binds it: a classifier
 * declared in an enclosing class body, or inherited from a supertype declared in the file, comes
 * first; then an explicit import (an alias too), then a top-level class of the file, then an import
 * with `.*`. A qualified name denotes the framework's class when its qualifier is the framework's
 * package written out and another class when its qualifier is a class of the file or one it imports
 * (Spring declares no nested annotation); a qualifier that begins with the file's own package leads
 * through the classes of the file; under any other qualifier it stays `unproven`, because the file
 * cannot show that such a package exists. The simple name of a supertype is looked up by the same
 * scope from the supertype clause. A class's own members are not in scope for its own
 * annotations, but they are for the annotations of its members.
 */
export function kotlinAnnotationBinder(
  root: Parser.SyntaxNode,
  project?: AnnotationLookup,
): KotlinAnnotationBinder {
  const scope = new KotlinAnnotationScope(root, project);
  return (annotation) => scope.bind(annotation);
}

class KotlinAnnotationScope {
  private imports: Imports | undefined;
  private packageText: string | undefined;
  private packageRead = false;
  private readonly bound = new Map<number, KotlinAnnotationBinding>();
  private readonly topLevel = new Map<string, Set<string>>();
  private readonly following = new Set<number>();
  private readonly supertypeAliases = new Set<number>();

  constructor(
    private readonly root: Parser.SyntaxNode,
    private readonly project?: AnnotationLookup,
  ) {}

  private projectBinding(target: string, name: string): KotlinAnnotationBinding | undefined {
    if (!this.project?.has(target)) return undefined;
    const actual = this.project.canonical(target);
    if (!actual) return 'foreign';
    const terminal = actual.slice(actual.lastIndexOf('.') + 1);
    return springTarget(terminal, name);
  }

  bind(annotation: Parser.SyntaxNode): KotlinAnnotationBinding {
    let binding = this.bound.get(annotation.id);
    if (binding === undefined) {
      const path = annotationPath(annotation);
      const name = path.at(-1) ?? '';
      // An annotation the route extractors never recognise by name is not asked about.
      const known = springAnnotationHomes(name) !== undefined;
      if (!known && resolveSpringAnnotationAlias(name) === undefined) return 'unproven';
      binding =
        path.length === 1
          ? this.bindSimple(annotation, name)
          : this.bindQualified(annotation, path.slice(0, -1), name);
      this.bound.set(annotation.id, binding);
    }
    return binding;
  }

  private bindSimple(annotation: Parser.SyntaxNode, name: string): KotlinAnnotationBinding {
    const inBody = this.declarationInBody(annotation, name, SUPERTYPE);
    if (inBody) return this.bindDeclaration(inBody);
    this.imports ??= readImports(this.root);
    const imports = this.imports;
    const homes = springAnnotationHomes(name);
    const single = imports.single.get(name);
    if (single !== undefined) return this.bindImported(single, homes, name);
    const topLevel = this.topLevelDeclaration(name, SUPERTYPE);
    if (topLevel) return this.bindDeclaration(topLevel);
    const pkg = this.packageName();
    const samePackage = this.projectBinding(pkg ? pkg + '.' + name : name, name);
    if (samePackage) return samePackage;
    // `import p.Holder.*;` of a class of the file imports its member classes.
    if (this.starImportDeclares(name, imports, SUPERTYPE)) return 'foreign';
    const candidates = [...imports.star]
      .map(
        (pkg) =>
          this.projectBinding(pkg + '.' + name, name) ??
          (homes?.includes(pkg) ? 'spring' : undefined),
      )
      .filter((binding) => binding !== undefined);
    if (!candidates.length) return 'unproven';
    return candidates.length === 1 ? candidates[0] : 'foreign';
  }

  /** What a name that an explicit import gives binds to: the imported name, or a typealias of the file. */
  private bindImported(
    target: string,
    homes: readonly string[] | undefined,
    name: string,
  ): KotlinAnnotationBinding {
    const alias = this.aliasOfOwnPackage(target.split('.'));
    const separator = target.lastIndexOf('.');
    const terminal = target.slice(separator + 1);
    if (alias) {
      const bound = this.bindAlias(alias);
      return bound === 'spring' ? springTarget(terminal, name) : bound;
    }
    const external = this.projectBinding(target, name);
    if (external) return external;
    if (springAnnotationHomes(terminal)?.includes(target.slice(0, separator)))
      return springTarget(terminal, name);
    // An import alias alone cannot turn a foreign annotation into a vendor mapping.
    return homes || terminal !== name ? 'foreign' : 'unproven';
  }

  /** A class binds to itself, so the annotation is another class; a typealias binds to its target. */
  private bindDeclaration(declaration: Parser.SyntaxNode): KotlinAnnotationBinding {
    return declaration.type === 'type_alias' ? this.bindAlias(declaration) : 'foreign';
  }

  /**
   * What a typealias binds to: what its target names, read from the alias itself. The framework
   * annotations have fixed names, so a target of another name is another class unless the file
   * can show that it is an alias in turn.
   */
  private bindAlias(alias: Parser.SyntaxNode): KotlinAnnotationBinding {
    if (this.following.has(alias.id)) return 'unproven';
    this.following.add(alias.id);
    try {
      const path = aliasTarget(alias);
      const name = path.at(-1);
      if (name === undefined) return 'unproven';
      const bound =
        path.length === 1
          ? this.bindSimple(alias, name)
          : this.bindQualified(alias, path.slice(0, -1), name);
      if (bound === 'spring') return springTarget(name, nameOf(alias) ?? name);
      const known =
        springAnnotationHomes(name) !== undefined ||
        resolveSpringAnnotationAlias(name) !== undefined;
      return bound === 'unproven' && !known ? 'foreign' : bound;
    } finally {
      this.following.delete(alias.id);
    }
  }

  /** The typealias of the file that a qualified name through the file's own package names. */
  private aliasOfOwnPackage(path: string[]): Parser.SyntaxNode | undefined {
    const [first, ...members] = this.afterOwnPackage(path) ?? [];
    if (!first) return undefined;
    const top = this.topLevelDeclaration(first, SUPERTYPE);
    if (!top) return undefined;
    const last = members.pop();
    // Expand aliases on the qualifier, retaining the final declaration for bindAlias.
    const candidates =
      last === undefined
        ? [top]
        : this.memberChain([top], members).flatMap((owner) => this.memberTypesNamed(owner, last));
    const [alias] = candidates;
    return candidates.length === 1 && alias.type === 'type_alias' ? alias : undefined;
  }

  private bindQualified(
    annotation: Parser.SyntaxNode,
    qualifier: string[],
    name: string,
  ): KotlinAnnotationBinding {
    const written = qualifier.join('.');
    if (springAnnotationHomes(name)?.includes(written)) {
      // Kotlin falls back to the package only when the lexical classifier chain is incomplete.
      const [first, ...rest] = qualifier;
      const local = this.typesInScope(annotation, first);
      if (local.length)
        return this.memberChain(local, [...rest, name]).length ? 'foreign' : 'spring';
      // A classifier imported under the leading package name can supply
      // the entire path in another file. An incomplete chain still falls
      // through to the package.
      const imported = this.imports?.single.get(first);
      if (imported)
        return this.projectBinding([imported, ...rest, name].join('.'), name) ?? 'spring';
      return 'spring';
    }
    // The file's own package names the classes the file declares at its top level, and through
    // them their member classes: `@row.Outer.GetMapping` in package `row` names a member of `Outer`.
    const alias = this.aliasOfOwnPackage([...qualifier, name]);
    if (alias) return this.bindAlias(alias);
    const afterPackage = this.afterOwnPackage([...qualifier, name]);
    if (afterPackage && this.topLevelNames(ANY_TYPE).has(afterPackage[0])) return 'foreign';
    // Any other qualifier that is a class of the file, or one the file imports (an alias too),
    // names a member of that class. Any other qualifier is a package the file cannot look into.
    this.imports ??= readImports(this.root);
    const first = qualifier[0];
    const imports = this.imports;
    const namesType =
      this.declaredInBody(annotation, first, ANY_TYPE) ||
      this.topLevelNames(ANY_TYPE).has(first) ||
      imports.single.has(first) ||
      this.starImportDeclares(first, imports, ANY_TYPE);
    return namesType
      ? 'foreign'
      : (this.projectBinding([...qualifier, name].join('.'), name) ?? 'unproven');
  }

  /** The declaration of a class body around `annotation` that `lookup` accepts, declared or inherited. */
  private declarationInBody(
    annotation: Parser.SyntaxNode,
    name: string,
    lookup: Lookup,
  ): Parser.SyntaxNode | undefined {
    for (let node = annotation.parent; node; node = node.parent) {
      if (!TYPE_BODIES.has(node.type) || !node.parent) continue;
      const found = this.membersNamed(node.parent, name, lookup, new Set(), false)[0];
      if (found) return found;
    }
    return undefined;
  }

  private declaredInBody(annotation: Parser.SyntaxNode, name: string, lookup: Lookup): boolean {
    return this.declarationInBody(annotation, name, lookup) !== undefined;
  }

  /** The declaration of the file at its top level that `lookup` accepts, called `name`. */
  private topLevelDeclaration(name: string, lookup: Lookup): Parser.SyntaxNode | undefined {
    return this.root.namedChildren.find((child) => lookup.declares(child, name));
  }

  /** The names the file declares at its top level that `lookup` accepts, read once. */
  private topLevelNames(lookup: Lookup): Set<string> {
    let names = this.topLevel.get(lookup.key);
    if (!names) {
      names = new Set();
      for (const child of this.root.namedChildren) {
        const name = nameOf(child);
        if (name && lookup.declares(child, name)) names.add(name);
      }
      this.topLevel.set(lookup.key, names);
    }
    return names;
  }

  /** Whether the members of `type`, declared or inherited from a supertype of the file, include `name`. */
  private hasMember(type: Parser.SyntaxNode, name: string, lookup: Lookup): boolean {
    return this.membersNamed(type, name, lookup, new Set(), false).length > 0;
  }

  /** The members `lookup` accepts, called `name`, that a type declares or inherits from the file. */
  private membersNamed(
    type: Parser.SyntaxNode,
    name: string,
    lookup: Lookup,
    seen: Set<number>,
    inherited: boolean,
  ): Parser.SyntaxNode[] {
    if (seen.has(type.id)) return [];
    seen.add(type.id);
    const body = type.namedChildren.find((child) => TYPE_BODIES.has(child.type));
    const declared = (body ? bodyMembers(body) : []).filter(
      (member) => lookup.declares(member, name) && !(inherited && isPrivate(member)),
    );
    const viaSupertypes = supertypePaths(type).flatMap((path) =>
      this.typesNamed(type, path).flatMap((supertype) =>
        this.membersNamed(supertype, name, lookup, seen, true),
      ),
    );
    return [...declared, ...viaSupertypes];
  }

  /**
   * The types of the file that a path written in a supertype clause of `from` names. A simple name
   * is looked up by scope (`typesInScope`), so a class nested in an unrelated class is not named by
   * it; a qualified one is a member class of what its qualifier names.
   */
  private typesNamed(from: Parser.SyntaxNode, path: string[]): Parser.SyntaxNode[] {
    const ofPackage = this.typesOfOwnPackage(path);
    if (ofPackage) return ofPackage;
    const [first, ...rest] = path;
    return this.memberChain(this.typesInScope(from, first), rest);
  }

  /**
   * The types of the file that the simple name `name`, written in a supertype clause of `from`,
   * denotes as kotlinc scopes it: a member class of an enclosing class (a companion's too),
   * declared or inherited, nearest first; then an explicit import (an alias too); then a top-level
   * class of the file; then the member classes that an import with `.*` of a class of the file
   * brings in. A name that leads to a class the file does not declare has no types here.
   */
  private typesInScope(from: Parser.SyntaxNode, name: string): Parser.SyntaxNode[] {
    for (let node = from.parent; node; node = node.parent) {
      if (!TYPE_BODIES.has(node.type) || !node.parent) continue;
      const found = this.membersNamed(node.parent, name, SUPERTYPE, new Set(), false);
      if (found.length > 0) return found;
    }
    this.imports ??= readImports(this.root);
    const imported = this.imports.single.get(name);
    if (imported !== undefined) return this.typesOfOwnPackage(imported.split('.')) ?? [];
    const topLevel = this.root.namedChildren.filter((child) => SUPERTYPE.declares(child, name));
    if (topLevel.length > 0) return topLevel;
    return [...this.imports.star].flatMap((target) =>
      (this.typesOfOwnPackage(target.split('.')) ?? []).flatMap((type) =>
        this.membersNamed(type, name, SUPERTYPE, new Set(), true),
      ),
    );
  }

  /** The classes of the file that a path through the file's own package names, if it leads there. */
  private typesOfOwnPackage(path: string[]): Parser.SyntaxNode[] | undefined {
    const [first, ...rest] = this.afterOwnPackage(path) ?? [];
    if (first === undefined) return undefined;
    const tops = this.root.namedChildren.filter((child) => SUPERTYPE.declares(child, first));
    return this.memberChain(tops, rest);
  }

  /** The segments of `path` after the package the file declares, if it leads through that package. */
  private afterOwnPackage(path: string[]): string[] | undefined {
    const own = this.packageName()?.split('.') ?? [];
    if (path.length <= own.length || !own.every((segment, i) => path[i] === segment)) {
      return undefined;
    }
    return path.slice(own.length);
  }

  private memberChain(types: Parser.SyntaxNode[], names: string[]): Parser.SyntaxNode[] {
    let found = this.expandSupertypeAliases(types);
    for (const name of names) {
      found = this.expandSupertypeAliases(
        found.flatMap((type) => this.memberTypesNamed(type, name)),
      );
    }
    return found;
  }

  private expandSupertypeAliases(types: Parser.SyntaxNode[]): Parser.SyntaxNode[] {
    return types.flatMap((type) => {
      if (type.type !== 'type_alias') return [type];
      if (this.supertypeAliases.has(type.id)) return [];
      this.supertypeAliases.add(type.id);
      try {
        const path = aliasTarget(type);
        return path.length ? this.typesNamed(type, path) : [];
      } finally {
        this.supertypeAliases.delete(type.id);
      }
    });
  }

  /** The member classes called `name` that a class declares; its companion's are not reached through it. */
  private memberTypesNamed(type: Parser.SyntaxNode, name: string): Parser.SyntaxNode[] {
    const body = type.namedChildren.find((child) => TYPE_BODIES.has(child.type));
    return (body?.namedChildren ?? []).filter(
      (member) => SUPERTYPE.declares(member, name) && !isPrivate(member),
    );
  }

  /** The package the file declares, if it declares one. */
  private packageName(): string | undefined {
    if (!this.packageRead) {
      this.packageRead = true;
      const header = this.root.namedChildren.find((child) => child.type === 'package_header');
      const written = header?.namedChildren.find((child) => child.type === 'identifier')?.text;
      this.packageText = written && dottedName(written);
    }
    return this.packageText;
  }

  private starImportDeclares(name: string, imports: Imports, lookup: Lookup): boolean {
    return [...imports.star].some((target) =>
      (this.typesOfOwnPackage(target.split('.')) ?? []).some(
        (type) => this.membersNamed(type, name, lookup, new Set(), true).length > 0,
      ),
    );
  }
}
