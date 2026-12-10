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
  /** A member class declared in the annotated class itself. */
  own?: (kind: Kind) => string;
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
}

function buildRow(kind: Kind, spelling: Spelling): Row {
  const annotation = `@${spelling.spell(kind)}`;
  const declared = kind.declare(annotation, spelling.own?.(kind) ?? '');
  const wrapped = spelling.wrap
    ? `${spelling.wrap.open.replace('MEMBER', local(kind))}\n${declared}${spelling.wrap.close ?? ' }'}`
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
    reads: spelling.unprovable ? 'spring' : spelling.binds(kind),
  };
}

const ROWS: Row[] = KINDS.flatMap((kind) => SPELLINGS.map((spelling) => buildRow(kind, spelling)));
// rows:end

function detections(source: string, role: 'consumer' | 'provider'): string[] {
  const tree = parser.parse(source);
  return (KOTLIN_HTTP_PLUGIN?.scan(tree, undefined, 'C.kt') ?? [])
    .filter((detection) => detection.role === role)
    .map((detection) => `${detection.method} ${detection.path}`)
    .sort(compareCodeUnits);
}

describeKotlin(
  'Kotlin Spring annotations are read only where the name binds to the framework',
  () => {
    it.each(ROWS.map((row) => [row.label, row] as const))('%s', (_label, row) => {
      const expected = row.reads === 'spring' ? row.kind.expectSpring : row.kind.expectOther;
      expect(detections(row.source, row.kind.role)).toEqual(expected);
      // The annotation says nothing about what the other role reads.
      const otherRole = row.kind.role === 'consumer' ? 'provider' : 'consumer';
      expect(detections(row.source, otherRole)).toEqual([]);
    });

    it('keeps the rows honest: the reading differs from kotlinc only where the file cannot show it', () => {
      const unread = ROWS.filter((row) => row.binds !== row.reads);
      expect(unread.map((row) => row.label)).toEqual([
        'RequestMapping on a Feign client: a name qualified by another package',
        'RequestMapping on a Feign client: a name qualified by a class of another file of the package of the file',
        'GetMapping on a controller method: a name qualified by another package',
        'GetMapping on a controller method: a name qualified by a class of another file of the package of the file',
      ]);
    });
  },
);
