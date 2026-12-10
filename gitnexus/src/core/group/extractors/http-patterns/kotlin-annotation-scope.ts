import type Parser from 'tree-sitter';
import {
  resolveSpringAnnotationAlias,
  springAnnotationHomes,
} from '../../../ingestion/route-extractors/spring-shared.js';

/**
 * What the name of an annotation binds to, as kotlinc binds it:
 * - `spring`: the framework's own annotation class, proven by an import or the written-out package;
 * - `foreign`: another class, so the annotation says nothing about Spring;
 * - `unproven`: nothing in the file binds the name (it may come from the package or a package the
 *   file cannot look into), so a reader that only wants to exclude other types reads it as the
 *   framework's.
 */
export type KotlinAnnotationBinding = 'spring' | 'foreign' | 'unproven';

export type KotlinAnnotationBinder = (annotation: Parser.SyntaxNode) => KotlinAnnotationBinding;

const TYPE_DECLARATIONS = new Set(['class_declaration', 'object_declaration']);
const TYPE_BODIES = new Set(['class_body', 'enum_class_body']);

/** The segments an annotation is written with: `@a.Outer.Name(...)` is `['a', 'Outer', 'Name']`. */
function annotationPath(annotation: Parser.SyntaxNode): string[] {
  const direct = annotation.namedChildren.find((child) => child.type === 'user_type');
  const constructed = annotation.namedChildren.find(
    (child) => child.type === 'constructor_invocation',
  );
  const userType = direct ?? constructed?.namedChildren.find((child) => child.type === 'user_type');
  return (userType?.namedChildren ?? [])
    .filter((child) => child.type === 'type_identifier')
    .map((child) => child.text);
}

const nameOf = (declaration: Parser.SyntaxNode): string | undefined =>
  declaration.namedChildren.find((child) => child.type === 'type_identifier')?.text;

const modifiersOf = (declaration: Parser.SyntaxNode): Parser.SyntaxNode[] =>
  declaration.namedChildren.find((child) => child.type === 'modifiers')?.namedChildren ?? [];

/** What a name in scope can stand for: an annotation class, or a class or object of any kind. */
type Declares = (member: Parser.SyntaxNode, name: string) => boolean;

const declaresAnnotationClass: Declares = (member, name) =>
  member.type === 'class_declaration' &&
  nameOf(member) === name &&
  modifiersOf(member).some((modifier) => modifier.text === 'annotation');

const declaresType: Declares = (member, name) =>
  TYPE_DECLARATIONS.has(member.type) && nameOf(member) === name;

interface Lookup {
  key: string;
  declares: Declares;
}

const ANNOTATION_CLASS: Lookup = { key: 'annotation', declares: declaresAnnotationClass };
const ANY_TYPE: Lookup = { key: 'type', declares: declaresType };

interface Imports {
  /** The name an import gives (its alias, if it has one) to the qualified name it imports. */
  single: Map<string, string>;
  /** Packages and classes imported with `.*`, without it. */
  star: Set<string>;
}

function readImports(root: Parser.SyntaxNode): Imports {
  const imports: Imports = { single: new Map(), star: new Set() };
  for (const header of root.descendantsOfType('import_header')) {
    const target = header.namedChildren.find((child) => child.type === 'identifier')?.text;
    if (!target) continue;
    if (header.namedChildren.some((child) => child.type === 'wildcard_import')) {
      imports.star.add(target);
      continue;
    }
    const alias = header.namedChildren.find((child) => child.type === 'import_alias');
    const local = alias?.namedChildren.find((child) => child.type === 'type_identifier')?.text;
    imports.single.set(local ?? target.slice(target.lastIndexOf('.') + 1), target);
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
        .map((child) => child.text);
    })
    .filter((path) => path.length > 0);
}

/**
 * One resolver for the question every Kotlin Spring route recogniser asks: does this annotation
 * name denote the framework's annotation here? A name binds as kotlinc binds it: a classifier
 * declared in an enclosing class body, or inherited from a supertype declared in the file, comes
 * first; then an explicit import (an alias too), then a top-level class of the file, then an import
 * with `.*`. A qualified name denotes the framework's class when its qualifier is the framework's
 * package written out and another class when its qualifier is a class of the file or one it imports
 * (Spring declares no nested annotation); under any other qualifier it stays `unproven`, because the
 * file cannot show that such a package exists. A class's own members are not in scope for its own
 * annotations, but they are for the annotations of its members.
 */
export function kotlinAnnotationBinder(root: Parser.SyntaxNode): KotlinAnnotationBinder {
  const scope = new KotlinAnnotationScope(root);
  return (annotation) => scope.bind(annotation);
}

class KotlinAnnotationScope {
  private imports: Imports | undefined;
  private typesByName: Map<string, Parser.SyntaxNode[]> | undefined;
  private packageText: string | undefined;
  private packageRead = false;
  private readonly bound = new Map<number, KotlinAnnotationBinding>();
  private readonly topLevel = new Map<string, Set<string>>();

  constructor(private readonly root: Parser.SyntaxNode) {}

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
    if (this.declaredInBody(annotation, name, ANNOTATION_CLASS)) return 'foreign';
    this.imports ??= readImports(this.root);
    const imports = this.imports;
    const homes = springAnnotationHomes(name);
    const single = imports.single.get(name);
    if (single !== undefined) {
      if (!homes) return 'unproven';
      return homes.some((home) => `${home}.${name}` === single) ? 'spring' : 'foreign';
    }
    if (this.topLevelNames(ANNOTATION_CLASS).has(name)) return 'foreign';
    // `import p.Holder.*;` of a class of the file imports its member classes.
    if (this.starImportDeclares(name, imports, ANNOTATION_CLASS)) return 'foreign';
    return homes?.some((home) => imports.star.has(home)) ? 'spring' : 'unproven';
  }

  private bindQualified(
    annotation: Parser.SyntaxNode,
    qualifier: string[],
    name: string,
  ): KotlinAnnotationBinding {
    const written = qualifier.join('.');
    if (springAnnotationHomes(name)?.includes(written)) return 'spring';
    // The file's own package names the classes the file declares at its top level.
    if (written === this.packageName() && this.topLevelNames(ANNOTATION_CLASS).has(name)) {
      return 'foreign';
    }
    // A qualifier that is a class of the file, or one the file imports (an alias too), names a
    // member of that class. Any other qualifier is a package the file cannot look into.
    this.imports ??= readImports(this.root);
    const first = qualifier[0];
    const imports = this.imports;
    const namesType =
      this.declaredInBody(annotation, first, ANY_TYPE) ||
      this.topLevelNames(ANY_TYPE).has(first) ||
      imports.single.has(first) ||
      this.starImportDeclares(first, imports, ANY_TYPE);
    return namesType ? 'foreign' : 'unproven';
  }

  /** Whether a class body around `annotation` declares, or inherits, a class `lookup` accepts. */
  private declaredInBody(annotation: Parser.SyntaxNode, name: string, lookup: Lookup): boolean {
    for (let node = annotation.parent; node; node = node.parent) {
      if (TYPE_BODIES.has(node.type) && node.parent && this.hasMember(node.parent, name, lookup)) {
        return true;
      }
    }
    return false;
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
  private hasMember(
    type: Parser.SyntaxNode,
    name: string,
    lookup: Lookup,
    seen = new Set<number>(),
    inherited = false,
  ): boolean {
    if (seen.has(type.id)) return false;
    seen.add(type.id);
    const body = type.namedChildren.find((child) => TYPE_BODIES.has(child.type));
    const members = body ? bodyMembers(body) : [];
    if (members.some((m) => lookup.declares(m, name) && !(inherited && isPrivate(m)))) return true;
    return supertypePaths(type).some((path) =>
      this.typesNamed(path).some((declared) => this.hasMember(declared, name, lookup, seen, true)),
    );
  }

  /** The types of the file that a written path names: a member class of what its qualifier names. */
  private typesNamed(path: string[]): Parser.SyntaxNode[] {
    this.typesByName ??= this.collectTypes();
    // The file's own package leads to the classes the file declares at its top level.
    const own = this.packageName()?.split('.');
    const viaPackage = own && path.length > own.length && own.every((s, i) => path[i] === s);
    const [first, ...rest] = viaPackage ? path.slice(own.length) : path;
    const named = this.typesByName.get(first) ?? [];
    let found = viaPackage ? named.filter((type) => type.parent === this.root) : named;
    for (const name of rest) found = found.flatMap((type) => this.memberTypesNamed(type, name));
    return found;
  }

  private collectTypes(): Map<string, Parser.SyntaxNode[]> {
    const byName = new Map<string, Parser.SyntaxNode[]>();
    for (const type of this.root.descendantsOfType([...TYPE_DECLARATIONS])) {
      const name = nameOf(type);
      if (name) byName.set(name, [...(byName.get(name) ?? []), type]);
    }
    return byName;
  }

  /** The member classes called `name` that a class declares; its companion's are not reached through it. */
  private memberTypesNamed(type: Parser.SyntaxNode, name: string): Parser.SyntaxNode[] {
    const body = type.namedChildren.find((child) => TYPE_BODIES.has(child.type));
    return (body?.namedChildren ?? []).filter(
      (member) => declaresType(member, name) && !isPrivate(member),
    );
  }

  /** The package the file declares, if it declares one. */
  private packageName(): string | undefined {
    if (!this.packageRead) {
      this.packageRead = true;
      const header = this.root.namedChildren.find((child) => child.type === 'package_header');
      this.packageText = header?.namedChildren.find((child) => child.type === 'identifier')?.text;
    }
    return this.packageText;
  }

  private starImportDeclares(name: string, imports: Imports, lookup: Lookup): boolean {
    const own = this.packageName();
    if (!own) return false;
    return [...imports.star].some((target) => {
      if (!target.startsWith(`${own}.`)) return false;
      const types = this.typesNamed(target.split('.'));
      return types.some((type) => this.hasMember(type, name, lookup, new Set(), true));
    });
  }
}
