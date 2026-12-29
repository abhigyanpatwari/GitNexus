/**
 * The Kotlin Spring route readers recognise an annotation by name; a name that kotlinc binds to
 * another class is not the framework's annotation and must not decide a route. One resolver answers
 * that question for every annotation the readers recognise, with Kotlin's own scoping: a classifier
 * of an enclosing class body (declared or inherited) first, then an explicit import (an alias too),
 * then a top-level class of the file, then an import with `.*`.
 *
 * kotlinc 2.5 is the judge of the binding: every row below was compiled with stand-in annotation
 * classes in the packages the Spring annotations live in (and in a package named `foreign`), and the
 * annotations of the declaration read by reflection. A row marked `spring` bound the annotation to
 * the stand-in of the Spring package; a row marked `other` bound it to another class. What the
 * binding then means for a route rests on Spring's documented rules (a type-level mapping on an
 * OpenFeign client is rejected by its contract, so the client has no consumers; a method mapping of
 * a controller is a route); no Spring jar was run here.
 *
 * The Kotlin grammar is optional: the rows run only where its native binding loads.
 */
import { describe, expect, it } from 'vitest';
import Parser from 'tree-sitter';
import { requireVendoredGrammar } from '../../../src/core/tree-sitter/vendored-grammars.js';
import { KOTLIN_HTTP_PLUGIN } from '../../../src/core/group/extractors/http-patterns/kotlin.js';
import { compareCodeUnits } from '../../../src/lib/utils.js';
import { kotlinProvider } from '../../../src/core/ingestion/languages/kotlin.js';
import { kotlinAnnotationFacts } from '../../../src/core/ingestion/languages/kotlin/spring-annotation-scope.js';
import { runProjectScan } from '../../helpers/run-project-scan.js';

let Kotlin: Parser.Language | null = null;
try {
  Kotlin = requireVendoredGrammar('tree-sitter-kotlin');
} catch {
  // Optional grammar; the rows are skipped when its native binding is absent.
}

const parser = new Parser();
if (Kotlin) parser.setLanguage(Kotlin);
const describeKotlin = Kotlin && KOTLIN_HTTP_PLUGIN ? describe : describe.skip;

// rows:begin
const WEB = 'org.springframework.web.bind.annotation';
const ARGS = '(vararg val value: String)';

interface Kind {
  /** What the row exercises; the simple name of the annotation is `name`. */
  title: string;
  name: string;
  /** Imports the declaration needs besides the annotation under test. */
  uses: string;
  /** The declaration the probe reads, with the annotation under test written out. */
  declare: (annotation: string, members: string) => string;
  /** Whether a member class of the annotated class itself is in scope for the annotation. */
  ownMembersInScope: boolean;
  role: 'consumer' | 'provider';
  expectSpring: string[];
  expectOther: string[];
}

const KINDS: Kind[] = [
  {
    // SpringMvcContract rejects a type-level mapping on a Feign client: no consumer is published.
    title: 'RequestMapping on a Feign client',
    name: 'RequestMapping',
    uses: `import org.springframework.cloud.openfeign.FeignClient\nimport ${WEB}.GetMapping`,
    declare: (annotation, members) =>
      `@FeignClient(name = "n") ${annotation}("/p") interface C { ${members}\n @GetMapping("/x") fun f(): String }`,
    ownMembersInScope: false,
    role: 'consumer',
    expectSpring: [],
    expectOther: ['GET /x'],
  },
  {
    title: 'GetMapping on a controller method',
    name: 'GetMapping',
    uses: `import ${WEB}.RestController`,
    declare: (annotation, members) =>
      `@RestController class C { ${members}\n ${annotation}("/x") fun f(): String = "" }`,
    ownMembersInScope: true,
    role: 'provider',
    expectSpring: ['GET /x'],
    expectOther: [],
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
  /** Another file of the package of the file, which the row's declarations may name. */
  otherFile?: (kind: Kind) => string;
  /**
   * Set when what the name binds to is declared in a file that the readers cannot see into (an
   * import of a typealias of another file): the name is then read as another class's, so no route
   * comes from it, whatever the typealias names.
   */
  unreadable?: boolean;
  /** What replaces `MEMBER` in the wrapper: a class of the annotation's name unless given. */
  member?: (kind: Kind) => string;
  /** A member class declared in the annotated class itself. */
  own?: (kind: Kind) => string;
  /** The annotation the row is about, when the spelling only applies to one of them. */
  onlyFor?: string;
  /** Which declaration kotlinc binds the name to. */
  binds: (kind: Kind) => 'spring' | 'other';
  /**
   * Set when the file alone cannot show the binding kotlinc makes: the readers then read the name
   * as the framework's. An unknown package as qualifier is the one case (`@foreign.GetMapping`).
   */
  unprovable?: boolean;
}

const none = (): string => '';
const local = (kind: Kind): string => `annotation class ${kind.name}${ARGS}`;
const single = (kind: Kind): string => `import ${WEB}.${kind.name}`;

const SPELLINGS: Spelling[] = [
  {
    label: 'an unqualified name with the single import',
    imports: single,
    before: none,
    spell: (kind) => kind.name,
    binds: () => 'spring',
  },
  {
    label: 'an unqualified name with the import on demand',
    imports: () => `import ${WEB}.*`,
    before: none,
    spell: (kind) => kind.name,
    binds: () => 'spring',
  },
  {
    label: 'a fully qualified name',
    imports: none,
    before: none,
    spell: (kind) => `${WEB}.${kind.name}`,
    binds: () => 'spring',
  },
  {
    label: 'a class nested in the enclosing class, beside the Spring import',
    imports: single,
    before: none,
    spell: (kind) => kind.name,
    wrap: { open: 'class Outer { MEMBER', probe: 'Outer$' },
    binds: () => 'other',
  },
  {
    label: 'a class nested in the annotated class itself',
    imports: single,
    before: none,
    spell: (kind) => kind.name,
    own: local,
    binds: (kind) => (kind.ownMembersInScope ? 'other' : 'spring'),
  },
  {
    label: 'a class inherited by the enclosing class',
    imports: single,
    before: (kind) => `open class Base { ${local(kind)} }`,
    spell: (kind) => kind.name,
    wrap: { open: 'class Outer : Base() {', probe: 'Outer$' },
    binds: () => 'other',
  },
  {
    label: 'a nested annotation inherited through a chain of superclass type aliases',
    imports: single,
    before: (kind) => `open class Base { ${local(kind)} }
typealias Parent = Base
typealias ParentAgain = Parent`,
    spell: (kind) => kind.name,
    wrap: { open: 'class Outer : ParentAgain() {', probe: 'Outer$' },
    binds: () => 'other',
  },
  {
    label: 'a top-level class of the file beside the import on demand',
    imports: () => `import ${WEB}.*`,
    before: local,
    spell: (kind) => kind.name,
    binds: () => 'other',
  },
  {
    label: 'a top-level class of the file beside the single import',
    imports: single,
    before: local,
    spell: (kind) => kind.name,
    binds: () => 'spring',
  },
  {
    label: 'an import alias of another class, given the name',
    imports: (kind) => `import foreign.Other${kind.name} as ${kind.name}`,
    before: none,
    spell: (kind) => kind.name,
    binds: () => 'other',
  },
  {
    label: 'a name qualified by an import alias of another class',
    imports: () => 'import foreign.Holder as Y',
    before: none,
    spell: (kind) => `Y.${kind.name}`,
    binds: () => 'other',
  },
  {
    label: 'a name qualified by a class of the file',
    imports: single,
    before: (kind) => `object Holder { ${local(kind)} }`,
    spell: (kind) => `Holder.${kind.name}`,
    binds: () => 'other',
  },
  {
    // The file cannot show that the package `foreign` exists: the name stays unproven and is read
    // as the framework's (the Java reader does the same for `@foreign.GetMapping`).
    label: 'a name qualified by another package',
    imports: none,
    before: none,
    spell: (kind) => `foreign.${kind.name}`,
    binds: () => 'other',
    unprovable: true,
  },
  {
    label: 'an import on demand of a class of the file that declares the name',
    imports: () => 'import row.Holder.*',
    before: (kind) => `open class Holder { ${local(kind)} }`,
    spell: (kind) => kind.name,
    binds: () => 'other',
  },
  {
    label: 'a name qualified by a class that an import on demand of a class of the file brings in',
    imports: (kind) => `import row.Holder.*\n${single(kind)}`,
    before: (kind) => `open class Holder { class Inner { ${local(kind)} } }`,
    spell: (kind) => `Inner.${kind.name}`,
    binds: () => 'other',
  },
  {
    label: 'a name qualified by the package of the file, for a class the file declares',
    imports: () => `import ${WEB}.*`,
    before: local,
    spell: (kind) => `row.${kind.name}`,
    binds: () => 'other',
  },
  {
    // `other.Base` is a class of another package, not the file's own `Base`.
    label: 'a class of the file named like a superclass qualified by another package',
    imports: single,
    before: (kind) => `open class Base { ${local(kind)} }`,
    spell: (kind) => kind.name,
    wrap: { open: 'class Outer : other.Base() {', probe: 'Outer$' },
    binds: () => 'spring',
  },
  {
    label: 'a class inherited through a superclass qualified by the package of the file',
    imports: single,
    before: (kind) => `open class Base { ${local(kind)} }`,
    spell: (kind) => kind.name,
    wrap: { open: 'class Outer : row.Base() {', probe: 'Outer$' },
    binds: () => 'other',
  },
  {
    // A simple supertype name is looked up by scope: `Holder.Base` is a member of an unrelated
    // class, so the explicit import `other.Base` is what `Base` names.
    label: 'a nested class of an unrelated class named like an imported superclass',
    imports: (kind) => `import other.Base\n${single(kind)}`,
    before: (kind) => `open class Holder { open class Base { ${local(kind)} } }`,
    spell: (kind) => kind.name,
    wrap: { open: 'class Outer : Base() {', probe: 'Outer$' },
    binds: () => 'spring',
  },
  {
    label:
      'a nested class named like an imported superclass, in scope for a class nested beside it',
    imports: (kind) => `import other.Base\n${single(kind)}`,
    before: none,
    spell: (kind) => kind.name,
    wrap: {
      open: 'class Holder { open class Base { MEMBER }\nclass Outer : Base() {',
      close: ' } }',
      probe: 'Holder$Outer$',
    },
    binds: () => 'other',
  },
  {
    label: 'a nested class named like an imported superclass, in scope two classes down',
    imports: (kind) => `import other.Base\n${single(kind)}`,
    before: none,
    spell: (kind) => kind.name,
    wrap: {
      open: 'class Holder { open class Base { MEMBER }\nclass Mid { class Outer : Base() {',
      close: ' } } }',
      probe: 'Holder$Mid$Outer$',
    },
    binds: () => 'other',
  },
  {
    label: 'a top-level class named like a superclass that an import on demand names',
    imports: (kind) => `import other.*\n${single(kind)}`,
    before: (kind) => `open class Base { ${local(kind)} }`,
    spell: (kind) => kind.name,
    wrap: { open: 'class Outer : Base() {', probe: 'Outer$' },
    binds: () => 'other',
  },
  {
    label: 'a superclass that an import on demand of a class of the file brings in',
    imports: (kind) => `import row.Holder.*\n${single(kind)}`,
    before: (kind) => `open class Holder { open class Base { ${local(kind)} } }`,
    spell: (kind) => kind.name,
    wrap: { open: 'class Outer : Base() {', probe: 'Outer$' },
    binds: () => 'other',
  },
  {
    label: 'a name qualified by a class of the file through the package of the file',
    imports: single,
    before: (kind) => `open class Outer { ${local(kind)} }`,
    spell: (kind) => `row.Outer.${kind.name}`,
    binds: () => 'other',
  },
  {
    label: 'a name qualified by a nested class of the file through the package of the file',
    imports: single,
    before: (kind) => `open class Outer { class Inner { ${local(kind)} } }`,
    spell: (kind) => `row.Outer.Inner.${kind.name}`,
    binds: () => 'other',
  },
  {
    label: 'a name qualified by an import alias of a class of the file',
    imports: (kind) => `import row.Outer as O\n${single(kind)}`,
    before: (kind) => `open class Outer { ${local(kind)} }`,
    spell: (kind) => `O.${kind.name}`,
    binds: () => 'other',
  },
  {
    // The class `Sibling` is declared in another file of the package; this file cannot show it,
    // so the name stays unproven and is read as the framework's.
    label: 'a name qualified by a class of another file of the package of the file',
    imports: single,
    before: none,
    spell: (kind) => `row.Sibling.${kind.name}`,
    binds: () => 'other',
    unprovable: true,
  },
  // Kotlin writes an identifier in backticks (`GetMapping`, `in`, `my holder`) and the name is the
  // text between them, so a backticked spelling binds as the plain one does. A Feign client with a
  // class-level mapping publishes no consumer only where that mapping is the framework's.
  {
    label: 'a backticked name with the single import',
    imports: single,
    before: none,
    spell: (kind) => `\`${kind.name}\``,
    binds: () => 'spring',
  },
  {
    label: 'a backticked name with a single import of another class',
    imports: (kind) => `import foreign.${kind.name}`,
    before: none,
    spell: (kind) => `\`${kind.name}\``,
    binds: () => 'other',
  },
  {
    label: 'a backticked import of another class',
    onlyFor: 'RequestMapping',
    imports: (kind) => `import \`foreign\`.${kind.name}`,
    before: none,
    spell: (kind) => kind.name,
    binds: () => 'other',
  },
  {
    // kotlinc 2.5 binds neither spelling to an alias that is itself written in backticks (both are
    // "unresolved reference"), so the alias is written plainly and the use is backticked.
    label: 'a backticked name with an import alias of another class, given the name',
    onlyFor: 'RequestMapping',
    imports: (kind) => `import foreign.Other${kind.name} as ${kind.name}`,
    before: none,
    spell: (kind) => `\`${kind.name}\``,
    binds: () => 'other',
  },
  {
    label: 'a backticked name qualified by a backticked class of the file',
    onlyFor: 'RequestMapping',
    imports: single,
    before: (kind) => `object \`Holder\` { ${local(kind)} }`,
    spell: (kind) => `\`Holder\`.\`${kind.name}\``,
    binds: () => 'other',
  },
  {
    label: 'a plain name qualified by a plain class that the file declares with backticks',
    onlyFor: 'RequestMapping',
    imports: single,
    before: (kind) => `object \`Holder\` { ${local(kind)} }`,
    spell: (kind) => `Holder.${kind.name}`,
    binds: () => 'other',
  },
  {
    label: 'a backticked qualifier that is a class of the file declared plainly',
    onlyFor: 'RequestMapping',
    imports: single,
    before: (kind) => `object Holder { ${local(kind)} }`,
    spell: (kind) => `\`Holder\`.${kind.name}`,
    binds: () => 'other',
  },
  {
    label: 'a qualifier that is a class of the file named like a keyword',
    onlyFor: 'RequestMapping',
    imports: single,
    before: (kind) => `object \`in\` { ${local(kind)} }`,
    spell: (kind) => `\`in\`.${kind.name}`,
    binds: () => 'other',
  },
  {
    label: 'a qualifier that is a class of the file whose name has a space',
    onlyFor: 'RequestMapping',
    imports: single,
    before: (kind) => `object \`my holder\` { ${local(kind)} }`,
    spell: (kind) => `\`my holder\`.${kind.name}`,
    binds: () => 'other',
  },
  {
    label: 'a class of the file declared with backticks beside the import on demand',
    onlyFor: 'RequestMapping',
    imports: () => `import ${WEB}.*`,
    before: (kind) => `annotation class \`${kind.name}\`${ARGS}`,
    spell: (kind) => kind.name,
    binds: () => 'other',
  },
  {
    label: 'a backticked name qualified by the package of the file, which is backticked',
    onlyFor: 'RequestMapping',
    imports: single,
    before: (kind) => `open class Outer { ${local(kind)} }`,
    spell: (kind) => `\`row\`.Outer.\`${kind.name}\``,
    binds: () => 'other',
  },
  {
    label: 'a class inherited through a superclass written with backticks',
    onlyFor: 'RequestMapping',
    imports: single,
    before: (kind) => `open class \`Base\` { ${local(kind)} }`,
    spell: (kind) => kind.name,
    wrap: { open: 'class Outer : Base() {', probe: 'Outer$' },
    binds: () => 'other',
  },
  {
    label: 'a class inherited through a backticked superclass that the file declares plainly',
    onlyFor: 'RequestMapping',
    imports: single,
    before: (kind) => `open class Base { ${local(kind)} }`,
    spell: (kind) => kind.name,
    wrap: { open: 'class Outer : `Base`() {', probe: 'Outer$' },
    binds: () => 'other',
  },
  // A typealias is a declaration of the file: it wins over an import on demand and is bound to
  // what its target names (kotlinc binds the annotation to the target class).
  {
    label: 'a typealias of a class of the file, beside the import on demand',
    imports: () => `import ${WEB}.*`,
    before: (kind) =>
      `annotation class Local${kind.name}${ARGS}\ntypealias ${kind.name} = Local${kind.name}`,
    spell: (kind) => kind.name,
    binds: () => 'other',
  },
  {
    label: 'a typealias of a class of another package, beside the import on demand',
    imports: () => `import ${WEB}.*`,
    before: (kind) => `typealias ${kind.name} = foreign.Other${kind.name}`,
    spell: (kind) => kind.name,
    binds: () => 'other',
  },
  {
    label: 'a typealias of the framework annotation, beside the import on demand',
    imports: () => `import ${WEB}.*`,
    before: (kind) => `typealias ${kind.name} = ${WEB}.${kind.name}`,
    spell: (kind) => kind.name,
    binds: () => 'spring',
  },
  {
    // The explicit import wins over a declaration of the file, as it does over a class.
    label: 'a typealias of a class of the file, beside the single import',
    imports: single,
    before: (kind) =>
      `annotation class Local${kind.name}${ARGS}\ntypealias ${kind.name} = Local${kind.name}`,
    spell: (kind) => kind.name,
    binds: () => 'spring',
  },
  {
    label: 'a typealias of a typealias of a class of the file',
    imports: () => `import ${WEB}.*`,
    before: (kind) =>
      `annotation class Local${kind.name}${ARGS}\ntypealias Mid = Local${kind.name}\ntypealias ${kind.name} = Mid`,
    spell: (kind) => kind.name,
    binds: () => 'other',
  },
  {
    label: 'a typealias nested in the enclosing class, beside the import on demand',
    imports: () => `import ${WEB}.*`,
    before: (kind) => `annotation class Local${kind.name}${ARGS}`,
    spell: (kind) => kind.name,
    wrap: { open: 'class Outer {\nMEMBER', probe: 'Outer$' },
    member: (kind) => `typealias ${kind.name} = Local${kind.name}`,
    binds: () => 'other',
  },
  {
    label: 'an import alias of a typealias of a class of the file',
    imports: (kind) => `import row.Alias as ${kind.name}`,
    before: (kind) =>
      `annotation class Local${kind.name}${ARGS}\ntypealias Alias = Local${kind.name}`,
    spell: (kind) => kind.name,
    binds: () => 'other',
  },
  {
    label: 'an import alias of a typealias of the framework annotation',
    imports: (kind) => `import row.Alias as ${kind.name}`,
    before: (kind) => `typealias Alias = ${WEB}.${kind.name}`,
    spell: (kind) => kind.name,
    binds: () => 'spring',
  },
  {
    label: 'a name qualified by the package of the file, for a typealias the file declares',
    imports: () => `import ${WEB}.*`,
    before: (kind) =>
      `annotation class Local${kind.name}${ARGS}\ntypealias ${kind.name} = Local${kind.name}`,
    spell: (kind) => `row.${kind.name}`,
    binds: () => 'other',
  },
  {
    // `Sibling` is declared in another file of the package; this file cannot show the target.
    label: 'a typealias of a class of another file of the package, beside the import on demand',
    imports: () => `import ${WEB}.*`,
    before: (kind) => `typealias ${kind.name} = Sibling.${kind.name}`,
    spell: (kind) => kind.name,
    binds: () => 'other',
    unprovable: true,
  },
  // kotlinc falls back to the package when a class named like the first segment has no such
  // member, so the written-out name still binds to the framework.
  {
    label: 'a written-out name beside a class of the file named like its first segment',
    imports: none,
    before: () => 'class org',
    spell: (kind) => `${WEB}.${kind.name}`,
    binds: () => 'spring',
  },
  {
    label: 'a written-out name beside a nested class named like its first segment',
    imports: none,
    before: none,
    spell: (kind) => `${WEB}.${kind.name}`,
    wrap: { open: 'class Outer {\nMEMBER', probe: 'Outer$' },
    member: () => 'class org',
    binds: () => 'spring',
  },
  {
    label: 'a complete lexical classifier chain with the same spelling as the Spring package',
    imports: none,
    before: none,
    spell: (kind) => `${WEB}.${kind.name}`,
    wrap: { open: 'class Outer {\nMEMBER', probe: 'Outer$' },
    member: (kind) =>
      `class org { class springframework { class web { class bind { class annotation { ${local(kind)} } } } } }`,
    binds: () => 'other',
  },
  // A typealias that another file declares is invisible to a reader of this file: an import of it
  // gives a name whose class the file cannot name, so it is read as another class's (no route),
  // and a typealias of the package that is not imported leaves the name to the import on demand.
  {
    label: 'an import alias of a typealias of another file, of the framework annotation',
    imports: (kind) => `import row.SharedSpring${kind.name} as ${kind.name}`,
    otherFile: (kind) => `typealias SharedSpring${kind.name} = ${WEB}.${kind.name}`,
    before: none,
    spell: (kind) => kind.name,
    binds: () => 'spring',
    unreadable: true,
  },
  {
    label: 'a typealias of another file imported by its name, of the framework annotation',
    imports: (kind) => `import row.${kind.name}`,
    otherFile: (kind) => `typealias ${kind.name} = ${WEB}.${kind.name}`,
    before: none,
    spell: (kind) => kind.name,
    binds: () => 'spring',
    unreadable: true,
  },
  {
    label: 'an import alias of a typealias of another file, of a class of another package',
    imports: (kind) => `import row.SharedForeign${kind.name} as ${kind.name}`,
    otherFile: (kind) => `typealias SharedForeign${kind.name} = foreign.Other${kind.name}`,
    before: none,
    spell: (kind) => kind.name,
    binds: () => 'other',
  },
  {
    label:
      'a typealias of the package in another file, of the framework annotation, beside the import on demand',
    imports: () => `import ${WEB}.*`,
    otherFile: (kind) => `typealias ${kind.name} = ${WEB}.${kind.name}`,
    before: none,
    spell: (kind) => kind.name,
    binds: () => 'spring',
  },
  {
    label:
      'a typealias of the package in another file, of another class, beside the import on demand',
    imports: () => `import ${WEB}.*`,
    otherFile: (kind) => `typealias ${kind.name} = foreign.Other${kind.name}`,
    before: none,
    spell: (kind) => kind.name,
    binds: () => 'other',
    unprovable: true,
  },
];

interface Row {
  label: string;
  kind: Kind;
  source: string;
  /** The binary name of the class the probe reads, without its package. */
  probe: string;
  binds: 'spring' | 'other';
  /** What the readers read: kotlinc's binding, or the framework's where the file cannot show it. */
  reads: 'spring' | 'other';
  /** The source of another file of the package, if the row has one. */
  otherFile?: string;
}

const readOf = (spelling: Spelling, kind: Kind): Row['reads'] => {
  if (spelling.unreadable) return 'other';
  return spelling.unprovable ? 'spring' : spelling.binds(kind);
};

function buildRow(kind: Kind, spelling: Spelling): Row {
  const annotation = `@${spelling.spell(kind)}`;
  const declared = kind.declare(annotation, spelling.own?.(kind) ?? '');
  const wrapped = spelling.wrap
    ? `${spelling.wrap.open.replace('MEMBER', spelling.member?.(kind) ?? local(kind))}\n${declared}${spelling.wrap.close ?? ' }'}`
    : declared;
  const source = ['package row', kind.uses, spelling.imports(kind), spelling.before(kind), wrapped]
    .filter(Boolean)
    .join('\n');
  return {
    label: `${kind.title}: ${spelling.label}`,
    kind,
    source,
    probe: `${spelling.wrap?.probe ?? ''}C`,
    binds: spelling.binds(kind),
    reads: readOf(spelling, kind),
    otherFile: spelling.otherFile?.(kind),
  };
}

const ROWS: Row[] = KINDS.flatMap((kind) =>
  SPELLINGS.filter((spelling) => !spelling.onlyFor || spelling.onlyFor === kind.name).map(
    (spelling) => buildRow(kind, spelling),
  ),
);
// rows:end

function detections(source: string, role: 'consumer' | 'provider'): string[] {
  const tree = parser.parse(source);
  return (KOTLIN_HTTP_PLUGIN?.scan(tree, undefined, 'C.kt') ?? [])
    .filter((detection) => detection.role === role)
    .map((detection) => `${detection.method} ${detection.path}`)
    .sort(compareCodeUnits);
}

describeKotlin('HTTP interface base paths', () => {
  it.each([
    ['@HttpExchange(url = "/v1")', ['/v1/items']],
    ['@HttpExchange', ['/items']],
    ['@HttpExchange(accept = ["application/json"])', ['/items']],
    ['@HttpExchange(url = "\\${base}")', []],
    ['@HttpExchange(value = "#{config.base}")', []],
    ['@HttpExchange(BASE)', []],
  ] as const)('reads the prefix from %s', (annotation, paths) => {
    const source = `import org.springframework.web.service.annotation.*
const val BASE = "/runtime"
${annotation} interface Routes {
  @GetExchange("/items") fun items(): String
}`;
    expect(detections(source, 'consumer')).toEqual(paths.map((path) => `GET ${path}`));
  });
});

const expectedOf = (row: Row): string[] =>
  row.reads === 'spring' ? row.kind.expectSpring : row.kind.expectOther;

function ingestionRoutes(source: string): string[] {
  return (kotlinProvider.extractDecoratorRoutes?.(parser.parse(source), 'C.kt', 0) ?? [])
    .map((route) => `${route.httpMethod} ${route.prefix ?? ''}${route.routePath}`)
    .sort(compareCodeUnits);
}

describeKotlin(
  'Kotlin Spring annotations are read only where the name binds to the framework',
  () => {
    it.each(ROWS.map((row) => [row.label, row] as const))('%s', (_label, row) => {
      const expected = expectedOf(row);
      expect(detections(row.source, row.kind.role)).toEqual(expected);
      // The annotation says nothing about what the other role reads.
      const otherRole = row.kind.role === 'consumer' ? 'provider' : 'consumer';
      expect(detections(row.source, otherRole)).toEqual([]);
    });

    it.each([
      ...ROWS.filter((row) => row.otherFile).map((row) => ({
        label: row.label,
        role: row.kind.role,
        source: row.source,
        otherFile: row.otherFile,
        expected: row.binds === 'spring' ? row.kind.expectSpring : row.kind.expectOther,
      })),
      {
        label: 'Kotlin mapping aliases use their declared verb across files',
        role: 'provider',
        source: `package row
import ${WEB}.RestController
import row.Remote as GetMapping
typealias PatchMapping = ${WEB}.DeleteMapping
@RestController class C {
  @GetMapping("/cross") fun cross() = "ok"
  @PatchMapping("/local") fun local() = "ok"
}`,
        otherFile: `typealias Inner = ${WEB}.PostMapping
typealias Remote = Inner`,
        expected: ['DELETE /local', 'POST /cross'],
      },
    ])('binds the companion file for $label (%#)', async (row) => {
      const primary = 'src/main/kotlin/row/C.kt';
      const sources = new Map([
        [primary, row.source],
        ['src/main/kotlin/row/Aliases.kt', 'package row\n' + row.otherFile],
      ]);
      const files = [...sources.keys()];
      const plugin = KOTLIN_HTTP_PLUGIN!;
      const group = await plugin.prepareRepo!({
        repoPath: '.',
        files,
        parser,
        readFile: (file) => sources.get(file)!,
        parseSource: (reader, source) => reader.parse(source),
      });
      const inputs = files.map((filePath) => ({
        filePath,
        tree: parser.parse(sources.get(filePath)!),
      }));
      const detections = inputs.flatMap(({ filePath, tree }) => plugin.scan(tree, group, filePath));
      expect(
        detections
          .filter((hit) => hit.role === row.role)
          .map((hit) => `${hit.method} ${hit.path}`)
          .sort(compareCodeUnits),
      ).toEqual(row.expected);
      if (row.role !== 'provider') return;
      const firstPass = new Map(
        inputs.map(({ filePath, tree }) => [
          filePath,
          kotlinProvider.extractDecoratorRoutes!(tree, filePath, 0),
        ]),
      );
      const resolved = kotlinProvider.resolveRouteFacts!(
        inputs.map(({ filePath, tree }) => ({
          filePath,
          facts: kotlinAnnotationFacts(tree.rootNode, 0),
        })),
        {
          readRouteSource: (file) => sources.get(file),
          replaceFileRoutes: (file) => {
            firstPass.delete(file);
          },
          resolveImportTargets: () => [],
        },
      );
      const routes = [...firstPass.values()].flat().concat(resolved);
      expect(
        routes
          .map((route) => `${route.httpMethod} ${route.prefix ?? ''}${route.routePath}`)
          .sort(compareCodeUnits),
      ).toEqual(row.expected);
    });

    it('honors an ordinary nested classifier that shadows a Spring import', () => {
      const source = `package row
import ${WEB}.GetMapping
import ${WEB}.RestController
@RestController class Handler {
  class GetMapping(val value: String)
  @GetMapping("/invalid") fun invalid() = "bad"
  @${WEB}.GetMapping("/qualified") fun qualified() = "ok"
}`;
      expect(ingestionRoutes(source)).toEqual(['GET /qualified']);
      expect(detections(source, 'provider')).toEqual(['GET /qualified']);
    });

    // The ingestion extractor and the group scan read one file, so they read one answer: the
    // controller marker and every mapping annotation go through the same binder.
    it.each(
      ROWS.filter((row) => row.kind.role === 'provider').map((row) => [row.label, row] as const),
    )('%s: the ingestion reads the name as the group scan does', (_label, row) => {
      const expected = expectedOf(row);
      expect(ingestionRoutes(row.source)).toEqual(expected);
      expect(ingestionRoutes(row.source)).toEqual(detections(row.source, 'provider'));
    });

    // [row, the imports, the declarations before the controller, the routes the ingestion reads]
    it.each([
      ['the Spring controller marker', `import ${WEB}.RestController`, '', ['GET /x']],
      ['a controller marker of another package', 'import foreign.RestController', '', []],
      [
        'a controller marker class of the file, beside the import on demand',
        `import ${WEB}.*`,
        `annotation class RestController`,
        [],
      ],
      [
        'a controller marker that is a typealias of a class of the file',
        `import ${WEB}.*`,
        'annotation class LocalMarker\ntypealias RestController = LocalMarker',
        [],
      ],
      [
        'a controller marker that is a typealias of the framework annotation',
        `import ${WEB}.*`,
        `typealias RestController = ${WEB}.RestController`,
        ['GET /x'],
      ],
      [
        'a backticked controller marker of another package',
        'import foreign.RestController',
        '',
        [],
      ],
    ])('reads %s', (label, imports, before, expected) => {
      const marker = label.startsWith('a backticked') ? '`RestController`' : 'RestController';
      const source = `package row
${imports}
import ${WEB}.GetMapping
${before}
@${marker} class C { @GetMapping("/x") fun f(): String = "" }`;
      expect(ingestionRoutes(source)).toEqual(expected);
    });

    it('keeps the rows honest: the reading differs from kotlinc only where the file cannot show it', () => {
      const unread = ROWS.filter((row) => row.binds !== row.reads);
      expect(unread.map((row) => row.label)).toEqual([
        'RequestMapping on a Feign client: a name qualified by another package',
        'RequestMapping on a Feign client: a name qualified by a class of another file of the package of the file',
        'RequestMapping on a Feign client: a typealias of a class of another file of the package, beside the import on demand',
        'RequestMapping on a Feign client: an import alias of a typealias of another file, of the framework annotation',
        'RequestMapping on a Feign client: a typealias of another file imported by its name, of the framework annotation',
        'RequestMapping on a Feign client: a typealias of the package in another file, of another class, beside the import on demand',
        'GetMapping on a controller method: a name qualified by another package',
        'GetMapping on a controller method: a name qualified by a class of another file of the package of the file',
        'GetMapping on a controller method: a typealias of a class of another file of the package, beside the import on demand',
        'GetMapping on a controller method: an import alias of a typealias of another file, of the framework annotation',
        'GetMapping on a controller method: a typealias of another file imported by its name, of the framework annotation',
        'GetMapping on a controller method: a typealias of the package in another file, of another class, beside the import on demand',
      ]);
    });

    // The controller, the interface and the method are named in backticks; they are the same names.
    it.each([
      ['the Spring controller', `import ${WEB}.RestController`, ['GET /items']],
      ['a controller annotation of another package', 'import foreign.RestController', []],
    ])('joins a backticked interface route into a class with %s', (_label, imported, expected) => {
      const source = `package row
${imported}
import ${WEB}.GetMapping
interface \`Api\` { @GetMapping("/items") fun \`list\`(): Any }
@\`RestController\` class Impl : \`Api\` { override fun list(): Any = TODO() }`;
      const scan = KOTLIN_HTTP_PLUGIN;
      if (!scan) throw new Error('the Kotlin grammar is not available');
      const routes = runProjectScan(scan, [{ filePath: 'C.kt', tree: parser.parse(source) }])
        .flatMap((file) => file.detections)
        .filter((detection) => detection.role === 'provider')
        .map((detection) => `${detection.method} ${detection.path}`);
      expect(routes).toEqual(expected);
    });
  },
);
