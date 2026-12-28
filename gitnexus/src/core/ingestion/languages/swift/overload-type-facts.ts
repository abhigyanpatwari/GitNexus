/**
 * What one file shows about types, for picking between same-arity overloads
 * by the argument types written in source (#4571). Gathered by one walk of the
 * syntax tree, without type inference:
 *
 * - which declarations a spelling can name. Every nominal type, typealias,
 *   associated type and generic parameter counts, and so does every
 *   identifier that starts with an uppercase letter, unless it is a callee or
 *   the target of a member access. A binding of any form (a `let`, a `for`
 *   or `if let` pattern, a `case` pattern, a capture list, a parameter, a
 *   function, an enum case) can make `LogA()` call a value rather than build
 *   a `LogA`, so binding forms are not listed one by one. A type or
 *   typealias declared at file scope, neither `private` nor `fileprivate`, is
 *   what its name means in every file of the module, ahead of any imported
 *   type of that name (`global`);
 * - what an initializer call builds: whether a type is generic, what it
 *   inherits, which types or protocols have a failable initializer, what each
 *   typealias stands for, and which types may have members the walk does not
 *   see (`open`): an attribute other than a known built-in on the type, on an
 *   extension of it or on a member may be a macro, and so may a freestanding
 *   macro in its body;
 * - how candidates rank: each function's written parameter and result types,
 *   and the traits that change Swift's ranking;
 * - how a value was declared: with a written type, or by an initializer call;
 * - what each member call passes: its labels, and the identifier or
 *   initializer call that is each argument. A call in a declaration's header,
 *   such as a default argument, is left out: Swift reads it outside the
 *   declaration, where its parameters are not in scope.
 *
 * Functions, values and calls also record the innermost type, or extended
 * type, whose body holds them (`in`): name lookup there meets that type's
 * members, inherited ones included. A file with a parse error records only
 * names and the facts that can rule a type out, since what it declares is not
 * fully known.
 *
 * The facts travel on the capture side channel, so worker runs and
 * parse-cache replays see the same facts.
 */
import { compareCodeUnits } from '../../../../lib/utils.js';
import { swiftMethodConfig } from '../../method-extractors/configs/swift.js';
import type { ParameterInfo } from '../../method-types.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { swiftDeclaredAccess } from './declared-access.js';
import { canonicalName, startsUppercase } from './identifiers.js';
import { isStaticMember, LITERAL_TYPES } from './name-facts.js';

export type SwiftNominalKind = 'class' | 'struct' | 'enum' | 'actor' | 'protocol';

export interface SwiftNominalFact {
  readonly name: string;
  readonly kind: SwiftNominalKind;
  /** The line its declaration starts on. */
  readonly line: number;
  /** Declares type parameters, or is nested in a declaration that does. */
  readonly generic?: true;
  /** The innermost type, or extended type, whose body holds it, also through
   *  a function; empty for one the walk cannot name. */
  readonly outer?: string;
  /** The names its inheritance clause lists, in order. */
  readonly inherits?: readonly string[];
}

export interface SwiftDeclarationFact {
  /** Internal parameter names. */
  readonly names: readonly string[];
  /** Parameter types as written, spacing normalized: `LogA`, `inout LogA`, `LogA !`. */
  readonly types: readonly string[];
  /** The written result type; empty when there is none. */
  readonly result: string;
  /** The type, or extended type, whose body declares it. */
  readonly owner?: string;
  /** The innermost type, or extended type, whose body holds it. */
  readonly in?: string;
  /** Declared `private`: only the owner's body and its extensions in the same
   *  file can call it. */
  readonly private?: true;
  readonly isStatic?: true;
  readonly mutating?: true;
  /** `throws`, `rethrows` or a typed `throws(E)`, as written. */
  readonly throws?: string;
  readonly async?: true;
  /** Swift may rank it by something these facts do not model: generic parameters,
   *  an attribute or modifier, or a generic, constrained, protocol or
   *  local context. */
  readonly opaque?: true;
}

export interface SwiftValueFact {
  readonly name: string;
  /** The written type annotation. */
  readonly type?: string;
  /** The type an initializer call `T(...)` builds, when there is no annotation. */
  readonly constructs?: string;
  /** The innermost type, or extended type, whose body holds it. */
  readonly in?: string;
  /** For a local: where Swift lets it be named, from its declaration to the
   *  end of the block that holds it, as start and end line and column. */
  readonly visible?: readonly [number, number, number, number];
}

export interface SwiftArgumentFact {
  readonly name?: string;
  readonly constructs?: string;
  /** For a name: how many times the declaration holding the call may bind it. */
  readonly bound?: number;
}

export interface SwiftCallFact {
  readonly labels: readonly string[];
  readonly args: readonly SwiftArgumentFact[];
  /** The receiver, when it is a plain name. */
  readonly receiver?: SwiftArgumentFact;
  /** The top-level or member declaration holding the call: its start and end
   *  line and column. */
  readonly region?: readonly [number, number, number, number];
  /** The innermost type, or extended type, whose body holds it. */
  readonly in?: string;
}

export interface SwiftResultContext {
  readonly type: string;
  readonly awaited?: true;
  /** Syntax kinds only, recorded when every argument is a literal. */
  readonly literals?: readonly string[];
}

export interface SwiftOverloadTypeFacts {
  /** Each name a spelling could refer to, with how often the file declares it. */
  readonly names: readonly (readonly [string, number])[];
  /** Types, protocols and typealiases declared at file scope, neither
   *  `private` nor `fileprivate`; none for a file with a parse error. */
  readonly global: readonly string[];
  readonly nominals: readonly SwiftNominalFact[];
  /** Extensions: the extended type, then the names its inheritance clause lists. */
  readonly extensions: readonly (readonly string[])[];
  /** Qualified names that extensions and inheritance clauses write, which the
   *  facts read by their last component: the first component, then the
   *  extended type or the type whose clause lists the name. Unless the first
   *  component is a type of the project, the name may be a type of another
   *  module (`extension Foundation.Data`, `struct Bag: Swift.Sequence`). */
  readonly qualified?: readonly (readonly [string, string])[];
  /** Typealiases: the alias, then every type name on its right. */
  readonly aliases: readonly (readonly string[])[];
  /** Typealias names a parse error may hide the declaration of. */
  readonly hiddenAliases?: readonly string[];
  /** Types and protocols with a failable initializer, in their body or an extension. */
  readonly failable: readonly string[];
  /** Types and extended types that may have members, initializers or
   *  conformances the facts do not see. */
  readonly open: readonly string[];
  /** Methods each type, or extended type, declares in its body or an
   *  extension body: the type, then one base name per method. Protocol
   *  requirements are left out. An extension the walk cannot place is
   *  listed under the empty name. */
  readonly methods: readonly (readonly string[])[];
  /** The same for static and class methods alone. */
  readonly statics: readonly (readonly string[])[];
  /** The same for other members, one name per declaration: properties, enum
   *  cases, member types and typealiases. */
  readonly fields: readonly (readonly string[])[];
  /** The file's import declarations as written. */
  readonly imports: readonly string[];
  /** For a file with a parse error, every name it mentions: it may declare
   *  any of them, as a member of any type. */
  readonly hidden?: readonly string[];
  /** Callables with written parameters or a written result, by declaration start. */
  readonly declarations: Readonly<Record<string, SwiftDeclarationFact>>;
  /** Result required by a direct return or typed initializer, by full call range.
   * A nested call can share the start of a chain without sharing its result. */
  readonly expectedResults?: Readonly<Record<string, string | SwiftResultContext>>;
  /** Single-name value declarations, by declaration start. */
  readonly values: Readonly<Record<string, SwiftValueFact>>;
  /** The same declarations by declaration end. A local that shadows a
   *  parameter opens a scope where its declaration ends. */
  readonly shadows: Readonly<Record<string, SwiftValueFact>>;
  /** Member calls with at least one identifier or initializer-call argument, by call range. */
  readonly calls: Readonly<Record<string, SwiftCallFact>>;
  /** For each method a type or extension body declares, by declaration start:
   *  what its graph node id adds after the method's name. Methods of one name
   *  and type in one file share a node when this is the same. */
  readonly nodes: Readonly<Record<string, string>>;
  /** The file has a parse error: its functions, values and calls are not recorded. */
  readonly incomplete?: true;
  /** A freestanding macro at file scope may declare any name. */
  readonly macros?: true;
}

/** Attributes that leave how Swift ranks a member unchanged. */
const NEUTRAL_ATTRIBUTES: ReadonlySet<string> = new Set([
  'discardableResult',
  'frozen',
  'inlinable',
  'inline',
  'nonobjc',
  'objc',
  'objcMembers',
  'usableFromInline',
]);

/** Built-in attributes, which add no members, initializers or conformances.
 *  Any other attribute may be a macro. */
const BUILT_IN_ATTRIBUTES: ReadonlySet<string> = new Set([
  ...NEUTRAL_ATTRIBUTES,
  'available',
  'IBAction',
  'IBInspectable',
  'IBOutlet',
  'IBSegueAction',
  'MainActor',
  'NSManaged',
  'preconcurrency',
]);

/** Freestanding macros that declare nothing a name can reach: previews, and
 *  the expectations of Swift Testing. */
const DECLARING_NOTHING: ReadonlySet<string> = new Set([
  'Preview',
  '_sourceLocation',
  'sourceLocation',
  'expect',
  'require',
]);

const NOMINAL_KINDS: ReadonlySet<string> = new Set(['class', 'struct', 'enum', 'actor']);

const TYPE_BODIES: ReadonlySet<string> = new Set([
  'class_body',
  'enum_class_body',
  'protocol_body',
]);

/** Named nodes the walk reads. Identifiers are read from the cursor alone. */
const READ: ReadonlySet<string> = new Set([
  'ERROR',
  'associatedtype_declaration',
  'attribute',
  'call_expression',
  'class_declaration',
  'enum_entry',
  'function_declaration',
  'import_declaration',
  'init_declaration',
  'lambda_literal',
  'macro_invocation',
  'property_declaration',
  'protocol_declaration',
  'protocol_function_declaration',
  'type_parameter',
  'typealias_declaration',
]);

/** Accessors that can name the value they receive: `willSet(next)`. */
const ACCESSOR_KEYWORDS: ReadonlySet<string> = new Set(['willSet', 'didSet', 'set']);

/** Declarations with a header, where a default argument can sit. Swift reads
 *  the header outside the declaration, where its parameters are not in
 *  scope, though the scope model reaches them from every name in it. */
const HEADERS: ReadonlySet<string> = new Set([
  'enum_entry',
  'function_declaration',
  'init_declaration',
  'macro_declaration',
  'protocol_function_declaration',
  'subscript_declaration',
]);

/** The bodies of those declarations, which are not part of the header. */
const HEADER_BODIES: ReadonlySet<string> = new Set(['computed_property', 'function_body']);
// Only these blocks can contain a return from the current function.
// Do not cross an expression, closure, accessor or nested declaration.
const RETURN_BLOCKS = new Set([
  'statements',
  'if_statement',
  'guard_statement',
  'switch_statement',
  'switch_entry',
  'for_statement',
  'while_statement',
  'repeat_while_statement',
  'do_statement',
  'catch_block',
]);

/** A value-position branch passes its context only to single-expression arms.
 * Conditions, switch subjects and patterns have their own expected types. */
function branchValues(branch: SyntaxNode): SyntaxNode[] {
  const children = branch.namedChildren;
  const isIf = branch.type === 'if_statement';
  if (isIf && !children.some((child) => child.type === 'else')) return [];
  const arms = isIf
    ? children
    : children
        .filter((child) => child.type === 'switch_entry')
        .flatMap((entry) => entry.namedChildren);
  const values: SyntaxNode[] = [];
  for (const arm of arms) {
    if (isIf && arm.type === 'if_statement') values.push(arm);
    if (arm.type !== 'statements') continue;
    const statements = arm.namedChildren.filter((child) => !child.isExtra);
    if (statements.length === 1) values.push(statements[0]);
  }
  return values;
}

/** Bodies whose declarations are members of a type or extended type. A
 *  protocol body holds requirements, which a conforming type satisfies with
 *  members it declares or inherits. */
const MEMBER_BODIES: ReadonlySet<string> = new Set(['class_body', 'enum_class_body']);

/** Parents of an identifier that only refers to a declaration: the callee of
 *  a call and the target of a member access. */
const REFERENCE_PARENTS: ReadonlySet<string> = new Set([
  'call_expression',
  'navigation_expression',
]);

/** Parents of an identifier that cannot bind it: a callee, the target or
 *  member of a member access, an argument and an argument label. Every other
 *  identifier may bind its name, whatever the binding form. */
const NON_BINDING_PARENTS: ReadonlySet<string> = new Set([
  ...REFERENCE_PARENTS,
  'navigation_suffix',
  'value_argument',
  'value_argument_label',
]);

/** A declaration whose body is being walked. */
interface Frame {
  readonly kind: 'type' | 'callable';
  /** For a type: its name, or the extended type's. */
  readonly name?: string;
  /** For a type: where its declaration, or the extension, starts. */
  readonly body?: string;
  /** The innermost type, or extended type, whose body holds this one's body;
   *  empty for a type the walk cannot name. */
  readonly context?: string;
  /** This declaration or an enclosing one declares type parameters. */
  readonly generic: boolean;
  /** Members of this type may rank by something the facts do not model. */
  readonly opaque: boolean;
}

interface Signature {
  readonly parameters: readonly SyntaxNode[];
  readonly modifiers?: SyntaxNode;
  readonly throws?: string;
  readonly result: string;
  readonly typeParameters: boolean;
  readonly async: boolean;
  /** A `where` clause or an attribute outside `modifiers`, such as
   *  a property wrapper on a parameter (`@W _ x: T`). */
  readonly opaque: boolean;
  /** `init?` or `init!`. */
  readonly failable: boolean;
}

export function swiftPositionKey(line: number, column: number): string {
  return `${line}:${column}`;
}

export function swiftRangeKey(range: {
  readonly startLine: number;
  readonly startCol: number;
  readonly endLine: number;
  readonly endCol: number;
}): string {
  return `${range.startLine}:${range.startCol}-${range.endLine}:${range.endCol}`;
}

const startKey = (node: SyntaxNode): string =>
  swiftPositionKey(node.startPosition.row + 1, node.startPosition.column);

const endKey = (node: SyntaxNode): string =>
  swiftPositionKey(node.endPosition.row + 1, node.endPosition.column);

function callRangeKey(node: SyntaxNode): string {
  return swiftRangeKey({
    startLine: node.startPosition.row + 1,
    startCol: node.startPosition.column,
    endLine: node.endPosition.row + 1,
    endCol: node.endPosition.column,
  });
}

const spaced = (text: string): string => text.replace(/\s+/g, ' ');

/** The written text of the children after `token`, spacing normalized. */
function textAfter(node: SyntaxNode, token: string): string | undefined {
  const index = node.children.findIndex((child) => child.type === token);
  if (index < 0) return undefined;
  const parts = node.children.slice(index + 1).filter((child) => !child.isExtra);
  const text = spaced(parts.map((child) => child.text).join(' ')).trim();
  return text === '' ? undefined : text;
}

function attributeName(attribute: SyntaxNode): string {
  return attribute.namedChildren.find((child) => child.type === 'user_type')?.text ?? '';
}

/** The attributes of a `modifiers` node: whether one may change how members
 *  rank, and whether one may be a macro. */
function readAttributes(modifiers: SyntaxNode): { ranked: boolean; unseen: boolean } {
  let ranked = false;
  let unseen = false;
  for (const modifier of modifiers.namedChildren) {
    if (modifier.type !== 'attribute') continue;
    const name = attributeName(modifier);
    if (!NEUTRAL_ATTRIBUTES.has(name)) ranked = true;
    if (!BUILT_IN_ATTRIBUTES.has(name)) unseen = true;
  }
  return { ranked, unseen };
}

/** A modifier that can change how Swift ranks a function, other than the
 *  static and mutating traits the facts record. */
function isRankingModifier(modifier: SyntaxNode): boolean {
  switch (modifier.type) {
    case 'visibility_modifier':
    case 'inheritance_modifier':
    case 'mutation_modifier':
      return false;
    case 'member_modifier':
      return modifier.text !== 'override';
    case 'property_modifier':
      return modifier.text !== 'static' && modifier.text !== 'class';
    case 'attribute':
      return !NEUTRAL_ATTRIBUTES.has(attributeName(modifier));
    default:
      return !modifier.isExtra;
  }
}

/** The last component of a written type: `Outer.LogA` is `LogA`. */
function lastTypeName(type: SyntaxNode | undefined): string | undefined {
  const parts = type?.namedChildren ?? [];
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i];
    if (part?.type === 'type_identifier') return canonicalName(part.text);
  }
  return undefined;
}

/** The first component of a qualified written type: `Swift.Sequence` has `Swift`. */
function typeQualifier(type: SyntaxNode | undefined): string | undefined {
  const parts = type?.namedChildren.filter((child) => child.type === 'type_identifier') ?? [];
  const [first] = parts;
  return parts.length > 1 && first !== undefined ? canonicalName(first.text) : undefined;
}

/** `T(...)`: the simple UpperCamelCase callee of an initializer call. */
export function swiftConstructedType(value: SyntaxNode | null | undefined): string | undefined {
  if (value?.type !== 'call_expression') return undefined;
  const [callee, suffix] = value.namedChildren;
  if (callee?.type !== 'simple_identifier' || suffix?.type !== 'call_suffix') return undefined;
  return startsUppercase(callee.text) ? canonicalName(callee.text) : undefined;
}

function argumentFact(value: SyntaxNode | null): SwiftArgumentFact {
  if (value?.type === 'simple_identifier') return { name: canonicalName(value.text) };
  const constructs = swiftConstructedType(value);
  return constructs === undefined ? {} : { constructs };
}

interface MemberCall {
  readonly labels: readonly string[];
  readonly args: readonly SwiftArgumentFact[];
  readonly receiver?: string;
}

function callArguments(suffix: SyntaxNode | null | undefined) {
  if (suffix?.type !== 'call_suffix' || suffix.hasError) return undefined;
  const parts = suffix.namedChildren.filter((child) => !child.isExtra);
  if (parts.length !== 1 || parts[0]?.type !== 'value_arguments') return undefined;
  return parts[0].namedChildren.filter((child) => child.type === 'value_argument');
}

/** Labels as `captureSwiftArgumentLabels` reads them, the receiver when it is
 *  a plain name, and each argument's evidence. */
function memberCall(call: SyntaxNode): MemberCall | undefined {
  const [callee, suffix] = call.namedChildren;
  if (callee?.type !== 'navigation_expression') return undefined;
  const values = callArguments(suffix);
  if (!values) return undefined;
  const args = values.map((arg) => argumentFact(arg.childForFieldName('value')));
  if (!args.some((arg) => arg.name !== undefined || arg.constructs !== undefined)) return undefined;
  const labels = values.map((arg) => canonicalName(arg.childForFieldName('name')?.text ?? ''));
  const target = callee.namedChildren.find((child) => !child.isExtra);
  return target?.type === 'simple_identifier'
    ? { labels, args, receiver: canonicalName(target.text) }
    : { labels, args };
}

/** A top-level or member declaration, and how often it may bind each name. */
interface Region {
  readonly range: readonly [number, number, number, number];
  readonly bindings: Map<string, number>;
}

/** A call's facts, with how often its declaration may bind each name it reads. */
function withBindings(
  call: MemberCall & { readonly in?: string; readonly region?: Region },
): SwiftCallFact {
  const { region } = call;
  const bind = (fact: SwiftArgumentFact): SwiftArgumentFact =>
    region === undefined || fact.name === undefined
      ? fact
      : { ...fact, bound: region.bindings.get(fact.name) ?? 0 };
  return {
    labels: call.labels,
    args: call.args.map(bind),
    ...(call.receiver === undefined ? {} : { receiver: bind({ name: call.receiver }) }),
    ...(region === undefined ? {} : { region: region.range }),
    ...(call.in === undefined ? {} : { in: call.in }),
  };
}

function writtenParameters(signature: Signature) {
  if (!signature.parameters.length && !signature.result) return;
  const names: string[] = [];
  const types: string[] = [];
  for (const parameter of signature.parameters) {
    const name = parameter.childForFieldName('name');
    // The grammar places the default initializer beside the parameter.
    const type = textAfter(parameter, ':');
    if (name === null || name.isMissing || type === undefined) return;
    names.push(canonicalName(name.text));
    types.push(type);
  }
  return { names, types };
}

/** A `weak` variable holds an Optional, whatever its initializer builds. */
const isWeak = (node: SyntaxNode): boolean =>
  node.type === 'ownership_modifier' && node.text === 'weak';

function obscuresValueType(child: SyntaxNode): boolean {
  if (child.type === 'modifiers') {
    return readAttributes(child).unseen || child.namedChildren.some(isWeak);
  }
  // Local declarations can have an attribute or ownership outside a modifiers node.
  if (child.type === 'attribute') return !BUILT_IN_ATTRIBUTES.has(attributeName(child));
  return isWeak(child);
}

function singleValueBinding(declaration: SyntaxNode) {
  let pattern: SyntaxNode | undefined;
  let annotation: SyntaxNode | undefined;
  let value: SyntaxNode | undefined;
  let afterEquals = false;
  for (const child of declaration.children) {
    if (afterEquals) {
      if (child.isExtra) continue;
      value = child;
      afterEquals = false;
    }
    if (obscuresValueType(child)) return undefined;
    switch (child.type) {
      case 'pattern':
        if (pattern) return undefined;
        pattern = child;
        break;
      case 'type_annotation':
        annotation ??= child;
        break;
      case '=':
        afterEquals = value === undefined;
        break;
    }
  }
  const names = pattern?.namedChildren ?? [];
  const [id] = names;
  if (names.length !== 1 || id?.type !== 'simple_identifier') return undefined;
  return { name: canonicalName(id.text), annotation, value };
}

/** `let x: T = ...`, `var x: T` or `let x = T(...)`, with a single name, not
 *  `weak`, and no attribute that may be a macro. */
function valueFact(
  declaration: SyntaxNode,
  context: string | undefined,
  visible: SwiftValueFact['visible'],
): SwiftValueFact | undefined {
  const binding = singleValueBinding(declaration);
  if (!binding) return undefined;
  const { name, annotation, value } = binding;
  const where = {
    ...(context === undefined ? {} : { in: context }),
    ...(visible === undefined ? {} : { visible }),
  };
  const type = annotation === undefined ? undefined : textAfter(annotation, ':');
  if (type !== undefined) return { name, type, ...where };
  const constructs = swiftConstructedType(value);
  return constructs === undefined ? undefined : { name, constructs, ...where };
}

/** What a function's or initializer's header says, read in one pass. */
function readSignature(declaration: SyntaxNode): Signature {
  const parameters: SyntaxNode[] = [];
  let modifiers: SyntaxNode | undefined;
  let throws: string | undefined;
  let result = '';
  let typeParameters = false;
  let async = false;
  let opaque = false;
  let failable = false;
  let afterArrow = false;
  for (const child of declaration.children) {
    if (afterArrow && child.isNamed && !child.isExtra) {
      result = spaced(child.text);
      afterArrow = false;
      continue;
    }
    switch (child.type) {
      case 'parameter':
        parameters.push(child);
        break;
      case 'modifiers':
        modifiers = child;
        break;
      case 'throws':
        throws = child.text;
        break;
      case 'throws_clause':
        throws = spaced(child.text).replace(/ ?([()]) ?/g, '$1');
        break;
      case 'type_parameters':
        typeParameters = true;
        break;
      case 'async':
        async = true;
        break;
      case 'type_constraints':
      case 'attribute':
        opaque = true;
        break;
      case '?':
      case 'bang':
        failable = true;
        break;
      case '->':
        afterArrow = true;
        break;
    }
  }
  return { parameters, modifiers, throws, result, typeParameters, async, opaque, failable };
}

// The facts of the file captured last, read back right after its capture
// (`LanguageProvider.collectCaptureSideChannel`).
let latest: { readonly filePath: string; readonly facts: SwiftOverloadTypeFacts } | undefined;

/** Record the overload facts of `filePath` from its syntax tree. */
export function recordSwiftOverloadTypeFacts(filePath: string, root: SyntaxNode): void {
  latest = { filePath, facts: swiftOverloadTypeFacts(root) };
}

/** The facts recorded for `filePath`; undefined when another file was captured since. */
export function collectSwiftOverloadTypeFacts(
  filePath: string,
): SwiftOverloadTypeFacts | undefined {
  const recorded = latest;
  latest = undefined;
  return recorded?.filePath === filePath ? recorded.facts : undefined;
}

/** The overload facts of one file. */
/** A method as the graph reads it: its name and parameters. */
interface GraphMethod {
  readonly key: string;
  readonly name: string;
  readonly parameters: readonly Readonly<ParameterInfo>[];
}

function groupGraphMethods(methods: readonly GraphMethod[], suffixes: Record<string, string>) {
  const groups = new Map<string, GraphMethod[]>();
  for (const method of methods) {
    if (method.parameters.some((parameter) => parameter.isVariadic)) {
      suffixes[method.key] = '';
      continue;
    }
    const tag = `${method.name}#${method.parameters.length}`;
    const group = groups.get(tag);
    if (group === undefined) groups.set(tag, [method]);
    else group.push(method);
  }
  return groups.values();
}

/**
 * What the graph's node id for each method adds after its name, as the
 * shared id scheme (`typeTagForId`) builds it: a method with a variadic
 * parameter gets nothing; others get their arity, then, when the body
 * declares another method of the name and arity and every such method's
 * parameter types are read, those types as the graph reads them.
 */
function graphSuffixes(bodies: Iterable<readonly GraphMethod[]>): Record<string, string> {
  const suffixes: Record<string, string> = {};
  const typeOf = (parameter: ParameterInfo): string | null => parameter.rawType ?? parameter.type;
  for (const methods of bodies) {
    for (const group of groupGraphMethods(methods, suffixes)) {
      const typed =
        group.length > 1 &&
        group.every((method) => method.parameters.every((parameter) => typeOf(parameter) !== null));
      for (const { key, parameters } of group) {
        const types = typed && parameters.length > 0 ? `~${parameters.map(typeOf).join(',')}` : '';
        suffixes[key] = `#${parameters.length}${types}`;
      }
    }
  }
  return suffixes;
}

function typeHeader(node: SyntaxNode, frame: Frame | undefined) {
  const protocol = node.type === 'protocol_declaration';
  const kind = protocol ? 'protocol' : (node.childForFieldName('declaration_kind')?.text ?? '');
  let generic = frame?.generic ?? false;
  let constrained = false;
  let ranked = false;
  let unseen = false;
  let extended: SyntaxNode | undefined;
  const inherits: string[] = [];
  const qualifiers: string[] = [];
  for (const child of node.namedChildren) {
    switch (child.type) {
      case 'type_parameters':
        if (!protocol) generic = true;
        break;
      case 'type_constraints':
        constrained = true;
        break;
      case 'modifiers': {
        const attrs = readAttributes(child);
        ranked = attrs.ranked;
        unseen = attrs.unseen || (protocol && unseen);
        break;
      }
      case 'inheritance_specifier': {
        const supertype = child.namedChildren.find((part) => part.type === 'user_type');
        inherits.push(lastTypeName(supertype) ?? '');
        const qualifier = typeQualifier(supertype);
        if (qualifier !== undefined) qualifiers.push(qualifier);
        break;
      }
      case 'user_type':
        extended ??= child;
        break;
    }
  }
  // A protocol's where clause brings the constrained type's members into scope.
  if (protocol && constrained) unseen = true;
  return { kind, generic, constrained, ranked, unseen, extended, inherits, qualifiers };
}

export function swiftOverloadTypeFacts(root: SyntaxNode): SwiftOverloadTypeFacts {
  // ERROR and MISSING nodes both count.
  const incomplete = root.hasError;
  const names = new Map<string, number>();
  const nominals: SwiftNominalFact[] = [];
  const extensions: string[][] = [];
  const qualified: (readonly [string, string])[] = [];
  const aliases: string[][] = [];
  const hiddenAliases = new Set<string>();
  const failable = new Set<string>();
  const open = new Set<string>();
  const declarations: Record<string, SwiftDeclarationFact> = {};
  const expectedResults: Record<string, string | SwiftResultContext> = {};
  const values: Record<string, SwiftValueFact> = {};
  const shadows: Record<string, SwiftValueFact> = {};
  const pending: (MemberCall & {
    readonly key: string;
    readonly in?: string;
    readonly region?: Region;
  })[] = [];
  const global = new Set<string>();
  const methods = new Map<string, string[]>();
  const statics = new Map<string, string[]>();
  const fields = new Map<string, string[]>();
  const imports: string[] = [];
  const hidden = new Set<string>();
  // The methods each type or extension body declares, by where the body's
  // declaration starts.
  const bodyMethods = new Map<string, GraphMethod[]>();
  let macros = false;
  let localMacros = false;
  // The depth of the outermost ERROR being walked, or -1.
  let errorDepth = -1;
  // The top-level or member declaration being walked, and its depth, or -1.
  let region: Region | undefined;
  let regionDepth = -1;
  // The depth of the outermost part of a header being walked, or -1.
  let headerDepth = -1;

  const count = (name: string): void => {
    if (name !== '') names.set(name, (names.get(name) ?? 0) + 1);
  };
  // Inside a parse error, every identifier is counted once already.
  const declare = (name: string): void => {
    if (errorDepth < 0) count(name);
  };
  const declareNode = (node: SyntaxNode | null | undefined): void => {
    if (node !== null && node !== undefined) declare(canonicalName(node.text));
  };
  // A file-scope type, protocol or typealias that every file of the module sees.
  const declareGlobal = (node: SyntaxNode, parent: string, name: string): void => {
    if (parent !== 'source_file') return;
    const access = swiftDeclaredAccess(node);
    if (access !== 'private' && access !== 'fileprivate') global.add(name);
  };
  // A type that may have members the walk does not see; one it cannot name
  // could be any type.
  const markOpen = (frame: Frame | undefined): void => {
    if (frame?.kind === 'type' && frame.name !== undefined) open.add(frame.name);
    else macros = true;
  };
  // Members are listed under the type, or extended type, whose body holds
  // them; an extension the walk cannot place, under the empty name.
  const ownerOf = (frame: Frame | undefined, parent: string): string | undefined =>
    frame?.kind === 'type' && MEMBER_BODIES.has(parent) ? (frame.name ?? '') : undefined;
  const addMethod = (frame: Frame | undefined, parent: string, node: SyntaxNode): void => {
    const owner = ownerOf(frame, parent);
    const nameNode = node.childForFieldName('name');
    if (owner === undefined || nameNode === null) return;
    const name = canonicalName(nameNode.text);
    for (const table of isStaticMember(node) ? [methods, statics] : [methods]) {
      const list = table.get(owner);
      if (list === undefined) table.set(owner, [name]);
      else list.push(name);
    }
    // Read as the graph reads it, for the node id it gives the method.
    const graphName = swiftMethodConfig.extractName(node);
    if (frame?.body === undefined || graphName === undefined) return;
    const parameters = swiftMethodConfig.extractParameters(node);
    const list = bodyMethods.get(frame.body);
    const method = { key: startKey(node), name: graphName, parameters };
    if (list === undefined) bodyMethods.set(frame.body, [method]);
    else list.push(method);
  };
  const addFields = (frame: Frame | undefined, parent: string, names: readonly string[]): void => {
    const owner = ownerOf(frame, parent);
    if (owner === undefined || names.length === 0) return;
    const list = fields.get(owner);
    if (list === undefined) fields.set(owner, [...names]);
    else list.push(...names);
  };

  function visitExtension(
    header: ReturnType<typeof typeHeader>,
    body: string,
    opaque: boolean,
  ): Frame {
    const { extended, inherits, unseen, qualifiers, constrained, generic } = header;
    const name = lastTypeName(extended);
    if (name !== undefined) {
      extensions.push([name, ...inherits]);
      if (unseen) open.add(name);
      const qualifier = typeQualifier(extended);
      if (qualifier !== undefined) qualified.push([qualifier, name]);
      for (const other of qualifiers) qualified.push([other, name]);
    }
    // A where clause brings the constrained type's members into scope.
    const context = constrained ? '' : (name ?? '');
    return { kind: 'type', name, body, context, generic, opaque };
  }

  const visitType = (node: SyntaxNode, frame: Frame | undefined, parent: string): Frame => {
    const header = typeHeader(node, frame);
    const { kind, generic, constrained, ranked, unseen, inherits, qualifiers } = header;
    const protocol = node.type === 'protocol_declaration';
    const opaque = protocol || frame?.kind === 'callable' || constrained || ranked;
    if (kind === 'extension') return visitExtension(header, startKey(node), opaque);
    const body = protocol ? undefined : startKey(node);
    const nameNode = node.childForFieldName('name');
    if (nameNode === null || (!protocol && !NOMINAL_KINDS.has(kind)))
      return { kind: 'type', context: '', generic, opaque: true };
    const name = canonicalName(nameNode.text);
    declare(name);
    declareGlobal(node, parent, name);
    addFields(frame, parent, [name]);
    if (unseen) open.add(name);
    for (const qualifier of qualifiers) qualified.push([qualifier, name]);
    nominals.push({
      name,
      kind: kind as SwiftNominalKind,
      line: node.startPosition.row + 1,
      ...(generic ? { generic: true as const } : {}),
      ...(frame?.context === undefined ? {} : { outer: frame.context }),
      ...(inherits.length > 0 ? { inherits } : {}),
    });
    return { kind: 'type', name, body, context: name, generic, opaque };
  };

  const visitAlias = (node: SyntaxNode, frame: Frame | undefined, parent: string): void => {
    let alias: string | undefined;
    let afterEquals = false;
    const targets = new Set<string>();
    for (const child of node.children) {
      if (child.type === '=') afterEquals = true;
      else if (!afterEquals) {
        if (alias === undefined && child.type === 'type_identifier')
          alias = canonicalName(child.text);
      } else if (child.type === 'type_identifier') targets.add(canonicalName(child.text));
      else if (child.isNamed)
        for (const id of child.descendantsOfType('type_identifier'))
          targets.add(canonicalName(id.text));
    }
    if (alias === undefined || alias === '') return;
    declare(alias);
    declareGlobal(node, parent, alias);
    addFields(frame, parent, [alias]);
    aliases.push([alias, ...[...targets].sort(compareCodeUnits)]);
  };

  function expectResult(expression: SyntaxNode | null | undefined, result: string) {
    if (!expression) return;
    const pending = [expression];
    for (let value = pending.pop(); value; value = pending.pop()) {
      if (value.type === 'if_statement' || value.type === 'switch_statement')
        pending.push(...branchValues(value));
      else recordResultCall(value, result);
    }
  }

  function recordResultCall(expression: SyntaxNode, result: string) {
    let call: SyntaxNode | null = expression;
    let awaited = false;
    while (call?.type === 'try_expression' || call?.type === 'await_expression') {
      // try? changes the result's optionality. try, try! and await preserve it.
      if (call.type === 'await_expression') awaited = true;
      else if (call.firstNamedChild?.text === 'try?') return;
      call = call.childForFieldName('expr');
    }
    if (call?.type !== 'call_expression') return;
    const kinds = callArguments(call.lastNamedChild)?.map(
      (arg) => arg.childForFieldName('value')?.type ?? '',
    );
    const literals =
      kinds?.length && kinds.every((kind) => LITERAL_TYPES[kind]) ? kinds : undefined;
    expectedResults[callRangeKey(call)] =
      awaited || literals
        ? { type: result, ...(awaited ? { awaited: true } : {}), ...(literals ? { literals } : {}) }
        : result;
  }

  // Only a single expression in the function body can be an implicit
  // return. Explicit returns also inherit the result inside control flow.
  function returnedCalls(node: SyntaxNode, result: string) {
    const body = node.childForFieldName('body');
    const block = body?.namedChildren.find((child) => child.type === 'statements');
    if (!block) return;
    const statements = block.namedChildren.filter((child) => !child.isExtra);
    if (statements.length === 1) expectResult(statements[0], result);
    for (let statement = statements.pop(); statement; statement = statements.pop()) {
      if (
        statement.type === 'control_transfer_statement' &&
        statement.firstChild?.type === 'return'
      )
        expectResult(statement.childForFieldName('result'), result);
      else if (RETURN_BLOCKS.has(statement.type))
        for (const child of statement.namedChildren) statements.push(child);
    }
  }

  const recordDeclaration = (
    node: SyntaxNode,
    frame: Frame | undefined,
    parent: string,
    signature: Signature,
  ): void => {
    const parameters = writtenParameters(signature);
    if (!parameters) return;
    const member = TYPE_BODIES.has(parent) && frame?.kind === 'type';
    const modifiers = signature.modifiers?.namedChildren ?? [];
    const opaque =
      node.type !== 'function_declaration' ||
      (!member && parent !== 'source_file') ||
      frame?.generic ||
      frame?.opaque ||
      signature.typeParameters ||
      signature.opaque ||
      modifiers.some(isRankingModifier);
    if (!opaque && signature.result) returnedCalls(node, signature.result);
    const mutating = modifiers.some(
      (child) => child.type === 'mutation_modifier' && child.text === 'mutating',
    );
    declarations[startKey(node)] = {
      ...parameters,
      result: signature.result,
      ...(member && frame.name !== undefined ? { owner: frame.name } : {}),
      ...(frame?.context === undefined ? {} : { in: frame.context }),
      ...(member && swiftDeclaredAccess(node) === 'private' ? { private: true as const } : {}),
      ...(isStaticMember(node) ? { isStatic: true as const } : {}),
      ...(mutating ? { mutating: true as const } : {}),
      ...(signature.throws === undefined ? {} : { throws: signature.throws }),
      ...(signature.async ? { async: true as const } : {}),
      ...(opaque ? { opaque: true as const } : {}),
    };
  };

  const visitCallable = (node: SyntaxNode, frame: Frame | undefined, parent: string): Frame => {
    const signature = readSignature(node);
    if (
      node.type === 'init_declaration' &&
      signature.failable &&
      frame?.kind === 'type' &&
      frame.name !== undefined
    )
      failable.add(frame.name);
    if (!incomplete) recordDeclaration(node, frame, parent, signature);
    return {
      kind: 'callable',
      context: frame?.context,
      generic: (frame?.generic ?? false) || signature.typeParameters,
      opaque: true,
    };
  };

  // A cursor walk materializes only the nodes it reads, and tracks each
  // node's depth, parent and enclosing declaration itself instead of asking
  // tree-sitter, which counts a cursor's depth by walking its whole stack
  // and finds a node's parent by searching down from the root.
  const source = root.text;
  const offset = root.startIndex;
  const cursor = root.walk();
  const startsUpper = (): boolean => {
    const at = cursor.startIndex - offset;
    const code = source.codePointAt(source[at] === '`' ? at + 1 : at);
    if (code !== undefined && code < 0x80) return code >= 0x41 && code <= 0x5a;
    return startsUppercase(canonicalName(cursor.nodeText));
  };
  const frames: (Frame | undefined)[] = [];
  const types: string[] = [];
  // Where each block being walked ends, by the depth of its `statements`.
  const blockEnds: (readonly [number, number] | undefined)[] = [];
  let depth = 0;

  function updateRegions(type: string, parent: string) {
    if (errorDepth >= depth) errorDepth = -1;
    if (headerDepth >= depth) headerDepth = -1;
    if (regionDepth >= depth) {
      regionDepth = -1;
      region = undefined;
    }
    if (headerDepth < 0 && cursor.nodeIsNamed && HEADERS.has(parent) && !HEADER_BODIES.has(type))
      headerDepth = depth;
    if (
      regionDepth < 0 &&
      !incomplete &&
      cursor.nodeIsNamed &&
      (parent === 'source_file' || TYPE_BODIES.has(parent)) &&
      type !== 'class_declaration' &&
      type !== 'protocol_declaration'
    ) {
      const start = cursor.startPosition;
      const end = cursor.endPosition;
      region = {
        range: [start.row + 1, start.column, end.row + 1, end.column],
        bindings: new Map(),
      };
      regionDepth = depth;
    }
  }

  function recordBinding(target: Region, name: string) {
    target.bindings.set(name, (target.bindings.get(name) ?? 0) + 1);
  }

  function visitIdentifier(parent: string) {
    if (incomplete) hidden.add(canonicalName(cursor.nodeText));
    // The grammar puts each import path segment under an identifier.
    // Neither these segments nor #if conditions introduce declarations.
    if (
      parent === 'directive' ||
      (parent === 'identifier' && types[depth - 2] === 'import_declaration')
    )
      return;
    if (!REFERENCE_PARENTS.has(parent) && startsUpper()) declare(canonicalName(cursor.nodeText));
    if (region && !NON_BINDING_PARENTS.has(parent))
      recordBinding(region, canonicalName(cursor.nodeText));
  }

  function visitError(node: SyntaxNode) {
    if (errorDepth >= 0) return;
    errorDepth = depth;
    // A declaration the parser could not read may hide any of these
    // names, and a typealias among them may stand for any type.
    const hidesAlias = node.text.includes('typealias');
    for (const id of node.descendantsOfType(['type_identifier', 'simple_identifier'])) {
      const name = canonicalName(id.text);
      count(name);
      if (hidesAlias) hiddenAliases.add(name);
    }
  }

  function visitMacro(node: SyntaxNode, frame: Frame | undefined, parent: string) {
    const name = node.namedChildren.find((child) => child.type === 'simple_identifier');
    if (DECLARING_NOTHING.has(name?.text ?? '')) return;
    if (parent === 'source_file') macros = true;
    else if (TYPE_BODIES.has(parent)) markOpen(frame);
    else if (parent === 'statements') localMacros = true;
  }

  function visitProperty(node: SyntaxNode, frame: Frame | undefined, parent: string) {
    addFields(
      frame,
      parent,
      node.namedChildren
        .filter((child) => child.type === 'pattern')
        .flatMap((pattern) => pattern.descendantsOfType('simple_identifier'))
        .map((id) => canonicalName(id.text)),
    );
    if (incomplete) return;
    // Every block's declarations sit in its `statements`; the scope
    // model reaches them from the whole function, type body or file
    // that holds the block. Outside a block, a declaration is a global
    // or a member.
    let visible: SwiftValueFact['visible'];
    if (parent === 'statements') {
      const end = blockEnds[depth - 1];
      if (end === undefined) return;
      const start = cursor.startPosition;
      visible = [start.row + 1, start.column, end[0], end[1]];
    } else if (parent !== 'source_file' && !MEMBER_BODIES.has(parent)) return;
    const fact = valueFact(node, frame?.context, visible);
    if (fact !== undefined) {
      if (fact.type) expectResult(node.childForFieldName('value'), fact.type);
      values[startKey(node)] = fact;
      shadows[endKey(node)] = fact;
    }
  }

  // tree-sitter reads `var x = T() { willSet(old) { ... } }` as a
  // call of `T()` with a trailing closure, so the name an observer
  // or setter binds can look like an argument.
  function recordAccessorBindings(node: SyntaxNode, target: Region) {
    const [callee, suffix] = node.namedChildren;
    if (
      callee?.type !== 'simple_identifier' ||
      !ACCESSOR_KEYWORDS.has(callee.text) ||
      suffix?.type !== 'call_suffix'
    )
      return;
    for (const args of suffix.namedChildren) {
      if (args.type !== 'value_arguments') continue;
      for (const arg of args.namedChildren) {
        for (const id of arg.namedChildren)
          if (id.type === 'simple_identifier') recordBinding(target, canonicalName(id.text));
      }
    }
  }

  function visitCall(node: SyntaxNode, frame: Frame | undefined) {
    if (incomplete) return;
    if (region) recordAccessorBindings(node, region);
    // A default argument, read outside the declaration.
    if (headerDepth >= 0) return;
    const call = memberCall(node);
    if (call !== undefined)
      pending.push({
        ...call,
        key: callRangeKey(node),
        ...(frame?.context === undefined ? {} : { in: frame.context }),
        ...(region === undefined ? {} : { region }),
      });
  }

  function visitDeclaration(
    type: string,
    frame: Frame | undefined,
    parent: string,
  ): Frame | undefined {
    const node = cursor.currentNode;
    switch (type) {
      case 'ERROR':
        visitError(node);
        break;
      case 'attribute':
        // On a member, an attribute that may be a macro can add members
        // to the type whose body holds it.
        if (
          parent === 'modifiers' &&
          depth >= 3 &&
          TYPE_BODIES.has(types[depth - 3] ?? '') &&
          !BUILT_IN_ATTRIBUTES.has(attributeName(node))
        )
          markOpen(frames[depth - 3]);
        break;
      case 'macro_invocation':
        visitMacro(node, frame, parent);
        break;
      case 'import_declaration':
        imports.push(spaced(node.text));
        break;
      case 'class_declaration':
      case 'protocol_declaration':
        return visitType(node, frame, parent);
      case 'typealias_declaration':
        visitAlias(node, frame, parent);
        break;
      case 'associatedtype_declaration':
        declareNode(node.childForFieldName('name'));
        break;
      case 'type_parameter':
        declareNode(node.namedChildren.find((child) => child.type === 'type_identifier'));
        break;
      case 'enum_entry':
        addFields(
          frame,
          parent,
          node.namedChildren
            .filter((child) => child.type === 'simple_identifier')
            .map((child) => canonicalName(child.text)),
        );
        break;
      case 'property_declaration':
        visitProperty(node, frame, parent);
        break;
      case 'function_declaration':
      case 'protocol_function_declaration':
      case 'init_declaration':
        if (type === 'function_declaration') addMethod(frame, parent, node);
        return visitCallable(node, frame, parent);
      case 'lambda_literal':
        return {
          kind: 'callable',
          context: frame?.context,
          generic: frame?.generic ?? false,
          opaque: true,
        };
      case 'call_expression':
        visitCall(node, frame);
        break;
    }
    return frame;
  }

  function visitNode(type: string, frame: Frame | undefined, parent: string): Frame | undefined {
    if (!cursor.nodeIsNamed) return frame;
    if (type === 'simple_identifier') {
      visitIdentifier(parent);
    } else if (type === 'type_identifier') {
      if (incomplete) hidden.add(canonicalName(cursor.nodeText));
    } else if (type === 'statements') {
      const end = cursor.endPosition;
      blockEnds[depth] = [end.row + 1, end.column];
    } else if (READ.has(type)) {
      return visitDeclaration(type, frame, parent);
    }
    return frame;
  }

  function advance(): boolean {
    if (cursor.gotoFirstChild()) {
      depth++;
      return true;
    }
    while (!cursor.gotoNextSibling()) {
      if (!cursor.gotoParent()) return false;
      depth--;
    }
    return true;
  }

  do {
    const type = cursor.nodeType;
    const frame = depth === 0 ? undefined : frames[depth - 1];
    const parent = depth === 0 ? '' : (types[depth - 1] ?? '');
    updateRegions(type, parent);
    frames[depth] = visitNode(type, frame, parent);
    types[depth] = type;
  } while (advance());

  function boundCalls() {
    const calls: Record<string, SwiftCallFact> = {};
    // A freestanding macro can introduce a shadowing local.
    if (localMacros) return calls;
    for (const call of pending) calls[call.key] = withBindings(call);
    return calls;
  }
  const byType = ([a]: readonly [string, unknown], [b]: readonly [string, unknown]): number =>
    compareCodeUnits(a, b);
  return {
    names: [...names].sort(byType),
    // What a file that does not parse declares is not fully known.
    global: incomplete ? [] : [...global].sort(compareCodeUnits),
    nominals,
    extensions,
    ...(qualified.length > 0 ? { qualified } : {}),
    aliases,
    ...(hiddenAliases.size > 0 ? { hiddenAliases: [...hiddenAliases].sort(compareCodeUnits) } : {}),
    failable: [...failable].sort(compareCodeUnits),
    open: [...open].sort(compareCodeUnits),
    methods: [...methods].sort(byType).map(([owner, list]) => [owner, ...list]),
    statics: [...statics].sort(byType).map(([owner, list]) => [owner, ...list]),
    fields: [...fields]
      .sort(byType)
      .map(([owner, list]) => [owner, ...[...list].sort(compareCodeUnits)]),
    imports,
    ...(hidden.size > 0 ? { hidden: [...hidden].sort(compareCodeUnits) } : {}),
    declarations,
    ...(Object.keys(expectedResults).length > 0 ? { expectedResults } : {}),
    values,
    shadows,
    calls: boundCalls(),
    nodes: incomplete ? {} : graphSuffixes(bodyMethods.values()),
    ...(incomplete ? { incomplete: true as const } : {}),
    ...(macros ? { macros: true as const } : {}),
  };
}
