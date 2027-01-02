import { rustIndexDeclarations, type RustIndexDeclarations } from './index-implementations.js';
import type { Capture, CaptureMatch } from 'gitnexus-shared';
import type Parser from 'tree-sitter';
import {
  findAncestorBeforeBoundary,
  findChild,
  nodeIfType,
  nodeToCapture,
  syntheticCapture,
  walkNamedTree,
  type SyntaxNode,
} from '../../utils/ast-helpers.js';
import { getRustParser, getRustScopeQuery } from './query.js';
import { recordRustCacheHit, recordRustCacheMiss } from './cache-stats.js';
import { splitRustUseDeclaration } from './import-decomposer.js';
import {
  isRustSelfParameter,
  rustSelfParameter,
  synthesizeRustReceiverBinding,
} from './receiver-binding.js';
import { getTreeSitterBufferSize } from '../../constants.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { synthesizeCallableFlowCaptures } from '../../utils/callable-flow-captures.js';
import { rustIndexOperand } from './index-operand.js';
import { rustStringValue } from './string-literal.js';
import { collectOverflowLints, type OverflowRule } from './literal-lints.js';
import {
  argumentPattern,
  parameterCounts,
  receiverTypeArguments,
  type ReceiverArgument,
} from './receiver-arguments.js';
import { synthesizeReceiverChainCapture } from '../../utils/receiver-chain-captures.js';
import { nameRustTryReceiver } from './try-receivers.js';
import {
  isExcludedRustItem,
  rustExportsMacro,
  rustAttributeMatches,
  rustVisibilityTokens,
  canonicalRustIdent,
  unbraceArgument,
} from './visibility.js';
import { rustModuleDeclarations, type RustModuleDeclaration } from './cargo-module-files.js';
import { collectRustNameClaims } from './lexical-bindings.js';
import { rustImplTraitType, rustScopeTypeParameters } from './trait-bounds.js';
import {
  rustBoundAt,
  rustLocalInitializer,
  isRustPatternCall,
  rustMacroInput,
  rustMacroPath,
  rustStatementBlock,
  type RustMacroBindings,
  type RustMacroInput,
  offsetRustCapture,
  rustReceiverRoot,
} from './macro-argument-calls.js';
import {
  isEvaluatedIn,
  macroDefinitionEvaluation,
  statementWritesItems,
  parseRustMacroArguments,
  parseRustMacroGuards,
  MAX_MACRO_NESTING,
  type MacroEvaluation,
} from './macro-evaluation.js';

const RUST_CALLABLE_CAPTURE_OPTIONS = {
  functionNodeTypes: new Set(['function_item', 'closure_expression']),
  callNodeTypes: new Set(['call_expression']),
  parameterListNodeTypes: new Set(['parameters', 'arguments']),
  parameterNodeTypes: new Set(['parameter', 'self_parameter']),
  bindingNodeTypes: new Set(['let_declaration']),
  assignmentNodeTypes: new Set(['assignment_expression']),
  identifierNodeTypes: new Set(['identifier', 'type_identifier', 'field_identifier']),
  callableReferenceNodeTypes: new Set(['scoped_identifier']),
  normalizeQualifiedName: (raw: string) => raw.replaceAll('::', '.'),
} as const;

/** Declaration tags that do not anchor an item. */
const NON_ITEM_DECLARATION_TAGS: ReadonlySet<string> = new Set([
  '@declaration.name',
  '@declaration.field',
  '@declaration.field-type',
  '@declaration.type-parameters',
]);

/**
 * The module item a declaration match anchors, with the module its visibility
 * restricts it to (`SymbolDefinition.restrictedVisibility`), relative to the
 * file's module: a glob in a module outside that one does not import it.
 * Null for an unrestricted item (`pub`) and for a declaration that is no
 * module item (a method, a fn in a body).
 */
function rustRestrictedItem(
  nodeMap: Readonly<Record<string, SyntaxNode>>,
): { readonly node: SyntaxNode; readonly restriction: string } | null {
  for (const [tag, node] of Object.entries(nodeMap)) {
    if (!tag.startsWith('@declaration.') || NON_ITEM_DECLARATION_TAGS.has(tag)) continue;
    const inline = rustInlineModulePath(node);
    if (inline === null) return null;
    const restriction = rustVisibilityRestriction(node, inline);
    return restriction === null ? null : { node, restriction };
  }
  return null;
}

/** The inline modules (`mod a { mod b { … } }`) an item sits in; null if no module item. */
function rustInlineModulePath(node: SyntaxNode): readonly string[] | null {
  const parent = node.parent;
  if (parent?.type === 'source_file') return [];
  const module = parent?.type === 'declaration_list' ? parent.parent : null;
  if (module?.type !== 'mod_item') return null;
  const outer = rustInlineModulePath(module);
  const name = module.childForFieldName('name')?.text;
  return outer === null || name === undefined ? null : [...outer, canonicalRustIdent(name)];
}

/**
 * `self`, `self::m…`, `super…`, `crate` or `crate::…`: the module an item's
 * visibility reaches, relative to its file's module. Null for `pub`.
 */
function rustVisibilityRestriction(item: SyntaxNode, inline: readonly string[]): string | null {
  // `#[macro_export]` makes a macro an item of the crate root, public to every
  // crate; it is no item of its own module (`crate::a::m!` is E0433).
  if (item.type === 'macro_definition' && rustExportsMacro(item)) return null;
  const modifier = item.namedChildren.find((child) => child.type === 'visibility_modifier');
  return restrictionOfModifier(modifier, inline);
}

function restrictionOfModifier(
  modifier: SyntaxNode | undefined,
  inline: readonly string[],
): string | null {
  const written = modifier && rustVisibilityTokens(modifier);
  if (written === undefined || written === 'pub(self)') return relativeModule(['self'], inline);
  if (written === 'pub(super)') return relativeModule(['super'], inline);
  if (written === 'pub(crate)') return 'crate';
  if (!written.startsWith('pub(in')) return null;
  // 2015 reads a path without `crate`/`self`/`super` from the crate root (2018
  // rejects one), as it does a leading `::`.
  const segments = written
    .slice('pub(in'.length, -1)
    .replace(/^::/, '')
    .split('::')
    .map(canonicalRustIdent);
  if (segments[0] === 'self' || segments[0] === 'super') return relativeModule(segments, inline);
  if (segments[0] !== 'crate') segments.unshift('crate');
  return segments.join('::');
}

/**
 * The module a `self`/`super` path names from inside the inline modules
 * `inline`, relative to the file's module. A path names an ancestor
 * (`pub(in super::super::m)`), so a name after `super` leads back down.
 */
function relativeModule(path: readonly string[], inline: readonly string[]): string {
  const module = [...inline];
  let ups = 0;
  for (const segment of path) {
    if (segment === 'super') {
      if (module.pop() === undefined) ups++;
    } else if (segment !== 'self') {
      if (ups > 0) ups--;
      else module.push(segment);
    }
  }
  if (ups > 0) return Array.from({ length: ups }, () => 'super').join('::');
  return ['self', ...module].join('::');
}

/**
 * A module-level glob `use` republishes its names only as far as the `use`
 * itself is visible (`pub(crate) use m::*`, a private `use m::*`): tag its
 * captures with that module, as `rustRestrictedItem` tags an item.
 */
function withGlobRestriction(captures: CaptureMatch[], useNode: SyntaxNode): CaptureMatch[] {
  const inline = rustInlineModulePath(useNode);
  const restriction = inline === null ? null : rustVisibilityRestriction(useNode, inline);
  if (restriction === null) return captures;
  return captures.map((capture) => ({
    ...capture,
    '@import.restricted-visibility': syntheticCapture(
      '@import.restricted-visibility',
      useNode,
      restriction,
    ),
  }));
}

/** Is `item` preceded by the outer attribute `#[name]` or `#[name(…)]`? */
function hasAttribute(item: SyntaxNode, name: string): boolean {
  for (let node = item.previousNamedSibling; node !== null; node = node.previousNamedSibling) {
    if (node.type === 'line_comment' || node.type === 'block_comment') continue;
    if (node.type !== 'attribute_item') return false;
    if (namesAttribute(node, name)) return true;
  }
  return false;
}

/** A range of the file (1-based lines, as capture ranges are). */
export type RustSourceRange = readonly [
  startLine: number,
  startCol: number,
  endLine: number,
  endCol: number,
];

const rangeOf = (node: SyntaxNode): RustSourceRange => [
  node.startPosition.row + 1,
  node.startPosition.column,
  node.endPosition.row + 1,
  node.endPosition.column,
];

/** `extern crate name as alias;` (the alias is optional). */
export interface RustExternCrate {
  readonly name: string;
  readonly alias?: string;
  /** The module or block the item stands in, when it is not the top level of the file: the name is
   * bound there only (1-based lines, as capture ranges are). */
  readonly scope?: RustSourceRange;
}

/** A macro invoked as a statement of a block, and the block that statement stands in. */
export interface RustBlockMacro {
  readonly path: string;
  readonly block: readonly [startLine: number, startCol: number, endLine: number, endCol: number];
}

/** A fixed type is written in the impl's scope. A repeated parameter uses
 * its first position as an identity. A fresh, unconstrained slot is null. */
export type RustInherentArgument = string | number | ReceiverArgument | null;

/**
 * A file's module-level macro facts the resolver needs across files, which no
 * declaration capture carries: each `macro_rules!` (and whether
 * `#[macro_export]` makes it a crate-root item) and each `mod x;` (and whether
 * `#[macro_use]` lends `x`'s macros to the rest of this module). Lines are
 * 1-based, as capture ranges are, so textual order can be compared.
 */
export interface RustMacroFacts {
  readonly indexDeclarations?: RustIndexDeclarations;
  readonly overflowRules?: readonly OverflowRule[];
  readonly invocations?: Readonly<Record<string, RustMacroInput>>;
  readonly definitions?: Readonly<Record<string, MacroEvaluation>>;
  /** A #[proc_macro] export looks like a function in the source but names an opaque macro to callers. */
  readonly proceduralMacros?: readonly string[];
  readonly uncertainPrelude?: boolean;
  /** The `extern crate` items of the file that name or rename a standard crate. At the top level of
   * the crate root they put the name in the extern prelude of the crate; elsewhere they bind it in
   * that module only. */
  readonly externCrates?: readonly RustExternCrate[];
  /** `#![no_implicit_prelude]` at the top level of the file: the module and what it holds see no
   * extern prelude. `noImplicitPreludeScopes`: the modules of the file that carry the attribute
   * (`#[no_implicit_prelude] mod m { .. }`, or the inner attribute inside one), by range: they and
   * the modules inside them see none; the rest of the file does. */
  readonly noImplicitPrelude?: boolean;
  readonly noImplicitPreludeScopes?: readonly RustSourceRange[];
  /** `#![no_std]` at the top level of the file. */
  readonly noStd?: boolean;
  readonly unexpandedItems?: boolean;
  /** Invocations written as statements of a block, by position: each may stand for items, which
   * rustc scopes to the whole block (1-based lines, as capture ranges are). */
  readonly blockMacros?: Readonly<Record<string, RustBlockMacro>>;
  readonly moduleDeclarations?: readonly RustModuleDeclaration[];
  /** Inherent methods are reached through their owner, outside the module export surface. */
  readonly inherentVisibility?: Readonly<Record<string, string>>;
  /** Receiver constraints from an inherent impl, keyed by method position. */
  readonly inherentSpecializations?: Readonly<Record<string, readonly RustInherentArgument[]>>;
  readonly traitReceivers?: Readonly<Record<string, RustTraitReceiver>>;
  /** Trait methods with bodies, keyed by their function scope. A null mode
   * can be invoked via an explicit Self but supplies no receiver evidence. */
  readonly traitDefaults?: Readonly<Record<string, string | null>>;
  readonly macros: readonly {
    readonly name: string;
    readonly line: number;
    readonly exported: boolean;
    readonly exportOnly?: boolean;
  }[];
  readonly mods: readonly {
    readonly name: string;
    readonly line: number;
    readonly column?: number;
    readonly macroUse: boolean;
    /** `#[no_implicit_prelude] mod name;`: the module file it names, and the files it declares in
     * turn, see no extern prelude. */
    readonly noImplicitPrelude?: boolean;
  }[];
}

/** An impl for &T does not make T implement the trait. Keep the written
 * receiver and each method's self mode separate from nominal heritage. */
interface RustTraitReceiver {
  readonly type: string;
  readonly trait: string;
  readonly methods: Readonly<Record<string, string>>;
  readonly unknownOverrides?: boolean;
}

const macroFactsByFile = new Map<string, RustMacroFacts>();

function storeRustFacts(
  filePath: string,
  facts: RustMacroFacts,
  traitReceivers: Record<string, RustTraitReceiver>,
): void {
  if (Object.keys(traitReceivers).length) {
    macroFactsByFile.set(filePath, { ...facts, traitReceivers });
  } else if (
    facts.traitDefaults ||
    facts.overflowRules ||
    facts.indexDeclarations ||
    facts.invocations ||
    facts.definitions ||
    facts.proceduralMacros ||
    facts.blockMacros ||
    facts.uncertainPrelude ||
    facts.externCrates ||
    facts.noImplicitPrelude ||
    facts.noImplicitPreludeScopes ||
    facts.noStd ||
    facts.unexpandedItems ||
    facts.macros.length > 0 ||
    facts.mods.length > 0 ||
    (facts.moduleDeclarations?.length ?? 0) > 0
  ) {
    macroFactsByFile.set(filePath, facts);
  }
}

// A nested export is a crate-root item, but it is never introduced
// textually in this file's outer scope by its position inside a module.
function appendNestedExportedMacros(
  root: SyntaxNode,
  macros: RustMacroFacts['macros'][number][],
): void {
  for (const node of root.descendantsOfType('macro_definition')) {
    if (node.parent?.type === 'source_file' || !rustExportsMacro(node)) continue;
    const name = node.childForFieldName('name')?.text;
    if (name)
      macros.push({ name, line: node.startPosition.row + 1, exported: true, exportOnly: true });
  }
}

/** Only a repeated variable constrains a whole argument. Count nested
 * uses too, so that Pair<T, Vec<T>> still enforces the shared T. */
function specializationPattern(args: string[], names: Iterable<string>): RustInherentArgument[] {
  // Reserve the argument indices for omitted defaults referring to fresh slots.
  const parameters = new Map([...names].map((name, i) => [name, { head: args.length + i }]));
  const pattern = args.map((text) => argumentPattern(text, parameters));
  const counts = parameterCounts(pattern);
  return pattern.map((arg) =>
    typeof arg.head === 'number' && counts?.get(arg.head) === 1 ? null : arg,
  );
}

/** An impl for Slot<T> with a fresh T applies to every Slot. An impl for
 * Slot<u8> needs evidence for that instantiation before an alias can use it. */
function inherentSpecialization(impl: SyntaxNode): RustInherentArgument[] | undefined {
  const type = impl.childForFieldName('type');
  if (type?.type !== 'generic_type') return;
  // Read the same argument boundaries as the call site. A negative const
  // literal can span two named children in the grammar.
  const args = receiverTypeArguments(
    rustTypeListCapture('@declaration.type-parameters', type).text,
  );
  if (!args?.length) return;
  const first = new Map<string, number | null>();
  for (const param of impl.childForFieldName('type_parameters')?.namedChildren ?? []) {
    const name = param.childForFieldName('name')?.text;
    if (name) first.set(canonicalRustIdent(name), null);
  }
  if (args.some((text) => text.includes('<') || text.includes('(') || /^[&*[]/.test(text)))
    return specializationPattern(args, first.keys());
  const pattern: RustInherentArgument[] = [];
  for (const text of args) {
    const name = canonicalRustIdent(unbraceArgument(text));
    const previous = first.get(name);
    if (previous === undefined) {
      pattern.push(text);
    } else if (previous === null) {
      first.set(name, pattern.length);
      pattern.push(null);
    } else {
      pattern[previous] = previous;
      pattern.push(previous);
    }
  }
  // Even all-fresh arguments constrain a trailing default omitted by the impl.
  return pattern;
}

function rustMacroFacts(root: SyntaxNode): RustMacroFacts {
  const macros: RustMacroFacts['macros'][number][] = [];
  const mods: RustMacroFacts['mods'][number][] = [];
  const proceduralMacros: string[] = [];
  for (const node of root.namedChildren) {
    const name = node.childForFieldName('name')?.text;
    if (name === undefined) continue;
    const line = node.startPosition.row + 1;
    if (node.type === 'macro_definition') {
      macros.push({ name, line, exported: rustExportsMacro(node) });
    } else if (node.type === 'function_item' && hasAttribute(node, 'proc_macro')) {
      proceduralMacros.push(canonicalRustIdent(name));
    } else if (node.type === 'mod_item' && node.childForFieldName('body') === null) {
      mods.push({
        name: name.replace(/^r#/, ''),
        line,
        column: node.startPosition.column,
        macroUse: hasAttribute(node, 'macro_use'),
        ...(hasAttribute(node, 'no_implicit_prelude') && { noImplicitPrelude: true }),
      });
    }
  }
  appendNestedExportedMacros(root, macros);
  // Collect these while the index implementation pass is already visiting
  // methods. Trait impls inherit the trait's visibility.
  let inherentVisibility: Record<string, string> | undefined;
  let inherentSpecializations: Record<string, readonly RustInherentArgument[]> | undefined;
  let previousImpl: number | undefined;
  let specialization: RustInherentArgument[] | undefined;
  const indexDeclarations = rustIndexDeclarations(root, (impl, method) => {
    if (previousImpl !== impl.id) {
      previousImpl = impl.id;
      specialization = inherentSpecialization(impl);
    }
    if (specialization) {
      inherentSpecializations ??= {};
      inherentSpecializations[macroPosition(method)] = specialization;
    }
    const inline = rustInlineModulePath(impl);
    if (!inline) return;
    const restriction = rustVisibilityRestriction(method, inline);
    if (restriction === null) return;
    inherentVisibility ??= {};
    inherentVisibility[macroPosition(method)] = restriction;
  });
  const overflowRules = collectOverflowLints(root);
  return {
    macros,
    mods,
    ...(overflowRules && { overflowRules }),
    ...(proceduralMacros.length && { proceduralMacros }),
    moduleDeclarations: rustModuleDeclarations(root),
    indexDeclarations,
    ...(inherentVisibility && { inherentVisibility }),
    ...(inherentSpecializations && { inherentSpecializations }),
  };
}

/** `LanguageProvider.collectCaptureSideChannel`: the facts the last capture pass recorded. */
export function collectRustCaptureSideChannel(filePath: string): RustMacroFacts | undefined {
  const facts = macroFactsByFile.get(filePath);
  macroFactsByFile.delete(filePath);
  return facts;
}

const FILE_ROOT = new Set(['source_file']);
const NESTED_MACRO_SCOPES = new Set([
  'block',
  'function_item',
  'mod_item',
  'impl_item',
  'trait_item',
]);

/** File-level initializers share a module scope across declarations. Give each
 * such invocation a lookup scope for the textual binding at its position. */
function appendFileMacroScope(
  out: CaptureMatch[],
  lendsMacros: boolean,
  invocation?: SyntaxNode,
): void {
  if (
    lendsMacros &&
    invocation &&
    findAncestorBeforeBoundary(invocation, FILE_ROOT, NESTED_MACRO_SCOPES)
  )
    out.push({ '@scope.block': nodeToCapture('@scope.block', invocation) });
}

/** An item macro can create a competing binding (E0659), including for a
 * source-level macro_rules! definition. Its token tree has no binding table. */
function canIntroduceMacroItems(node: SyntaxNode): boolean {
  if (node.type === 'macro_invocation') {
    const owner = node.parent?.type === 'expression_statement' ? node.parent.parent : node.parent;
    return (
      // An include in a value position expands to an expression. Only
      // a statement or item can introduce competing names in this scope.
      (node.childForFieldName('macro')?.text === 'include' &&
        rustStatementBlock(node) !== undefined) ||
      owner?.type === 'source_file' ||
      owner?.parent?.type === 'mod_item'
    );
  }
  return node.namedChildren.some((rule) => {
    const expansion = rule.childForFieldName('right');
    return (
      expansion?.text.includes('macro_rules') &&
      expansion.descendantsOfType('identifier').some((id) => id.text === 'macro_rules')
    );
  });
}

const STANDARD_CRATES = new Set(['std', 'core', 'alloc']);
// Raw identifiers bind under the same name in both the module and the extern prelude.
function canonicalCrateField(node: SyntaxNode, field: 'name' | 'alias'): string | undefined {
  const token = node.childForFieldName(field);
  return token === null ? undefined : canonicalRustIdent(token.text);
}

const rebindsStandardCrate = (node: SyntaxNode): boolean =>
  node.type === 'extern_crate_declaration' &&
  STANDARD_CRATES.has(canonicalCrateField(node, 'alias') ?? '');

/** The `extern crate` items of the file that name or rename a standard crate. */
function standardExternCrates(root: SyntaxNode): RustExternCrate[] {
  return root.descendantsOfType('extern_crate_declaration').flatMap((node) => {
    const name = canonicalCrateField(node, 'name');
    const alias = canonicalCrateField(node, 'alias');
    if (name === undefined || !(STANDARD_CRATES.has(name) || STANDARD_CRATES.has(alias ?? '')))
      return [];
    const owner = node.parent;
    const scope = owner === null || owner.id === root.id ? undefined : rangeOf(owner);
    return [{ name, ...(alias !== undefined && { alias }), ...(scope && { scope }) }];
  });
}

function namesAttribute(node: SyntaxNode, attribute: string): boolean {
  const spec = node.firstNamedChild;
  return rustAttributeMatches(
    spec?.firstNamedChild?.text,
    spec?.childForFieldName('arguments'),
    attribute,
    true,
  );
}

/** Whether the file has `#![attribute]` at its top level (an attribute is named by its
 * identifiers: a string literal that spells the name is no attribute). */
function hasTopLevelAttribute(root: SyntaxNode, attribute: string): boolean {
  return root.namedChildren.some(
    (node) => node.type === 'inner_attribute_item' && namesAttribute(node, attribute),
  );
}

/** The modules of the file that carry `#[no_implicit_prelude]`, by range: an outer attribute governs
 * the module item it stands on, an inner attribute the module body it stands in. A module inside
 * one inherits it, which the range contains. */
function noImplicitPreludeScopes(root: SyntaxNode): RustSourceRange[] {
  return root.descendantsOfType(['inner_attribute_item', 'attribute_item']).flatMap((node) => {
    if (!namesAttribute(node, 'no_implicit_prelude')) return [];
    if (node.type === 'inner_attribute_item')
      return node.parent === null || node.parent.id === root.id ? [] : [rangeOf(node.parent)];
    let item = node.nextNamedSibling;
    while (item?.type === 'attribute_item' || item?.type.endsWith('_comment'))
      item = item.nextNamedSibling;
    return item?.type === 'mod_item' && item.childForFieldName('body') ? [rangeOf(item)] : [];
  });
}

const PRELUDE_ATTRIBUTES = new Set(['no_std', 'no_implicit_prelude', 'macro_use']);

/** External imports and prelude attributes can change the standard bindings. `#[macro_use]` on a
 * module lends the macros of source the index reads (its textual scope is bound by the macro pass);
 * on an `extern crate` it lends macros nothing here can read. */
function hasOpaqueMacroPrelude(root: SyntaxNode, text: string): boolean {
  if (!/no_std|no_implicit_prelude|macro_use|extern\s+crate/u.test(text)) return false;
  return root
    .descendantsOfType(['inner_attribute_item', 'attribute_item', 'extern_crate_declaration'])
    .some((node) => {
      if (node.type === 'extern_crate_declaration') return rebindsStandardCrate(node);
      const localModule =
        node.nextNamedSibling?.type === 'mod_item' && node.type === 'attribute_item';
      return [...PRELUDE_ATTRIBUTES].some(
        (attr) => !(localModule && attr === 'macro_use') && namesAttribute(node, attr),
      );
    });
}

export function emitRustScopeCaptures(
  sourceText: string,
  filePath: string,
  cachedTree?: unknown,
): readonly CaptureMatch[] {
  let tree = cachedTree as ReturnType<ReturnType<typeof getRustParser>['parse']> | undefined;
  if (tree === undefined) {
    tree = parseSourceSafe(getRustParser(), sourceText, undefined, {
      bufferSize: getTreeSitterBufferSize(sourceText),
    });
    recordRustCacheMiss();
  } else {
    recordRustCacheHit();
  }

  // A previous pass for this path may have ended before its facts were
  // drained; never let a fact-free source inherit them.
  macroFactsByFile.delete(filePath);
  const facts = rustMacroFacts(tree.rootNode);
  const invocations: Record<string, RustMacroInput> = {};
  const blockMacros: Record<string, RustBlockMacro> = {};
  const definitions: Record<string, MacroEvaluation> = {};
  let unexpandedItems = false;
  const rawMatches = getRustScopeQuery().matches(tree.rootNode);
  const out: CaptureMatch[] = [];
  const nameClaims = collectRustNameClaims(tree.rootNode);
  const lendsMacros = facts.mods.some((mod) => mod.macroUse);

  for (const m of rawMatches) {
    const { grouped, nodeMap } = groupRustCaptures(m);
    if (Object.keys(grouped).length === 0) continue;
    appendFileMacroScope(out, lendsMacros, nodeMap['@reference.macro']);

    const scopeTag = Object.keys(nodeMap).find((tag) => tag.startsWith('@scope.'));
    if (scopeTag !== undefined) {
      const scopeNode = nodeMap[scopeTag];
      const typeParameters = rustScopeTypeParameters(scopeNode);
      if (typeParameters) grouped['@scope.type-parameters'] = typeParameters;
      const claims = nameClaims.get(scopeNode.id);
      if (claims !== undefined) {
        grouped['@scope.name-claims'] = syntheticCapture(
          '@scope.name-claims',
          scopeNode,
          JSON.stringify(claims),
        );
      }
    }

    // Decompose use declarations into individual import captures
    if (grouped['@import.statement'] !== undefined) {
      const useNode = nodeIfType(nodeMap['@import.statement'], 'use_declaration');
      if (useNode !== null) {
        if (isExcludedRustItem(useNode)) continue;
        out.push(...withGlobRestriction(splitRustUseDeclaration(useNode), useNode));
        continue;
      }
    }

    const restricted = rustRestrictedItem(nodeMap);
    if (restricted !== null) {
      grouped['@declaration.restricted-visibility'] = syntheticCapture(
        '@declaration.restricted-visibility',
        restricted.node,
        restricted.restriction,
      );
    }

    captureStructNamespaces(grouped, nodeMap['@declaration.struct']);
    captureVariantArity(grouped, nodeMap['@declaration.constructor']);

    // Synthesize self receiver bindings for methods inside impl blocks
    let cachedImplLookup: { fnNode: SyntaxNode; implNode: SyntaxNode | null } | undefined;
    if (grouped['@scope.function'] !== undefined) {
      const fnNode = nodeIfType(nodeMap['@scope.function'], 'function_item');
      if (fnNode !== null) {
        const implNode = findEnclosingImpl(fnNode);
        cachedImplLookup = { fnNode, implNode };
        const receiver = synthesizeRustReceiverBinding(fnNode, implNode);
        if (receiver !== null) out.push(receiver);
      }
    }

    // Attach declaration arity for functions/methods
    const declAnchor = grouped['@declaration.function'];
    if (declAnchor !== undefined) {
      const fnNode = nodeIfType(nodeMap['@declaration.function'], 'function_item');
      if (fnNode !== null) {
        const implNode =
          cachedImplLookup?.fnNode === fnNode
            ? cachedImplLookup.implNode
            : findEnclosingImpl(fnNode);
        const traitNode = implNode === null ? findEnclosingTrait(fnNode) : null;
        // Reclassify as method if inside an impl block or trait definition
        if (implNode !== null || traitNode !== null) {
          const nameCap = grouped['@declaration.name'];
          delete (grouped as Record<string, Capture | undefined>)['@declaration.function'];
          grouped['@declaration.method'] = syntheticCapture(
            '@declaration.method',
            fnNode,
            fnNode.text,
          );
          if (nameCap !== undefined) {
            grouped['@declaration.name'] = nameCap;
          }
        } else {
          // A selected free call needs the return type on its own declaration.
          // An async fn returns a future, and a generic result may require
          // substitution before it identifies a concrete owner.
          const result = fnNode.childForFieldName('return_type');
          if (
            result?.type === 'type_identifier' &&
            !fnNode.childForFieldName('type_parameters') &&
            !fnNode.namedChildren.some(
              (node) =>
                node.type === 'function_modifiers' && node.children.some((c) => c.type === 'async'),
            )
          ) {
            grouped['@declaration.return-type'] = rustScopeCapture(
              '@declaration.return-type',
              result,
            );
          }
        }

        const arity = computeRustDeclarationArity(fnNode);
        if (arity.parameterCount !== undefined) {
          grouped['@declaration.parameter-count'] = syntheticCapture(
            '@declaration.parameter-count',
            fnNode,
            String(arity.parameterCount),
          );
        }
        if (arity.requiredParameterCount !== undefined) {
          grouped['@declaration.required-parameter-count'] = syntheticCapture(
            '@declaration.required-parameter-count',
            fnNode,
            String(arity.requiredParameterCount),
          );
        }
      }
    }

    // `Self` in a type binding names the enclosing impl's type, not a type
    // called "Self". `let fresh = Self { … }` inside `impl User` binds
    // `fresh: User`; recorded verbatim it binds `fresh: Self`, which resolves
    // to nothing and leaves the receiver's type unknown.
    //
    // The type-env channel already substitutes this
    // (`type-extractors/rust.ts` → `findEnclosingImplType`); the
    // scope-resolution channel did not, so the two disagreed. That went
    // unnoticed while `lookupCore` Step 1 still walked the lexical chain for
    // named receivers — the impl scope binds the method by name, so
    // `fresh.validate()` resolved by accident. #2714 stopped that walk for
    // named receivers and the gap became a lost edge (#2699 follow-up).
    const tbTypeNode = nodeMap['@type-binding.type'];
    const implTrait = nodeMap['@type-binding.parameter'] && rustImplTraitType(tbTypeNode!);
    if (implTrait) grouped['@type-binding.type'] = implTrait;
    if (grouped['@type-binding.type']?.text === 'Self' && tbTypeNode !== undefined) {
      const implNode = findEnclosingImpl(tbTypeNode);
      const implTypeNode = implNode?.childForFieldName('type') ?? null;
      if (implTypeNode !== null) {
        grouped['@type-binding.type'] = syntheticCapture(
          '@type-binding.type',
          tbTypeNode,
          implTypeNode.text,
        );
      }
    }

    // Hoist return-type bindings from impl block functions to module level.
    // The auto-hoist in the scope-extractor places a type binding whose
    // anchor matches its innermost scope on the parent scope. By using the
    // impl_item node as the anchor (which matches the impl's Class scope),
    // the binding lands on the Module scope — making it visible to the
    // compound receiver's hoistTypeBindingsToModule walk.
    if (
      grouped['@type-binding.return'] !== undefined &&
      grouped['@type-binding.name'] !== undefined
    ) {
      const tbReturnAnchor = grouped['@type-binding.return']!;
      const fnNode = nodeIfType(nodeMap['@type-binding.return'], 'function_item');
      if (fnNode !== null) {
        const implNode = findEnclosingImpl(fnNode);
        if (implNode !== null) {
          out.push({
            '@type-binding.name': syntheticCapture(
              '@type-binding.name',
              implNode,
              grouped['@type-binding.name']!.text,
            ),
            '@type-binding.type': syntheticCapture(
              '@type-binding.type',
              implNode,
              grouped['@type-binding.type']!.text,
            ),
            '@type-binding.return': syntheticCapture(
              '@type-binding.return',
              implNode,
              tbReturnAnchor.text,
            ),
          });
        }
      }
    }

    nameRustTryReceiver(grouped, nodeMap['@reference.receiver']);
    attachRustReferenceFacts(grouped, nodeMap, nameClaims);
    out.push(grouped);

    const macroNode = nodeMap['@reference.macro'];
    if (macroNode) {
      const input = rustMacroInput(macroNode);
      if (input) invocations[macroPosition(macroNode)] = input;
      const statement = blockStatementMacro(macroNode);
      if (statement) blockMacros[macroPosition(macroNode)] = statement;
    }
    const definition = nodeMap['@declaration.macro'];
    if (definition) definitions[macroPosition(definition)] = macroDefinitionEvaluation(definition);
    const macro = macroNode ?? definition;
    if (macro && !unexpandedItems) unexpandedItems = canIntroduceMacroItems(macro);
  }

  const traitReceivers: Record<string, RustTraitReceiver> = {};
  const traitDefaults: Record<string, string | null> = {};
  out.push(...synthesizeRustInheritanceReferences(tree.rootNode, traitReceivers, traitDefaults));

  // An external macro prelude or an include can introduce names invisible to the index.
  const uncertainPrelude = hasOpaqueMacroPrelude(tree.rootNode, sourceText);
  const externCrates = /extern\s+crate/u.test(sourceText)
    ? standardExternCrates(tree.rootNode)
    : [];
  const noImplicit = /no_implicit_prelude/u.test(sourceText);
  const noImplicitPrelude =
    noImplicit && hasTopLevelAttribute(tree.rootNode, 'no_implicit_prelude');
  const preludeScopes = noImplicit ? noImplicitPreludeScopes(tree.rootNode) : [];
  const noStd = /no_std/u.test(sourceText) && hasTopLevelAttribute(tree.rootNode, 'no_std');
  out.push(...synthesizeCallableFlowCaptures(tree.rootNode, RUST_CALLABLE_CAPTURE_OPTIONS));
  storeRustFacts(
    filePath,
    {
      ...facts,
      ...(Object.keys(invocations).length > 0 && { invocations }),
      ...(Object.keys(definitions).length > 0 && { definitions }),
      ...(Object.keys(blockMacros).length > 0 && { blockMacros }),
      ...(uncertainPrelude && { uncertainPrelude }),
      ...(externCrates.length > 0 && { externCrates }),
      ...(noImplicitPrelude && { noImplicitPrelude }),
      ...(preludeScopes.length > 0 && { noImplicitPreludeScopes: preludeScopes }),
      ...(noStd && { noStd }),
      ...(unexpandedItems && { unexpandedItems }),
      ...(Object.keys(traitDefaults).length && { traitDefaults }),
    },
    traitReceivers,
  );

  return out;
}

function captureVariantArity(
  grouped: Record<string, Capture>,
  variant: SyntaxNode | undefined,
): void {
  if (!variant) return;
  const body = variant.childForFieldName('body');
  if (body?.type !== 'ordered_field_declaration_list') return;
  const count = String(body.childrenForFieldName('type').length);
  grouped['@declaration.parameter-count'] = syntheticCapture(
    '@declaration.parameter-count',
    variant,
    count,
  );
}

function captureStructNamespaces(
  grouped: Record<string, Capture>,
  item: SyntaxNode | undefined,
): void {
  if (!item) return;
  const body = item.childForFieldName('body');
  if (item.type === 'union_item' || body?.type === 'field_declaration_list') {
    grouped['@declaration.type-namespace-only'] = syntheticCapture(
      '@declaration.type-namespace-only',
      item,
      'true',
    );
    return;
  }
  if (body?.type !== 'ordered_field_declaration_list') return;
  const inline = rustInlineModulePath(item) ?? [];
  const restrictions = new Set<string>();
  const fields = body.childrenForFieldName('type');
  for (const field of fields) {
    let previous = field.previousNamedSibling;
    while (previous?.type === 'block_comment' || previous?.type === 'line_comment')
      previous = previous.previousNamedSibling;
    const modifier = previous?.type === 'visibility_modifier' ? previous : undefined;
    const boundary = restrictionOfModifier(modifier, inline);
    if (boundary !== null) restrictions.add(boundary);
  }
  grouped['@declaration.tuple-constructor-arity'] = syntheticCapture(
    '@declaration.tuple-constructor-arity',
    item,
    String(fields.length),
  );
  if (restrictions.size)
    grouped['@declaration.value-namespace-restrictions'] = syntheticCapture(
      '@declaration.value-namespace-restrictions',
      item,
      JSON.stringify([...restrictions]),
    );
}

/** Strip trivia only from the nominal path. Preserve token boundaries in
 * the argument list for the type-list reader. */
function rustAliasCapture(tag: string, node: SyntaxNode): Capture {
  if (node.type === 'scoped_type_identifier')
    return syntheticCapture(tag, node, rustVisibilityTokens(node));
  if (node.type !== 'generic_type') return nodeToCapture(tag, node);
  const owner = node.childForFieldName('type');
  const args = findChild(node, 'type_arguments');
  if (!owner || !args) return nodeToCapture(tag, node);
  return syntheticCapture(
    tag,
    node,
    rustVisibilityTokens(owner) + rustTypeListCapture(tag, args).text,
  );
}

function rustScopeCapture(tag: string, node: SyntaxNode): Capture {
  if (tag === '@declaration.type-parameters') return rustTypeListCapture(tag, node);
  if (tag === '@declaration.field-type' && node.parent?.type === 'type_item')
    return rustAliasCapture(tag, node);
  if (node.type !== 'scoped_identifier') return nodeToCapture(tag, node);
  if (tag === '@reference.name' && node.parent?.type === 'macro_invocation') {
    const path = rustVisibilityTokens(node);
    if (path.startsWith('crate::')) return syntheticCapture(tag, node, path);
    return nodeToCapture(tag, node.childForFieldName('name') ?? node);
  }
  if (tag === '@reference.qualified-name') {
    // Trait::<T>::read can select a different impl from Trait::<U>::read.
    return rustTypeListCapture(tag, node);
  }
  if (tag === '@type-binding.type') {
    // A type binding still names the owner declaration without its arguments.
    const path = node.childForFieldName('path');
    const owner = path?.type === 'generic_type' ? path.childForFieldName('type') : undefined;
    const name = node.childForFieldName('name');
    if (owner && name) return syntheticCapture(tag, node, owner.text + '::' + name.text);
  }
  return nodeToCapture(tag, node);
}

/** Only a direct str literal has a known byte length here. Preserve the
 * usize suffix so a different const parameter type cannot claim this value. */
function constStringLength(call: SyntaxNode): string | undefined {
  const method = call.childForFieldName('function');
  if (method?.type !== 'field_expression' || method.childForFieldName('field')?.text !== 'len')
    return;
  if (call.hasError || call.childForFieldName('arguments')?.namedChildCount !== 0) return;
  const literal = method.childForFieldName('value');
  if (!literal) return;
  const value = rustStringValue(literal);
  if (value !== undefined) return Buffer.byteLength(value) + 'usize';
}

function rustTypeListReplacement(part: SyntaxNode, owner: SyntaxNode): string | undefined {
  switch (part.type) {
    case 'call_expression':
      return constStringLength(part);
    case 'raw_string_literal': {
      // Protect embedded quotes from the shared reader even when the
      // surrounding const expression cannot be reduced to a literal.
      const value = rustStringValue(part);
      return value === undefined ? undefined : JSON.stringify(value);
    }
    case 'block_comment':
      return part.text.includes('/*', 2) ? ' ' : undefined;
    case 'lifetime_parameter':
      return part.parent?.id === owner.id ? ' ' : undefined;
  }
}

/** Keep Rust-specific tokens out of the shared list reader. The tail of a
 * raw lifetime like 'r#type would otherwise look like a type name. */
function rustTypeListCapture(tag: string, node: SyntaxNode): Capture {
  const capture = nodeToCapture(tag, node);
  const parameters = node.type === 'type_parameters' && capture.text.includes("'");
  if (!parameters && !capture.text.includes('/*') && !capture.text.includes('"')) return capture;
  let start = 0;
  let text = '';
  const tokens = ['block_comment', 'lifetime_parameter', 'call_expression', 'raw_string_literal'];
  for (const part of node.descendantsOfType(tokens)) {
    const offset = part.startIndex - node.startIndex;
    if (offset < start) continue;
    const replacement = rustTypeListReplacement(part, node);
    if (replacement === undefined) continue;
    text += capture.text.slice(start, offset) + replacement;
    start = part.endIndex - node.startIndex;
  }
  return start === 0 ? capture : { ...capture, text: text + capture.text.slice(start) };
}

/**
 * Split a query match into its captures and a parallel tag -> SyntaxNode map:
 * the query hands us each matched node as c.node, so anchors resolve via a
 * type-guarded lookup (nodeIfType) instead of re-deriving them with
 * findNodeAtRange(tree.rootNode, ...) per match — the O(matches x rootChildren)
 * root-walk fixed for go #1915 / python #1918, mirrored here.
 */
function groupRustCaptures(match: Parser.QueryMatch): {
  grouped: Record<string, Capture>;
  nodeMap: Record<string, SyntaxNode>;
} {
  const grouped: Record<string, Capture> = {};
  const nodeMap: Record<string, SyntaxNode> = {};
  for (const c of match.captures) {
    const tag = '@' + c.name;
    if (tag.startsWith('@_')) continue;
    if (tag === '@declaration.type_alias' && isExcludedRustItem(c.node))
      return { grouped: {}, nodeMap: {} };
    grouped[tag] = rustScopeCapture(tag, c.node);
    nodeMap[tag] = c.node;
  }
  return { grouped, nodeMap };
}

function attachRustReferenceFacts(
  grouped: Record<string, Capture>,
  nodeMap: Record<string, SyntaxNode>,
  claims: ReturnType<typeof collectRustNameClaims>,
): void {
  // Attach call arity for call expressions
  const callAnchorNode =
    nodeMap['@reference.call.free'] ??
    nodeMap['@reference.call.member'] ??
    nodeMap['@reference.call.constructor'];
  if (callAnchorNode !== undefined) {
    const callNode = nodeIfType(callAnchorNode, 'call_expression', 'struct_expression');
    if (callNode !== null) {
      const arity = computeRustCallArity(callNode);
      captureScopedArgument(grouped, callNode, arity, claims);
      grouped['@reference.arity'] = syntheticCapture('@reference.arity', callNode, String(arity));
    }
  }

  // Structural receiver chain for a call whose receiver is itself an
  // expression, so resolution can type it by folding over structure
  // instead of re-parsing the receiver's source text. Self-gating: a
  // non-call match, an absent receiver, or a chain with no nameable base
  // all leave `grouped` untouched.
  synthesizeReceiverChainCapture(
    grouped,
    nodeMap['@reference.receiver'],
    undefined,
    rustIndexOperand,
  );
}

const macroPosition = (node: SyntaxNode) =>
  node.startPosition.row + 1 + ':' + node.startPosition.column;

/** The facts of an invocation written as a statement of a block (`rustStatementBlock`). */
function blockStatementMacro(invocation: SyntaxNode): RustBlockMacro | undefined {
  const block = rustStatementBlock(invocation);
  const path = rustMacroPath(invocation);
  if (!block || path === undefined) return;
  const { startPosition: start, endPosition: end } = block;
  return { path, block: [start.row + 1, start.column, end.row + 1, end.column] };
}

function isMacroArgumentCall(
  nodes: Record<string, SyntaxNode>,
  grouped: Record<string, Capture>,
  expression: SyntaxNode,
  claims: ReturnType<typeof collectRustNameClaims>,
  inherited: RustMacroBindings,
  resolve: (path: string) => MacroEvaluation | undefined,
): boolean {
  const call =
    nodes['@reference.call.free'] ??
    nodes['@reference.call.member'] ??
    nodes['@reference.call.constructor'];
  if (!call || !isEvaluatedIn(call, expression, resolve) || isRustPatternCall(call)) return false;
  const qualifier = nodes['@reference.receiver'];
  const callee =
    qualifier ??
    nodes['@reference.qualified-name'] ??
    nodes['@reference.call.constructor']?.childForFieldName('name') ??
    nodes['@reference.name'];
  if (!callee) return false;
  const root = rustReceiverRoot(callee);
  if (!rustBoundAt(call, claims, inherited)[root.purpose].has(root.name)) return true;
  // Local bindings in a token tree are invisible at the invocation site.
  // Link a direct receiver to its own factory, never to an outer homonym.
  if (!nodes['@reference.call.member'] || !qualifier) return false;
  const value = rustLocalInitializer(qualifier, claims);
  const factory = value?.childForFieldName('function');
  if (
    !value ||
    factory?.type !== 'identifier' ||
    rustBoundAt(value, claims, inherited).value.has(canonicalRustIdent(factory.text))
  )
    return false;
  grouped['@rust.receiver-producer'] = syntheticCapture(
    '@rust.receiver-producer',
    value,
    factory.text,
  );
  return true;
}

/** Items an attribute may sit on without changing which names the code around them reads. */
const ATTRIBUTED_ITEMS = new Set([
  'function_item',
  'impl_item',
  'const_item',
  'static_item',
  'struct_item',
  'enum_item',
  'union_item',
  'trait_item',
  'type_item',
]);

/** Bodies that evaluating the expression around them does not enter (`isEvaluatedIn`). */
const HELD_BODIES = new Set(['closure_expression', 'async_block', 'const_block']);

/** The item an attribute decorates, when it is one that cannot bring a name or a macro into scope. */
function attributesPlainItem(attribute: SyntaxNode): boolean {
  let next = attribute.nextNamedSibling;
  while (next && (next.type === 'attribute_item' || next.type.endsWith('_comment')))
    next = next.nextNamedSibling;
  return next !== null && ATTRIBUTED_ITEMS.has(next.type);
}

/**
 * Conditional attributes, local imports and macro definitions need a scope model of their own.
 * A local item is a scope of its own: its body runs when the item is used, not when the block
 * that declares it runs (`isEvaluatedIn` never enters it), and the name it declares is already
 * a claim of the block (`collectRustNameClaims`). The same holds for a closure, an async block
 * and a const block. So only what sits outside these bodies counts.
 * An attribute stays rejected unless it decorates a plain item: `#[cfg]` on a statement decides
 * whether it runs, and `#[macro_use]` on a `mod` brings its textual macros into the scope after it.
 */
function inCallingScope(
  node: SyntaxNode,
  resolve: (path: string) => MacroEvaluation | undefined,
): boolean {
  return node.namedChildren.every((child) => {
    switch (child.type) {
      case 'use_declaration':
      case 'macro_definition':
      case 'inner_attribute_item':
        return false;
      case 'attribute_item':
        return attributesPlainItem(child);
      case 'macro_invocation':
        return !definesBlockItems(child, resolve);
      default:
        return (
          child.type.endsWith('_item') ||
          HELD_BODIES.has(child.type) ||
          inCallingScope(child, resolve)
        );
    }
  });
}

/** A statement invocation known to write items (`statementWritesItems`): they are in scope in its
 * whole block, so no call of the block can be told from a call to one of them. */
function definesBlockItems(
  invocation: SyntaxNode,
  resolve: (path: string) => MacroEvaluation | undefined,
): boolean {
  if (!rustStatementBlock(invocation)) return false;
  const path = rustMacroPath(invocation);
  return path !== undefined && statementWritesItems(path, resolve);
}

/** Calls evaluated by one macro argument; a nested invocation is resolved with its own token tree. */
function expressionMacroCalls(
  expression: SyntaxNode,
  resolve: (path: string) => MacroEvaluation | undefined,
  inherited: RustMacroBindings,
  depth: number,
): CaptureMatch[] {
  const out: CaptureMatch[] = [];
  const claims = collectRustNameClaims(expression);
  for (const match of getRustScopeQuery().matches(expression)) {
    const { grouped, nodeMap } = groupRustCaptures(match);
    const nested = nodeMap['@reference.macro'];
    if (nested) {
      const child = isEvaluatedIn(nested, expression, resolve) && rustMacroInput(nested);
      if (child)
        out.push(
          ...synthesizeRustMacroArgumentCalls(
            child,
            resolve,
            rustBoundAt(nested, claims, inherited),
            depth + 1,
          ),
        );
      continue;
    }
    if (isMacroArgumentCall(nodeMap, grouped, expression, claims, inherited, resolve)) {
      attachRustReferenceFacts(grouped, nodeMap, claims);
      out.push(grouped);
    }
  }
  return out;
}

const EMPTY_MACRO_BINDINGS: RustMacroBindings = { type: new Set(), value: new Set() };

/** Resolve each nested invocation independently. Source ranges compose one token tree at a time. */
export function synthesizeRustMacroArgumentCalls(
  input: RustMacroInput,
  resolve: (path: string) => MacroEvaluation | undefined,
  inherited: RustMacroBindings = EMPTY_MACRO_BINDINGS,
  depth = 0,
): CaptureMatch[] {
  if (depth >= MAX_MACRO_NESTING) return [];
  const out: CaptureMatch[] = [];
  for (const expression of parseRustMacroArguments(input, resolve).filter((expression) =>
    inCallingScope(expression, resolve),
  ))
    out.push(...expressionMacroCalls(expression, resolve, inherited, depth));
  for (const { expression, bindings } of parseRustMacroGuards(input, resolve)) {
    if (!inCallingScope(expression, resolve)) continue;
    const guard = { type: inherited.type, value: new Set([...inherited.value, ...bindings]) };
    out.push(...expressionMacroCalls(expression, resolve, guard, depth));
  }
  return out.map((match) =>
    Object.fromEntries(
      Object.entries(match).map(([tag, capture]) => [
        tag,
        offsetRustCapture(capture!, input.origin),
      ]),
    ),
  );
}

/**
 * Synthesize `@reference.inherits` captures from Rust trait `impl` blocks so
 * the registry-primary scope-resolution path can emit the IMPLEMENTS edge for
 * `impl Trait for Struct` (mirrors the legacy heritage-capture leg, removed in
 * #942, which the worker pipeline drops for registry-primary languages — #1951).
 *
 * Rust inheritance is structurally unlike a base list on a type declaration:
 * the relationship lives on `impl_item { trait: T, type: S }`, meaning
 * `S IMPLEMENTS T`. The shared `preEmitInheritanceEdges` derives an edge's
 * SOURCE from the enclosing *class* def of the `@reference.inherits` site, but
 * an `impl_item` scope owns no class-like def (the struct `S` is declared
 * elsewhere as a `struct_item`), so `findEnclosingClassDef` returns undefined
 * and that pass emits nothing for these sites (it still marks them handled,
 * suppressing the generic reference bridge). The real IMPLEMENTS edge is
 * therefore emitted by `rustScopeResolver.emitHeritageEdges`, which reads these
 * sites back from `parsedFiles[*].referenceSites`.
 *
 * To carry both ends of the relationship through a single reference site we
 * encode: `@reference.name` = the trait `T` (becomes `site.name`, the IMPLEMENTS
 * target) and `@reference.receiver` = the struct `S` (becomes
 * `site.explicitReceiver.name`, the IMPLEMENTS source).
 *
 * Parity is intentionally pinned to the legacy heritage query's `impl_item`
 * patterns: both `trait:` and `type:` normalize to the base's trailing bare
 * `type_identifier` — directly, via a `scoped_type_identifier`'s `name:` tail
 * (`crate::traits::Drawable` → `Drawable`; KTD-1 tail resolution), or through a
 * `generic_type`'s `type:` field (which may itself be either). Inherent impls
 * (`impl S {}`, no `trait:` field) still emit nothing.
 */
function synthesizeRustInheritanceReferences(
  root: SyntaxNode,
  receivers: Record<string, RustTraitReceiver>,
  defaults: Record<string, string | null>,
): CaptureMatch[] {
  const out: CaptureMatch[] = [];
  walkNamedTree(root, (node) => {
    // Required signatures have no body. An ordinary function nested
    // inside a default method is not a member of the trait either.
    if (node.type === 'function_item' && node.parent?.parent?.type === 'trait_item') {
      const { row, column } = node.startPosition;
      defaults[row + 1 + ':' + column] = traitMethodReceiver(node) ?? null;
      return;
    }
    if (node.type !== 'impl_item') return;
    const traitField = node.childForFieldName('trait');
    const typeField = node.childForFieldName('type');
    if (traitField === null || typeField === null) return;
    const body = node.childForFieldName('body');
    const unknownOverrides =
      !body || body.hasError || body.namedChildren.some((item) => item.type === 'macro_invocation');
    const { row, column } = node.startPosition;
    receivers[row + 1 + ':' + column] = {
      trait: traitField.text,
      type: typeField.text,
      methods: collectTraitMethods(node),
      ...(unknownOverrides && { unknownOverrides }),
    };
    const traitName = bareTypeIdentifier(traitField);
    const structName = bareTypeIdentifier(typeField);
    if (traitName === null || structName === null) return;
    // The trait's generic ARGUMENTS (`impl Validator<String> for V`), so
    // interface dispatch can tell one instantiation of a trait from another
    // (#2912). Emitted as a sub-tag rather than by widening the anchor: the
    // anchor is the bare `type_identifier` inside the `generic_type`, and its
    // range is part of the inheritance edge's id.
    const traitArguments =
      traitField.type === 'generic_type' ? findChild(traitField, 'type_arguments') : null;
    // Keep the existing bare heritage anchor and carry the written module
    // path separately for qualified trait-implementation lookup.
    const traitPath =
      traitField.type === 'generic_type' ? traitField.childForFieldName('type') : traitField;
    out.push({
      '@reference.inherits': nodeToCapture('@reference.inherits', traitName),
      '@reference.name': nodeToCapture('@reference.name', traitName),
      ...(traitPath?.type === 'scoped_type_identifier'
        ? { '@reference.qualified-name': nodeToCapture('@reference.qualified-name', traitPath) }
        : {}),
      '@reference.receiver': syntheticCapture('@reference.receiver', structName, structName.text),
      ...(traitArguments === null
        ? {}
        : {
            '@reference.type-arguments': rustTypeListCapture(
              '@reference.type-arguments',
              traitArguments,
            ),
          }),
    });
  });
  return out;
}

/**
 * Normalize a `trait:` / `type:` impl_item field to the base's trailing bare
 * `type_identifier`, matching exactly the node shapes the legacy heritage
 * query accepted (kept at parity — see the `impl_item` heritage arm in
 * tree-sitter-queries.ts):
 *   - `type_identifier`                                  → the node itself
 *   - `scoped_type_identifier name: (type_identifier)`   → the trailing `name:` id
 *     (`crate::traits::Drawable` → `Drawable`; KTD-1 tail resolution — the
 *     simple name then resolves scope-aware via `emitRustTraitImplEdges`)
 *   - `generic_type type: <any of the above>`            → recurse into `type:`
 *     (covers `Box<T>` and `m::Wrapped<T>`)
 * Any other node type returns null (no edge), keeping this emitter at parity
 * with the legacy query.
 */
function bareTypeIdentifier(node: SyntaxNode): SyntaxNode | null {
  if (node.type === 'type_identifier') return node;
  if (node.type === 'scoped_type_identifier') {
    const tail = node.childForFieldName('name');
    return tail !== null && tail.type === 'type_identifier' ? tail : null;
  }
  if (node.type === 'generic_type') {
    const inner = node.childForFieldName('type');
    return inner !== null ? bareTypeIdentifier(inner) : null;
  }
  return null;
}

function referencePrefix(node: SyntaxNode): string {
  if (!node.children.some((child) => child.type === '&')) return '';
  return node.namedChildren.some((child) => child.type === 'mutable_specifier') ? '&mut ' : '&';
}

/** A typed receiver may use nested references to Self. Do not infer the
 * implementing type from an arbitrary wrapper such as Box<Self>. */
function traitMethodReceiver(method: SyntaxNode): string | undefined {
  const parameter = rustSelfParameter(method);
  if (!parameter) return;
  if (parameter.type === 'self_parameter') return referencePrefix(parameter);
  let type = parameter.childForFieldName('type');
  let prefix = '';
  while (type?.type === 'reference_type') {
    prefix += referencePrefix(type);
    type = type.childForFieldName('type');
  }
  return type?.text === 'Self' ? prefix : undefined;
}

function collectTraitMethods(impl: SyntaxNode): Record<string, string> {
  const methods: Record<string, string> = {};
  for (const method of impl.childForFieldName('body')?.namedChildren ?? []) {
    if (method.type !== 'function_item') continue;
    const receiver = traitMethodReceiver(method);
    if (receiver === undefined) continue;
    const { row, column } = method.startPosition;
    methods[row + 1 + ':' + column] = receiver;
  }
  return methods;
}

function findEnclosingImpl(node: SyntaxNode): SyntaxNode | null {
  let current: SyntaxNode | null = node.parent;
  while (current !== null) {
    if (current.type === 'impl_item') return current;
    if (current.type === 'source_file' || current.type === 'mod_item') return null;
    current = current.parent;
  }
  return null;
}

function findEnclosingTrait(node: SyntaxNode): SyntaxNode | null {
  let current: SyntaxNode | null = node.parent;
  while (current !== null) {
    if (current.type === 'trait_item') return current;
    if (current.type === 'source_file' || current.type === 'mod_item') return null;
    current = current.parent;
  }
  return null;
}

function computeRustDeclarationArity(fnNode: SyntaxNode): {
  parameterCount?: number;
  requiredParameterCount?: number;
} {
  const params = fnNode.childForFieldName('parameters');
  if (params === null) return {};

  let count = 0;
  for (let i = 0; i < params.namedChildCount; i++) {
    const child = params.namedChild(i);
    if (child === null) continue;
    if (isRustSelfParameter(child)) continue;
    if (child.type === 'parameter') count++;
  }
  // Rust has no default parameters or overloading
  return { parameterCount: count, requiredParameterCount: count };
}

/** The first argument of Trait::method(value) can identify Self. Only
 * publish a written type when the identifier still names that parameter.
 * A closer let, match arm or closure binding takes precedence. */
function scopedCallParameter(
  call: SyntaxNode,
  claims: ReturnType<typeof collectRustNameClaims>,
): string | undefined {
  const args = call.childForFieldName('arguments');
  let arg = args?.namedChildren.find((child) => !child.isExtra);
  let borrow = '';
  while (arg?.type === 'reference_expression') {
    if (arg.children.some((child) => child.type === 'raw')) return;
    borrow += referencePrefix(arg);
    arg = arg.childForFieldName('value') ?? undefined;
  }
  if (arg?.type !== 'identifier') return undefined;
  const name = canonicalRustIdent(arg.text);
  const start = call.startPosition;
  for (let node = call.parent; node !== null; node = node.parent) {
    if (node.type === 'function_item') {
      const parameters = node.childForFieldName('parameters');
      const parameter = parameters?.namedChildren.find((item) => {
        const pattern = item.childForFieldName('pattern');
        return pattern?.type === 'identifier' && canonicalRustIdent(pattern.text) === name;
      });
      const type = parameter?.childForFieldName('type');
      return type && borrow + type.text;
    }
    if (
      claims.get(node.id)?.some((claim) => {
        if (claim.purpose === 'type' || canonicalRustIdent(claim.name) !== name) return false;
        // A let does not shadow the parameter within its own initializer.
        const at = claim.availableFrom;
        return (
          !at ||
          at.startLine < start.row + 1 ||
          (at.startLine === start.row + 1 && at.startCol <= start.column)
        );
      })
    )
      return undefined;
  }
  return undefined;
}

function captureScopedArgument(
  grouped: Record<string, Capture>,
  call: SyntaxNode,
  arity: number,
  claims: ReturnType<typeof collectRustNameClaims>,
): void {
  if (!grouped['@reference.qualified-name'] || arity === 0) return;
  const first = scopedCallParameter(call, claims);
  if (!first) return;
  const types = new Array<string>(arity).fill('');
  types[0] = first;
  grouped['@reference.parameter-types'] = syntheticCapture(
    '@reference.parameter-types',
    call,
    JSON.stringify(types),
  );
}

function computeRustCallArity(callNode: SyntaxNode): number {
  if (callNode.type === 'struct_expression') {
    const body = callNode.childForFieldName('body');
    if (body === null) return 0;
    let count = 0;
    for (let i = 0; i < body.namedChildCount; i++) {
      const t = body.namedChild(i)?.type;
      if (t === 'field_initializer' || t === 'shorthand_field_initializer') count++;
    }
    return count;
  }

  const args = callNode.childForFieldName('arguments');
  if (args === null) return 0;

  let count = 0;
  for (let i = 0; i < args.namedChildCount; i++) {
    const child = args.namedChild(i);
    if (child !== null && !child.isExtra) count++;
  }
  return count;
}
