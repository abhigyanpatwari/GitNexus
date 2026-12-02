/**
 * Soundness of the persisted `import X` narrowing, over every Swift fixture
 * this suite can reach: the `swift-*` resolution fixtures, the T1 layouts and
 * matrix, and the size fixture. Each fixture is analyzed twice, with the
 * narrowing and without it (every file of an imported module keeps its edge),
 * and two properties must hold for every (importer, module file) pair the
 * narrowing drops:
 *
 * - no CALLS, ACCESSES, EXTENDS or IMPLEMENTS edge leads from the importer
 *   into the file, except where a documented drop says so;
 * - an oracle, written independently of `name-facts.ts`, finds no declaration
 *   of the file, at any depth, whose name the importer writes in the way that
 *   reaches it: a top-level or extension-member name (or an extension
 *   subscript label) among the importer's identifiers, a static or enum case
 *   among its implicit members, a custom operator among its operator tokens.
 *   Instance members of type bodies are not counted: they are reached through
 *   their type, and a value of inferred type is a documented drop. A name the
 *   importer writes that a `typealias` of a candidate file declares stands
 *   for the names on the alias's right, through chains of aliases, and an
 *   alias in a type body only once the importer also writes the type. An
 *   overload of a standard operator counts when the importer uses its token
 *   and has an operand of one of its types: a name it reaches, a literal's
 *   default type, or the declared type of a top-level function or variable
 *   it names. An overload that takes any operand (parameters typed only by
 *   its generic parameters, `Self`, `some`/`any` or a protocol of its file;
 *   at the top level or in an extension of a type its file does not declare
 *   as a struct, class, enum or actor) counts when the
 *   importer uses its token, and every overload of a token counts when the
 *   importer applies the token only to members' results.
 *
 * The first property sees only uses that leave a resolved edge; the second
 * also sees many that leave none (enum cases, implicit statics, operators,
 * aliases). The oracle does not model extended types reached by spelling the
 * type (`extTypes`); T1 pins those.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getRelationships, runPipelineFromRepo, writeFixtureRepo } from './helpers.js';
import {
  ALIASES_FIXTURE,
  OPERATORS_FIXTURE,
  DROPS_FIXTURE,
  FANOUT_LAYOUTS,
  fanoutFixture,
  localsFixture,
  matrixFixture,
  NAMES_FIXTURE,
  NEGATIVES_FIXTURE,
  SAME_NAMED_TYPES,
  sizeFixture,
  UNKNOWN_FIXTURE,
} from './swift-fanout-fixtures.js';
import { swiftScopeResolver } from '../../../src/core/ingestion/languages/swift/scope-resolver.js';
import { getSwiftParser } from '../../../src/core/ingestion/languages/swift/query.js';
import { preprocessSwiftConditionalDirectives } from '../../../src/core/ingestion/languages/swift/conditional-directive-preprocess.js';
import type { SyntaxNode } from '../../../src/core/ingestion/utils/ast-helpers.js';
import { isLanguageAvailable } from '../../../src/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../src/config/supported-languages.js';
import { compareCodeUnits } from '../../../src/lib/utils.js';

const swiftAvailable = isLanguageAvailable(SupportedLanguages.Swift);
const IMPORT_REASON = 'swift-scope: import';
const FIXTURE_ROOT = path.resolve(__dirname, '../../fixtures/lang-resolution');

function readTree(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else
        files[path.relative(dir, full).split(path.sep).join('/')] = fs.readFileSync(full, 'utf8');
    }
  };
  walk(dir);
  return files;
}

const FIXTURES: readonly { readonly name: string; readonly files: () => Record<string, string> }[] =
  [
    ...fs
      .readdirSync(FIXTURE_ROOT)
      .filter((name) => name.startsWith('swift-'))
      .sort(compareCodeUnits)
      .map((name) => ({ name, files: () => readTree(path.join(FIXTURE_ROOT, name)) })),
    ...FANOUT_LAYOUTS.map((layout) => ({
      name: `fanout: ${layout.name}`,
      files: () => fanoutFixture(layout),
    })),
    { name: 'fanout: names', files: () => NAMES_FIXTURE },
    { name: 'fanout: unknown declarations', files: () => UNKNOWN_FIXTURE },
    { name: 'fanout: negatives', files: () => NEGATIVES_FIXTURE },
    { name: 'fanout: documented drops', files: () => DROPS_FIXTURE },
    { name: 'fanout: aliases', files: () => ALIASES_FIXTURE },
    { name: 'fanout: operators', files: () => OPERATORS_FIXTURE },
    { name: 'fanout: matrix', files: () => matrixFixture('Kit') },
    {
      name: 'fanout: matrix beside same-named types',
      files: () => matrixFixture('Kit', SAME_NAMED_TYPES),
    },
    { name: 'fanout: shared local names', files: () => localsFixture() },
    { name: 'fanout: size', files: () => sizeFixture() },
  ];

/** Pairs the narrowing drops on purpose (`on-demand-imports.ts`), as
 *  `fixture|importer|target`. */
const DOCUMENTED_DROPS: ReadonlyMap<string, string> = new Map([
  [
    'fanout: documented drops|App/Inferred.swift|Drop/Runner.swift',
    'type-body member reached through a value of inferred type',
  ],
  ...['InheritedLocal', 'InheritedParam', 'InheritedInside'].map(
    (importer) =>
      [
        `fanout: documented drops|App/${importer}.swift|Drop/Base.swift`,
        'superclass member reached through a subclass; CALLS remains',
      ] as const,
  ),
]);

interface Analysis {
  readonly kept: ReadonlySet<string>;
  readonly all: ReadonlySet<string>;
  readonly edges: readonly { type: string; pair: string; row: string }[];
}

const pairKey = (from: string, to: string) => `${from}|${to}`;

async function analyze(files: Record<string, string>): Promise<Analysis> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-swift-soundness-'));
  const hooks = swiftScopeResolver as { onDemandImportTargets?: unknown };
  const narrowing = hooks.onDemandImportTargets;
  try {
    writeFixtureRepo(root, files);
    const narrowed = await runPipelineFromRepo(root, () => {});
    hooks.onDemandImportTargets = undefined;
    const full = await runPipelineFromRepo(root, () => {});
    const imports = (result: typeof narrowed) =>
      new Set(
        getRelationships(result, 'IMPORTS')
          .filter((e) => e.rel.reason === IMPORT_REASON)
          .map((e) => pairKey(e.sourceFilePath, e.targetFilePath)),
      );
    return {
      kept: imports(narrowed),
      all: imports(full),
      edges: ['CALLS', 'ACCESSES', 'EXTENDS', 'IMPLEMENTS'].flatMap((type) =>
        getRelationships(narrowed, type)
          .filter((e) => e.sourceFilePath !== e.targetFilePath)
          .map((e) => ({
            type,
            pair: pairKey(e.sourceFilePath, e.targetFilePath),
            row: `${type} ${e.source}@${e.sourceFilePath}->${e.target}@${e.targetFilePath}`,
          })),
      ),
    };
  } finally {
    hooks.onDemandImportTargets = narrowing;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// ── The oracle: an independent reading of what a file declares and uses ──

const STANDARD_OPERATORS = new Set(
  '== != < > <= >= + - * / % += -= *= /= %= && || ! ... ..< ?? ~= === !== & | ^ ~ << >> = ?'.split(
    ' ',
  ),
);
const strip = (name: string) =>
  name.length > 2 && name.startsWith('`') && name.endsWith('`') ? name.slice(1, -1) : name;
const isOperator = (node: SyntaxNode) =>
  node.type === 'custom_operator' ||
  (!node.isNamed && /^[-+*/%=<>!&|^~?.]{2,}$|^[-+*/%<>!&|^~]$/.test(node.type));
const operatorText = (node: SyntaxNode) =>
  node.type === 'custom_operator' ? node.text : node.type;

function parse(source: string): SyntaxNode {
  return getSwiftParser().parse(preprocessSwiftConditionalDirectives(source), undefined, {
    bufferSize: 8 * 1024 * 1024,
  }).rootNode as unknown as SyntaxNode;
}

function hidden(node: SyntaxNode): boolean {
  return node.namedChildren.some(
    (child) =>
      child?.type === 'modifiers' &&
      child.namedChildren.some(
        (modifier) =>
          modifier?.type === 'visibility_modifier' && /^(private|fileprivate)$/.test(modifier.text),
      ),
  );
}

function isStatic(node: SyntaxNode): boolean {
  return node.children.some(
    (child) =>
      child?.type === 'static' ||
      (child?.type === 'modifiers' && /\b(static|class)\b/.test(child.text)),
  );
}

/** Type names written under `node`, with `[T]`, `[K: V]` and `T?` as the
 *  standard types they spell. */
function typesIn(node: SyntaxNode): Set<string> {
  const names = new Set<string>();
  const sugar: Record<string, string> = {
    array_type: 'Array',
    dictionary_type: 'Dictionary',
    optional_type: 'Optional',
  };
  const pending = [node];
  while (pending.length > 0) {
    const next = pending.pop()!;
    if (next.type === 'type_identifier') names.add(strip(next.text));
    if (sugar[next.type] !== undefined) names.add(sugar[next.type]!);
    for (const child of next.namedChildren) if (child !== null) pending.push(child);
  }
  return names;
}

/** Standard wrappers and key-path types: an operand `M?`, `[M]`, `Set<M>` or
 *  `KeyPath<M, V>` reaches through its arguments, never through itself. */
const WRAPPERS = new Set([
  'Optional',
  'ImplicitlyUnwrappedOptional',
  'Array',
  'ContiguousArray',
  'ArraySlice',
  'Set',
  'Dictionary',
  'KeyPath',
  'WritableKeyPath',
  'ReferenceWritableKeyPath',
  'PartialKeyPath',
  'AnyKeyPath',
]);

/** The operand types of an operator function: the type names in its
 *  parameters, without wrappers, `Self` and its own generic parameters. */
function operandTypesOf(fn: SyntaxNode): Set<string> {
  const generic = new Set(['Self']);
  for (const clause of fn.namedChildren)
    if (clause?.type === 'type_parameters')
      for (const parameter of clause.namedChildren) {
        const name = parameter?.namedChildren.find((child) => child?.type === 'type_identifier');
        if (name) generic.add(strip(name.text));
      }
  const types = new Set<string>();
  const pending = fn.namedChildren.filter(
    (child): child is SyntaxNode => child?.type === 'parameter',
  );
  while (pending.length > 0) {
    const next = pending.pop()!;
    if (next.type === 'type_identifier') {
      const name = strip(next.text);
      if (!WRAPPERS.has(name) && !generic.has(name)) types.add(name);
    }
    // A key path whose arguments are all generic is a key-path operand.
    if (next.type === 'user_type' && /KeyPath$/.test(next.namedChildren[0]?.text ?? '')) {
      const args = [...next.text.matchAll(/[A-Za-z_]\w*/g)].map(([w]) => w).slice(1);
      if (args.every((arg) => generic.has(arg) || WRAPPERS.has(arg))) types.add('KeyPath');
    }
    for (const child of next.namedChildren) if (child !== null) pending.push(child);
  }
  return types;
}

/** Whether an operator function takes any operand: every type its
 *  parameters write is one of its generic parameters, `Self`, a protocol the
 *  file declares, or under `some`/`any`, with no wrapper sugar. */
function takesAnyOperand(fn: SyntaxNode, protocols: ReadonlySet<string>): boolean {
  const open = new Set(['Self', ...protocols]);
  for (const clause of fn.namedChildren)
    if (clause?.type === 'type_parameters')
      for (const parameter of clause.namedChildren) {
        const name = parameter?.namedChildren.find((child) => child?.type === 'type_identifier');
        if (name) open.add(strip(name.text));
      }
  const pending = fn.namedChildren.filter(
    (child): child is SyntaxNode => child?.type === 'parameter',
  );
  while (pending.length > 0) {
    const next = pending.pop()!;
    if (next.type === 'opaque_type' || next.type === 'existential_type') continue;
    if (['array_type', 'dictionary_type', 'optional_type'].includes(next.type)) return false;
    if (next.type === 'type_identifier' && !open.has(strip(next.text))) return false;
    for (const child of next.namedChildren) if (child !== null) pending.push(child);
  }
  return true;
}

/** Names a file declares: `named` (reached by writing the name anywhere),
 *  `implicit` (statics and enum cases, reached as `.name`), `ops`, and
 *  `anyOps` (standard operators overloaded for any operand). */
function declaredNames(source: string) {
  const named = new Set<string>();
  const implicit = new Set<string>();
  const ops = new Set<string>();
  const anyOps = new Set<string>();
  const topLevel = parse(source).namedChildren.filter(
    (child): child is SyntaxNode => child !== null,
  );
  const nameOf = (decl: SyntaxNode) => strip(decl.childForFieldName('name')?.text ?? '');
  const protocols = new Set(
    topLevel.filter((decl) => decl.type === 'protocol_declaration').map(nameOf),
  );
  // Types the file declares, not extends: an extension of any other type
  // may extend a protocol of another file.
  const concrete = new Set(
    topLevel
      .filter(
        (decl) =>
          decl.type === 'class_declaration' &&
          decl.childForFieldName('declaration_kind')?.type !== 'extension',
      )
      .map(nameOf),
  );
  type Context = 'top' | 'type' | 'extension';
  // Standard-operator overloads: token -> operand types (parameter types
  // and the enclosing type).
  const stdOps = new Map<string, Set<string>>();
  const stack: {
    node: SyntaxNode;
    context: Context;
    owner?: string;
    owners?: string[];
    extended?: string;
  }[] = parse(source)
    .namedChildren.filter((child): child is SyntaxNode => child !== null)
    .map((node) => ({ node, context: 'top' as Context }));
  const bindings = (node: SyntaxNode) => {
    const out: string[] = [];
    const pending = node.childrenForFieldName('name');
    while (pending.length > 0) {
      const next = pending.pop()!;
      if (next.type === 'simple_identifier') out.push(strip(next.text));
      else if (next.type === 'pattern') pending.push(...(next.namedChildren as SyntaxNode[]));
    }
    return out;
  };
  while (stack.length > 0) {
    const { node, context, owner, owners, extended } = stack.pop()!;
    if (node.type === 'operator_declaration') {
      for (const token of node.children)
        if (token !== null && isOperator(token)) ops.add(operatorText(token));
      continue;
    }
    if (hidden(node)) continue;
    const memberName = (name: string) => {
      if (context === 'type') {
        if (isStatic(node)) implicit.add(name);
      } else named.add(name);
    };
    switch (node.type) {
      case 'class_declaration':
      case 'protocol_declaration': {
        const isExtension = node.childForFieldName('declaration_kind')?.type === 'extension';
        const name = node.childForFieldName('name');
        if (!isExtension && name?.type === 'type_identifier' && context !== 'type')
          named.add(strip(name.text));
        const body = node.childForFieldName('body');
        // `extension Optional where Wrapped == M`: `Self` is an `M?`, so `M`
        // is the operand; otherwise the extended type.
        const constrained = node.namedChildren
          .filter((child) => child?.type === 'type_constraints')
          .flatMap((clause) => clause!.descendantsOfType('equality_constraint'))
          .flatMap((equality) => equality!.namedChildren.slice(1))
          .flatMap((side) => [...typesIn(side!)].filter((t) => !WRAPPERS.has(t)));
        const owners =
          constrained.length > 0
            ? constrained
            : name?.type === 'type_identifier' || name?.type === 'user_type'
              ? [strip(name.text.split('.').pop() ?? '')]
              : [];
        for (const member of body?.namedChildren ?? [])
          if (member !== null)
            stack.push({
              node: member,
              context: isExtension ? 'extension' : 'type',
              ...(owners.length > 0 ? { owner: owners[0], owners } : {}),
              ...(isExtension && name !== null
                ? { extended: strip(name.text.split('<')[0]!.split('.').pop()!.trim()) }
                : {}),
            });
        break;
      }
      case 'typealias_declaration': {
        const name = node.childForFieldName('name');
        if (name !== null && context !== 'type') named.add(strip(name.text));
        break;
      }
      case 'macro_declaration':
      case 'precedence_group_declaration': {
        const name = node.namedChildren.find((child) => child?.type === 'simple_identifier');
        if (name) named.add(strip(name.text));
        break;
      }
      case 'function_declaration': {
        const name = node.childForFieldName('name');
        if (name === null) break;
        if (isOperator(name)) {
          const token = operatorText(name);
          if (!STANDARD_OPERATORS.has(token)) ops.add(token);
          else {
            const types = stdOps.get(token) ?? new Set<string>();
            // The declaring type is the `Self` operand, a wrapper's too.
            for (const o of owners ?? (owner === undefined ? [] : [owner])) types.add(o);
            for (const t of operandTypesOf(node)) types.add(t);
            stdOps.set(token, types);
            const ownerIsOpen =
              owner === undefined ||
              (extended !== undefined && !concrete.has(extended) && !WRAPPERS.has(extended));
            if (ownerIsOpen && takesAnyOperand(node, protocols)) anyOps.add(token);
          }
        } else memberName(strip(name.text));
        break;
      }
      case 'property_declaration':
        for (const name of bindings(node)) memberName(name);
        break;
      case 'enum_entry':
        for (const name of node.childrenForFieldName('name')) implicit.add(strip(name.text));
        break;
      case 'subscript_declaration':
        if (context === 'extension')
          for (const parameter of node.namedChildren) {
            const label =
              parameter?.type === 'parameter' ? parameter.childForFieldName('external_name') : null;
            if (label !== null && label !== undefined && label.text !== '_')
              named.add(strip(label.text));
          }
        break;
    }
  }
  return { named, implicit, ops, stdOps, anyOps };
}

/** A standard operator's operand the importer has only as a member's
 *  result: a member access or call (`f.make()`), an implicit member, or a
 *  local bound to one without a written type. */
function isMemberResult(node: SyntaxNode | null, locals: ReadonlySet<string>): boolean {
  if (node === null) return false;
  if (node.type === 'navigation_expression') return true;
  if (node.type === 'call_expression')
    return node.namedChildren[0]?.type === 'navigation_expression';
  if (node.type === 'prefix_expression') return node.child(0)?.type === '.';
  return node.type === 'simple_identifier' && locals.has(strip(node.text));
}

/** The tokens of the standard operators a file applies only to members'
 *  results. The grammar parses `a + b.c()` as `(a + b).c()`: the right
 *  operand of an application heading a member access is one too. */
function memberResultOps(root: SyntaxNode): Set<string> {
  const locals = new Set<string>();
  const all: SyntaxNode[] = [];
  const pending = [root];
  while (pending.length > 0) {
    const node = pending.pop()!;
    all.push(node);
    for (const child of node.children) if (child !== null) pending.push(child);
  }
  for (const node of all)
    if (
      node.type === 'property_declaration' &&
      !node.namedChildren.some((child) => child?.type === 'type_annotation') &&
      isMemberResult(node.childForFieldName('value'), new Set())
    )
      for (const pattern of node.childrenForFieldName('name')) locals.add(strip(pattern.text));
  const tokens = new Set<string>();
  for (const node of all) {
    const token = node.children.find((child) => child !== null && isOperator(child));
    const text = token ? operatorText(token) : undefined;
    if (text === undefined || text === '=' || !STANDARD_OPERATORS.has(text)) continue;
    const operands = node.namedChildren.filter((child): child is SyntaxNode => child !== null);
    let head: SyntaxNode = node;
    let headsMember = false;
    while (
      head.parent !== null &&
      ['call_expression', 'navigation_expression'].includes(head.parent.type) &&
      head.parent.namedChildren[0]?.id === head.id
    ) {
      head = head.parent;
      if (head.type === 'navigation_expression') headsMember = true;
    }
    const member = (operand: SyntaxNode, i: number) =>
      (headsMember && i === operands.length - 1) || isMemberResult(operand, locals);
    if (operands.length > 0 && operands.every(member)) tokens.add(text);
  }
  return tokens;
}

/** Names a file writes, outside its imports. */
function writtenNames(source: string) {
  const ids = new Set<string>();
  const implicit = new Set<string>();
  const ops = new Set<string>();
  // The standard type each kind of literal has by default.
  const literals = new Set<string>();
  const literalType: Record<string, string> = {
    line_string_literal: 'String',
    integer_literal: 'Int',
    real_literal: 'Double',
    boolean_literal: 'Bool',
    nil: 'Optional',
    key_path_expression: 'KeyPath',
  };
  const stack: SyntaxNode[] = [parse(source)];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === 'import_declaration') continue;
    if (literalType[node.type] !== undefined) literals.add(literalType[node.type]!);
    if (node.type === 'simple_identifier' || node.type === 'type_identifier')
      ids.add(strip(node.text));
    else if (isOperator(node)) ops.add(operatorText(node));
    else if (
      node.type === '.' &&
      !['navigation_suffix', 'user_type', 'identifier'].includes(node.parent?.type ?? '') &&
      node.nextSibling !== null
    ) {
      // The member is the first word of the next node: an identifier, or a
      // keyword written as one (`.true`, `.nil`, `.repeat(1)`).
      let leaf: SyntaxNode = node.nextSibling;
      while (leaf.childCount > 0 && leaf.firstChild !== null) leaf = leaf.firstChild;
      const word = strip(leaf.isNamed ? leaf.text : leaf.type);
      if (/^[A-Za-z_]\w*$/.test(word)) implicit.add(word);
    }
    for (const child of node.children) if (child !== null) stack.push(child);
  }
  return { ids, implicit, ops, literals, memberResultOps: memberResultOps(parse(source)) };
}

/** The declared types of a file's top-level functions (after `->`) and
 *  variables (annotation, or the callee of a constructor call), by name. */
function resultTypesIn(source: string): Map<string, Set<string>> {
  const results = new Map<string, Set<string>>();
  for (const node of parse(source).namedChildren) {
    if (node === null || hidden(node)) continue;
    const types = new Set<string>();
    let names: string[] = [];
    if (node.type === 'function_declaration') {
      const name = node.childForFieldName('name');
      if (name?.type !== 'simple_identifier') continue;
      names = [strip(name.text)];
      let afterArrow = false;
      for (const child of node.children) {
        if (child?.type === '->') afterArrow = true;
        else if (afterArrow && child !== null && child.isNamed && child.type !== 'function_body')
          for (const t of typesIn(child)) types.add(t);
      }
    } else if (node.type === 'property_declaration') {
      names = node.childrenForFieldName('name').map((pattern) => strip(pattern.text));
      for (const child of node.namedChildren)
        if (child?.type === 'type_annotation') for (const t of typesIn(child)) types.add(t);
      const value = node.childForFieldName('value');
      const callee = value?.type === 'call_expression' ? value.namedChildren[0] : null;
      if (callee?.type === 'simple_identifier') types.add(strip(callee.text));
    }
    for (const name of names) results.set(name, types);
  }
  return results;
}

interface Alias {
  readonly name: string;
  /** For an alias in a type body: the type name the importer must write. */
  readonly owner?: string;
  readonly right: ReadonlySet<string>;
}

/** Every non-private `typealias` of a file. One in a type body needs the
 *  outermost type the importer can name: the top-level type, or a type
 *  declared directly in an extension. */
function aliasesIn(source: string): Alias[] {
  const aliases: Alias[] = [];
  const stack: { node: SyntaxNode; owner?: string }[] = parse(source)
    .namedChildren.filter((child): child is SyntaxNode => child !== null)
    .map((node) => ({ node }));
  while (stack.length > 0) {
    const { node, owner } = stack.pop()!;
    if (hidden(node)) continue;
    if (node.type === 'typealias_declaration') {
      const [name, ...right] = node.childrenForFieldName('name');
      if (name === undefined) continue;
      const names = new Set<string>();
      const pending = [...right];
      while (pending.length > 0) {
        const next = pending.pop()!;
        if (next.type === 'type_identifier') names.add(strip(next.text));
        for (const child of next.namedChildren) if (child !== null) pending.push(child);
      }
      aliases.push({
        name: strip(name.text),
        ...(owner === undefined ? {} : { owner }),
        right: names,
      });
      continue;
    }
    if (node.type !== 'class_declaration' && node.type !== 'protocol_declaration') continue;
    const isExtension = node.childForFieldName('declaration_kind')?.type === 'extension';
    const name = node.childForFieldName('name');
    const ownName =
      name === null ? undefined : strip(name.text.split('<')[0]!.split('.').pop()!.trim());
    // Everything in a type, protocol or extension body needs its outermost
    // nameable type (the extended type, for an extension).
    const bodyOwner = owner ?? ownName;
    for (const member of node.childForFieldName('body')?.namedChildren ?? [])
      if (member !== null)
        stack.push({ node: member, ...(bodyOwner === undefined ? {} : { owner: bodyOwner }) });
  }
  return aliases;
}

const intersect = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  [...a].filter((x) => b.has(x));

describe.skipIf(!swiftAvailable)('Swift import X narrowing is sound on every fixture', () => {
  const analyses = new Map<string, Analysis>();
  beforeAll(async () => {
    for (const fixture of FIXTURES) analyses.set(fixture.name, await analyze(fixture.files()));
  }, 600000);
  afterAll(() => analyses.clear());

  it('reaches at least one dropped pair in most fixtures that import a module', () => {
    const importing = [...analyses.values()].filter((a) => a.all.size > 0);
    const withDrops = importing.filter((a) => a.all.size > a.kept.size).length;
    expect(withDrops).toBeGreaterThan(importing.length / 2);
  });

  it.each(FIXTURES.map((fixture) => fixture.name))(
    '%s: every resolved edge into a module file keeps its IMPORTS pair',
    (name) => {
      const analysis = analyses.get(name)!;
      const violations = analysis.edges
        .filter((edge) => analysis.all.has(edge.pair) && !analysis.kept.has(edge.pair))
        .filter((edge) => !DOCUMENTED_DROPS.has(`${name}|${edge.pair}`))
        .map((edge) => edge.row);
      expect(violations).toEqual([]);
    },
  );

  it.each(FIXTURES.map((fixture) => fixture.name))(
    '%s: no dropped file declares a name the importer writes in a way that reaches it',
    (name) => {
      const analysis = analyses.get(name)!;
      const files = FIXTURES.find((fixture) => fixture.name === name)!.files();
      const violations: string[] = [];
      const memo = <T>(read: (source: string) => T) => {
        const cache = new Map<string, T>();
        return (file: string): T => {
          let value = cache.get(file);
          if (value === undefined) cache.set(file, (value = read(files[file] ?? '')));
          return value;
        };
      };
      const declaredOf = memo(declaredNames);
      const writtenOf = memo(writtenNames);
      const aliasesOf = memo(aliasesIn);
      const resultsOf = memo(resultTypesIn);
      const candidatesOf = new Map<string, string[]>();
      for (const pair of analysis.all) {
        const [from, file] = pair.split('|') as [string, string];
        candidatesOf.set(from, [...(candidatesOf.get(from) ?? []), file]);
      }
      // Names the importer reaches through the aliases of its candidate
      // files, to a fixed point.
      const aliasTargets = new Map<string, Set<string>>();
      const throughAlias = (importer: string) => {
        let names = aliasTargets.get(importer);
        if (names !== undefined) return names;
        const reached = new Set(writtenOf(importer).ids);
        const aliases = (candidatesOf.get(importer) ?? []).flatMap((file) => aliasesOf(file));
        for (let grew = true; grew; ) {
          grew = false;
          for (const alias of aliases) {
            if (!reached.has(alias.name)) continue;
            if (alias.owner !== undefined && !reached.has(alias.owner)) continue;
            for (const n of alias.right)
              if (!reached.has(n)) {
                reached.add(n);
                grew = true;
              }
          }
        }
        names = new Set([...reached].filter((n) => !writtenOf(importer).ids.has(n)));
        aliasTargets.set(importer, names);
        return names;
      };
      // Operand types the importer has: names it reaches, its literals' types,
      // and the declared types of top-level functions and variables of its
      // candidate files that it names.
      const operandsOf = (importer: string) => {
        const reached = new Set([...writtenOf(importer).ids, ...throughAlias(importer)]);
        const operands = new Set([...reached, ...writtenOf(importer).literals]);
        for (const file of candidatesOf.get(importer) ?? [])
          for (const [fn, types] of resultsOf(file))
            if (reached.has(fn)) for (const t of types) operands.add(t);
        return operands;
      };
      for (const pair of analysis.all) {
        if (analysis.kept.has(pair) || DOCUMENTED_DROPS.has(`${name}|${pair}`)) continue;
        const [importer, target] = pair.split('|') as [string, string];
        const declared = declaredOf(target);
        const written = writtenOf(importer);
        const shared = [
          ...intersect(declared.named, written.ids),
          ...intersect(declared.implicit, written.implicit),
          ...intersect(declared.ops, written.ops),
          ...intersect(declared.named, throughAlias(importer)).map((n) => `${n} (alias)`),
          ...[...declared.stdOps]
            .filter(
              ([op, types]) =>
                written.ops.has(op) && intersect(types, operandsOf(importer)).length > 0,
            )
            .map(([op]) => `${op} (operator)`),
          ...intersect(declared.anyOps, written.ops).map((op) => `${op} (any operand)`),
          ...[...declared.stdOps.keys()]
            .filter((op) => written.memberResultOps.has(op))
            .map((op) => `${op} (member result)`),
        ];
        if (shared.length > 0)
          violations.push(`${pair}: ${shared.sort(compareCodeUnits).join(', ')}`);
      }
      expect(violations).toEqual([]);
    },
  );
});
