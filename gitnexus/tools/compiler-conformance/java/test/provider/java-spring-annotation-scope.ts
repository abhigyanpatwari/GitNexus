/**
 * Which declaration an annotation name binds to decides whether the Spring route extractors read
 * it. One resolver answers that question for every annotation they recognise: the class-level and
 * method-level mapping annotations, `@RestController`, `@Controller` and `@FeignClient`, and the
 * check that a type may carry a composed mapping.
 *
 * javac 21 is the judge of the binding: every row below was compiled with stand-in annotation
 * types in the packages the Spring annotations live in (and in a package named `foreign`, and one
 * named `other` with an empty `Base`, `Iface` and `Holder`), and the annotations of the declaration
 * read by reflection. A row marked `spring` bound the annotation to
 * the stand-in of the Spring package; a row marked `other` bound it to another type. What a
 * mapping then serves rests on Spring's documented rules (a class-level mapping is the prefix of
 * its handlers, a `@FeignClient` interface is a client and not a controller, a controller
 * inherits the mappings of its interfaces); no Spring jar was run here.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Parser from 'tree-sitter';
import Java from 'tree-sitter-java';
import { compareCodeUnits } from '../../../compare.mjs';
import { JAVA_HTTP_PLUGIN } from '../../../../../dist/core/group/extractors/http-patterns/java.js';
import type { HttpDetection } from '../../../../../dist/core/group/extractors/http-patterns/types.js';
import {
  extractSpringRoutes,
  extractSpringTypes,
} from '../../../../../dist/core/ingestion/languages/java/spring-routes.js';
import {
  expandJavaWildcardStaticImports,
  extractJavaModuleConstants,
  foldJavaOperands,
} from '../../../../../dist/core/ingestion/route-extractors/java-const-resolver.js';
import { normalizeExtractedRoutePath } from '../../../../../dist/core/ingestion/route-extractors/route-path.js';
import { javaIdentifier } from '../../../../../dist/core/ingestion/languages/java/spring-annotation-scope.js';
import { resolveInheritedSpringRoutes } from '../../../../../dist/core/ingestion/route-extractors/spring-shared.js';
import { runProjectScan } from '../../../../../test/helpers/run-project-scan.js';

// rows:begin
const WEB = 'org.springframework.web.bind.annotation';
const SERVICE = 'org.springframework.web.service.annotation';
const GET = `@${WEB}.GetMapping("/x")`;

/** A stand-in annotation type that accepts every argument the rows pass. */
const localType = (name: string): string =>
  `@java.lang.annotation.Retention(java.lang.annotation.RetentionPolicy.RUNTIME) @interface ${name} { String[] value() default {}; String name() default ""; String path() default ""; org.springframework.web.bind.annotation.RequestMethod[] method() default {}; }`;

interface Kind {
  /** What the row exercises; the simple name of the annotation is `name`. */
  title: string;
  name: string;
  pkg: string;
  /** The annotation spelled with its arguments. */
  args: string;
  /** The class the probe reads, and where the annotation under test sits in it. */
  declare: (annotation: string, members: string) => string;
  /** Declarations the row needs beside the annotated one. */
  support?: string;
  /** Whether a member type of the annotated class itself is in scope for the annotation. */
  ownMembersInScope: boolean;
  expectSpring: string[];
  expectOther: string[];
  inheritance?: boolean;
  role?: 'provider' | 'consumer';
  /** The package of the annotation is unknown to the extractor, which cannot tell another one. */
  aliasOfUnknownPackage?: boolean;
}

const CONTRACT = `interface Contract { ${GET} Object m(); }`;
const IMPL_BODY = 'public Object m() { return null; }';

/** A method-level mapping annotation on a handler of a controller. */
const methodMapping = (name: string, args: string, expectSpring: string[]): Kind => ({
  title: `${name} on a method`,
  name,
  pkg: WEB,
  args,
  declare: (annotation, members) =>
    `@${WEB}.RestController class Ctl { ${members} ${annotation} void m() {} }`,
  ownMembersInScope: true,
  expectSpring,
  expectOther: [],
});

const METHOD_MAPPINGS: Kind[] = [
  methodMapping('GetMapping', '("/x")', ['GET /x']),
  methodMapping('PostMapping', '("/x")', ['POST /x']),
  methodMapping('PutMapping', '("/x")', ['PUT /x']),
  methodMapping('DeleteMapping', '("/x")', ['DELETE /x']),
  methodMapping('PatchMapping', '("/x")', ['PATCH /x']),
  methodMapping('RequestMapping', `(value = "/x", method = ${WEB}.RequestMethod.GET)`, ['GET /x']),
];

const KINDS: Kind[] = [
  {
    title: 'RequestMapping',
    name: 'RequestMapping',
    pkg: WEB,
    args: '("/api")',
    declare: (annotation, members) =>
      `@${WEB}.RestController ${annotation} class Ctl { ${members} ${GET} void m() {} }`,
    ownMembersInScope: false,
    expectSpring: ['GET /api/x'],
    expectOther: ['GET /x'],
  },
  ...METHOD_MAPPINGS,
  {
    title: 'RestController',
    name: 'RestController',
    pkg: WEB,
    args: '',
    declare: (annotation, members) =>
      `${annotation} class Impl implements Contract { ${members} ${IMPL_BODY} }`,
    support: CONTRACT,
    ownMembersInScope: false,
    expectSpring: ['GET /x'],
    expectOther: [],
    inheritance: true,
  },
  {
    title: 'Controller',
    name: 'Controller',
    pkg: 'org.springframework.stereotype',
    args: '',
    declare: (annotation, members) =>
      `${annotation} class Impl implements Contract { ${members} ${IMPL_BODY} }`,
    support: CONTRACT,
    ownMembersInScope: false,
    expectSpring: ['GET /x'],
    expectOther: [],
    inheritance: true,
  },
  {
    title: 'FeignClient',
    name: 'FeignClient',
    pkg: 'org.springframework.cloud.openfeign',
    args: '(name = "n", path = "/c")',
    declare: (annotation, members) =>
      `${annotation} interface Ctl { ${members} @${WEB}.GetMapping("/books") String books(); }`,
    ownMembersInScope: false,
    expectSpring: ['GET /c/books'],
    expectOther: [],
    role: 'consumer',
  },
  {
    title: 'RequestLine',
    name: 'RequestLine',
    pkg: 'feign',
    args: '("POST /u")',
    declare: (annotation, members) => `interface Ctl { ${members} ${annotation} Object u(); }`,
    ownMembersInScope: true,
    expectSpring: ['POST /u'],
    expectOther: [],
    role: 'consumer',
  },
  {
    title: 'GetExchange',
    name: 'GetExchange',
    pkg: SERVICE,
    args: '("/u")',
    declare: (annotation, members) => `interface Ctl { ${members} ${annotation} Object u(); }`,
    ownMembersInScope: true,
    expectSpring: ['GET /u'],
    expectOther: [],
    role: 'consumer',
  },
  {
    title: 'HttpExchange',
    name: 'HttpExchange',
    pkg: SERVICE,
    args: '("/p")',
    declare: (annotation, members) =>
      `${annotation} interface Ctl { ${members} @${SERVICE}.GetExchange("/u") Object u(); }`,
    ownMembersInScope: false,
    expectSpring: ['GET /p/u'],
    expectOther: ['GET /u'],
    role: 'consumer',
  },
  {
    // A vendor alias of RequestMapping is not provably Spring's, so an empty constant path is
    // folded only while every other annotation of the type is known not to compose a mapping.
    title: 'RestController beside a vendor mapping',
    name: 'RestController',
    pkg: WEB,
    args: '',
    declare: (annotation, members) =>
      `@com.win.WinRequestMapping("/api") ${annotation} class Ctl { ${members} static final String EMPTY = ""; @${WEB}.GetMapping(EMPTY) void m() {} }`,
    ownMembersInScope: false,
    expectSpring: ['GET /api'],
    expectOther: [],
  },
  {
    // A registered vendor alias is not declared in the file: only a type the file declares, or a
    // qualifier that is one, shows that the name is another type. Another package cannot be told.
    title: 'WinRequestMapping (vendor alias)',
    name: 'WinRequestMapping',
    pkg: 'com.win',
    args: '("/api")',
    declare: (annotation, members) =>
      `@${WEB}.RestController ${annotation} class Ctl { ${members} ${GET} void m() {} }`,
    ownMembersInScope: false,
    expectSpring: ['GET /api/x'],
    expectOther: ['GET /x'],
    aliasOfUnknownPackage: true,
  },
];

interface Spelling {
  label: string;
  imports: (kind: Kind) => string;
  /** Top-level declarations before the annotated one. */
  before: (kind: Kind) => string;
  /** How the annotation name is written. */
  spell: (kind: Kind) => string;
  /** A wrapper around the annotated declaration, and the prefix of its binary name. */
  wrap?: { open: string; probe: string; close?: string };
  /** Kinds the spelling does not apply to: a field named like a package obscures it in an argument expression. */
  appliesTo?: (kind: Kind) => boolean;
  /** What replaces `MEMBER` in the wrapper: a type of the annotation's name unless given. */
  member?: (kind: Kind) => string;
  /** A member type declared in the annotated class itself. */
  own?: (kind: Kind) => string;
  /** The package the file declares, which an import of one of its own types needs. */
  inPackage?: string;
  /** How the `package` line spells `inPackage`, when it is not written plainly. */
  packageSpelling?: string;
  /** The name binds to a type of another package, which only a known package can rule out. */
  otherPackage?: boolean;
  /** A static import from an external owner may import a competing annotation type. */
  possiblyShadowed?: boolean;
  /** Which declaration javac binds the name to. */
  binds: (kind: Kind) => 'spring' | 'other';
  /**
   * Set when the file alone cannot show the binding javac makes: the extractors then read the
   * name as the framework's. An unresolvable qualifier is the one case (`@foo.GetMapping`); the
   * Spring product check `fqn-openfeign-consumers-two-segment-fqn-with` pins that reading.
   */
  unprovable?: boolean;
  /**
   * Set when the grammar loses the annotation itself (an escape inside a qualifier it cannot lex):
   * the file is then read as one whose annotations name nothing, so no route is published from it
   * (a route is dropped, never a wrong one).
   */
  unreadable?: boolean;
}

const none = (): string => '';
/** A name with its first letter written as a unicode escape: javac translates it before lexing (JLS 3.3). */
const escapedAt = (name: string, index: number): string =>
  `${name.slice(0, index)}\\u${(name.codePointAt(index) ?? 0).toString(16).padStart(4, '0')}${name.slice(index + 1)}`;
const escaped = (name: string): string => escapedAt(name, 0);
const single = (kind: Kind): string => `import ${kind.pkg}.${kind.name};`;

const SPELLINGS: Spelling[] = [
  {
    label: 'an unqualified name with the single-type import',
    imports: single,
    before: none,
    spell: (kind) => kind.name,
    binds: () => 'spring',
  },
  {
    label: 'an unqualified name with the on-demand import',
    imports: (kind) => `import ${kind.pkg}.*;`,
    before: none,
    spell: (kind) => kind.name,
    binds: () => 'spring',
  },
  {
    label: 'a fully qualified name',
    imports: none,
    before: none,
    spell: (kind) => `${kind.pkg}.${kind.name}`,
    binds: () => 'spring',
  },
  {
    label: 'a single-type import beside an on-demand import of another package',
    imports: (kind) => `import foreign.*; ${single(kind)}`,
    before: none,
    spell: (kind) => kind.name,
    binds: () => 'spring',
  },
  {
    label: 'a type nested in the enclosing type, beside the Spring import',
    imports: single,
    before: none,
    spell: (kind) => kind.name,
    wrap: { open: 'class Outer { MEMBER', probe: 'Outer$' },
    binds: () => 'other',
  },
  {
    label: 'a type nested in the annotated class itself',
    imports: single,
    before: none,
    spell: (kind) => kind.name,
    own: (kind) => localType(kind.name),
    binds: (kind) => (kind.ownMembersInScope ? 'other' : 'spring'),
  },
  {
    label: 'a type inherited by the enclosing type',
    imports: single,
    before: (kind) => `class Base { ${localType(kind.name)} }`,
    spell: (kind) => kind.name,
    wrap: { open: 'class Outer extends Base {', probe: 'Outer$' },
    binds: () => 'other',
  },
  {
    // `other.Base` names a type of another package, which has no `GetMapping` member: the
    // file-local `Base` is not its supertype.
    label: 'a type of the file named like a superclass qualified by another package',
    imports: single,
    before: (kind) => `class Base { ${localType(kind.name)} }`,
    spell: (kind) => kind.name,
    wrap: { open: 'class Outer extends other.Base {', probe: 'Outer$' },
    binds: () => 'spring',
  },
  {
    label: 'a type of the file named like a superinterface qualified by another package',
    imports: single,
    before: (kind) => `interface Iface { ${localType(kind.name)} }`,
    spell: (kind) => kind.name,
    wrap: { open: 'class Outer implements other.Iface {', probe: 'Outer$' },
    binds: () => 'spring',
  },
  {
    label: 'a type of the file named like a superclass qualified by an enclosing type of the file',
    imports: single,
    before: (kind) =>
      `class Base { ${localType(kind.name)} } class Holder { static class Base { } }`,
    spell: (kind) => kind.name,
    wrap: { open: 'class Outer extends Holder.Base {', probe: 'Outer$' },
    binds: () => 'spring',
  },
  {
    label: 'a type inherited through a superclass qualified by a type of the file',
    imports: single,
    before: (kind) => `class Holder { static class Inner { ${localType(kind.name)} } }`,
    spell: (kind) => kind.name,
    wrap: { open: 'class Outer extends Holder.Inner {', probe: 'Outer$' },
    binds: () => 'other',
  },
  {
    label: 'a type inherited through a superclass qualified by a type that inherits its member',
    imports: single,
    before: (kind) =>
      `class Base { static class Inner { ${localType(kind.name)} } } class Holder extends Base { }`,
    spell: (kind) => kind.name,
    wrap: { open: 'class Outer extends Holder.Inner {', probe: 'Outer$' },
    binds: () => 'other',
  },
  {
    label: 'a top-level type of the file beside the on-demand import',
    imports: (kind) => `import ${kind.pkg}.*;`,
    before: (kind) => localType(kind.name),
    spell: (kind) => kind.name,
    binds: () => 'other',
  },
  {
    label: 'a name qualified by a type of the file',
    imports: single,
    before: (kind) => `class Holder { ${localType(kind.name)} }`,
    spell: (kind) => `Holder.${kind.name}`,
    binds: () => 'other',
  },
  {
    label: 'a name qualified by another package',
    otherPackage: true,
    imports: none,
    before: none,
    spell: (kind) => `foreign.${kind.name}`,
    binds: () => 'other',
    unprovable: true,
  },
  {
    label: 'a single-type import of a type of another package',
    otherPackage: true,
    imports: (kind) => `import foreign.${kind.name};`,
    before: none,
    spell: (kind) => kind.name,
    binds: () => 'other',
  },
  {
    // The file cannot show what `foreign.Holder` declares, so the name stays unproven and is read
    // as the framework's, as it is for an on-demand import of a package that declares it. Reading
    // it as another type would drop every route of a file that imports its constants statically.
    label: 'a static on-demand import of a type of another package that declares the name',
    otherPackage: true,
    imports: () => 'import static foreign.Holder.*;',
    before: none,
    spell: (kind) => kind.name,
    binds: () => 'other',
    unprovable: true,
  },
  {
    label: 'an on-demand import of another package that declares the name',
    otherPackage: true,
    imports: () => 'import foreign.*;',
    before: none,
    spell: (kind) => kind.name,
    binds: () => 'other',
    unprovable: true,
  },
  {
    label: 'a static on-demand import of a type of another package, beside the on-demand import',
    imports: (kind) => `import static other.Holder.*; import ${kind.pkg}.*;`,
    before: none,
    spell: (kind) => kind.name,
    binds: () => 'spring',
  },
  {
    label: 'a static on-demand import of a type of the file that declares the name',
    inPackage: 'row',
    imports: () => 'import static row.Holder.*;',
    before: (kind) => `class Holder { ${localType(kind.name)} }`,
    spell: (kind) => kind.name,
    binds: () => 'other',
  },
  {
    label: 'an on-demand import of a type of the file that declares the name',
    inPackage: 'row',
    imports: () => 'import row.Holder.*;',
    before: (kind) => `class Holder { ${localType(kind.name)} }`,
    spell: (kind) => kind.name,
    binds: () => 'other',
  },
  {
    label: 'a name qualified by a member type of the file that a static import names',
    inPackage: 'row',
    imports: (kind) => `import static row.Holder.Inner; ${single(kind)}`,
    before: (kind) => `class Holder { static class Inner { ${localType(kind.name)} } }`,
    spell: (kind) => `Inner.${kind.name}`,
    binds: () => 'other',
  },
  {
    label: 'a name qualified by a member type of the file that an on-demand import brings in',
    inPackage: 'row',
    imports: (kind) => `import row.Holder.*; ${single(kind)}`,
    before: (kind) => `class Holder { static class Inner { ${localType(kind.name)} } }`,
    spell: (kind) => `Inner.${kind.name}`,
    binds: () => 'other',
  },
  {
    label: 'a static on-demand import of a type of the file that inherits the name',
    inPackage: 'row',
    imports: () => 'import static row.Holder.*;',
    before: (kind) => `class Base { ${localType(kind.name)} } class Holder extends Base { }`,
    spell: (kind) => kind.name,
    binds: () => 'other',
  },
  {
    label: 'a static on-demand import of a type of the file that does not declare the name',
    inPackage: 'row',
    imports: (kind) => `import static row.Holder.*; import ${kind.pkg}.*;`,
    before: () => 'class Holder { }',
    spell: (kind) => kind.name,
    binds: () => 'spring',
  },
  {
    label: 'a static on-demand import of a type of the file whose member type is private',
    inPackage: 'row',
    imports: (kind) => `import static row.Holder.*; import ${kind.pkg}.*;`,
    before: (kind) => `class Holder { private ${localType(kind.name)} }`,
    spell: (kind) => kind.name,
    binds: () => 'spring',
  },
  {
    label: 'a name qualified by the package of the file, for a type the file declares',
    inPackage: 'row',
    imports: (kind) => `import ${kind.pkg}.*;`,
    before: (kind) => localType(kind.name),
    spell: (kind) => `row.${kind.name}`,
    binds: () => 'other',
  },
  {
    label: 'a type of the file named through a superclass qualified by the package of the file',
    inPackage: 'row',
    imports: single,
    before: (kind) => `class Base { ${localType(kind.name)} }`,
    spell: (kind) => kind.name,
    wrap: { open: 'class Outer extends row.Base {', probe: 'Outer$' },
    binds: () => 'other',
  },
  {
    label: 'a static import of a member type',
    otherPackage: true,
    imports: (kind) => `import static foreign.Holder.${kind.name};`,
    before: none,
    spell: (kind) => kind.name,
    binds: () => 'other',
  },
  {
    // A simple supertype name is looked up by scope: `Holder.Base` is a member of an unrelated
    // type, so the single-type import `other.Base` is what `Base` names.
    label: 'a nested type of an unrelated type named like an imported superclass',
    imports: (kind) => `import other.Base; ${single(kind)}`,
    before: (kind) => `class Holder { static class Base { ${localType(kind.name)} } }`,
    spell: (kind) => kind.name,
    wrap: { open: 'class Outer extends Base {', probe: 'Outer$' },
    binds: () => 'spring',
  },
  {
    label: 'a nested type of an unrelated type named like an imported superinterface',
    imports: (kind) => `import other.Iface; ${single(kind)}`,
    before: (kind) => `class Holder { interface Iface { ${localType(kind.name)} } }`,
    spell: (kind) => kind.name,
    wrap: { open: 'class Outer implements Iface {', probe: 'Outer$' },
    binds: () => 'spring',
  },
  {
    label: 'a nested type named like an imported superclass, in scope for a type nested beside it',
    imports: (kind) => `import other.Base; ${single(kind)}`,
    before: none,
    spell: (kind) => kind.name,
    wrap: {
      open: 'class Holder { static class Base { MEMBER } static class Outer extends Base {',
      close: ' } }',
      probe: 'Holder$Outer$',
    },
    binds: () => 'other',
  },
  {
    label:
      'a nested type named like an imported superinterface, in scope for a type nested beside it',
    imports: (kind) => `import other.Iface; ${single(kind)}`,
    before: none,
    spell: (kind) => kind.name,
    wrap: {
      open: 'class Holder { interface Iface { MEMBER } static class Outer implements Iface {',
      close: ' } }',
      probe: 'Holder$Outer$',
    },
    binds: () => 'other',
  },
  {
    label: 'a nested type named like an imported superclass, in scope two types down',
    imports: (kind) => `import other.Base; ${single(kind)}`,
    before: none,
    spell: (kind) => kind.name,
    wrap: {
      open: 'class Holder { static class Base { MEMBER } static class Mid { static class Outer extends Base {',
      close: ' } } }',
      probe: 'Holder$Mid$Outer$',
    },
    binds: () => 'other',
  },
  {
    label: 'a top-level type named like a superclass that an on-demand import names',
    imports: (kind) => `import other.*; ${single(kind)}`,
    before: (kind) => `class Base { ${localType(kind.name)} }`,
    spell: (kind) => kind.name,
    wrap: { open: 'class Outer extends Base {', probe: 'Outer$' },
    binds: () => 'other',
  },
  {
    label: 'a superclass that an on-demand import of a type of the file brings in',
    inPackage: 'row',
    imports: (kind) => `import row.Holder.*; ${single(kind)}`,
    before: (kind) => `class Holder { static class Base { ${localType(kind.name)} } }`,
    spell: (kind) => kind.name,
    wrap: { open: 'class Outer extends Base {', probe: 'Outer$' },
    binds: () => 'other',
  },
  {
    label: 'a superclass that a single static import of a member type of the file names',
    inPackage: 'row',
    imports: (kind) => `import static row.Holder.Base; ${single(kind)}`,
    before: (kind) => `class Holder { static class Base { ${localType(kind.name)} } }`,
    spell: (kind) => kind.name,
    wrap: { open: 'class Outer extends Base {', probe: 'Outer$' },
    binds: () => 'other',
  },
  {
    label: 'a name qualified by a type of the file through the package of the file',
    inPackage: 'row',
    imports: single,
    before: (kind) => `class Outer { ${localType(kind.name)} }`,
    spell: (kind) => `row.Outer.${kind.name}`,
    binds: () => 'other',
  },
  {
    label: 'a name qualified by a nested type of the file through the package of the file',
    inPackage: 'row',
    imports: single,
    before: (kind) => `class Outer { static class Inner { ${localType(kind.name)} } }`,
    spell: (kind) => `row.Outer.Inner.${kind.name}`,
    binds: () => 'other',
  },
  {
    // The type `Sibling` is declared in another file of the package; this file cannot show it,
    // so the name stays unproven and is read as the framework's.
    label: 'a name qualified by a type of another file of the package of the file',
    inPackage: 'row',
    imports: single,
    before: none,
    spell: (kind) => `row.Sibling.${kind.name}`,
    binds: () => 'other',
    unprovable: true,
  },
  {
    label: 'a name written with a unicode escape, with the single-type import',
    imports: single,
    before: none,
    spell: (kind) => escaped(kind.name),
    binds: () => 'spring',
  },
  {
    label: 'a name written with a unicode escape, with a single-type import of another type',
    imports: (kind) => `import foreign.${kind.name};`,
    before: none,
    spell: (kind) => escaped(kind.name),
    otherPackage: true,
    binds: () => 'other',
  },
  {
    label: 'a name qualified by a type of the file written with a unicode escape',
    imports: single,
    before: (kind) => `class Holder { ${localType(kind.name)} }`,
    spell: (kind) => `${escaped('Holder')}.${kind.name}`,
    binds: () => 'other',
  },
  // javac translates unicode escapes before it binds (JLS 3.3): a declaration, an import, a package
  // and a supertype written with an escape are the plain spelling.
  {
    label:
      'a type of the file declared with an escape inside its name, beside the on-demand import',
    imports: (kind) => `import ${kind.pkg}.*;`,
    before: (kind) => localType(escapedAt(kind.name, 2)),
    spell: (kind) => kind.name,
    binds: () => 'other',
  },
  {
    label:
      'a type of the file declared with an escape as its first letter, beside the on-demand import',
    imports: (kind) => `import ${kind.pkg}.*;`,
    before: (kind) => localType(escaped(kind.name)),
    spell: (kind) => kind.name,
    binds: () => 'other',
  },
  {
    label: 'a type nested in the enclosing type, declared with an escape, beside the Spring import',
    imports: single,
    before: none,
    spell: (kind) => kind.name,
    wrap: { open: 'class Outer { MEMBER', probe: 'Outer$' },
    member: (kind) => localType(escapedAt(kind.name, 2)),
    binds: () => 'other',
  },
  {
    label: 'a single-type import written with an escape, of the framework type',
    imports: (kind) => `import ${escapedAt(kind.pkg, 3)}.${kind.name};`,
    before: none,
    spell: (kind) => kind.name,
    binds: () => 'spring',
  },
  {
    label: 'a single-type import written with an escape, of another type',
    imports: (kind) => `import foreign.${escapedAt(kind.name, 2)};`,
    before: none,
    spell: (kind) => kind.name,
    otherPackage: true,
    binds: () => 'other',
  },
  {
    label:
      'an on-demand import written with an escape, of a type of the file that declares the name',
    inPackage: 'row',
    imports: () => `import row.${escapedAt('Holder', 2)}.*;`,
    before: (kind) => `class Holder { ${localType(kind.name)} }`,
    spell: (kind) => kind.name,
    binds: () => 'other',
  },
  {
    label: 'a type inherited through a superclass written with an escape inside its name',
    imports: single,
    before: (kind) => `class Base { ${localType(kind.name)} }`,
    spell: (kind) => kind.name,
    wrap: { open: `class Outer extends ${escapedAt('Base', 2)} {`, probe: 'Outer$' },
    binds: () => 'other',
  },
  {
    label: 'a type inherited through a superclass written with an escape as its first letter',
    imports: single,
    before: (kind) => `class Base { ${localType(kind.name)} }`,
    spell: (kind) => kind.name,
    wrap: { open: `class Outer extends ${escaped('Base')} {`, probe: 'Outer$' },
    binds: () => 'other',
  },
  {
    label: 'a type of the file named like a superclass of another package written with an escape',
    imports: single,
    before: (kind) => `class Base { ${localType(kind.name)} }`,
    spell: (kind) => kind.name,
    wrap: { open: `class Outer extends other.${escapedAt('Base', 2)} {`, probe: 'Outer$' },
    binds: () => 'spring',
  },
  {
    label: 'a name qualified by the package of the file, which is written with an escape',
    inPackage: 'row',
    packageSpelling: `r\\u006fw`,
    imports: single,
    before: (kind) => `class Outer { ${localType(kind.name)} }`,
    spell: (kind) => `row.Outer.${kind.name}`,
    binds: () => 'other',
  },
  {
    label: 'a name qualified by a package that is written with an escape',
    imports: single,
    before: none,
    spell: (kind) => `${escapedAt('foreign', 3)}.${kind.name}`,
    binds: () => 'other',
    otherPackage: true,
    unreadable: true,
  },
  // JLS 6.4.2: only a type obscures a package in a type context, so a field or a method named like
  // the first segment of a written-out package leaves the name bound to the framework. (A type
  // of that name makes javac reject the file; `spring-route-arms.ts` pins that no route comes
  // from such a file.)
  {
    label: 'a written-out name beside a field named like its first segment',
    appliesTo: (kind) => !kind.args.includes(kind.pkg.split('.')[0] + '.'),
    imports: none,
    before: none,
    spell: (kind) => `${kind.pkg}.${kind.name}`,
    wrap: { open: 'class Outer { MEMBER', probe: 'Outer$' },
    member: (kind) => `static String ${kind.pkg.split('.')[0]};`,
    binds: () => 'spring',
  },
  {
    label: 'a written-out name beside a method named like its first segment',
    appliesTo: (kind) => !kind.args.includes(kind.pkg.split('.')[0] + '.'),
    imports: none,
    before: none,
    spell: (kind) => `${kind.pkg}.${kind.name}`,
    wrap: { open: 'class Outer { MEMBER', probe: 'Outer$' },
    member: (kind) => `static void ${kind.pkg.split('.')[0]}() {}`,
    binds: () => 'spring',
  },
  // A supertype is named by its path of member types: type arguments, type-use annotations and
  // their arguments are no part of it (JLS 4.5, 9.7.4). `Holder<String>.Inner` is the member type
  // `Inner` of `Holder`, and the nested annotation type it declares is in scope in the subclass.
  // The subclass sits in `Holder`, which supplies the enclosing instance the inner superclass needs.
  {
    label: 'a type inherited through a superclass qualified by a parameterized type',
    imports: single,
    before: none,
    spell: (kind) => kind.name,
    wrap: {
      open: 'class Holder<T> { class Inner { MEMBER } class Outer extends Holder<String>.Inner {',
      close: ' } }',
      probe: 'Holder$Outer$',
    },
    binds: () => 'other',
  },
  {
    label: 'a type inherited through a superclass qualified by a type with nested type arguments',
    imports: single,
    before: none,
    spell: (kind) => kind.name,
    wrap: {
      open: 'class Holder<T> { class Inner { MEMBER } class Outer extends Holder<java.util.List<java.util.List<String>>>.Inner {',
      close: ' } }',
      probe: 'Holder$Outer$',
    },
    binds: () => 'other',
  },
  {
    label: 'a type inherited through a superclass qualified by a type whose argument is an array',
    imports: single,
    before: none,
    spell: (kind) => kind.name,
    wrap: {
      open: 'class Holder<T> { class Inner { MEMBER } class Outer extends Holder<String[]>.Inner {',
      close: ' } }',
      probe: 'Holder$Outer$',
    },
    binds: () => 'other',
  },
  {
    label: 'a type inherited through a superclass qualified by a wildcard-bounded type',
    imports: single,
    before: none,
    spell: (kind) => kind.name,
    wrap: {
      open: 'class Holder<T> { class Inner { MEMBER } class Outer extends Holder<java.util.List<?>>.Inner {',
      close: ' } }',
      probe: 'Holder$Outer$',
    },
    binds: () => 'other',
  },
  {
    label:
      'a type inherited through a superclass qualified by a parameterized type of the package of the file',
    inPackage: 'row',
    imports: single,
    before: none,
    spell: (kind) => kind.name,
    wrap: {
      open: 'class Holder<T> { class Inner { MEMBER } class Outer extends row.Holder<String>.Inner {',
      close: ' } }',
      probe: 'Holder$Outer$',
    },
    binds: () => 'other',
  },
  {
    label: 'a type inherited through a superclass written with a type-use annotation',
    imports: single,
    before: () =>
      `@java.lang.annotation.Target(java.lang.annotation.ElementType.TYPE_USE) @interface Nn { Class<?> value() default Object.class; }`,
    spell: (kind) => kind.name,
    wrap: {
      open: 'class Holder<T> { class Inner { MEMBER } class Outer extends @Nn Holder.Inner {',
      close: ' } }',
      probe: 'Holder$Outer$',
    },
    binds: () => 'other',
  },
  {
    label:
      'a type inherited through a superclass qualified with a type-use annotation on the member',
    imports: single,
    before: () =>
      `@java.lang.annotation.Target(java.lang.annotation.ElementType.TYPE_USE) @interface Nn { Class<?> value() default Object.class; }`,
    spell: (kind) => kind.name,
    wrap: {
      open: 'class Holder<T> { class Inner { MEMBER } class Outer extends Holder<String>.@Nn Inner {',
      close: ' } }',
      probe: 'Holder$Outer$',
    },
    binds: () => 'other',
  },
  {
    label: 'a type of the file named only by an annotation argument of the superclass',
    imports: single,
    before: (kind) =>
      `@java.lang.annotation.Target(java.lang.annotation.ElementType.TYPE_USE) @interface Nn { Class<?> value() default Object.class; }\nclass Base { }\nclass Named { ${localType(kind.name)} }`,
    spell: (kind) => kind.name,
    wrap: { open: 'class Outer extends @Nn(Named.class) Base {', probe: 'Outer$' },
    binds: () => 'spring',
  },
  {
    label: 'a type of the file named only by a type argument of the superclass',
    imports: single,
    before: (kind) => `class Named { ${localType(kind.name)} }`,
    spell: (kind) => kind.name,
    wrap: {
      open: 'class Holder<T> { class Inner { } class Outer extends Holder<Named>.Inner {',
      close: ' } }',
      probe: 'Holder$Outer$',
    },
    binds: () => 'spring',
  },
  // A single static import imports the static members called so, and only a member type binds a
  // name in an annotation: `import static p.Util.GetMapping;` of a field or a method leaves
  // `@GetMapping` to the import on demand, while one of a nested type shadows it (JLS 6.4.1, 7.5.3).
  {
    label: 'a static import of a field of a type of the file, beside the on-demand import',
    inPackage: 'row',
    imports: (kind) => `import static row.Util.${kind.name}; import ${kind.pkg}.*;`,
    before: (kind) => `class Util { static final String ${kind.name} = ""; }`,
    spell: (kind) => kind.name,
    binds: () => 'spring',
  },
  {
    label: 'a static import of a method of a type of the file, beside the on-demand import',
    inPackage: 'row',
    imports: (kind) => `import static row.Util.${kind.name}; import ${kind.pkg}.*;`,
    before: (kind) => `class Util { static String ${kind.name}() { return ""; } }`,
    spell: (kind) => kind.name,
    binds: () => 'spring',
  },
  {
    label:
      'a static import of a field that a type of the file inherits, beside the on-demand import',
    inPackage: 'row',
    imports: (kind) => `import static row.Util.${kind.name}; import ${kind.pkg}.*;`,
    before: (kind) =>
      `class Base { static final String ${kind.name} = ""; }\nclass Util extends Base { }`,
    spell: (kind) => kind.name,
    binds: () => 'spring',
  },
  {
    label: 'a static import of a member type of a type of the file, beside the on-demand import',
    inPackage: 'row',
    imports: (kind) => `import static row.Util.${kind.name}; import ${kind.pkg}.*;`,
    before: (kind) => `class Util { ${localType(kind.name)} }`,
    spell: (kind) => kind.name,
    binds: () => 'other',
  },
  {
    label:
      'a static import of a name that a type of the file declares as a field and as a member type',
    inPackage: 'row',
    imports: (kind) => `import static row.Util.${kind.name}; import ${kind.pkg}.*;`,
    before: (kind) =>
      `class Util { static final String ${kind.name} = ""; ${localType(kind.name)} }`,
    spell: (kind) => kind.name,
    binds: () => 'other',
  },
  {
    // The file cannot show what `foreign.Fields` declares: the name is read as another type's, so
    // the affected annotation cannot provide a route. Independent qualified mappings still do.
    label: 'a static import of a field of a type of another package, beside the on-demand import',
    otherPackage: true,
    imports: (kind) => `import static foreign.Fields.${kind.name}; import ${kind.pkg}.*;`,
    before: none,
    spell: (kind) => kind.name,
    binds: () => 'spring',
    possiblyShadowed: true,
  },
];

interface Row {
  label: string;
  kind: Kind;
  source: string;
  /** The binary name of the class the probe reads. */
  probe: string;
  binds: 'spring' | 'other';
  /** What the extractors read: javac's binding, or the framework's where the file cannot show it. */
  reads: 'spring' | 'other' | 'nothing';
}

const probeClass = (kind: Kind): string => (kind.inheritance ? 'Impl' : 'Ctl');

const readOf = (spelling: Spelling, kind: Kind): Row['reads'] => {
  if (spelling.unreadable)
    return ['HttpExchange', 'RequestMapping'].includes(kind.name) ? 'other' : 'nothing';
  if (spelling.possiblyShadowed) return 'other';
  return spelling.unprovable ? 'spring' : spelling.binds(kind);
};

function buildRow(kind: Kind, spelling: Spelling): Row {
  const annotation = `@${spelling.spell(kind)}${kind.args}`;
  const declared = kind.declare(annotation, spelling.own?.(kind) ?? '');
  const wrapped = spelling.wrap
    ? `${spelling.wrap.open.replace('MEMBER', spelling.member?.(kind) ?? localType(kind.name))} ${declared}${spelling.wrap.close ?? ' }'}`
    : declared;
  const header = spelling.inPackage
    ? `package ${spelling.packageSpelling ?? spelling.inPackage};`
    : '';
  const source = [
    header,
    spelling.imports(kind),
    spelling.before(kind),
    wrapped,
    kind.support ?? '',
  ]
    .filter(Boolean)
    .join('\n');
  return {
    label: `${kind.title}: ${spelling.label}`,
    kind,
    source,
    probe: `${spelling.inPackage ? `${spelling.inPackage}.` : ''}${spelling.wrap?.probe ?? ''}${probeClass(kind)}`,
    binds: spelling.binds(kind),
    reads: readOf(spelling, kind),
  };
}

const ROWS: Row[] = KINDS.flatMap((kind) =>
  SPELLINGS.filter(
    (spelling) =>
      !(kind.aliasOfUnknownPackage && spelling.otherPackage) &&
      (spelling.appliesTo?.(kind) ?? true),
  ).map((spelling) => buildRow(kind, spelling)),
);
// rows:end

function parse(source: string): Parser.Tree {
  const parser = new Parser();
  parser.setLanguage(Java);
  return parser.parse(source);
}

const sorted = (items: string[]): string[] => [...items].sort(compareCodeUnits);

/** The routes the ingestion extractor publishes, with an operand folded against the file's constants. */
function ingestionProviders(source: string): string[] {
  const tree = parse(source);
  const repo = new Map([['Row.java', extractJavaModuleConstants(tree)]]);
  for (const [rel, constants] of repo) expandJavaWildcardStaticImports(constants, rel, repo);
  const routes: string[] = [];
  for (const route of extractSpringRoutes(tree, 'Row.java')) {
    const path = route.routePathOperands
      ? foldJavaOperands('Row.java', route.routePathOperands, repo)
      : route.routePath;
    if (path === null || (path === '' && route.emptyPathTarget === 'unresolved')) continue;
    routes.push(`${route.httpMethod} ${normalizeExtractedRoutePath(path, route.prefix ?? null)}`);
  }
  return sorted(routes);
}

async function groupDetections(source: string, role: HttpDetection['role']): Promise<string[]> {
  const files = { 'Row.java': source };
  const context = await JAVA_HTTP_PLUGIN.prepareRepo?.({
    repoPath: '/repo',
    files: Object.keys(files),
    parser: new Parser(),
    readFile: (rel: string) => files[rel as keyof typeof files] ?? null,
    parseSource: (p: Parser, text: string) => {
      p.setLanguage(Java);
      return p.parse(text);
    },
  });
  return sorted(
    JAVA_HTTP_PLUGIN.scan(parse(source), context, 'Row.java')
      .filter((detection) => detection.role === role)
      .map((detection) => `${detection.method} ${detection.path}`),
  );
}

function ingestionInherited(source: string): string[] {
  const types = extractSpringTypes(parse(source), 'Row.java');
  return sorted(
    resolveInheritedSpringRoutes(types).map((route) => `${route.method} ${route.path}`),
  );
}

function groupInherited(source: string): string[] {
  const detections = runProjectScan(JAVA_HTTP_PLUGIN, [
    { filePath: 'Row.java', tree: parse(source) },
  ]).flatMap((file) => file.detections);
  return sorted(
    detections
      .filter((detection) => detection.role === 'provider')
      .map((detection) => `${detection.method} ${detection.path}`),
  );
}

describe('Spring annotations are read only where the name binds to the framework type', () => {
  for (const row of ROWS) {
    const expected = {
      spring: row.kind.expectSpring,
      other: row.kind.expectOther,
      nothing: [],
    }[row.reads];
    const note = row.reads === row.binds ? '' : `, read as ${row.reads}`;
    it(`${row.label} (javac: ${row.binds}${note})`, async () => {
      if (row.kind.inheritance) {
        assert.deepEqual(ingestionInherited(row.source), expected);
        assert.deepEqual(groupInherited(row.source), expected);
      } else if (row.kind.role === 'consumer') {
        assert.deepEqual(await groupDetections(row.source, 'consumer'), expected);
        assert.deepEqual(await groupDetections(row.source, 'provider'), []);
      } else {
        assert.deepEqual(ingestionProviders(row.source), expected);
        assert.deepEqual(await groupDetections(row.source, 'provider'), expected);
      }
    });
  }
});

describe('Java unicode escapes in a name', () => {
  // Each escape is one UTF-16 code unit (JLS 3.3), so a supplementary character is written as two
  // escapes and the translation joins them into the one character javac sees.
  for (const [written, spelled] of [
    ['\\u0047etMapping', 'GetMapping'],
    ['\\uuu0047etMapping', 'GetMapping'],
    ['Get\\u004dapping', 'GetMapping'],
    ['\\uD83D\\uDE00', '\u{1F600}'],
    ['a\\uD83D\\uDE00b', 'a\u{1F600}b'],
    ['\\uD801\\uDC00x', '\u{10400}x'],
    ['\\u0041\\u0042', 'AB'],
  ]) {
    it(`translates ${written}`, () => {
      assert.equal(javaIdentifier(written), spelled);
    });
  }
});
