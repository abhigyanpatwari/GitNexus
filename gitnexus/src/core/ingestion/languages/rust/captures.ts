import type { Capture, CaptureMatch } from 'gitnexus-shared';
import {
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
import { synthesizeRustReceiverBinding } from './receiver-binding.js';
import { withoutTypeArguments } from './simple-hooks.js';
import { getTreeSitterBufferSize } from '../../constants.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { synthesizeCallableFlowCaptures } from '../../utils/callable-flow-captures.js';
import { synthesizeReceiverChainCapture } from '../../utils/receiver-chain-captures.js';
import { collectRustNameClaims } from './lexical-bindings.js';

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
 * Null for an unrestricted item (`pub`, `pub(crate)`) and for a declaration
 * that is no module item (a method, a fn in a body).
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
  return outer === null || name === undefined ? null : [...outer, name];
}

/**
 * `self`, `self::m…`, `super…` or `crate::…`: the module an item's visibility
 * reaches, relative to its file's module. Null where it reaches the crate.
 */
function rustVisibilityRestriction(item: SyntaxNode, inline: readonly string[]): string | null {
  const modifier = item.namedChildren.find((child) => child.type === 'visibility_modifier');
  const written = modifier?.text.replaceAll(/\s+/g, '');
  let ups: number;
  if (written === undefined || written === 'pub(self)' || written === 'pub(inself)') ups = 0;
  else if (written === 'pub(super)') ups = 1;
  else if (written.startsWith('pub(insuper')) ups = written.split('super').length - 1;
  else if (written.startsWith('pub(incrate::')) return written.slice('pub(in'.length, -1);
  else return null; // `pub`, `pub(crate)`, `pub(in crate)`
  if (ups > inline.length)
    return Array(ups - inline.length)
      .fill('super')
      .join('::');
  return ['self', ...inline.slice(0, inline.length - ups)].join('::');
}

export function emitRustScopeCaptures(
  sourceText: string,
  _filePath: string,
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

  const rawMatches = getRustScopeQuery().matches(tree.rootNode);
  const out: CaptureMatch[] = [];
  const nameClaims = collectRustNameClaims(tree.rootNode);
  let typeFacts: RustFileTypeFacts | undefined;

  for (const m of rawMatches) {
    const grouped: Record<string, Capture> = {};
    // Parallel tag -> captured SyntaxNode map: the query hands us each matched
    // node as c.node, so anchors resolve via a type-guarded lookup (nodeIfType)
    // instead of re-deriving them with findNodeAtRange(tree.rootNode, ...) per
    // match — the O(matches x rootChildren) root-walk fixed for go #1915 /
    // python #1918, mirrored here.
    const nodeMap: Record<string, SyntaxNode> = {};
    for (const c of m.captures) {
      const tag = '@' + c.name;
      if (tag.startsWith('@_')) continue;
      grouped[tag] =
        tag === '@declaration.type-parameters'
          ? rustTypeListCapture(tag, c.node)
          : nodeToCapture(tag, c.node);
      nodeMap[tag] = c.node;
    }
    if (Object.keys(grouped).length === 0) continue;

    const scopeTag = Object.keys(nodeMap).find((tag) => tag.startsWith('@scope.'));
    if (scopeTag !== undefined) {
      const scopeNode = nodeMap[scopeTag];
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
        out.push(...splitRustUseDeclaration(useNode));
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
        // Rust has no overloading, but one receiver type can carry same-named
        // methods from several trait impls (`impl Cmp<A> for T`, `impl Cmp<B>
        // for T`); parameter types let narrowing tell them apart.
        const parameterTypes = computeRustParameterTypes(fnNode, implNode);
        if (parameterTypes !== undefined) {
          grouped['@declaration.parameter-types'] = syntheticCapture(
            '@declaration.parameter-types',
            fnNode,
            JSON.stringify(parameterTypes),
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

    // Attach call arity for call expressions
    const callAnchorNode =
      nodeMap['@reference.call.free'] ??
      nodeMap['@reference.call.member'] ??
      nodeMap['@reference.call.constructor'];
    if (callAnchorNode !== undefined) {
      const callNode = nodeIfType(callAnchorNode, 'call_expression', 'struct_expression');
      if (callNode !== null) {
        const arity = computeRustCallArity(callNode);
        grouped['@reference.arity'] = syntheticCapture('@reference.arity', callNode, String(arity));
        let argumentTypes: readonly string[] | undefined;
        if (callNode.type === 'call_expression') {
          typeFacts ??= collectRustFileTypeFacts(tree.rootNode);
          argumentTypes = computeRustArgumentTypes(callNode, typeFacts);
        }
        if (argumentTypes !== undefined) {
          grouped['@reference.parameter-types'] = syntheticCapture(
            '@reference.parameter-types',
            callNode,
            JSON.stringify(argumentTypes),
          );
        }
      }
    }

    // Structural receiver chain for a call whose receiver is itself an
    // expression, so resolution can type it by folding over structure
    // instead of re-parsing the receiver's source text. Self-gating: a
    // non-call match, an absent receiver, or a chain with no nameable base
    // all leave `grouped` untouched.
    synthesizeReceiverChainCapture(grouped, nodeMap['@reference.receiver']);
    out.push(grouped);
  }

  out.push(...synthesizeRustInheritanceReferences(tree.rootNode));
  out.push(...synthesizeCallableFlowCaptures(tree.rootNode, RUST_CALLABLE_CAPTURE_OPTIONS));

  return out;
}

/** Hide nested block comments before the shared type-list reader scans their punctuation. */
function rustTypeListCapture(tag: string, node: SyntaxNode): Capture {
  const capture = nodeToCapture(tag, node);
  if (!capture.text.includes('/*')) return capture;
  let start = 0;
  let text = '';
  for (const comment of node.descendantsOfType('block_comment')) {
    if (!comment.text.includes('/*', 2)) continue;
    text += capture.text.slice(start, comment.startIndex - node.startIndex) + ' ';
    start = comment.endIndex - node.startIndex;
  }
  return start === 0 ? capture : { ...capture, text: text + capture.text.slice(start) };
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
function synthesizeRustInheritanceReferences(root: SyntaxNode): CaptureMatch[] {
  const out: CaptureMatch[] = [];
  walkNamedTree(root, (node) => {
    if (node.type !== 'impl_item') return;
    const traitField = node.childForFieldName('trait');
    const typeField = node.childForFieldName('type');
    if (traitField === null || typeField === null) return;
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
    out.push({
      '@reference.inherits': nodeToCapture('@reference.inherits', traitName),
      '@reference.name': nodeToCapture('@reference.name', traitName),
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

function findEnclosingImpl(node: SyntaxNode): SyntaxNode | null {
  return findEnclosingAssociatedOwner(node, 'impl_item');
}

function findEnclosingTrait(node: SyntaxNode): SyntaxNode | null {
  return findEnclosingAssociatedOwner(node, 'trait_item');
}

/**
 * The `impl` or `trait` whose member holds `node`. An fn declared in another
 * fn's body is an item of its own, not a member: it cannot name the outer
 * `Self` (E0401), so it has no owner even inside an impl method.
 */
function findEnclosingAssociatedOwner(
  node: SyntaxNode,
  ownerType: 'impl_item' | 'trait_item',
): SyntaxNode | null {
  let fn: SyntaxNode | null = node.type === 'function_item' ? node : null;
  let current: SyntaxNode | null = node.parent;
  while (current !== null) {
    if (current.type === ownerType) {
      const member = fn?.parent?.parent;
      return fn === null || (member?.startIndex === current.startIndex && member.type === ownerType)
        ? current
        : null;
    }
    if (current.type === 'function_item') {
      if (fn !== null) return null;
      fn = current;
    }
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
    if (child.type === 'self_parameter') continue;
    if (child.type === 'parameter') count++;
  }
  // Rust has no default parameters or overloading
  return { parameterCount: count, requiredParameterCount: count };
}

/**
 * A parameter or argument type as an overload-narrowing slot: references and
 * lifetimes stripped (`&'a mut OneOf` → `OneOf`), `Self` read as the impl's
 * type, everything else kept exactly — unlike `normalizeRustTypeName`, which
 * collapses `Vec<Foo>` and `Option<Foo>` to `Foo` for receiver typing and would
 * make distinct signatures look equal here. `impl`/`dyn` types name no single
 * type: unknown (`''`), which narrowing skips.
 */
function rustSlotType(
  text: string,
  selfType: string | undefined,
  typeParameters: ReadonlySet<string>,
): string {
  let t = text.trim();
  while (t.startsWith('&')) t = t.slice(1).replace(/^\s*('\w+\s*)?(mut\s+)?/, '');
  // `impl Trait`, `dyn Trait` and a generic `T` each stand for many types.
  if (/^(impl|dyn)\b/.test(t) || typeParameters.has(t)) return '';
  t = t.replaceAll(/\s+/g, '');
  // `let x: _ = …` leaves the type to inference.
  if (t.length === 0 || t === '_') return '';
  if (/\bSelf\b/.test(t)) {
    if (selfType === undefined) return '';
    t = t.replaceAll(/\bSelf\b/g, selfType);
  }
  return t;
}

/** Generic parameter names declared by a fn and its enclosing impl. */
function rustTypeParameters(fnNode: SyntaxNode, implNode: SyntaxNode | null): Set<string> {
  const names = new Set<string>();
  for (const owner of [fnNode, implNode]) {
    for (const param of owner?.childForFieldName('type_parameters')?.namedChildren ?? []) {
      const name =
        param.type === 'type_identifier'
          ? param.text
          : (param.childForFieldName('name')?.text ??
            param.namedChildren.find((child) => child.type === 'type_identifier')?.text);
      if (name !== undefined) names.add(name);
    }
  }
  return names;
}

function implSelfType(implNode: SyntaxNode | null): string | undefined {
  const type = implNode?.childForFieldName('type')?.text.replaceAll(/\s+/g, '');
  return type === undefined || type.length === 0 ? undefined : type;
}

/** Declared slot types of a fn's parameters (receiver excluded), or undefined. */
function computeRustParameterTypes(
  fnNode: SyntaxNode,
  implNode: SyntaxNode | null,
): readonly string[] | undefined {
  const params = fnNode.childForFieldName('parameters');
  if (params === null) return undefined;
  const selfType = implSelfType(implNode);
  const generics = rustTypeParameters(fnNode, implNode);
  const types: string[] = [];
  for (const child of params.namedChildren) {
    if (child.type !== 'parameter') continue;
    types.push(rustSlotType(child.childForFieldName('type')?.text ?? '', selfType, generics));
  }
  return types.some((type) => type !== '') ? types : undefined;
}

/**
 * Same-file facts that type an argument expression: the variants of each
 * non-generic enum, and the declared return of each associated fn of a
 * non-generic inherent impl (`impl Type { fn list(..) -> Self }`).
 */
interface RustFileTypeFacts {
  /** Enum name → its variant names; null when two enums share the name. */
  readonly variants: ReadonlyMap<string, ReadonlySet<string> | null>;
  /** `Type::fn` → return slot type; '' when unknown or two such fns disagree. */
  readonly returns: ReadonlyMap<string, string>;
  /** Each block's `let` facts, by block start; filled on first use. */
  readonly letsByBlock: Map<number, RustBlockLets>;
  /**
   * Each `let`'s slot type once a call has resolved it, by statement start. It
   * reads only its block's earlier `let`s and the bindings around the block,
   * the same for every call the block holds, so `let x = x;` chains resolve
   * once instead of once per call.
   */
  readonly letTypes: Map<number, string>;
}

function collectRustFileTypeFacts(root: SyntaxNode): RustFileTypeFacts {
  const variants = new Map<string, ReadonlySet<string> | null>();
  const returns = new Map<string, string>();
  // Items live at the file level and in `mod` bodies.
  const scan = [root];
  for (let node = scan.pop(); node !== undefined; node = scan.pop()) {
    if (node.type === 'enum_item') recordEnumVariants(node, variants);
    if (node.type === 'impl_item') recordAssociatedReturns(node, returns);
    if (node.type === 'source_file' || node.type === 'mod_item' || node.type === 'declaration_list')
      scan.push(...node.namedChildren);
  }
  return { variants, returns, letsByBlock: new Map(), letTypes: new Map() };
}

/** A non-generic enum's variant names; a second enum of the name records null. */
function recordEnumVariants(
  enumNode: SyntaxNode,
  variants: Map<string, ReadonlySet<string> | null>,
): void {
  if (enumNode.childForFieldName('type_parameters') !== null) return;
  const name = enumNode.childForFieldName('name')?.text;
  if (name === undefined) return;
  const names = new Set<string>();
  for (const variant of enumNode.childForFieldName('body')?.namedChildren ?? []) {
    const variantName =
      variant.type === 'enum_variant' ? variant.childForFieldName('name')?.text : undefined;
    if (variantName !== undefined) names.add(variantName);
  }
  variants.set(name, variants.has(name) ? null : names);
}

/** Declared returns of a non-generic inherent impl's associated fns, by `Type::fn`. */
function recordAssociatedReturns(implNode: SyntaxNode, returns: Map<string, string>): void {
  if (
    implNode.childForFieldName('trait') !== null ||
    implNode.childForFieldName('type_parameters') !== null
  )
    return;
  const selfType = implNode.childForFieldName('type');
  if (selfType?.type !== 'type_identifier') return;
  for (const item of implNode.childForFieldName('body')?.namedChildren ?? []) {
    const name = item.type === 'function_item' ? item.childForFieldName('name')?.text : undefined;
    if (name === undefined) continue;
    const declared = item.childForFieldName('return_type');
    const type =
      declared === null
        ? ''
        : rustSlotType(declared.text, selfType.text, rustTypeParameters(item, implNode));
    const key = `${selfType.text}::${name}`;
    returns.set(key, returns.has(key) && returns.get(key) !== type ? '' : type);
  }
}

interface RustArgumentScope {
  readonly facts: RustFileTypeFacts;
  readonly selfType: string | undefined;
  readonly generics: ReadonlySet<string>;
  /** Slot type of each binding visible at the call; '' when unknown. */
  readonly declared: Map<string, string>;
}

/**
 * Names a pattern binds (over-approximated: every identifier in it, except in
 * a match arm's `if` guard, which only reads names).
 */
function rustPatternNames(pattern: SyntaxNode | null): string[] {
  const names: string[] = [];
  const scan = pattern === null ? [] : [pattern];
  for (let node = scan.pop(); node !== undefined; node = scan.pop()) {
    if (node.type === 'identifier' || node.type === 'shorthand_field_identifier')
      names.push(node.text);
    const guard = node.type === 'match_pattern' ? node.childForFieldName('condition') : null;
    for (const child of node.namedChildren) {
      if (guard?.startIndex !== child.startIndex) scan.push(child);
    }
  }
  return names;
}

/** The slot type `expr` evaluates to, as far as this file shows; '' when unknown. */
function rustExpressionSlotType(expr: SyntaxNode | null, scope: RustArgumentScope): string {
  while (expr?.type === 'reference_expression' || expr?.type === 'parenthesized_expression') {
    expr =
      expr.type === 'reference_expression'
        ? expr.childForFieldName('value')
        : (expr.namedChildren[0] ?? null);
  }
  if (expr === null) return '';
  switch (expr.type) {
    case 'self':
      return scope.selfType ?? '';
    case 'identifier':
      return scope.declared.get(expr.text) ?? '';
    case 'scoped_identifier':
      return rustVariantOwner(expr, scope);
    case 'struct_expression':
      return rustStructSlotType(expr, scope);
    case 'call_expression':
      return rustCallSlotType(expr, scope);
    default:
      return '';
  }
}

/** The type a path head names: a plain identifier, or `Self` in an impl. */
function rustTypeName(node: SyntaxNode | null, scope: RustArgumentScope): string | undefined {
  if (node?.text === 'Self') {
    return scope.selfType === undefined ? undefined : withoutTypeArguments(scope.selfType);
  }
  return node?.type === 'identifier' ? node.text : undefined;
}

/** `Type::Variant`: a variant of a same-file enum is a value of that enum. */
function rustVariantOwner(path: SyntaxNode | null, scope: RustArgumentScope): string {
  const owner = rustTypeName(path?.childForFieldName('path') ?? null, scope);
  const name = path?.childForFieldName('name')?.text;
  if (owner === undefined || name === undefined) return '';
  return scope.facts.variants.get(owner)?.has(name) === true ? owner : '';
}

/** `Type { … }` is a `Type`; `Enum::Variant { … }` an `Enum`. */
function rustStructSlotType(expr: SyntaxNode, scope: RustArgumentScope): string {
  const name = expr.childForFieldName('name');
  if (name?.type === 'scoped_type_identifier') return rustVariantOwner(name, scope);
  return name?.type === 'type_identifier'
    ? rustSlotType(name.text, scope.selfType, scope.generics)
    : '';
}

/** `Enum::Variant(…)`, `Type::f(…)` with a same-file declared return, or `x.clone()`. */
function rustCallSlotType(expr: SyntaxNode, scope: RustArgumentScope): string {
  const callee = expr.childForFieldName('function');
  if (callee?.type === 'scoped_identifier') {
    const variant = rustVariantOwner(callee, scope);
    const owner = rustTypeName(callee.childForFieldName('path'), scope);
    const name = callee.childForFieldName('name')?.text;
    if (variant !== '' || owner === undefined || name === undefined) return variant;
    return scope.facts.returns.get(`${owner}::${name}`) ?? '';
  }
  // `x.clone()` has `x`'s type.
  if (
    callee?.type === 'field_expression' &&
    callee.childForFieldName('field')?.text === 'clone' &&
    expr.childForFieldName('arguments')?.namedChildCount === 0
  )
    return rustExpressionSlotType(callee.childForFieldName('value'), scope);
  return '';
}

/**
 * Slot types of a call's arguments, as far as the enclosing fn and this file
 * show: typed parameters, `self`, the bindings in scope at the call (a `let`
 * annotation or its value's type; any other binder makes its names unknown),
 * enum variants, struct literals, same-file associated fn returns and
 * `.clone()`. Anything else is unknown (`''`). Undefined when no argument is
 * known.
 */
function computeRustArgumentTypes(
  callNode: SyntaxNode,
  facts: RustFileTypeFacts,
): readonly string[] | undefined {
  const args = callNode.childForFieldName('arguments');
  if (args === null || args.namedChildCount === 0) return undefined;
  let fnNode: SyntaxNode | null = callNode.parent;
  while (fnNode !== null && fnNode.type !== 'function_item') fnNode = fnNode.parent;
  if (fnNode === null) return undefined;
  const implNode = findEnclosingImpl(fnNode);
  const scope: RustArgumentScope = {
    facts,
    selfType: implSelfType(implNode),
    generics: rustTypeParameters(fnNode, implNode),
    declared: new Map(),
  };
  // Only names an argument reads need bindings: the `let`s that bind them,
  // and those their values read in turn. Most calls read none.
  const needed = new Set(args.namedChildren.flatMap(rustBindingReads));
  if (needed.size > 0) declareBindingsAt(callNode, fnNode, scope, needed);
  const types = args.namedChildren.map((arg) => rustExpressionSlotType(arg, scope));
  return types.some((type) => type !== '') ? types : undefined;
}

/**
 * Record in `scope` the types of the `needed` names at the call: the fn's
 * typed parameters, then the bindings in scope, applied in source order as
 * shadowing does (`let`s earlier in an enclosing block, binders around it).
 */
function declareBindingsAt(
  callNode: SyntaxNode,
  fnNode: SyntaxNode,
  scope: RustArgumentScope,
  needed: Set<string>,
): void {
  for (const param of fnNode.childForFieldName('parameters')?.namedChildren ?? []) {
    const pattern = param.childForFieldName('pattern');
    if (param.type === 'parameter' && pattern?.type === 'identifier') {
      scope.declared.set(pattern.text, rustAnnotatedSlot(param.childForFieldName('type'), scope));
    }
  }
  const bindings: RustBinding[] = [];
  for (let node = callNode.parent; node !== null && node !== fnNode; node = node.parent) {
    bindings.push(...rustBindersAround(node, callNode, scope, needed));
  }
  for (const binding of bindings.sort((a, b) => a.at - b.at)) binding.apply();
}

/**
 * The binding `expr`'s slot type reads (`x`, `&x`, `x.clone()`), as
 * {@link rustExpressionSlotType} does; none for any other expression.
 */
function rustBindingReads(expr: SyntaxNode | null): string[] {
  while (expr?.type === 'reference_expression' || expr?.type === 'parenthesized_expression') {
    expr =
      expr.type === 'reference_expression'
        ? expr.childForFieldName('value')
        : (expr.namedChildren[0] ?? null);
  }
  if (expr?.type === 'identifier') return [expr.text];
  const callee = expr?.type === 'call_expression' ? expr.childForFieldName('function') : null;
  return callee?.type === 'field_expression' &&
    callee.childForFieldName('field')?.text === 'clone' &&
    expr?.childForFieldName('arguments')?.namedChildCount === 0
    ? rustBindingReads(callee.childForFieldName('value'))
    : [];
}

/** A binder at source offset `at`; `apply` records its names' types in scope order. */
interface RustBinding {
  readonly at: number;
  readonly apply: () => void;
}

/** The slot type a type annotation names; '' without one. */
function rustAnnotatedSlot(type: SyntaxNode | null, scope: RustArgumentScope): string {
  return type === null ? '' : rustSlotType(type.text, scope.selfType, scope.generics);
}

/** A binder this inference cannot type: its names shadow outer types as unknown. */
function rustUnknownBinding(
  at: number,
  pattern: SyntaxNode | null,
  scope: RustArgumentScope,
): RustBinding {
  return {
    at,
    apply: () => {
      for (const name of rustPatternNames(pattern)) scope.declared.set(name, '');
    },
  };
}

/** What `node`, an ancestor of the call inside its fn, binds where the call is. */
function rustBindersAround(
  node: SyntaxNode,
  callNode: SyntaxNode,
  scope: RustArgumentScope,
  needed: Set<string>,
): readonly RustBinding[] {
  const holdsCall = (part: SyntaxNode | null): boolean =>
    part !== null && part.startIndex <= callNode.startIndex && callNode.endIndex <= part.endIndex;
  switch (node.type) {
    case 'block':
      return rustLetBindings(node, callNode, scope, needed);
    case 'closure_expression':
      return rustClosureBindings(node, scope);
    case 'for_expression':
      return holdsCall(node.childForFieldName('body'))
        ? [rustUnknownBinding(node.startIndex, node.childForFieldName('pattern'), scope)]
        : [];
    case 'match_arm':
      return [rustMatchArmBinding(node, scope)];
    case 'if_expression':
      return holdsCall(node.childForFieldName('consequence'))
        ? rustConditionBindings(node, scope)
        : [];
    case 'while_expression':
      return holdsCall(node.childForFieldName('body')) ? rustConditionBindings(node, scope) : [];
    default:
      return [];
  }
}

/** A block's `let`s in source order, with what each binds and reads. */
interface RustBlockLets {
  readonly lets: readonly SyntaxNode[];
  /** Name → ascending indices of the `let`s binding it. */
  readonly byName: ReadonlyMap<string, readonly number[]>;
  /** Per `let`: the bindings its type reads (none when annotated). */
  readonly reads: readonly (readonly string[])[];
}

function rustBlockLets(block: SyntaxNode, facts: RustFileTypeFacts): RustBlockLets {
  const cached = facts.letsByBlock.get(block.startIndex);
  if (cached !== undefined) return cached;
  const lets = block.namedChildren.filter((statement) => statement.type === 'let_declaration');
  const byName = new Map<string, number[]>();
  const reads = lets.map((statement, index) => {
    for (const name of new Set(rustPatternNames(statement.childForFieldName('pattern')))) {
      const indices = byName.get(name) ?? [];
      indices.push(index);
      byName.set(name, indices);
    }
    return statement.childForFieldName('type') === null
      ? rustBindingReads(statement.childForFieldName('value'))
      : [];
  });
  const entry = { lets, byName, reads };
  facts.letsByBlock.set(block.startIndex, entry);
  return entry;
}

/** How many of `values`, ascending by `key`, have a key below `limit`. */
function countBelow<T>(values: readonly T[], limit: number, key: (value: T) => number): number {
  let low = 0;
  for (let high = values.length; low < high; ) {
    const middle = (low + high) >>> 1;
    if (key(values[middle]!) < limit) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * `let`s of an enclosing block that end before the call and bind a `needed`
 * name, or a name one of those reads. Names no `let` here binds stay in
 * `needed` for the enclosing blocks; the block's facts are collected once, so
 * a block of n calls is no longer n² statement visits.
 */
function rustLetBindings(
  block: SyntaxNode,
  callNode: SyntaxNode,
  scope: RustArgumentScope,
  needed: Set<string>,
): RustBinding[] {
  const { lets, byName, reads } = rustBlockLets(block, scope.facts);
  // Statements do not overlap, so the lets ending before the call are a prefix.
  const before = countBelow(lets, callNode.startIndex + 1, (statement) => statement.endIndex);
  const kept = new Set<number>();
  const pending = [...needed].map((name) => ({ name, limit: before }));
  needed.clear();
  for (let item = pending.pop(); item !== undefined; item = pending.pop()) {
    const indices = byName.get(item.name) ?? [];
    const at = indices[countBelow(indices, item.limit, (index) => index) - 1];
    if (at === undefined) {
      needed.add(item.name);
      continue;
    }
    if (kept.has(at)) continue;
    kept.add(at);
    // A resolved `let` needs nothing it reads.
    if (scope.facts.letTypes.has(lets[at]!.startIndex)) continue;
    for (const name of reads[at]!) pending.push({ name, limit: at });
  }
  return [...kept].map((index) => rustLetBinding(lets[index]!, scope));
}

/** One `let`: its annotation, else its value's type at that point. */
function rustLetBinding(statement: SyntaxNode, scope: RustArgumentScope): RustBinding {
  const pattern = statement.childForFieldName('pattern');
  if (pattern?.type !== 'identifier')
    return rustUnknownBinding(statement.startIndex, pattern, scope);
  const type = statement.childForFieldName('type');
  const value = statement.childForFieldName('value');
  return {
    at: statement.startIndex,
    apply: () => {
      let slot = scope.facts.letTypes.get(statement.startIndex);
      if (slot === undefined) {
        slot =
          type === null ? rustExpressionSlotType(value, scope) : rustAnnotatedSlot(type, scope);
        scope.facts.letTypes.set(statement.startIndex, slot);
      }
      scope.declared.set(pattern.text, slot);
    },
  };
}

/** A closure's parameters: typed when annotated, unknown otherwise. */
function rustClosureBindings(closure: SyntaxNode, scope: RustArgumentScope): RustBinding[] {
  return (closure.childForFieldName('parameters')?.namedChildren ?? []).map((param) => {
    const pattern = param.type === 'parameter' ? param.childForFieldName('pattern') : param;
    const type = param.type === 'parameter' ? param.childForFieldName('type') : null;
    if (pattern?.type !== 'identifier' || type === null) {
      return rustUnknownBinding(closure.startIndex, pattern, scope);
    }
    return {
      at: closure.startIndex,
      apply: () => scope.declared.set(pattern.text, rustAnnotatedSlot(type, scope)),
    };
  });
}

/**
 * `match x { y => … }`: a lone binding takes the scrutinee's type. A
 * capitalized identifier is a unit variant or const by Rust convention.
 */
function rustMatchArmBinding(arm: SyntaxNode, scope: RustArgumentScope): RustBinding {
  const pattern = arm.childForFieldName('pattern');
  const guard = pattern?.childForFieldName('condition') ?? null;
  const [binding, ...rest] = pattern?.namedChildren ?? [];
  const scrutinee =
    arm.parent?.parent?.type === 'match_expression'
      ? arm.parent.parent.childForFieldName('value')
      : null;
  const whole =
    binding?.type === 'identifier' &&
    /^[a-z_]/.test(binding.text) &&
    rest.every((part) => part.startIndex === guard?.startIndex) &&
    scrutinee !== null;
  if (!whole) return rustUnknownBinding(arm.startIndex, pattern, scope);
  return {
    at: arm.startIndex,
    apply: () => scope.declared.set(binding.text, rustExpressionSlotType(scrutinee, scope)),
  };
}

/** The `let` patterns of an `if let` / `while let` condition. */
function rustConditionBindings(node: SyntaxNode, scope: RustArgumentScope): RustBinding[] {
  const bindings: RustBinding[] = [];
  const scan = [node.childForFieldName('condition')];
  for (let part = scan.pop(); part !== undefined && part !== null; part = scan.pop()) {
    if (part.type === 'let_condition') {
      bindings.push(rustUnknownBinding(part.startIndex, part.childForFieldName('pattern'), scope));
    } else scan.push(...part.namedChildren);
  }
  return bindings;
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
    if (child !== null) count++;
  }
  return count;
}
