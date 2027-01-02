// gitnexus/src/core/ingestion/class-extractors/configs/c-cpp.ts

import { SupportedLanguages } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import type { ClassExtractionConfig } from '../../class-types.js';
import {
  cppTemplateParameterName,
  mentionsBaseParameter,
} from '../../languages/cpp/template-parameters.js';
import { localIdentity } from '../../workers/callable-id.js';
import { normalizeQualifiedName } from '../../utils/qualified-name.js';
import { syntaxOffsets } from '../../utils/type-parameters.js';
import {
  extractTemplateArguments,
  stripTemplateArguments,
} from '../../utils/template-arguments.js';

const cppScopeNodeTypes = [
  'namespace_definition',
  'compound_statement',
  'class_specifier',
  'struct_specifier',
  'union_specifier',
];

const anonNsOrdinalByTree = new WeakMap<object, Map<number, number>>();

/** An unnamed `namespace { ... }` block. */
export const isCppAnonymousNamespace = (node: SyntaxNode): boolean =>
  node.type === 'namespace_definition' && !node.childForFieldName?.('name');

/**
 * Deterministic per-parent ordinal (`@anon1`, `@anon2`, ...) for unnamed
 * `namespace_definition` blocks. Disambiguates sibling anonymous namespaces
 * in one file without encoding shifting byte offsets into node IDs.
 */
export const cppAnonymousNamespaceSegment = (node: SyntaxNode): string => {
  const treeKey = node.tree as object | undefined;
  const cachedByTree = treeKey ? anonNsOrdinalByTree.get(treeKey) : undefined;
  const cachedOrdinal = cachedByTree?.get(node.startIndex);
  if (cachedOrdinal !== undefined) return `@anon${cachedOrdinal}`;

  const parent = node.parent;
  let ordinal = 1;
  if (parent) {
    let treeMap = cachedByTree;
    if (treeKey && !treeMap) {
      treeMap = new Map<number, number>();
      anonNsOrdinalByTree.set(treeKey, treeMap);
    }
    let seen = 0;
    for (const sibling of parent.namedChildren ?? []) {
      if (isCppAnonymousNamespace(sibling)) {
        seen += 1;
        treeMap?.set(sibling.startIndex, seen);
        if (sibling.startIndex === node.startIndex) ordinal = seen;
      }
    }
  }
  return `@anon${ordinal}`;
};

function shouldSkipCppTemplateDuplicateCapture(
  captureMap: Record<string, { text: string } | undefined>,
  definitionName: string | undefined,
  capturedName: string | undefined,
): boolean {
  if (captureMap['template-arguments'] !== undefined) return false;
  if (!definitionName) return false;
  const argsFromDefinitionName = extractTemplateArguments(definitionName);
  if (argsFromDefinitionName === undefined) return false;
  const argsFromCaptureName = capturedName ? extractTemplateArguments(capturedName) : undefined;
  // Generic class capture emits only `List`, while the specialization-aware
  // capture emits `List` + `@declaration.template-arguments`. Skip the former
  // when the declaration name itself is templated to avoid duplicate class defs.
  return argsFromCaptureName === undefined;
}

function extractCppTemplateArgumentsWithFallback(
  captureMap: Record<string, { text: string } | undefined>,
  definitionName: string | undefined,
  capturedName: string | undefined,
): string[] | undefined {
  return (
    (captureMap['template-arguments']
      ? extractTemplateArguments(captureMap['template-arguments'].text)
      : undefined) ??
    (definitionName ? extractTemplateArguments(definitionName) : undefined) ??
    (capturedName ? extractTemplateArguments(capturedName) : undefined)
  );
}

export const cClassConfig: ClassExtractionConfig = {
  language: SupportedLanguages.C,
  typeDeclarationNodes: ['struct_specifier', 'enum_specifier'],
};

const typedefOwners = new WeakMap<SyntaxNode['tree'], Map<number, SyntaxNode | null>>();

// Use the first direct declarator to group members of an unnamed type.
// For a cv-qualified typedef this is a graph identity only. The qualified
// name does not give the unnamed type a linkage name ([dcl.typedef]).
// Cache the common specifier so long declarator lists need only one scan.
export function cppTypedefOwner(node: SyntaxNode | null | undefined): SyntaxNode | undefined {
  if (
    node?.type !== 'union_specifier' &&
    node?.type !== 'class_specifier' &&
    node?.type !== 'struct_specifier' &&
    node?.type !== 'enum_specifier'
  )
    return;
  const parent = node.parent;
  if (parent?.type !== 'type_definition' || node.childForFieldName('name')) return;
  let owners = typedefOwners.get(node.tree);
  if (!owners) {
    owners = new Map();
    typedefOwners.set(node.tree, owners);
  }
  const cached = owners.get(node.id);
  if (cached !== undefined) return cached ?? undefined;
  const owner = parent.namedChildren.find((child) => child.type === 'type_identifier');
  owners.set(node.id, owner ?? null);
  return owner;
}

// A leading :: follows a delimiter or a cv qualifier rather than a name.
function globalSeparator(text: string) {
  const before = text.trimEnd();
  if (/(?<!\p{XID_Continue})(?:const|volatile)$/u.test(before)) return ' ';
  return /[\p{XID_Continue}>]$/u.test(before) ? '.' : '';
}

// A partial specialization can hide N in N::value. An out-of-line
// member template's parameters need not occur in the owner at all.
function templateShadowsOwner(scope: SyntaxNode, detachedOwner?: string) {
  for (const param of scope.childForFieldName('parameters')?.namedChildren ?? []) {
    if (param.type === 'comment') continue;
    if (!detachedOwner) return true;
    const name = cppTemplateParameterName(param);
    if (name && mentionsBaseParameter(detachedOwner, name)) return true;
  }
  return false;
}

export function cppHasGlobalLookup(node: SyntaxNode, detachedOwner?: string) {
  for (let scope = node.parent; scope; scope = scope.parent) {
    if (cppScopeNodeTypes.includes(scope.type)) return false;
    if (scope.type === 'template_declaration' && templateShadowsOwner(scope, detachedOwner))
      return false;
  }
  return true;
}

// Nested declarations and out-of-line definitions share the same enclosing
// scope key. Keep words separate in template arguments, even as N::T becomes N.T.
// A literal argument keeps its own ::, so Box<"::"[0]> differs from Box<"."[0]>.
// For a template at global scope, ::ns::Tag and ns::Tag name the same type.
// Inside a namespace a nearer ns can hide the global one, so keep them apart.
// A member access keeps a space, so Box<X.value> differs from Box<X::value>.
export function cppEnclosingTypeSegment(
  text: string,
  args: readonly string[] | undefined = extractTemplateArguments(text),
  atGlobalScope = false,
): string {
  if (!args) return normalizeQualifiedName(text);
  const name = stripTemplateArguments(text).trim();
  const written = args.map((arg) => enclosingArgument(arg, atGlobalScope));
  return `${name}<${written.join(',')}>`;
}

interface Bracket {
  /** The end of the lambda introducer or subscript that precedes this text. */
  introducer?: number;
  /** Whether a parameter list follows the introducer, so that it is not a subscript. */
  isLambda?: boolean;
  /** For a brace, where it starts and the introducer it can belong to. */
  readonly body?: {
    readonly start: number;
    readonly introducer: number;
    readonly isLambda?: boolean;
  };
  /** Whether this is the template parameter list of a lambda. */
  readonly template?: boolean;
  /** Open template lists inside that one. */
  angles: number;
}

// A lambda can shadow a global in its parameter lists and its body. A subscript
// followed by a braced initializer has neither parameters nor a statement, and
// cannot introduce a local binding.
class LambdaScanner {
  /** From each introducer to the end of its body, without nested lambdas. */
  readonly ranges: (readonly [start: number, end: number])[] = [];
  private readonly outer: Bracket[] = [];
  private bracket: Bracket = { angles: 0 };
  private statement = -1;

  scan(ch: string, at: number) {
    const { introducer, template, angles } = this.bracket;
    if ('([{'.includes(ch) || (ch === '<' && introducer !== undefined)) this.open(ch, at);
    else if (')]}'.includes(ch)) this.close(ch, at);
    else if (ch === '>' && template && !angles) {
      this.leave();
      this.bracket.isLambda = true;
    } else if (ch === ';') this.statement = at;
    else this.scanHeader(ch);
  }

  private open(ch: string, start: number) {
    const { introducer, isLambda } = this.bracket;
    const body =
      ch === '{' && introducer !== undefined ? { start, introducer, isLambda } : undefined;
    this.outer.push(this.bracket);
    this.bracket = { angles: 0, body, template: ch === '<' };
  }

  private leave() {
    const { body } = this.bracket;
    this.bracket = this.outer.pop() ?? { angles: 0 };
    return body;
  }

  private close(ch: string, at: number) {
    // A < that is still open was a comparison.
    while (this.bracket.template) this.leave();
    const body = this.leave();
    if (ch !== ')') this.bracket.introducer = ch === ']' ? at : undefined;
    this.bracket.isLambda = ch === ')' && this.bracket.introducer !== undefined;
    if (!body || (!body.isLambda && this.statement < body.start)) return;
    // An enclosing lambda ends after the ones inside it, and replaces them.
    while ((this.ranges.at(-1)?.[0] ?? -1) > body.introducer) this.ranges.pop();
    this.ranges.push([body.introducer, at]);
  }

  /** Between an introducer and its body there are only parameters, specifiers and types.
   * The scan leaves out the arrow before a return type. */
  private scanHeader(ch: string) {
    if (ch === '<') this.bracket.angles++;
    else if (ch === '>' && this.bracket.angles) this.bracket.angles--;
    else if (!/[\s\p{XID_Continue}:*&|!-]/u.test(ch)) this.bracket.introducer = undefined;
  }
}

/** Whether an offset is in a lambda. Ask for the offsets in ascending order. */
function insideLambda(written: string) {
  const scanner = new LambdaScanner();
  if (written.includes(']') && written.includes('{'))
    for (const i of syntaxOffsets(written)) scanner.scan(written[i], i);
  const { ranges } = scanner;
  let next = 0;
  return (i: number) => {
    while (next < ranges.length && ranges[next][1] < i) next++;
    return next < ranges.length && ranges[next][0] < i;
  };
}

function enclosingArgument(written: string, atGlobalScope: boolean) {
  if (!written.includes('::') && !written.includes('.')) return written;
  let segment = '';
  let end = 0;
  const isInLambda = insideLambda(written);
  for (const i of syntaxOffsets(written)) {
    if (i < end) continue;
    const inLambda = isInLambda(i);
    const [separator] = /^(?:::|\.(?=[_\p{XID_Start}]))/u.exec(written.slice(i, i + 3)) ?? [];
    if (!separator) continue;
    const before = written.slice(end, i);
    const joint = globalSeparator(before);
    const scope = atGlobalScope && !inLambda ? joint : '.';
    // "N ::T" is N::T.
    segment += (joint === '.' ? before.trimEnd() : before) + (separator === '.' ? ' .' : scope);
    end = i + separator.length;
  }
  return segment + written.slice(end);
}

export const cppClassConfig: ClassExtractionConfig = {
  language: SupportedLanguages.CPlusPlus,
  typeDeclarationNodes: [
    'class_specifier',
    'struct_specifier',
    'union_specifier',
    'enum_specifier',
  ],
  extractType: (node) => (node.type === 'union_specifier' ? 'Union' : undefined),
  // #1995: `union_specifier` is included so a type nested in a NAMED union
  // (`union U1 { struct Inner {...} }`) qualifies as `U1.Inner`. A typedef can
  // also name a union. Anonymous unions without a typedef still inject
  // their members into the enclosing scope. C uses the
  // separate cClassConfig (no qualifiedNodeId), so it is intentionally untouched.
  ancestorScopeNodeTypes: cppScopeNodeTypes,
  // #1978: key nested-type nodes by their fully-qualified path (Outer.Inner) so
  // same-tail nested types in one TU stay distinct instead of silently merging.
  qualifiedNodeId: true,
  qualifiedMemberIds: true,
  // #1995: anonymous namespaces have no `name` child, so the generic scope walker
  // drops them (empty segment) and two `namespace { struct Inner {} }` blocks in one
  // TU collapse onto a single `Inner` node. Give each anonymous namespace_definition
  // a deterministic per-parent ordinal (`@anon1`, `@anon2`, ... — stable across the
  // sequential and worker full-file parses and across edits above the block) so the
  // nested types stay distinct.
  // A block anchors both the forward declaration and definition of a local
  // class. Its methods must not merge into a same-named outer class.
  extractScopeSegments: (node) => {
    if (node.type === 'compound_statement') return [localIdentity(node, 'block')];
    const owner = cppTypedefOwner(node);
    if (owner) return [owner.text];
    const name = node.childForFieldName?.('name');
    if (name?.type === 'template_type')
      return [cppEnclosingTypeSegment(name.text, undefined, cppHasGlobalLookup(node))];
    return isCppAnonymousNamespace(node) ? [cppAnonymousNamespaceSegment(node)] : undefined;
  },
  extractName: (node) => {
    const nameNode = node.childForFieldName?.('name');
    if (!nameNode) return cppTypedefOwner(node)?.text;
    if (nameNode.type !== 'template_type') return undefined;
    return stripTemplateArguments(nameNode.text);
  },
  extractTemplateArguments: (node) => {
    const nameNode = node.childForFieldName?.('name');
    if (!nameNode || nameNode.type !== 'template_type') return undefined;
    return extractTemplateArguments(nameNode.text);
  },
  shouldSkipClassCapture: ({ captureMap, definitionNode, nameNode }) =>
    shouldSkipCppTemplateDuplicateCapture(
      captureMap,
      definitionNode?.childForFieldName?.('name')?.text,
      nameNode?.text,
    ),
  extractTemplateArgumentsFromCapture: ({ captureMap, definitionNode, nameNode }) =>
    extractCppTemplateArgumentsWithFallback(
      captureMap,
      definitionNode?.childForFieldName?.('name')?.text,
      nameNode?.text,
    ),
};
