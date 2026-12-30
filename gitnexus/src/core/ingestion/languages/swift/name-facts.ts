/**
 * File-local name facts for narrowing persisted `import X` edges
 * (`on-demand-imports.ts`), recorded at capture time for every Swift file.
 *
 * `import X` makes every declaration of module X visible without naming one.
 * Whether an importer depends on a file of X is decided from syntactic facts
 * read from one file each: the importer's uses and the target's declarations,
 * plus the aliases of candidate files (`aliases`, `on-demand-imports.ts`). An
 * incremental run sees the same answer as a full one because the importer
 * keeps an edge to every file the answer read:
 *
 * - What a file DECLARES that another file can reach without naming its
 *   owner, by how it is reached:
 *     - `top`: top-level declarations of every kind (type, protocol, actor,
 *       typealias, macro, function, `let`/`var` including tuple patterns,
 *       precedence group), reached by spelling the name;
 *     - `ops`: operators the file declares (`operator` declarations, and
 *       operator functions whose token is not a standard Swift operator),
 *       reached by using the token;
 *     - `ext`: members declared in `extension` bodies, reached by writing the
 *       name anywhere: after a dot, or bare through an implicit `self` in a
 *       type, subclass or conforming type; and the argument labels of an
 *       extension subscript (`xs[safe: 3]`);
 *     - `statics`: static members and enum cases declared in type bodies,
 *       reached as implicit members (`.primary`, `case .large:`,
 *       `if case .large = size`, `case let .some(v):`, keyword-named
 *       `.true`, `.repeat(1)`);
 *     - `extTypes`: the extended type of an extension that declares an
 *       initializer, a subscript, `callAsFunction`, a standard-operator
 *       overload, a conformance, or nothing at all, reached by spelling the
 *       type (`[T]`, `[K: V]` and `T?` spell `Array`, `Dictionary` and
 *       `Optional`);
 *     - `stdOps`: overloads of standard operators (`==`, `<`, `+`, top
 *       level, in a type body or in an extension), each token with its
 *       operand types: the parameter types and the type that declares it
 *       (`Self`, also of `extension Array`; of a wrapper constrained to an
 *       element, `extension Optional where Wrapped == M`, that element), the
 *       arguments of a standard wrapper (`M?`, `[M]`, `Set<M>`, `[K: M]`)
 *       rather than the wrapper, the wrapper only when its arguments are
 *       generic (`[Element]`), a key path's concrete root and value types
 *       (`KeyPath` itself when both are generic), and never the
 *       declaration's own generic parameters;
 *       reached by using the token on an operand of one of those types;
 *     - `anyOps`: overloads of standard operators that take any operand
 *       (parameters typed only by the declaration's generic parameters,
 *       `Self`, `some P`, `any P` or a protocol the file declares; at the top
 *       level, or in an extension of a protocol: one the file declares, a
 *       standard one, or any type the file does not declare as a struct,
 *       class, enum or actor), reached by using the token;
 *     - `retypeOps`: standard operators with an overload whose result is of
 *       a type none of its operands has (`+ (Int, Int) -> Box`), so another
 *       operator's value is not known to have its operands' type;
 *     - `types`: types declared at the top level (structs, classes, enums,
 *       actors, protocols, typealiases), which a capitalized call such as
 *       `Model()` may construct;
 *     - `results`: the declared types of top-level functions (the result)
 *       and variables (the annotation, or the type a value is constructed
 *       from), so an importer that reaches the name also has operands of
 *       those types;
 *     - `supers`: the names the inheritance clause of a top-level type,
 *       protocol or extension lists (an enum's standard raw type aside), so
 *       an operand of the type is also one of its supertypes and protocols,
 *       and a literal is an operand of a type conforming to its
 *       `ExpressibleBy…Literal` protocol;
 *     - `bases`: the first name a class's inheritance clause lists (its
 *       superclass, which Swift requires first), so a value of the class
 *       has the members of the base's body;
 *     - `extended`: every type the file extends, so a type of the importer
 *       that conforms to a protocol takes the protocol's default
 *       implementations from the files extending it;
 *     - `params`: the types a function's parameters are written with, by
 *       its name (at any depth), and an initializer's, by its type, so an
 *       implicit `.init(...)` passed to it is typed (`setup(.init(x: 1))`);
 *     - `members`: the members of type bodies and extensions (initializers as
 *       `init`), keyed `Owner.member`, with their declared types (a method's
 *       result, a property's type), so a member an importer writes on a
 *       value of a type it has is found, and typed in turn
 *       (`Factory().make().run()`, `h.runner = .init(fast: true)`);
 *     - `macros`: the names a macro's `names:` clauses let it introduce
 *       (`named:x`, `prefixed:p`, `suffixed:s`, `overloaded`, `arbitrary`),
 *       and `applied`: the custom attributes on top-level declarations, so
 *       a peer a macro adds is found where the macro is applied.
 *   Instance members of a type body are not listed: they are reached through
 *   the type, whose name is in `top`. `private` and `fileprivate`
 *   declarations are not listed: no other file can name them.
 *   When the file holds anything the extractor does not model, its
 *   declarations are unknown (`declares: null`, with the reason) and every
 *   importer of its module keeps it: a parse error at the top level, in a
 *   declaration header or in a declaration body the walk visits; an `ERROR`
 *   holding a declaration; an unterminated string or error running to the end
 *   of the file; a node it does not know there (a freestanding macro other
 *   than `#Preview` and `#_sourceLocation`, by name); an extension of a type
 *   it cannot name; or a failure while gathering. Its uses and aliases are
 *   still recorded.
 * - The file's `typealias`es (`aliases`): each alias's name and the type
 *   names on its right (`[T]`, `[K: V]` and `T?` also as `Array`,
 *   `Dictionary` and `Optional`), so an importer that writes the name, or
 *   has a value of the alias's type, also reaches
 *   what it stands for. An alias in a type body, a protocol body or an
 *   extension records the name the file is reached by (`owner`: the
 *   top-level type or protocol, a type nested in an extension, or the
 *   extended type); it stands for its right side only for an importer that
 *   reaches the owner too. In a file whose declarations are unknown, every
 *   alias is listed, without an owner, also when it is written inside a
 *   parse error.
 * - What a file USES: every distinct identifier outside `import`
 *   declarations (`ids`, words error recovery left as bare `ERROR` leaves
 *   included), the subset written as implicit members (`implicit`), the
 *   operator tokens it uses (`ops`, `~=` for every `case` pattern, which
 *   matches through it unwritten), and the standard types its literals can
 *   have (`literals`: `"a"` String, `1` Int or Double, `\.id` KeyPath, `nil`
 *   Optional), and the standard operators it applies to an operand whose
 *   type the syntax does not tell (`untypedOps`: a member's, a subscript's
 *   or a closure's result, a local without a written type), each with the
 *   names whose declared types could tell them (`v + v`, `make() + make()`,
 *   `Model()`, which may be a function, and `(+)` for the value of another
 *   `+`, typed only when no overload of `+` changes the type). A name is
 *   typed by the innermost binding visible at the application: a parameter
 *   or variable with a written type types it, one without a type shadows
 *   any module declaration of the name; a type the file declares types it
 *   too.
 *   Operator chains are regrouped by the standard precedence groups, since
 *   the grammar nests them without regard to precedence. Recorded only for
 *   files with at least one `import`.
 *
 * Names are compared without their backticks: `` `default` `` declares
 * `default`.
 *
 * Facts reach the main thread on `ParsedFile.captureSideChannel`, so they
 * survive the worker boundary and the parsed-file cache without a re-parse.
 */

import type { SwiftNamedOptionalIndex } from './optional-index.js';
import { swiftArrayCallEffects, swiftArrayExtensionMethods } from './array-extension-members.js';
import type { ParsedFile, Range } from 'gitnexus-shared';
import { swiftDeclaredAccess } from './declared-access.js';
import type { SwiftWrapperFacts } from './wrapper-facts.js';
import { swiftArrayDeclarations, swiftTestableModules } from './array-identity.js';
import { compareCodeUnits } from '../../../../lib/utils.js';
import { syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';

/** What a file declares, by how another file reaches it. Sorted, distinct;
 *  an empty category is omitted. */
export interface SwiftDeclaredNames {
  readonly top?: readonly string[];
  readonly ops?: readonly string[];
  /** Overloaded standard operators: the token, then its operand types. */
  readonly stdOps?: readonly (readonly string[])[];
  /** Standard operators overloaded for any operand: generic or protocol
   *  typed (`func == <T: Shape>(l: T, r: T)`, `extension Shape { static
   *  func < (l: Self, r: Self) }`). */
  readonly anyOps?: readonly string[];
  /** Standard operators with an overload whose result is of a type none of
   *  its operands has (`static func + (l: Int, r: Int) -> Box`). */
  readonly retypeOps?: readonly string[];
  /** Types declared at the top level: structs, classes, enums, actors,
   *  protocols and typealiases. */
  readonly types?: readonly string[];
  /** Top-level functions and variables: the name, then its declared types. */
  readonly results?: readonly (readonly string[])[];
  /** Top-level types, protocols and extended types: the name, then the
   *  names its inheritance clauses list. */
  readonly supers?: readonly (readonly string[])[];
  /** Classes: the name, then the first name their inheritance clause lists. */
  readonly bases?: readonly (readonly string[])[];
  /** Every type the file extends (not in a `private extension`). */
  readonly extended?: readonly string[];
  /** Functions by name, initializers by type: the name, then the types
   *  their parameters are written with. */
  readonly params?: readonly (readonly string[])[];
  /** Type-body and extension members: `Owner.member`, then its declared
   *  types. */
  readonly members?: readonly (readonly string[])[];
  /** Macros: the name, then what its `names:` clauses introduce. */
  readonly macros?: readonly (readonly string[])[];
  /** Custom attributes on top-level declarations: the attribute, then the
   *  declarations' names. */
  readonly applied?: readonly (readonly string[])[];
  readonly ext?: readonly string[];
  readonly statics?: readonly string[];
  readonly extTypes?: readonly string[];
}

/** A `typealias`: its name, the type names on its right, and, for one in a
 *  type body, the name its file is reached by. */
export interface SwiftAlias {
  readonly name: string;
  readonly owner?: string;
  readonly of: readonly string[];
}

/** What a file uses. `implicit` indexes into `ids`. */
export interface SwiftUsedNames {
  readonly ids: readonly string[];
  readonly implicit?: readonly number[];
  readonly ops?: readonly string[];
  /** Standard types a literal the file writes can have. */
  readonly literals?: readonly string[];
  /** Standard operators the file applies to operands whose types the facts
   *  cannot tell: the token, then the names whose declared types would tell
   *  them (none: no name could). */
  readonly untypedOps?: readonly (readonly string[])[];
  /** Members (and `subscript`) the file applies to values whose types the
   *  facts cannot tell: the member, then the names whose declared types
   *  would tell them (none: no name could). */
  readonly untypedMembers?: readonly (readonly string[])[];
  /** Members (and `subscript`) the file applies through a chain: the member,
   *  then the members its receiver chain passes through (`?` for a link the
   *  syntax does not name), root excluded. */
  readonly chains?: readonly (readonly string[])[];
  /** Implicit `.init(...)` the file writes that no spelled type tells, by
   *  the context that could tell it: `call:f` (an argument of `f`), `set:m`
   *  (assigned to `m`) or `none`. */
  readonly inits?: readonly string[];
}

/** Why a file's declarations are unknown. */
export type SwiftUnknownDeclarations =
  | 'parse-error'
  | 'error-hides-declaration'
  | 'unterminated-to-eof'
  | 'unknown-node'
  | 'unnamed-extended-type'
  | 'failure'
  | 'aliases-lost';

/** The version of the recorded name facts; facts of another version are
 *  not read. */
export const SWIFT_NAME_FACTS_VERSION = 22;

/** Selection evidence for one plain integer-literal subscript, keyed by its declaration start. */
export interface SwiftIndexSignature {
  readonly line: number;
  readonly column: number;
  readonly operand?: string;
  readonly form: 'ordinary' | 'defaulted' | 'variadic';
  readonly access: 'private' | 'fileprivate' | 'internal' | 'package' | 'public';
  readonly contextual: boolean;
  readonly overrides: boolean;
  /** Resolved in the written extension after its extended type has been identified. */
  readonly extensionResult?: string;
}

export interface SwiftCaptureSideChannel {
  readonly wrappers?: SwiftWrapperFacts;
  readonly kind: 'swift';
  /** Nominal source coordinates and the access written on each declaration. */
  readonly indexTypeAccess?: readonly (readonly [number, number, string])[];
  readonly indexSignatures?: readonly SwiftIndexSignature[];
  readonly indexTypeParameters?: readonly (readonly [Range, readonly string[]])[];
  readonly indexAliases?: readonly SwiftAlias[];
  readonly arrayDeclarations?: ReturnType<typeof swiftArrayDeclarations>;
  readonly nominalIndices?: readonly SwiftNamedOptionalIndex[];
  readonly arrayCallEffects?: ReturnType<typeof swiftArrayCallEffects>;
  readonly arrayExtensionMethods?: ReturnType<typeof swiftArrayExtensionMethods>;
  readonly testableModules?: readonly string[];
  readonly nameFacts: {
    readonly version: typeof SWIFT_NAME_FACTS_VERSION;
    /** Null when the file holds a form the facts do not model (`unknown`). */
    readonly declares: SwiftDeclaredNames | null;
    readonly unknown?: SwiftUnknownDeclarations;
    /** Absent when the file has none, or when gathering failed. */
    readonly aliases?: readonly SwiftAlias[];
    /** Absent for a file with no `import`, or when gathering failed. */
    readonly uses?: SwiftUsedNames;
  };
}

/** The facts as sets, for matching. */
export interface SwiftNameFacts {
  /** Undefined when the file's declarations are not fully known. */
  readonly declares?: {
    readonly top: ReadonlySet<string>;
    readonly ops: ReadonlySet<string>;
    readonly stdOps: ReadonlyMap<string, ReadonlySet<string>>;
    readonly anyOps: ReadonlySet<string>;
    readonly retypeOps: ReadonlySet<string>;
    readonly types: ReadonlySet<string>;
    readonly results: ReadonlyMap<string, ReadonlySet<string>>;
    readonly supers: ReadonlyMap<string, ReadonlySet<string>>;
    readonly bases: ReadonlyMap<string, ReadonlySet<string>>;
    readonly extended: ReadonlySet<string>;
    readonly params: ReadonlyMap<string, ReadonlySet<string>>;
    readonly members: ReadonlyMap<string, ReadonlySet<string>>;
    readonly macros: ReadonlyMap<string, ReadonlySet<string>>;
    readonly applied: ReadonlyMap<string, ReadonlySet<string>>;
    readonly ext: ReadonlySet<string>;
    readonly statics: ReadonlySet<string>;
    readonly extTypes: ReadonlySet<string>;
  };
  readonly aliases: readonly SwiftAlias[];
  /** True when gathering failed and the file's aliases could not be read
   *  either: what its aliases stand for is unknown. */
  readonly aliasesLost?: true;
  readonly uses?: {
    readonly ids: ReadonlySet<string>;
    readonly implicit: ReadonlySet<string>;
    readonly ops: ReadonlySet<string>;
    readonly literals: ReadonlySet<string>;
    readonly untypedOps: ReadonlyMap<string, ReadonlySet<string>>;
    readonly untypedMembers: ReadonlyMap<string, ReadonlySet<string>>;
    readonly chains: ReadonlyMap<string, ReadonlySet<string>>;
    readonly inits: ReadonlySet<string>;
  };
}

// The facts of the file captured last; read back immediately after its
// capture (`LanguageProvider.collectCaptureSideChannel`).
let latest: { readonly filePath: string; readonly facts: SwiftCaptureSideChannel } | null = null;

/** Names in code-unit order: host-independent, so the recorded facts (and
 *  the parse cache entries that hold them) are byte-stable. */
const sortedNames = (names: Iterable<string>): string[] => [...names].sort(compareCodeUnits);

const sorted = (names: ReadonlySet<string>): string[] | undefined =>
  names.size === 0 ? undefined : sortedNames(names);

/** Map entries as `[key, ...names]` rows, both in code-unit order. */
const sortedRows = (entries: ReadonlyMap<string, ReadonlySet<string>>): string[][] =>
  [...entries]
    .sort(([a], [b]) => compareCodeUnits(a, b))
    .map(([key, names]) => [key, ...sortedNames(names)]);

/** A name as Swift compares it: `` `default` `` is `default`. */
export const identifierText = (text: string): string =>
  text.length > 2 && text.startsWith('`') && text.endsWith('`') ? text.slice(1, -1) : text;

/** Operators of the Swift standard library. A function named by one of them
 *  is an overload, used through values of its operand types; any other
 *  operator token names a custom operator. */
const STANDARD_OPERATORS: ReadonlySet<string> = new Set([
  '!',
  '~',
  '+',
  '-',
  '...',
  '..<',
  '?',
  '=',
  '<<',
  '>>',
  '&<<',
  '&>>',
  '*',
  '/',
  '%',
  '&*',
  '&',
  '&+',
  '&-',
  '|',
  '^',
  '??',
  '<',
  '<=',
  '>',
  '>=',
  '==',
  '!=',
  '===',
  '!==',
  '~=',
  '&&',
  '||',
  '*=',
  '/=',
  '%=',
  '+=',
  '-=',
  '<<=',
  '>>=',
  '&=',
  '|=',
  '^=',
  '&*=',
  '&+=',
  '&-=',
  '&<<=',
  '&>>=',
  '.==',
  '.!=',
  '.<',
  '.<=',
  '.>',
  '.>=',
  '.&',
  '.|',
  '.^',
  '.&=',
  '.|=',
  '.^=',
  '.!',
  '.~',
]);

/** An operator token: a `custom_operator` node, or an anonymous node the
 *  grammar emits for an operator it knows (`++`, `...`, `==`). */
const OPERATOR_TOKEN = /^[-+*/%=<>!&|^~?.]+$/;
const isOperatorToken = (node: SyntaxNode): boolean =>
  node.type === 'custom_operator' ||
  (!node.isNamed && node.type !== '.' && OPERATOR_TOKEN.test(node.type));

/** Standard types a literal can have without a conformance in the module. */
const INTEGER_TYPES = ['Int', 'Int8', 'Int16', 'Int32', 'Int64', 'UInt', 'UInt8', 'UInt16'];
const FLOAT_TYPES = [
  'Double',
  'Float',
  'Float16',
  'Float32',
  'Float64',
  'Float80',
  'CGFloat',
  'Decimal',
];
export const LITERAL_TYPES: Readonly<Record<string, readonly string[]>> = {
  integer_literal: [...INTEGER_TYPES, 'UInt32', 'UInt64', ...FLOAT_TYPES],
  hex_literal: [...INTEGER_TYPES, 'UInt32', 'UInt64'],
  oct_literal: [...INTEGER_TYPES, 'UInt32', 'UInt64'],
  bin_literal: [...INTEGER_TYPES, 'UInt32', 'UInt64'],
  real_literal: FLOAT_TYPES,
  line_string_literal: ['String', 'Substring', 'Character', 'StaticString', 'Unicode'],
  multi_line_string_literal: ['String', 'Substring', 'StaticString'],
  raw_string_literal: ['String', 'Substring', 'StaticString'],
  boolean_literal: ['Bool'],
  array_literal: ['Array', 'Set', 'ContiguousArray'],
  dictionary_literal: ['Dictionary'],
  nil: ['Optional'],
  key_path_expression: [
    'KeyPath',
    'WritableKeyPath',
    'ReferenceWritableKeyPath',
    'PartialKeyPath',
    'AnyKeyPath',
  ],
};

/** Sugar-spelled types, by the standard type they spell. */
const SUGAR_TYPES: Readonly<Record<string, string>> = {
  array_type: 'Array',
  array_literal: 'Array',
  dictionary_type: 'Dictionary',
  dictionary_literal: 'Dictionary',
  optional_type: 'Optional',
};

/** Thrown when a file holds a form the facts do not model. */
class UnmodelledForm extends Error {
  constructor(readonly reason: SwiftUnknownDeclarations) {
    super(reason);
  }
}

/** A parse error the parser left among a node's children: an `ERROR` node, or
 *  a token it inserted (`isMissing`). Either can hide declarations. */
function assertParsed(node: SyntaxNode): void {
  for (const child of node.children)
    if (child !== null && (child.isError || child.isMissing))
      throw new UnmodelledForm('parse-error');
}

/** A `static` or `class` member declaration. */
export function isStaticMember(decl: SyntaxNode): boolean {
  for (const child of decl.children) {
    if (child === null) continue;
    if (child.type === 'static' || child.type === 'class') return true;
    if (child.type !== 'modifiers') continue;
    for (const modifier of child.namedChildren)
      if (modifier?.type === 'property_modifier' && /^(static|class)$/.test(modifier.text))
        return true;
  }
  return false;
}

/** A `private` or `fileprivate` declaration (not `private(set)`, whose getter
 *  stays visible): no other file can name it. */
function isFilePrivate(decl: SyntaxNode): boolean {
  for (const child of decl.namedChildren) {
    if (child?.type !== 'modifiers') continue;
    for (const modifier of child.namedChildren) {
      if (modifier?.type !== 'visibility_modifier') continue;
      const tokens = new Set(modifier.children.map((token) => token?.type));
      if (tokens.has('set')) continue;
      if (tokens.has('private') || tokens.has('fileprivate')) return true;
    }
  }
  return false;
}

/** Names a `property_declaration` binds; a tuple binding nests `pattern` nodes. */
function boundNames(decl: SyntaxNode, into: Set<string>): void {
  for (const pattern of decl.childrenForFieldName('name'))
    if (pattern.type === 'pattern') patternNames(pattern, into);
}

/** The identifiers a `pattern` binds, through nested patterns. */
function patternNames(pattern: SyntaxNode, into: Set<string>): void {
  const stack: SyntaxNode[] = [pattern];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === 'simple_identifier') into.add(identifierText(node.text));
    else if (node.type === 'pattern') pushNamedChildren(stack, node);
  }
}

/** Push `node`'s named children onto `stack`. */
function pushNamedChildren(stack: SyntaxNode[], node: SyntaxNode): void {
  for (const child of node.namedChildren) if (child !== null) stack.push(child);
}

/** The name node of a function-like declaration: `simple_identifier`,
 *  `custom_operator`, or an anonymous operator token. */
function functionName(decl: SyntaxNode): SyntaxNode | null {
  return decl.childForFieldName('name');
}

/** An operator function's token, when it overloads a standard operator. */
function standardOperatorOf(name: SyntaxNode | null): string | undefined {
  if (name === null || !isOperatorToken(name)) return undefined;
  const token = name.type === 'custom_operator' ? name.text : name.type;
  return STANDARD_OPERATORS.has(token) ? token : undefined;
}

/** Standard generic wrappers: an operand `M?`, `[M]`, `Set<M>` or `[K: M]`
 *  is an `M` (or `K`) operand for reaching purposes, since every importer
 *  that writes `?`, `nil` or `[...]` has the wrapper itself; only a wrapper
 *  over generic types (`[Element]`, `Self` of `extension Array`) is an
 *  operand of the wrapper type. */
export const WRAPPER_TYPES: ReadonlySet<string> = new Set([
  'Optional',
  'ImplicitlyUnwrappedOptional',
  'Array',
  'ContiguousArray',
  'ArraySlice',
  'Set',
  'Dictionary',
]);
/** Key-path types: an operand `KeyPath<Root, Value>` is reached through its
 *  concrete `Root` and `Value` types, or, when both are generic, through a
 *  key-path literal. */
const KEY_PATH_TYPES: ReadonlySet<string> = new Set([
  'KeyPath',
  'WritableKeyPath',
  'ReferenceWritableKeyPath',
  'PartialKeyPath',
  'AnyKeyPath',
]);

/** The generic parameters a declaration introduces (`<Root, V: Equatable>`). */
function genericParameters(decl: SyntaxNode): Set<string> {
  const names = new Set<string>(['Self']);
  for (const clause of decl.namedChildren) {
    if (clause?.type !== 'type_parameters') continue;
    for (const parameter of clause.namedChildren) {
      const name = parameter?.namedChildren.find((child) => child?.type === 'type_identifier');
      if (name) names.add(identifierText(name.text));
    }
  }
  return names;
}

/** A step of `operandTypes`: a type node to read, or a wrapper (a standard
 *  generic wrapper, its sugar form, or a key path) whose arguments were
 *  gathered apart and are added once they are read. */
type OperandFrame =
  | { readonly node: SyntaxNode; readonly into: Set<string> }
  | { readonly wrapper: string; readonly inner: Set<string>; readonly into: Set<string> };

/** An overload's operand types, by how specific they are: concrete types,
 *  key paths over generic types only, and other wrappers over generic types
 *  only (`[Element]`, `T?`). */
interface OperandSink {
  readonly concrete: Set<string>;
  readonly keyPaths: Set<string>;
  readonly wrappers: Set<string>;
}

/** The operand types of a type node: its nominal names, a wrapper by its
 *  concrete arguments (or, when it has none, in the sink's key-path or
 *  wrapper tier), and never the declaration's own generic parameters, which
 *  stand for any type. Iterative: nesting depth is input-controlled. */
function operandTypes(root: SyntaxNode, generic: ReadonlySet<string>, sink: OperandSink): void {
  const stack: OperandFrame[] = [{ node: root, into: sink.concrete }];
  while (stack.length > 0) {
    const frame = stack.pop()!;
    if ('wrapper' in frame) finishWrapper(frame, sink);
    else if (frame.node.type === 'user_type') readUserType(frame.node, frame.into, generic, stack);
    else readOtherType(frame.node, frame.into, stack);
  }
}

/** A wrapper's operand types are its arguments' (`M?`, `[M]`, `Set<M>` and
 *  `KeyPath<M, Int>` are `M` operands: every importer that writes `?`, `nil`
 *  or `[...]` has the wrapper itself). A wrapper over generic types only
 *  (`[Element]`, `KeyPath<Root, V>`) is an operand of the wrapper type,
 *  in the sink's tier for it. */
function finishWrapper(frame: Extract<OperandFrame, { wrapper: string }>, sink: OperandSink): void {
  for (const name of frame.inner) frame.into.add(name);
  if (frame.inner.size > 0) return;
  if (KEY_PATH_TYPES.has(frame.wrapper)) sink.keyPaths.add(frame.wrapper);
  else sink.wrappers.add(frame.wrapper);
}

/** A node other than a `user_type`: a sugar-spelled wrapper (`[T]`,
 *  `[K: V]`, `T?`) is read as a wrapper; `some P` and `any P` stand for any
 *  conforming type, like a generic parameter; any other node by its
 *  children. */
function readOtherType(node: SyntaxNode, into: Set<string>, stack: OperandFrame[]): void {
  if (node.type === 'opaque_type' || node.type === 'existential_type') return;
  const sugar = SUGAR_TYPES[node.type];
  let target = into;
  if (sugar !== undefined) {
    target = new Set();
    stack.push({ wrapper: sugar, inner: target, into });
  }
  for (const child of node.namedChildren)
    if (child !== null) stack.push({ node: child, into: target });
}

/** A `user_type`: its names count unless they are generic, and its type
 *  arguments are read next; a wrapper's arguments are read apart. */
function readUserType(
  node: SyntaxNode,
  into: Set<string>,
  generic: ReadonlySet<string>,
  stack: OperandFrame[],
): void {
  const names = node.namedChildren.filter((child) => child?.type === 'type_identifier');
  const lastName = names.at(-1);
  const last = lastName ? identifierText(lastName.text) : undefined;
  let target = into;
  if (
    last !== undefined &&
    isStandardName(names) &&
    (KEY_PATH_TYPES.has(last) || WRAPPER_TYPES.has(last))
  ) {
    target = new Set();
    stack.push({ wrapper: last, inner: target, into });
  } else addOperandNames(names, generic, into);
  for (const child of node.namedChildren)
    if (child?.type === 'type_arguments') stack.push({ node: child, into: target });
}

/** Whether a type's name is a standard one: unqualified (`Array`) or
 *  qualified by the standard module (`Swift.Array`). `Foo.Array` is a
 *  nominal type of its own, reached through its qualifier. */
function isStandardName(names: readonly (SyntaxNode | null)[]): boolean {
  return names.length === 1 || (names.length === 2 && identifierText(names[0]!.text) === 'Swift');
}

/** The names of a type as operand types, without generic parameters and
 *  wrapper names: `Foo.Array` counts by its qualifier `Foo`, which every
 *  importer writing the type writes too. */
function addOperandNames(
  names: readonly (SyntaxNode | null)[],
  generic: ReadonlySet<string>,
  into: Set<string>,
): void {
  for (const name of names) {
    const text = identifierText(name!.text);
    if (!WRAPPER_TYPES.has(text) && !generic.has(text)) into.add(text);
  }
}

/** The operand types of an operator function's parameters; a protocol
 *  (`protocols`) stands for any conforming type, like a generic parameter. */
function parameterTypes(decl: SyntaxNode, sink: OperandSink, protocols: ReadonlySet<string>): void {
  const generic = genericParameters(decl);
  for (const name of protocols) generic.add(name);
  for (const parameter of decl.namedChildren)
    if (parameter?.type === 'parameter')
      for (const child of parameter.namedChildren)
        if (child !== null && child.type !== 'simple_identifier')
          operandTypes(child, generic, sink);
}

/** The operand types an overload is reached by: its concrete types; with
 *  none, its key paths over generic types (`\Model.id == 5`); with neither,
 *  its wrappers over generic types (`[T]`). A less specific tier never joins
 *  a more specific one: `(KeyPath<Root, V>, V?)` is not an optional
 *  operand. */
function reachingOperands(sink: OperandSink): ReadonlySet<string> {
  if (sink.concrete.size > 0) return sink.concrete;
  if (sink.keyPaths.size > 0) return sink.keyPaths;
  return sink.wrappers;
}

/** Record a standard-operator overload with its operand types; the type that
 *  declares it (`owner`) is an operand type too (`Self`). With no operand
 *  type (generic or protocol-typed parameters, and no owner or a protocol
 *  as the owner), any operand reaches it. */
function recordStandardOperator(
  facts: DeclCollector,
  decl: SyntaxNode,
  token: string,
  owners: readonly string[] = [],
  ownerIsProtocol = false,
): void {
  let types = facts.stdOps.get(token);
  if (types === undefined) {
    types = new Set();
    facts.stdOps.set(token, types);
  }
  const sink: OperandSink = { concrete: new Set(), keyPaths: new Set(), wrappers: new Set() };
  parameterTypes(decl, sink, facts.protocols);
  const operands = reachingOperands(sink);
  for (const type of operands) types.add(type);
  // The declaring type is the `Self` operand, also a standard wrapper's
  // (`extension Array { static func - (l: Self, r: Self) -> Self }`).
  for (const owner of owners) if (owner !== '') types.add(owner);
  if (operands.size === 0 && (ownerIsProtocol || owners.every((owner) => owner === '')))
    facts.anyOps.add(token);
  if (!BOOLEAN_RESULTS.has(token) && returnsOtherType(decl, owners)) facts.retypeOps.add(token);
}

/** Whether an operator function's result is of a type none of its operands
 *  has: a result type name that is not a parameter type, the declaring
 *  type, `Self` or a generic parameter (wrappers aside: `-> M?` over `M` is
 *  an `M` result). */
function returnsOtherType(decl: SyntaxNode, owners: readonly string[]): boolean {
  const result = declaredResultTypes(decl);
  if (result.size === 0) return false;
  const operands = parameterTypeNames(decl);
  for (const owner of owners) operands.add(owner);
  for (const name of result)
    if (!WRAPPER_TYPES.has(name) && !KEY_PATH_TYPES.has(name) && !operands.has(name)) return true;
  return false;
}

/** The type names after a function's `->`. */
function declaredResultTypes(decl: SyntaxNode): Set<string> {
  const names = new Set<string>();
  let afterArrow = false;
  for (const child of decl.children) {
    if (child?.type === '->') afterArrow = true;
    else if (afterArrow && child?.isNamed && child.type !== 'function_body')
      typeNames(child, names);
  }
  return names;
}

/** The type names a function's parameters write, with its own generic
 *  parameters and `Self`. */
function parameterTypeNames(decl: SyntaxNode): Set<string> {
  const names = genericParameters(decl);
  for (const parameter of decl.namedChildren) {
    if (parameter?.type !== 'parameter') continue;
    for (const child of parameter.namedChildren)
      if (child !== null && child.type !== 'simple_identifier') typeNames(child, names);
  }
  return names;
}

/** Standard-library protocols with operator requirements or common operator
 *  extensions: an extension of one is a protocol extension, whose `Self` is
 *  any conforming type. */
const STANDARD_PROTOCOLS: ReadonlySet<string> = new Set([
  'AdditiveArithmetic',
  'BinaryFloatingPoint',
  'BinaryInteger',
  'BidirectionalCollection',
  'Collection',
  'Comparable',
  'Equatable',
  'Error',
  'FixedWidthInteger',
  'FloatingPoint',
  'Hashable',
  'Identifiable',
  'MutableCollection',
  'Numeric',
  'OptionSet',
  'RandomAccessCollection',
  'RangeReplaceableCollection',
  'RawRepresentable',
  'Sequence',
  'SetAlgebra',
  'SignedInteger',
  'SignedNumeric',
  'SIMD',
  'Strideable',
  'StringProtocol',
  'UnsignedInteger',
]);

/** Type names under `node`, sugar forms as the types they spell. */
function typeNames(node: SyntaxNode, into: Set<string>): void {
  const stack = [node];
  while (stack.length > 0) {
    const next = stack.pop()!;
    if (next.type === 'type_identifier') into.add(identifierText(next.text));
    const sugar = SUGAR_TYPES[next.type];
    if (sugar !== undefined) into.add(sugar);
    for (const child of next.namedChildren) if (child !== null) stack.push(child);
  }
}

/** The declared type of a top-level function (its result) or variable (its
 *  annotation, or the type it is constructed from). */
function recordResult(facts: DeclCollector, name: string, decl: SyntaxNode): void {
  const types = declaredTypes(decl);
  // A result that is one of the function's own generic parameters (`func
  // id<T>(_ x: T) -> T`) is the type of its argument: it tells nothing.
  const generic = genericParameters(decl);
  if ([...types].some((type) => generic.has(type))) types.add(UNTOLD_RESULT);
  addTypes(facts.results, name, types);
}

/** Recorded among the declared types of a top-level function whose result is
 *  one of its generic parameters. It is no identifier, so it names no type. */
export const UNTOLD_RESULT = '?';

/** Record a member of `owner`'s body or extension, with its declared
 *  types (none for an initializer). */
function recordMember(facts: DeclCollector, owner: string, name: string, decl: SyntaxNode): void {
  const key = `${owner}.${name}`;
  if (!facts.members.has(key)) facts.members.set(key, new Set());
  if (name !== 'init') addTypes(facts.members, key, declaredTypes(decl));
}

function addTypes(into: Map<string, Set<string>>, name: string, types: ReadonlySet<string>): void {
  if (types.size === 0) return;
  let known = into.get(name);
  if (known === undefined) {
    known = new Set();
    into.set(name, known);
  }
  for (const type of types) known.add(type);
}

/** A function's result types, or a variable's annotation or the type its
 *  value is constructed from. */
function declaredTypes(decl: SyntaxNode): Set<string> {
  const types = new Set<string>();
  let afterArrow = false;
  for (const child of decl.children) {
    if (child === null) continue;
    if (child.type === '->') afterArrow = true;
    else if (afterArrow && child.isNamed && child.type !== 'function_body') typeNames(child, types);
    else if (child.type === 'type_annotation') typeNames(child, types);
  }
  const value = decl.childForFieldName('value');
  const callee = value?.type === 'call_expression' ? value.namedChildren[0] : undefined;
  if (callee?.type === 'simple_identifier') types.add(identifierText(callee.text));
  return types;
}

/** An operator function's token, when it names a custom operator. */
function customOperatorOf(name: SyntaxNode | null): string | undefined {
  if (name === null || !isOperatorToken(name)) return undefined;
  const token = name.type === 'custom_operator' ? name.text : name.type;
  return STANDARD_OPERATORS.has(token) ? undefined : token;
}

interface DeclCollector {
  readonly top: Set<string>;
  readonly ops: Set<string>;
  /** Overloaded standard operators, by token: the operand types. */
  readonly stdOps: Map<string, Set<string>>;
  /** Standard operators overloaded for any operand. */
  readonly anyOps: Set<string>;
  /** Standard operators with an overload of another result type. */
  readonly retypeOps: Set<string>;
  /** Types declared at the top level. */
  readonly types: Set<string>;
  /** The protocols the file declares at the top level, and the standard
   *  ones: a parameter or extension of one stands for any conforming type. */
  readonly protocols: ReadonlySet<string>;
  /** The structs, classes, enums and actors the file declares at the top
   *  level. */
  readonly concreteTypes: ReadonlySet<string>;
  /** Top-level functions and variables, by name: their declared types. */
  readonly results: Map<string, Set<string>>;
  /** Top-level types, protocols and extended types, by name: the names
   *  their inheritance clauses list. */
  readonly supers: Map<string, Set<string>>;
  /** Classes, by name: the first name their inheritance clause lists. */
  readonly bases: Map<string, Set<string>>;
  /** Every type the file extends. */
  readonly extended: Set<string>;
  /** Functions by name, initializers by type: their parameter types. */
  readonly params: Map<string, Set<string>>;
  /** Type-body and extension members, keyed `Owner.member`: their
   *  declared types. */
  readonly members: Map<string, Set<string>>;
  /** Macros, by name: what their `names:` clauses introduce. */
  readonly macros: Map<string, Set<string>>;
  /** Custom attributes, by name: the top-level declarations they mark. */
  readonly applied: Map<string, Set<string>>;
  readonly ext: Set<string>;
  readonly statics: Set<string>;
  readonly extTypes: Set<string>;
  readonly aliases: SwiftAlias[];
}

/** Declaration kind of a `class_declaration`: class, struct, enum, actor or extension. */
const declarationKind = (decl: SyntaxNode): string | undefined =>
  decl.childForFieldName('declaration_kind')?.type;

/** Members that hold nothing another file reaches without the type's name,
 *  or that the walk handles; anything else in a body is unmodelled. No
 *  directive appears here: the conditional-directive preprocessing blanks a
 *  balanced `#if` group inside a body, and any other directive or diagnostic
 *  in a body parses as an error. */
const PLAIN_BODY_MEMBERS: ReadonlySet<string> = new Set([
  'comment',
  'multiline_comment',
  'init_declaration',
  'deinit_declaration',
  'subscript_declaration',
  'typealias_declaration',
  'associatedtype_declaration',
  'protocol_declaration',
  'protocol_function_declaration',
  'protocol_property_declaration',
  'enum_entry',
  'property_declaration',
  'function_declaration',
  'class_declaration',
]);

/** Statics, enum cases, custom operators and aliases of a type body, nested
 *  types included; `owner` is the name the file is reached by for this body.
 *  Iterative: nesting depth is input-controlled. */
function collectTypeBody(body: SyntaxNode | null, facts: DeclCollector, owner: string): void {
  const bodies: SyntaxNode[] = body === null ? [] : [body];
  while (bodies.length > 0) {
    const current = bodies.pop()!;
    assertParsed(current);
    for (const member of current.namedChildren)
      if (member !== null) collectTypeMember(member, facts, owner, bodies);
  }
}

/** One member of a type body; a nested type's body joins `bodies`. */
function collectTypeMember(
  member: SyntaxNode,
  facts: DeclCollector,
  owner: string,
  bodies: SyntaxNode[],
): void {
  if (!PLAIN_BODY_MEMBERS.has(member.type)) throw new UnmodelledForm('unknown-node');
  if (isFilePrivate(member)) return;
  switch (member.type) {
    case 'enum_entry':
      recordEnumCases(member, facts);
      break;
    case 'property_declaration':
      recordTypeProperty(member, facts, owner);
      break;
    case 'typealias_declaration':
      recordAlias(member, facts, owner);
      break;
    case 'protocol_declaration':
      protocolAliases(member, facts, owner);
      protocolRequirements(member, facts, owner);
      break;
    case 'function_declaration':
      collectTypeFunction(member, facts, owner);
      break;
    case 'init_declaration':
      recordParams(facts, owner, member);
      recordMember(facts, owner, 'init', member);
      break;
    case 'subscript_declaration':
      recordMember(facts, owner, 'subscript', member);
      break;
    case 'class_declaration':
      collectNestedType(member, facts, bodies);
      break;
  }
}

/** The cases of an `enum_entry`. */
function recordEnumCases(entry: SyntaxNode, facts: DeclCollector): void {
  for (const name of entry.childrenForFieldName('name'))
    if (name.type === 'simple_identifier') facts.statics.add(identifierText(name.text));
}

/** A stored or computed property of a type body: a static one is reached by
 *  an implicit member, any one as a member of `owner`. */
function recordTypeProperty(member: SyntaxNode, facts: DeclCollector, owner: string): void {
  if (isStaticMember(member)) boundNames(member, facts.statics);
  const names = new Set<string>();
  boundNames(member, names);
  for (const name of names) recordMember(facts, owner, name, member);
}

/** A type nested in a type body: its inheritance clauses, and its body
 *  (an extension's has none to walk). */
function collectNestedType(member: SyntaxNode, facts: DeclCollector, bodies: SyntaxNode[]): void {
  // A parse error in a nested type's header can hide what follows.
  assertParsed(member);
  const name = member.childForFieldName('name');
  if (name?.type === 'type_identifier') recordSupers(member, facts, identifierText(name.text));
  const nested = member.childForFieldName('body');
  if (declarationKind(member) !== 'extension' && nested !== null) bodies.push(nested);
}

function collectTypeFunction(member: SyntaxNode, facts: DeclCollector, owner: string): void {
  const name = functionName(member);
  const op = customOperatorOf(name);
  const std = standardOperatorOf(name);
  if (op !== undefined) facts.ops.add(op);
  else if (std !== undefined) recordStandardOperator(facts, member, std, [owner]);
  else if (name?.type === 'simple_identifier') {
    if (isStaticMember(member)) facts.statics.add(identifierText(name.text));
    recordParams(facts, identifierText(name.text), member);
    recordMember(facts, owner, identifierText(name.text), member);
  }
}

/** Record the types `decl`'s parameters are written with under `name` (a
 *  function's name, an initializer's type), without its generic
 *  parameters. */
function recordParams(facts: DeclCollector, name: string, decl: SyntaxNode): void {
  const generic = genericParameters(decl);
  for (const type of parameterTypeNames(decl)) {
    if (generic.has(type) || type === 'Self') continue;
    let known = facts.params.get(name);
    if (known === undefined) {
      known = new Set();
      facts.params.set(name, known);
    }
    known.add(type);
  }
}

/** The name an extension's extended type is spelled by: the trailing
 *  identifier of `A.B<C>`, or the standard type a sugar form spells. */
/** Whether an extension extends a standard wrapper: `[T]`, `T?`, or a
 *  wrapper's name unqualified or qualified by `Swift` (not `Foo.Array`). */
function extendsStandardWrapper(extended: SyntaxNode | null, typeName: string): boolean {
  if (extended === null || !WRAPPER_TYPES.has(typeName)) return false;
  if (SUGAR_TYPES[extended.type] !== undefined) return true;
  return isStandardName(
    extended.namedChildren.filter((child) => child?.type === 'type_identifier'),
  );
}

/** The operand names of a nominal extended type: its name, or, for one
 *  named like a wrapper (`Foo.Array`), its qualifiers, as in `operandTypes`. */
function nominalNames(extended: SyntaxNode | null, typeName: string): readonly string[] {
  if (!WRAPPER_TYPES.has(typeName) || extended === null) return [typeName];
  const qualifiers = new Set<string>();
  addOperandNames(
    extended.namedChildren.filter((child) => child?.type === 'type_identifier'),
    new Set(),
    qualifiers,
  );
  return [...qualifiers];
}

function extendedTypeName(extended: SyntaxNode | null): string | undefined {
  if (extended === null) return undefined;
  const sugar = SUGAR_TYPES[extended.type];
  if (sugar !== undefined) return sugar;
  if (extended.type !== 'user_type') return undefined;
  const children = extended.namedChildren;
  for (let i = children.length - 1; i >= 0; i--) {
    const child = children[i];
    if (child?.type === 'type_identifier') return identifierText(child.text);
  }
  return undefined;
}

/** Members of an `extension T` body, and whether T itself must be provided. */
function collectExtension(decl: SyntaxNode, facts: DeclCollector): void {
  const typeName = extendedTypeName(decl.childForFieldName('name'));
  if (typeName === undefined) throw new UnmodelledForm('unnamed-extended-type');
  const body = decl.childForFieldName('body');
  if (body !== null) assertParsed(body);
  // Every member of a `private extension` is file-private.
  if (isFilePrivate(decl)) {
    checkPrivateExtension(body);
    return;
  }
  const wrapper = extendsStandardWrapper(decl.childForFieldName('name'), typeName);
  const self: ExtensionSelf = {
    operands: extensionSelfOperands(decl, typeName, wrapper),
    isProtocol: extendsProtocol(facts, typeName, wrapper),
  };
  recordSupers(decl, facts, typeName);
  facts.extended.add(typeName);
  let reachedThroughType = decl.namedChildren.some(
    (child) => child?.type === 'inheritance_specifier',
  );
  let members = 0;
  for (const member of body?.namedChildren ?? []) {
    if (member === null) continue;
    if (!PLAIN_BODY_MEMBERS.has(member.type)) throw new UnmodelledForm('unknown-node');
    const read = collectExtensionMember(member, facts, typeName, self);
    if (read === undefined) continue;
    members++;
    if (read.reachedThroughType) reachedThroughType = true;
  }
  if (reachedThroughType || members === 0) facts.extTypes.add(typeName);
}

/** What `Self` is in an extension's operator overloads: its operand types,
 *  and whether it may be any type conforming to an extended protocol. */
interface ExtensionSelf {
  readonly operands: readonly string[];
  readonly isProtocol: boolean;
}

/** Whether an extended type may be a protocol: one the file declares, a
 *  standard one, or any type other than a standard wrapper that the file
 *  does not declare as a struct, class, enum or actor (a protocol of
 *  another file cannot be told from a type of another file). */
function extendsProtocol(facts: DeclCollector, typeName: string, wrapper: boolean): boolean {
  if (facts.protocols.has(typeName)) return true;
  return !wrapper && !facts.concreteTypes.has(typeName);
}

/** The `Self` operand of an extension's operator overloads: the extended
 *  type, or, for a standard wrapper constrained to a concrete element
 *  (`extension Optional where Wrapped == Model`), that element, read as an
 *  operand (`Wrapped == [Int]` is an `Int` operand). */
function extensionSelfOperands(
  decl: SyntaxNode,
  typeName: string,
  wrapper: boolean,
): readonly string[] {
  if (!wrapper) return nominalNames(decl.childForFieldName('name'), typeName);
  // Both sides of `==` (`Wrapped == M` or `M == Wrapped`); the wrapper's own
  // parameters stand for any type, so only concrete types count.
  const sink: OperandSink = { concrete: new Set(), keyPaths: new Set(), wrappers: new Set() };
  for (const side of equalityConstraintSides(decl)) constraintSide(side, sink);
  return sink.concrete.size > 0 ? [...sink.concrete] : [typeName];
}

/** Both sides of every `A == B` in a declaration's `where` clause. */
function equalityConstraintSides(decl: SyntaxNode): SyntaxNode[] {
  const sides: SyntaxNode[] = [];
  for (const clause of decl.namedChildren) {
    if (clause?.type !== 'type_constraints') continue;
    for (const constraint of clause.namedChildren)
      for (const equality of constraint?.namedChildren ?? [])
        if (equality?.type === 'equality_constraint') pushNamedChildren(sides, equality);
  }
  return sides;
}

/** One side of a `where A == B` clause: a type, or a name (the left side
 *  parses as an identifier, `Wrapped` or `Wrapped.Element`). */
function constraintSide(side: SyntaxNode, sink: OperandSink): void {
  if (side.type !== 'identifier') {
    operandTypes(side, WRAPPER_PARAMETERS, sink);
    return;
  }
  const last = lastNamedChildOfType(side, 'simple_identifier');
  const name = last === undefined ? undefined : identifierText(last.text);
  if (name !== undefined && !WRAPPER_PARAMETERS.has(name) && !WRAPPER_TYPES.has(name))
    sink.concrete.add(name);
}

/** The last named child of `node` of type `type`. */
function lastNamedChildOfType(node: SyntaxNode, type: string): SyntaxNode | undefined {
  const children = node.namedChildren;
  for (let i = children.length - 1; i >= 0; i--) {
    const child = children[i];
    if (child?.type === type) return child;
  }
  return undefined;
}

/** The generic parameters of the standard wrappers, and `Self`. */
const WRAPPER_PARAMETERS: ReadonlySet<string> = new Set([
  'Self',
  'Wrapped',
  'Element',
  'Key',
  'Value',
]);

/** A `private extension` declares nothing another file reaches, but a parse
 *  error in a nested type's body can hide what follows. */
function checkPrivateExtension(body: SyntaxNode | null): void {
  for (const member of body?.namedChildren ?? [])
    if (member?.type === 'class_declaration')
      collectTypeBody(member.childForFieldName('body'), emptyCollector(), '');
}

/** One member of an extension body: undefined for a form that is not a
 *  member (a comment, a deinitializer), else whether it makes the extended
 *  type itself something an importer must provide. */
function collectExtensionMember(
  member: SyntaxNode,
  facts: DeclCollector,
  typeName: string,
  self: ExtensionSelf,
): { readonly reachedThroughType: boolean } | undefined {
  switch (member.type) {
    case 'function_declaration':
      return { reachedThroughType: collectExtensionFunction(member, facts, typeName, self) };
    case 'property_declaration': {
      if (isFilePrivate(member)) return { reachedThroughType: false };
      const names = new Set<string>();
      boundNames(member, names);
      for (const name of names) {
        facts.ext.add(name);
        recordMember(facts, typeName, name, member);
      }
      return { reachedThroughType: false };
    }
    case 'class_declaration':
    case 'protocol_declaration':
    case 'typealias_declaration':
      collectExtensionType(member, facts, typeName);
      return { reachedThroughType: false };
    case 'subscript_declaration':
      if (isFilePrivate(member)) return { reachedThroughType: false };
      // `xs[safe: 3]` reaches it through a value whose type it may never
      // write; the label is written.
      subscriptLabels(member, facts.ext);
      recordMember(facts, typeName, 'subscript', member);
      return { reachedThroughType: true };
    case 'init_declaration':
      if (isFilePrivate(member)) return { reachedThroughType: false };
      recordParams(facts, typeName, member);
      recordMember(facts, typeName, 'init', member);
      return { reachedThroughType: true };
    default:
      return undefined;
  }
}

/** Extension methods the compiler calls without their name being written. */
const CALLED_UNNAMED: ReadonlySet<string> = new Set([
  'callAsFunction',
  'buildBlock',
  'buildPartialBlock',
  'buildExpression',
  'buildOptional',
  'buildEither',
  'buildArray',
  'buildLimitedAvailability',
  'buildFinalResult',
  'buildIf',
]);

/** A function of an extension body; true when it is used through a value of
 *  the extended type without writing its name. */
function collectExtensionFunction(
  member: SyntaxNode,
  facts: DeclCollector,
  typeName: string,
  self: ExtensionSelf,
): boolean {
  if (isFilePrivate(member)) return false;
  const name = functionName(member);
  if (name?.type === 'simple_identifier') {
    facts.ext.add(identifierText(name.text));
    recordParams(facts, identifierText(name.text), member);
    recordMember(facts, typeName, identifierText(name.text), member);
    // `t()` calls it through a value of T without writing its name, and a
    // `@T` body calls a result builder's `build*` methods unnamed.
    return CALLED_UNNAMED.has(identifierText(name.text));
  }
  const op = customOperatorOf(name);
  if (op !== undefined) {
    facts.ops.add(op);
    return false;
  }
  // A standard-operator overload is used through values of T.
  const std = standardOperatorOf(name);
  if (std !== undefined) recordStandardOperator(facts, member, std, self.operands, self.isProtocol);
  return true;
}

/** A type, protocol or alias declared in an extension body. */
function collectExtensionType(member: SyntaxNode, facts: DeclCollector, typeName: string): void {
  if (isFilePrivate(member)) return;
  assertParsed(member);
  const name = member.childForFieldName('name');
  if (name?.type !== 'type_identifier') return;
  const nested = identifierText(name.text);
  facts.ext.add(nested);
  // An extension's alias stands for its right side once the extended
  // type is reached too (`Host.Model`, or `Model` inside a `Host`).
  if (member.type === 'typealias_declaration') recordAlias(member, facts, typeName);
  if (member.type === 'protocol_declaration') protocolAliases(member, facts, nested);
  // A body nested in an extension is reached by the nested type's name.
  if (member.type === 'class_declaration')
    collectTypeBody(member.childForFieldName('body'), facts, nested);
}

/** The argument labels of a subscript (`subscript(safe i: Int)`). */
function subscriptLabels(member: SyntaxNode, into: Set<string>): void {
  for (const parameter of member.namedChildren) {
    const label =
      parameter?.type === 'parameter' ? parameter.childForFieldName('external_name') : null;
    if (label?.type === 'simple_identifier' && label.text !== '_')
      into.add(identifierText(label.text));
  }
}

/** Top-level declarations the walk reads. */
export const SWIFT_TOP_LEVEL_DECLARATIONS: ReadonlySet<string> = new Set([
  'class_declaration',
  'protocol_declaration',
  'typealias_declaration',
  'macro_declaration',
  'precedence_group_declaration',
  'operator_declaration',
  'function_declaration',
  'property_declaration',
]);

/** Top-level nodes that declare nothing another file can name: imports,
 *  comments and directives, and the statements and expressions of a
 *  `main.swift` (from the grammar's `source_file` children). */
export const SWIFT_TOP_LEVEL_PLAIN: ReadonlySet<string> = new Set([
  'import_declaration',
  'comment',
  'multiline_comment',
  'directive',
  'diagnostic',
  'shebang_line',
  'additive_expression',
  'array_literal',
  'as_expression',
  'assignment',
  'await_expression',
  'bang',
  'bin_literal',
  'bitwise_operation',
  'boolean_literal',
  'call_expression',
  'check_expression',
  'comparison_expression',
  'conjunction_expression',
  'constructor_expression',
  'custom_operator',
  'dictionary_literal',
  'disjunction_expression',
  'do_statement',
  'equality_expression',
  'for_statement',
  'fully_open_range',
  'guard_statement',
  'hex_literal',
  'if_statement',
  'infix_expression',
  'integer_literal',
  'key_path_expression',
  'key_path_string_expression',
  'lambda_literal',
  'line_string_literal',
  'multi_line_string_literal',
  'multiplicative_expression',
  'navigation_expression',
  'nil_coalescing_expression',
  'oct_literal',
  'open_end_range_expression',
  'open_start_range_expression',
  'playground_literal',
  'postfix_expression',
  'prefix_expression',
  'range_expression',
  'raw_string_literal',
  'real_literal',
  'regex_literal',
  'repeat_while_statement',
  'selector_expression',
  'self_expression',
  'simple_identifier',
  'special_literal',
  'statement_label',
  'super_expression',
  'switch_statement',
  'ternary_expression',
  'throw_keyword',
  'try_expression',
  'tuple_expression',
  'value_pack_expansion',
  'value_parameter_pack',
  'while_statement',
]);

/** Top-level freestanding macros that, by name, declare nothing another file
 *  can name: `#Preview` registers a preview under a compiler-private name, and
 *  `#_sourceLocation` is a compiler directive. (`#warning` and `#error` parse
 *  as `diagnostic`, already plain.) A module's own macro of the same name is
 *  not told apart. */
export const SWIFT_PLAIN_MACROS: ReadonlySet<string> = new Set(['Preview', '_sourceLocation']);

/** Top-level nodes the grammar allows whose declarations the walk cannot
 *  read: a freestanding macro other than `SWIFT_PLAIN_MACROS` may declare
 *  anything, and an initializer or associated type at the top level only
 *  appears after a misparse. Any node in none of the three sets is treated the
 *  same way. */
export const SWIFT_TOP_LEVEL_UNKNOWN: ReadonlySet<string> = new Set([
  'macro_invocation',
  'init_declaration',
  'associatedtype_declaration',
]);

const standardTopLevel = (): TopLevelTypes => ({
  protocols: STANDARD_PROTOCOLS,
  concreteTypes: new Set(),
});

const emptyCollector = (topLevel?: TopLevelTypes): DeclCollector => ({
  top: new Set(),
  ops: new Set(),
  stdOps: new Map(),
  anyOps: new Set(),
  retypeOps: new Set(),
  types: new Set(),
  ...(topLevel ?? standardTopLevel()),
  results: new Map(),
  supers: new Map(),
  bases: new Map(),
  extended: new Set(),
  params: new Map(),
  members: new Map(),
  macros: new Map(),
  applied: new Map(),
  ext: new Set(),
  statics: new Set(),
  extTypes: new Set(),
  aliases: [],
});

/** A node that declares something; under an `ERROR` it may be hidden. */
const DECLARATION_NODE = /_declaration$|^enum_entry$/;
const STRING_LITERALS: ReadonlySet<string> = new Set([
  'line_string_literal',
  'multi_line_string_literal',
  'raw_string_literal',
]);

/** A parse error deeper than the positions the walk checks can still hide
 *  declarations: an `ERROR` holding a declaration, or an unterminated string
 *  or `ERROR` that runs to the end of the file and swallows what follows.
 *  Only for a tree that has an error at all. One pass, iterative. */
function assertNothingHidden(root: SyntaxNode): void {
  if (!root.hasError) return;
  const lastEnd = root.lastChild?.endIndex ?? root.endIndex;
  const cursor = root.walk();
  // How many `ERROR` nodes enclose the current one.
  const inError: boolean[] = [];
  let errors = 0;
  for (;;) {
    const node = cursor.currentNode;
    const isError = node.isError;
    assertNodeHidesNothing(node, errors > 0, lastEnd);
    if (cursor.gotoFirstChild()) {
      inError.push(isError);
      if (isError) errors++;
      continue;
    }
    const next = climbToNextSibling(cursor, inError);
    errors -= next.errorsLeft;
    if (!next.moved) break;
  }
}

/** Throw when `node` can hide declarations: a declaration under an `ERROR`,
 *  or an `ERROR` or unterminated string that runs to the end of the file. */
function assertNodeHidesNothing(node: SyntaxNode, insideError: boolean, lastEnd: number): void {
  if (insideError && DECLARATION_NODE.test(node.type))
    throw new UnmodelledForm('error-hides-declaration');
  // A string is unterminated when the parser had to insert its closing
  // delimiter (an error inside the literal); a complete literal that just
  // happens to be the last token hides nothing.
  const unterminated = node.isError || (STRING_LITERALS.has(node.type) && node.hasError);
  if (unterminated && node.endIndex >= lastEnd) throw new UnmodelledForm('unterminated-to-eof');
}

/** Move to the next sibling, climbing as needed; how many `ERROR` nodes the
 *  climb left, and false at the end of the tree. */
function climbToNextSibling(
  cursor: ReturnType<SyntaxNode['walk']>,
  inError: boolean[],
): { readonly moved: boolean; readonly errorsLeft: number } {
  let moved = cursor.gotoNextSibling();
  let errorsLeft = 0;
  while (!moved && cursor.gotoParent()) {
    if (inError.pop()) errorsLeft++;
    moved = cursor.gotoNextSibling();
  }
  return { moved, errorsLeft };
}

/** A non-private `typealias`: its name and every type name on its right;
 *  `owner` when it is declared in a type body. */
function recordAlias(decl: SyntaxNode, facts: DeclCollector, owner?: string): void {
  if (isFilePrivate(decl)) return;
  const [name, ...right] = decl.childrenForFieldName('name');
  if (name?.type !== 'type_identifier') return;
  const of = aliasedNames(right);
  if (of.size === 0) return;
  facts.aliases.push({
    name: identifierText(name.text),
    ...(owner === undefined ? {} : { owner }),
    of: sortedNames(of),
  });
}

/** The type names on an alias's right; `[Int]`, `[K: V]` and `T?` stand for
 *  `Array`, `Dictionary` and `Optional` too. */
function aliasedNames(right: readonly SyntaxNode[]): Set<string> {
  const of = new Set<string>();
  const stack = [...right];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === 'type_identifier') {
      of.add(identifierText(node.text));
      continue;
    }
    const sugar = SUGAR_TYPES[node.type];
    if (sugar !== undefined) of.add(sugar);
    pushNamedChildren(stack, node);
  }
  return of;
}

/** The aliases of a protocol body (`P.Completion`, or `Completion` in a
 *  conforming type), which stand for their right side once `owner` is
 *  reached. */
function protocolAliases(decl: SyntaxNode, facts: DeclCollector, owner: string): void {
  for (const member of decl.childForFieldName('body')?.namedChildren ?? [])
    if (member?.type === 'typealias_declaration') recordAlias(member, facts, owner);
}

/** The requirements of a protocol body, as members of `owner`: a call through
 *  a value of the protocol is bound to them, whatever type conforms. */
function protocolRequirements(decl: SyntaxNode, facts: DeclCollector, owner: string): void {
  for (const member of decl.childForFieldName('body')?.namedChildren ?? []) {
    if (member === null) continue;
    if (member.type === 'protocol_property_declaration') {
      const names = new Set<string>();
      boundNames(member, names);
      for (const name of names) recordMember(facts, owner, name, member);
    } else if (member.type === 'protocol_function_declaration') {
      const name = functionName(member);
      if (name?.type === 'simple_identifier')
        recordMember(facts, owner, identifierText(name.text), member);
    } else if (member.type === 'subscript_declaration')
      recordMember(facts, owner, 'subscript', member);
  }
}

const WORD = /[A-Za-z_]\w*/g;
const isWordChar = (char: string | undefined): boolean => char !== undefined && /\w/.test(char);
const isSpace = (char: string | undefined): boolean => char !== undefined && /\s/.test(char);

/** Every `typealias Name = Right` written in `text`, with the right side up
 *  to the end of its first line (the next line when `=` ends a line) or a
 *  `;`. A linear scan: each character is read a bounded number of times. */
export function aliasesInText(text: string): { name: string; right: string }[] {
  const found: { name: string; right: string }[] = [];
  let at = text.indexOf(ALIAS_KEYWORD);
  while (at >= 0) {
    const next = isWordChar(text[at - 1]) ? { resume: at + 1 } : aliasAt(text, at);
    if (next.alias !== undefined) found.push(next.alias);
    at = text.indexOf(ALIAS_KEYWORD, next.resume);
  }
  return found;
}

const ALIAS_KEYWORD = 'typealias';

/** The alias of the `typealias` keyword at `at`, and where the search for
 *  the next keyword resumes. */
function aliasAt(
  text: string,
  at: number,
): { readonly alias?: { name: string; right: string }; readonly resume: number } {
  let i = at + ALIAS_KEYWORD.length;
  if (!isSpace(text[i])) return { resume: at + 1 };
  while (isSpace(text[i])) i++;
  if (text[i] === '`') i++;
  const start = i;
  if (!/[A-Za-z_]/.test(text[i] ?? '')) return { resume: at + 1 };
  while (isWordChar(text[i])) i++;
  const name = text.slice(start, i);
  // `=` must follow on the name's line.
  while (i < text.length && text[i] !== '=' && text[i] !== '\n') i++;
  if (text[i] !== '=') {
    // No later keyword of this line can match either, but the line's last
    // one, whose name may follow on the next line.
    const last = text.lastIndexOf(ALIAS_KEYWORD, i - 1);
    return { resume: last > at ? last : i };
  }
  i++;
  while (text[i] === ' ' || text[i] === '\t') i++;
  if (text[i] === '\n') i++;
  // The right side ends at the line's end or at a `;`, after which another
  // declaration (another `typealias`) can follow on the same line; it runs
  // over the line's end while a bracket is open (`(\n    Payload\n) -> Void`).
  let end = i;
  let open = 0;
  for (; end < text.length && text[end] !== ';' && (text[end] !== '\n' || open > 0); end++)
    open += bracketStep(text, end, open);
  return { alias: { name, right: text.slice(i, end) }, resume: end };
}

/** How the character at `at` changes the open-bracket count (`open`): an
 *  opening `(`, `[` or `<` adds one, a closing one (not the `>` of `->`)
 *  removes one. */
function bracketStep(text: string, at: number, open: number): number {
  const c = text[at];
  if (c === '(' || c === '[' || c === '<') return 1;
  if (open === 0 || (c === '>' && text[at - 1] === '-')) return 0;
  return c === ')' || c === ']' || c === '>' ? -1 : 0;
}

/** Every alias of a file whose declarations are unknown, without owners: a
 *  `typealias` at any depth, and one written inside a parse error, read from
 *  the error's text. Its file is kept for every importer, so an alias can
 *  stand for its right side for any importer that writes its name. */
function collectAnyAliases(root: SyntaxNode): SwiftAlias[] {
  const facts = emptyCollector();
  const cursor = root.walk();
  for (;;) {
    const node = cursor.currentNode;
    if (node.type === 'typealias_declaration') recordAlias(node, facts);
    const inError = node.isError && node.text.includes('typealias');
    if (inError) errorTextAliases(node.text, facts);
    if (!inError && cursor.gotoFirstChild()) continue;
    if (!nextInTree(cursor)) break;
  }
  return facts.aliases;
}

/** The aliases written inside a parse error's text. */
function errorTextAliases(text: string, facts: DeclCollector): void {
  for (const { name, right } of aliasesInText(text)) {
    const of = sortedNames(new Set(right.match(WORD) ?? []));
    if (of.length > 0) facts.aliases.push({ name, of });
  }
}

/** Move the cursor to the next node in document order that is not below
 *  the current one; false at the end of the tree. */
function nextInTree(cursor: ReturnType<SyntaxNode['walk']>): boolean {
  let moved = cursor.gotoNextSibling();
  while (!moved && cursor.gotoParent()) moved = cursor.gotoNextSibling();
  return moved;
}

/** A top-level node that declares nothing another file can name. */
function isPlainTopLevel(decl: SyntaxNode): boolean {
  if (SWIFT_TOP_LEVEL_PLAIN.has(decl.type)) return true;
  if (decl.type !== 'macro_invocation') return false;
  const macro = decl.namedChildren.find((child) => child?.type === 'simple_identifier');
  return macro !== undefined && macro !== null && SWIFT_PLAIN_MACROS.has(macro.text);
}

/** One top-level declaration. */
function collectTopLevel(decl: SyntaxNode, facts: DeclCollector): void {
  if (!SWIFT_TOP_LEVEL_DECLARATIONS.has(decl.type)) throw new UnmodelledForm('unknown-node');
  // A parse error in a declaration's header hides it and what follows.
  assertParsed(decl);
  if (decl.type === 'operator_declaration') {
    collectOperatorDeclaration(decl, facts);
    return;
  }
  if (decl.type === 'class_declaration' && declarationKind(decl) === 'extension') {
    collectExtension(decl, facts);
    return;
  }
  if (isFilePrivate(decl)) checkPrivateTopLevel(decl);
  else collectVisibleTopLevel(decl, facts);
}

/** An operator is visible to every file that imports its module. */
function collectOperatorDeclaration(decl: SyntaxNode, facts: DeclCollector): void {
  for (const token of decl.children)
    if (token !== null && isOperatorToken(token))
      facts.ops.add(token.type === 'custom_operator' ? token.text : token.type);
}

/** Nothing in a private declaration is reachable, but a parse error in its
 *  body can hide the declarations after it. */
function checkPrivateTopLevel(decl: SyntaxNode): void {
  if (decl.type === 'class_declaration')
    collectTypeBody(decl.childForFieldName('body'), emptyCollector(), '');
  const body = decl.childForFieldName('body');
  if (decl.type === 'protocol_declaration' && body !== null) assertParsed(body);
}

/** A top-level declaration another file can name. */
function collectVisibleTopLevel(decl: SyntaxNode, facts: DeclCollector): void {
  switch (decl.type) {
    case 'class_declaration': {
      const name = decl.childForFieldName('name');
      if (name?.type !== 'type_identifier') break;
      const owner = identifierText(name.text);
      facts.top.add(owner);
      facts.types.add(owner);
      recordSupers(decl, facts, owner);
      recordApplied(decl, facts, [owner]);
      collectTypeBody(decl.childForFieldName('body'), facts, owner);
      break;
    }
    case 'protocol_declaration':
    case 'typealias_declaration':
      collectTopLevelProtocolOrAlias(decl, facts);
      break;
    case 'macro_declaration':
    case 'precedence_group_declaration': {
      const name = decl.namedChildren.find((child) => child?.type === 'simple_identifier');
      if (name) facts.top.add(identifierText(name.text));
      if (name && decl.type === 'macro_declaration')
        recordMacro(decl, facts, identifierText(name.text));
      break;
    }
    case 'function_declaration': {
      collectTopLevelFunction(decl, facts);
      const name = functionName(decl);
      if (name?.type === 'simple_identifier')
        recordApplied(decl, facts, [identifierText(name.text)]);
      break;
    }
    case 'property_declaration': {
      const names = new Set<string>();
      boundNames(decl, names);
      for (const name of names) {
        facts.top.add(name);
        recordResult(facts, name, decl);
      }
      recordApplied(decl, facts, names);
      break;
    }
  }
}

/** The attributes in `decl`'s modifiers. */
function attributesOf(decl: SyntaxNode): SyntaxNode[] {
  const attributes: SyntaxNode[] = [];
  for (const modifiers of decl.namedChildren)
    if (modifiers?.type === 'modifiers')
      for (const attribute of modifiers.namedChildren)
        if (attribute?.type === 'attribute') attributes.push(attribute);
  return attributes;
}

/** Record the custom attributes (`@AddMaker`) on the declarations `names`. */
function recordApplied(decl: SyntaxNode, facts: DeclCollector, names: Iterable<string>): void {
  const declared = new Set(names);
  for (const attribute of attributesOf(decl)) {
    const type = attribute.namedChildren[0];
    const last = type?.type === 'user_type' ? type.namedChildren.at(-1) : undefined;
    if (last?.type === 'type_identifier')
      addTypes(facts.applied, identifierText(last.text), declared);
  }
}

const MACRO_NAME_KINDS: ReadonlySet<string> = new Set(['named', 'prefixed', 'suffixed']);

/** Record what a macro's `names:` clauses (`@attached(peer, names:
 *  prefixed(make))`) let it introduce: `named:x`, `prefixed:p`,
 *  `suffixed:s`, `overloaded` or `arbitrary`; a clause it cannot read counts
 *  as `arbitrary`. */
function recordMacro(decl: SyntaxNode, facts: DeclCollector, name: string): void {
  const specs = new Set<string>();
  for (const attribute of attributesOf(decl)) macroNameSpecs(attribute, specs);
  if (specs.size > 0) addTypes(facts.macros, name, specs);
}

/** The specs of the `names:` clauses in one attribute of a macro. */
function macroNameSpecs(attribute: SyntaxNode, specs: Set<string>): void {
  let afterNames = false;
  for (const part of attribute.namedChildren) {
    if (part?.type === 'simple_identifier') {
      if (part.text === 'names') afterNames = true;
      else if (afterNames) specs.add(part.text === 'overloaded' ? 'overloaded' : 'arbitrary');
    } else if (afterNames && part?.type === 'call_expression') specs.add(macroCallSpec(part));
  }
}

/** The spec of one `named(x)`, `prefixed(x)` or `suffixed(x)` clause; any
 *  other form counts as `arbitrary`. */
function macroCallSpec(call: SyntaxNode): string {
  const kind = call.namedChildren[0]?.text ?? '';
  const argument = call.namedChildren[1]?.namedChildren[0]?.namedChildren[0]?.namedChildren[0];
  return MACRO_NAME_KINDS.has(kind) && argument?.type === 'simple_identifier'
    ? `${kind}:${identifierText(argument.text)}`
    : 'arbitrary';
}

function collectTopLevelProtocolOrAlias(decl: SyntaxNode, facts: DeclCollector): void {
  const name = decl.childForFieldName('name');
  if (name?.type === 'type_identifier') {
    facts.top.add(identifierText(name.text));
    facts.types.add(identifierText(name.text));
  }
  if (decl.type === 'typealias_declaration') recordAlias(decl, facts);
  const body = decl.childForFieldName('body');
  if (body !== null) assertParsed(body);
  if (decl.type === 'protocol_declaration' && name?.type === 'type_identifier') {
    recordSupers(decl, facts, identifierText(name.text));
    protocolAliases(decl, facts, identifierText(name.text));
    protocolRequirements(decl, facts, identifierText(name.text));
  }
}

/** Record the names `decl`'s inheritance clauses list for `type`: the
 *  trailing identifier of each (`Mod.Base<Int>` is `Base`), without an
 *  enum's standard raw type (`enum Size: Int` is no `Int`). */
function recordSupers(decl: SyntaxNode, facts: DeclCollector, type: string): void {
  const isEnum = declarationKind(decl) === 'enum';
  let base = declarationKind(decl) === 'class';
  for (const clause of decl.namedChildren) {
    if (clause?.type !== 'inheritance_specifier') continue;
    const names = clause.namedChildren[0]?.namedChildren.filter(
      (child) => child?.type === 'type_identifier',
    );
    const name = names?.at(-1);
    if (name === undefined || name === null) continue;
    const text = identifierText(name.text);
    if (isEnum && STANDARD_TYPES.has(text)) continue;
    if (base) facts.bases.set(type, new Set([text]));
    base = false;
    let known = facts.supers.get(type);
    if (known === undefined) {
      known = new Set();
      facts.supers.set(type, known);
    }
    known.add(text);
  }
}

/** A top-level function: a name (with its result type), a custom operator,
 *  or a standard-operator overload. */
function collectTopLevelFunction(decl: SyntaxNode, facts: DeclCollector): void {
  const name = functionName(decl);
  const op = customOperatorOf(name);
  const std = standardOperatorOf(name);
  if (name?.type === 'simple_identifier') {
    facts.top.add(identifierText(name.text));
    recordResult(facts, identifierText(name.text), decl);
    recordParams(facts, identifierText(name.text), decl);
  } else if (op !== undefined) facts.ops.add(op);
  else if (std !== undefined) recordStandardOperator(facts, decl, std);
}

/** The kinds of the types a file declares at the top level, with the
 *  standard protocols. */
interface TopLevelTypes {
  readonly protocols: ReadonlySet<string>;
  readonly concreteTypes: ReadonlySet<string>;
}

function topLevelTypes(root: SyntaxNode): TopLevelTypes {
  const protocols = new Set(STANDARD_PROTOCOLS);
  const concreteTypes = new Set<string>();
  for (const decl of root.namedChildren) {
    if (decl?.type !== 'protocol_declaration' && decl?.type !== 'class_declaration') continue;
    if (declarationKind(decl) === 'extension') continue;
    const name = decl.childForFieldName('name');
    if (name?.type !== 'type_identifier') continue;
    const into = decl.type === 'protocol_declaration' ? protocols : concreteTypes;
    into.add(identifierText(name.text));
  }
  return { protocols, concreteTypes };
}

/** What `root` declares, by how another file reaches it; null with the
 *  reason when the file holds a form the facts do not model. */
function collectDeclarations(root: SyntaxNode): {
  readonly declares: SwiftDeclaredNames | null;
  readonly unknown?: SwiftUnknownDeclarations;
  readonly aliases?: readonly SwiftAlias[];
} {
  const facts = emptyCollector(topLevelTypes(root));
  try {
    if (root.isError) throw new UnmodelledForm('parse-error');
    assertParsed(root);
    for (const decl of root.namedChildren)
      if (decl !== null && !isPlainTopLevel(decl)) collectTopLevel(decl, facts);
    assertNothingHidden(root);
  } catch (error) {
    if (error instanceof UnmodelledForm)
      return { declares: null, unknown: error.reason, aliases: collectAnyAliases(root) };
    throw error;
  }
  return { aliases: facts.aliases, declares: recordedDeclarations(facts) };
}

/** The collected declarations as recorded facts: sorted, empty categories
 *  omitted. */
function recordedDeclarations(facts: DeclCollector): SwiftDeclaredNames {
  const rows = (entries: ReadonlyMap<string, ReadonlySet<string>>) =>
    entries.size === 0 ? undefined : sortedRows(entries);
  const categories: [keyof SwiftDeclaredNames, readonly unknown[] | undefined][] = [
    ['top', sorted(facts.top)],
    ['ops', sorted(facts.ops)],
    ['results', rows(facts.results)],
    ['supers', rows(facts.supers)],
    ['bases', rows(facts.bases)],
    ['extended', sorted(facts.extended)],
    ['params', rows(facts.params)],
    ['members', rows(facts.members)],
    ['macros', rows(facts.macros)],
    ['applied', rows(facts.applied)],
    ['stdOps', rows(facts.stdOps)],
    ['anyOps', sorted(facts.anyOps)],
    ['retypeOps', sorted(facts.retypeOps)],
    ['types', sorted(facts.types)],
    ['ext', sorted(facts.ext)],
    ['statics', sorted(facts.statics)],
    ['extTypes', sorted(facts.extTypes)],
  ];
  return Object.fromEntries(
    categories.filter(([, value]) => value !== undefined),
  ) as SwiftDeclaredNames;
}

/** Parents of a `.` that is not an implicit member: a member access, a
 *  qualified type or an import path. */
const QUALIFYING_DOT_PARENTS: ReadonlySet<string> = new Set([
  'navigation_suffix',
  'user_type',
  'import_declaration',
  'identifier',
]);

/** A word that can name a member: an identifier, or a keyword written as one
 *  (`.true`, `.nil`, `.self`, `.repeat(1)`). */
const IDENTIFIER_WORD = /^[A-Za-z_]\w*$/;

/** What `root` uses, outside `import` declarations. One cursor pass, linear in
 *  the tree: parent types come from a stack, and the member after an implicit
 *  `.` is read when the walk reaches it, never through `parent`/`nextSibling`
 *  lookups whose cost grows with depth. */
function collectUses(root: SyntaxNode): SwiftUsedNames {
  const state: UseState = {
    ids: new Set(),
    implicit: new Set(),
    ops: new Set(),
    literals: new Set(),
    bindings: new Map(),
    types: new Set(),
    applications: new Map(),
    memberApplications: new Map(),
    chains: new Map(),
    inits: new Set(),
    parents: [],
    starts: [],
    ends: [],
    member: undefined,
  };
  const cursor = root.walk();
  for (;;) {
    const type = cursor.nodeType;
    const start = cursor.startIndex;
    const end = cursor.endIndex;
    if (state.member === 'next') state.member = 'leaf';
    const { descend, dot } = visitUse(cursor, type, state);
    if (descend && cursor.gotoFirstChild()) {
      state.parents.push(type);
      state.starts.push(start);
      state.ends.push(end);
      continue;
    }
    readUseLeaf(cursor, type, state);
    if (!advanceUses(cursor, dot, state)) break;
  }
  return usedNames(state);
}

/** The state of the `collectUses` walk. */
interface UseState {
  readonly ids: Set<string>;
  readonly implicit: Set<string>;
  readonly ops: Set<string>;
  readonly literals: Set<string>;
  /** Local bindings by name: where each is visible, and whether it has a
   *  written type (a parameter, an annotated variable). */
  readonly bindings: Map<string, Binding[]>;
  /** The types the file declares, at any depth. */
  readonly types: Set<string>;
  /** Standard operators applied to no operand of a type the syntax tells,
   *  by token: each application's position and the names that could tell
   *  it. */
  readonly applications: Map<string, Application[]>;
  /** Members and subscripts applied to values the syntax does not type, by
   *  member (`subscript` for `x[i]`). */
  readonly memberApplications: Map<string, Application[]>;
  /** The members each member is applied through, by member. */
  readonly chains: Map<string, Set<string>>;
  /** The contexts of implicit `.init(...)` no spelled type tells. */
  readonly inits: Set<string>;
  /** The types of the nodes above the cursor, and where they start and
   *  end. */
  readonly parents: string[];
  readonly starts: number[];
  readonly ends: number[];
  /** After an implicit `.`, the first leaf of the next node names the
   *  member. */
  member: 'next' | 'leaf' | undefined;
}

/** Record what the node at the cursor writes; whether to read its children,
 *  and whether it is an implicit-member `.`. */
function visitUse(
  cursor: ReturnType<SyntaxNode['walk']>,
  type: string,
  state: UseState,
): { readonly descend: boolean; readonly dot: boolean } {
  switch (type) {
    case 'simple_identifier':
    case 'type_identifier': {
      const name = identifierText(cursor.nodeText);
      state.ids.add(name);
      if (state.member === 'leaf') state.implicit.add(name);
      state.member = undefined;
      return { descend: false, dot: false };
    }
    case '.':
      // An implicit member: `.primary`, `case .large:`, `if case .x = v`,
      // `case let .some(v):`, `for case .x in xs`.
      return { descend: true, dot: !QUALIFYING_DOT_PARENTS.has(state.parents.at(-1) ?? '') };
    case 'case':
      // A `case` pattern matches an expression through `~=`, unwritten; an
      // enum's `case` declares, and matches nothing.
      if (state.parents.at(-1) !== 'enum_entry') state.ops.add('~=');
      return { descend: true, dot: false };
    default:
      visitTyping(cursor, type, state);
      return { descend: visitOtherUse(cursor, type, state), dot: false };
  }
}

/** A literal, a sugar-spelled type or an operator token; false for a node
 *  whose children are not read. */
function visitOtherUse(
  cursor: ReturnType<SyntaxNode['walk']>,
  type: string,
  state: UseState,
): boolean {
  for (const literal of LITERAL_TYPES[type] ?? []) state.literals.add(literal);
  const sugar = SUGAR_TYPES[type];
  if (sugar !== undefined) state.ids.add(sugar);
  else if (isOperatorToken(cursor.currentNode)) {
    state.ops.add(type === 'custom_operator' ? cursor.nodeText : type);
    return false;
  }
  return type !== 'import_declaration';
}

/** Binary operator expressions: the fields holding the left and right
 *  operands. The grammar nests a chain of them (`a == b && c < d`) without
 *  regard to precedence, so a chain is regrouped from its operands and
 *  tokens in source order. */
const BINARY_OPERANDS: Readonly<Record<string, readonly [string, string]>> = {
  additive_expression: ['lhs', 'rhs'],
  multiplicative_expression: ['lhs', 'rhs'],
  comparison_expression: ['lhs', 'rhs'],
  equality_expression: ['lhs', 'rhs'],
  conjunction_expression: ['lhs', 'rhs'],
  disjunction_expression: ['lhs', 'rhs'],
  bitwise_operation: ['lhs', 'rhs'],
  infix_expression: ['lhs', 'rhs'],
  nil_coalescing_expression: ['value', 'if_nil'],
  range_expression: ['start', 'end'],
};

/** Unary operator expressions and compound assignments: the fields holding
 *  the operands. */
const OTHER_OPERANDS: Readonly<Record<string, readonly string[]>> = {
  prefix_expression: ['target'],
  open_end_range_expression: ['start'],
  open_start_range_expression: ['end'],
  assignment: ['target', 'result'],
};

/** Standard precedence groups, tighter first: shifts, multiplication,
 *  addition, range formation, nil coalescing (right associative),
 *  comparison, conjunction, disjunction. A custom operator binds loosest. */
const PRECEDENCE: Readonly<Record<string, number>> = Object.fromEntries([
  ...['<<', '>>', '&<<', '&>>'].map((op) => [op, 9]),
  ...['*', '/', '%', '&*', '&'].map((op) => [op, 8]),
  ...['+', '-', '&+', '&-', '|', '^'].map((op) => [op, 7]),
  ...['...', '..<'].map((op) => [op, 6]),
  ['??', 5],
  ...['<', '<=', '>', '>=', '==', '!=', '===', '!==', '~='].map((op) => [op, 4]),
  ...['.<', '.<=', '.>', '.>=', '.==', '.!='].map((op) => [op, 4]),
  ['&&', 3],
  ['||', 2],
]);

/** Operators whose result is `Bool`, a standard type. */
const BOOLEAN_RESULTS: ReadonlySet<string> = new Set([
  '<',
  '<=',
  '>',
  '>=',
  '==',
  '!=',
  '===',
  '!==',
  '~=',
  '&&',
  '||',
]);

/** Operands whose type the facts tell: a literal's, `self`'s, a cast's. */
const TYPED_OPERANDS: ReadonlySet<string> = new Set([
  ...Object.keys(LITERAL_TYPES),
  'self_expression',
  'super_expression',
  'as_expression',
  'check_expression',
]);

/** A local binding: the source range it is visible in, and whether its
 *  type is written. */
interface Binding {
  readonly start: number;
  readonly end: number;
  readonly typed: boolean;
}

/** A standard-operator application no operand's syntax types: where it is,
 *  and the names whose declared types could type it. */
interface Application {
  readonly at: number;
  readonly names: readonly string[];
}

/** Record the bindings and types a node declares, and the operator
 *  applications of an expression. */
function visitTyping(cursor: ReturnType<SyntaxNode['walk']>, type: string, state: UseState): void {
  if (recordBindings(cursor, type, state)) return;
  if (type === 'prefix_expression') recordImplicitInit(cursor.currentNode, state);
  const at = cursor.startIndex;
  const record = (token: string, operands: readonly OperandKind[]) =>
    recordApplication(state.applications, token, operands, at);
  if (BINARY_OPERANDS[type] !== undefined) {
    // An operand of an enclosing chain was read with the chain.
    if (BINARY_OPERANDS[state.parents.at(-1) ?? ''] !== undefined) return;
    readChain(cursor.currentNode, misparsedHead(state, at), record);
  } else if (OTHER_OPERANDS[type] !== undefined) {
    recordOtherApplication(cursor.currentNode, type, misparsedHead(state, at), record);
  } else if (type === 'navigation_expression') {
    const name = cursor.currentNode.childForFieldName('suffix')?.namedChildren[0];
    if (name?.type === 'simple_identifier')
      recordMemberUse(
        state,
        identifierText(name.text),
        cursor.currentNode.childForFieldName('target'),
        at,
      );
  } else if (type === 'call_expression') {
    // `x[i]`: a call whose arguments are bracketed is a subscript of `x`.
    if (isSubscriptCall(cursor.currentNode))
      recordMemberUse(state, 'subscript', cursor.currentNode.namedChildren[0] ?? null, at);
  }
}

/** Whether `call` is a subscript, a call whose arguments are bracketed. */
function isSubscriptCall(call: SyntaxNode): boolean {
  const args = call.namedChildren.at(-1)?.namedChildren[0];
  return args?.type === 'value_arguments' && args.text.startsWith('[');
}

/** Record a member (or `subscript`) applied to `receiver` at `at`, unless the
 *  syntax types the receiver; with the names that could type it. The members
 *  its receiver chain passes through are recorded either way: the value walk
 *  follows them only where candidate files type them. */
function recordMemberUse(
  state: UseState,
  member: string,
  receiver: SyntaxNode | null,
  at: number,
): void {
  const links: string[] = [];
  const kind = receiverKind(receiver, links);
  if (typeof kind === 'object') pushTo(state.memberApplications, member, { at, names: kind.names });
  for (const link of links) {
    const known = state.chains.get(member);
    if (known === undefined) state.chains.set(member, new Set([link]));
    else known.add(link);
  }
}

/** The name a member access names: `?` for a suffix that is no identifier
 *  (`t.0`). */
function memberLink(navigation: SyntaxNode): string {
  const name = navigation.childForFieldName('suffix')?.namedChildren[0];
  return name?.type === 'simple_identifier' ? identifierText(name.text) : '?';
}

/** How a member's receiver is typed: a chain (`a.b.c`, `a.b()`, `a[i]`) by
 *  its root, whose members the value walk follows (an operator chain the
 *  grammar runs on by its last operand); a capitalized name as a
 *  type (`Type.shared`, a static access); a call by its callee; anything
 *  else as an operator's operand. The members the chain passes through, root
 *  excluded, are added to `links` (`subscript` for `[i]`, `?` for the result
 *  of a call of a call). */
function receiverKind(receiver: SyntaxNode | null, links?: string[]): OperandKind {
  let node = receiver;
  // The grammar attaches a member to a whole operator chain (`a + b.c` reads
  // as `(a + b).c`): the receiver is the chain's last operand.
  for (
    let fields = BINARY_OPERANDS[node?.type ?? ''];
    ;
    fields = BINARY_OPERANDS[node?.type ?? '']
  ) {
    if (node?.type === 'navigation_expression') {
      links?.push(memberLink(node));
      node = node.childForFieldName('target');
    } else if (fields !== undefined) node = node?.childForFieldName(fields[1]) ?? null;
    else break;
  }
  if (node?.type === 'call_expression') return callReceiverKind(node, links);
  if (node?.type === 'simple_identifier' && /^[A-Z]/.test(node.text)) return 'typed';
  return operandKind(node);
}

/** How the result of a call types a member's receiver: by its callee, whose
 *  own chain is read too. */
function callReceiverKind(call: SyntaxNode, links?: string[]): OperandKind {
  const callee = call.namedChildren[0] ?? null;
  if (isSubscriptCall(call)) links?.push('subscript');
  else if (callee?.type === 'call_expression') links?.push('?');
  return callee?.type === 'navigation_expression' || callee?.type === 'call_expression'
    ? receiverKind(callee, links)
    : calleeKind(callee);
}

/** Nodes an implicit member passes through with the type its context gives
 *  it: a `return`, a branch, an element of a literal. */
const CONTEXT_TRANSPARENT: ReadonlySet<string> = new Set([
  'statements',
  'function_body',
  'computed_property',
  'control_transfer_statement',
  'if_statement',
  'switch_entry',
  'ternary_expression',
  'array_literal',
  'dictionary_literal',
  'tuple_expression',
  'try_expression',
  'await_expression',
]);

/** Record the context of an implicit `.init(...)` (`prefix` is its `.init`)
 *  unless a type the file spells tells it. */
function recordImplicitInit(prefix: SyntaxNode, state: UseState): void {
  if (prefix.childForFieldName('operation')?.type !== '.') return;
  if (prefix.childForFieldName('target')?.text !== 'init') return;
  const context = initContext(prefix.parent?.type === 'call_expression' ? prefix.parent : prefix);
  if (context !== undefined) state.inits.add(context);
}

/** The context that tells the type `.init(...)` builds: `call:f` when it is
 *  an argument of `f`, `set:m` when it is assigned to `m`, `none` when
 *  nothing the syntax names tells it; undefined when a type the file spells
 *  does (an annotated property, a declared result). */
function initContext(expression: SyntaxNode): string | undefined {
  let child = expression;
  let parent = child.parent;
  while (parent !== null && CONTEXT_TRANSPARENT.has(parent.type)) {
    child = parent;
    parent = child.parent;
  }
  switch (parent?.type) {
    case 'value_argument':
      return contextOf('call', calleeOfArgument(parent));
    case 'assignment':
      return contextOf('set', accessedName(parent.childForFieldName('target')?.namedChildren[0]));
    case 'property_declaration':
      return parent.namedChildren.some((c) => c?.type === 'type_annotation') ? undefined : 'none';
    case 'function_declaration':
    case 'subscript_declaration':
      return parent.children.some((c) => c?.type === '->') ? undefined : 'none';
    default:
      return 'none';
  }
}

const contextOf = (kind: string, name: string): string =>
  name === '' ? 'none' : `${kind}:${name}`;

/** The name a member access or an identifier ends in; empty for anything
 *  else. */
function accessedName(node: SyntaxNode | null | undefined): string {
  if (node?.type === 'simple_identifier') return identifierText(node.text);
  const link = node?.type === 'navigation_expression' ? memberLink(node) : '';
  return link === '?' ? '' : link;
}

/** The callee of the call a `value_argument` belongs to. */
function calleeOfArgument(argument: SyntaxNode): string {
  const call = argument.parent?.parent?.parent;
  return call?.type === 'call_expression' ? accessedName(call.namedChildren[0]) : '';
}

/** Declarations whose parameters are visible in their own range. */
const PARAMETER_SCOPES: ReadonlySet<string> = new Set([
  'function_declaration',
  'init_declaration',
  'subscript_declaration',
  'protocol_function_declaration',
  'lambda_literal',
]);

/** Nodes that bind names or declare types; false for any other node. */
function recordBindings(
  cursor: ReturnType<SyntaxNode['walk']>,
  type: string,
  state: UseState,
): boolean {
  const node = cursor.currentNode;
  const own = { start: cursor.startIndex, end: cursor.endIndex };
  switch (type) {
    case 'parameter':
    case 'lambda_parameter':
      bindParameter(node, enclosingRange(state, PARAMETER_SCOPES), state);
      return true;
    case 'property_declaration': {
      const names = new Set<string>();
      boundNames(node, names);
      const typed = node.namedChildren.some((child) => child?.type === 'type_annotation');
      for (const name of names) bind(state, name, { ...parentRange(state), typed });
      return true;
    }
    case 'if_statement':
    case 'while_statement':
      bindConditions(node, own, state);
      return true;
    case 'guard_statement':
      // A `guard let` binds for the rest of the enclosing block.
      bindConditions(node, parentRange(state), state);
      return true;
    case 'for_statement':
    case 'switch_entry':
      bindPatterns(node, own, state);
      return true;
    case 'class_declaration':
    case 'protocol_declaration':
    case 'typealias_declaration':
      declareType(node, state);
      return false;
    default:
      return false;
  }
}

function bind(state: UseState, name: string, binding: Binding): void {
  pushTo(state.bindings, name, binding);
}

const WHOLE_FILE = { start: 0, end: Number.MAX_SAFE_INTEGER };

/** The range of the node above the cursor. */
function parentRange(state: UseState): { start: number; end: number } {
  const i = state.parents.length - 1;
  return i < 0 ? WHOLE_FILE : { start: state.starts[i]!, end: state.ends[i]! };
}

/** The range of the nearest node above the cursor of one of `types`. */
function enclosingRange(
  state: UseState,
  types: ReadonlySet<string>,
): { start: number; end: number } {
  for (let i = state.parents.length - 1; i >= 0; i--)
    if (types.has(state.parents[i]!)) return { start: state.starts[i]!, end: state.ends[i]! };
  return WHOLE_FILE;
}

/** A parameter binds its last name; with a written type, a typed one. */
function bindParameter(
  node: SyntaxNode,
  scope: { start: number; end: number },
  state: UseState,
): void {
  const name = lastNamedChildOfType(node, 'simple_identifier');
  if (name === undefined) return;
  const typed = node.namedChildren.some((child) => child?.type !== 'simple_identifier');
  bind(state, identifierText(name.text), { ...scope, typed });
}

/** `if let x = …`, `guard let x = …`, `while let x = …`: the name after each
 *  `let`/`var`, inferred. */
function bindConditions(
  node: SyntaxNode,
  scope: { start: number; end: number },
  state: UseState,
): void {
  const children = node.namedChildren;
  for (let i = 0; i + 1 < children.length; i++) {
    const name = children[i + 1];
    if (children[i]?.type === 'value_binding_pattern' && name?.type === 'simple_identifier')
      bind(state, identifierText(name.text), { ...scope, typed: false });
  }
}

/** The names a `for` pattern or a `case let` pattern binds, inferred; every
 *  name in a pattern with a `let`/`var` counts (a case name too). */
function bindPatterns(
  node: SyntaxNode,
  scope: { start: number; end: number },
  state: UseState,
): void {
  for (const child of node.namedChildren) {
    const pattern = child?.type === 'switch_pattern' ? child.namedChildren[0] : child;
    if (pattern?.type !== 'pattern') continue;
    if (node.type === 'switch_entry' && !hasBindingPattern(pattern)) continue;
    const names = new Set<string>();
    patternNames(pattern, names);
    for (const name of names) bind(state, name, { ...scope, typed: false });
  }
}

/** Whether a pattern holds a `let`/`var`. */
function hasBindingPattern(pattern: SyntaxNode): boolean {
  const stack = [pattern];
  while (stack.length > 0) {
    const next = stack.pop()!;
    if (next.type === 'value_binding_pattern') return true;
    if (next.type === 'pattern') pushNamedChildren(stack, next);
  }
  return false;
}

/** A type the file declares, not an extension. */
function declareType(node: SyntaxNode, state: UseState): void {
  if (declarationKind(node) === 'extension') return;
  const name = node.childForFieldName('name');
  if (name?.type === 'type_identifier') state.types.add(identifierText(name.text));
}

/** How an operand's type is known: from the syntax (`typed`), from the
 *  other operand (`contextual`, an implicit member `.x`), or from the
 *  declared types of `names` (a local, a global, a function's result), if
 *  any (none: a member's, a subscript's, a closure's result). */
type OperandKind = 'typed' | 'contextual' | { readonly names: readonly string[] };
const UNTYPED: OperandKind = { names: [] };

/** Record one application at `at` unless the syntax types every operand
 *  (an implicit member takes the other operand's type). One operand of a
 *  type the syntax does not tell is enough: an overload for that type can
 *  take any type in the other positions. With an operand no name can type
 *  (a member's result), the application records no name. */
function recordApplication(
  applications: Map<string, Application[]>,
  token: string,
  operands: readonly OperandKind[],
  at: number,
): void {
  if (token === '=' || !STANDARD_OPERATORS.has(token)) return;
  const open = operands.filter(
    (kind): kind is { readonly names: readonly string[] } => typeof kind === 'object',
  );
  if (open.length === 0 && operands.includes('typed')) return;
  const untold = open.length === 0 || open.some((kind) => kind.names.length === 0);
  pushTo(applications, token, { at, names: untold ? [] : operandNames(open) });
}

/** Records an application of a token to its operands. */
type ApplicationSink = (token: string, operands: readonly OperandKind[]) => void;

const operandNames = (operands: readonly OperandKind[]): string[] =>
  operands.flatMap((kind) => (typeof kind === 'object' ? kind.names : []));

/** A prefix operator, an open range or a compound assignment; with
 *  `head`, its last operand runs on into a member access or a call. */
function recordOtherApplication(
  node: SyntaxNode,
  type: string,
  head: { member: boolean } | undefined,
  record: ApplicationSink,
): void {
  const token = applicationToken(node);
  if (token === undefined) return;
  const fields = OTHER_OPERANDS[type]!;
  const operands = fields.map((field, i) => {
    const operand = node.childForFieldName(field);
    return head !== undefined && i === fields.length - 1 && operand !== null
      ? misparsedOperandKind(operand, head)
      : operandKind(operand);
  });
  record(token, operands);
}

/** The operator token among `node`'s children. */
function applicationToken(node: SyntaxNode): string | undefined {
  for (const child of node.children)
    if (child !== null && isOperatorToken(child))
      return child.type === 'custom_operator' ? child.text : child.type;
  return undefined;
}

/** The grammar parses `a + b.c()` as `(a + b).c()`: an operator expression
 *  heading a member access or a call is one whose last operand runs on.
 *  `member` when a member access follows it. */
function misparsedHead(state: UseState, start: number): { member: boolean } | undefined {
  let head: { member: boolean } | undefined;
  for (let i = state.parents.length - 1; i >= 0 && state.starts[i] === start; i--) {
    const parent = state.parents[i];
    if (parent === 'navigation_expression') head = { member: true };
    else if (parent === 'call_expression') head ??= { member: false };
    else break;
  }
  return head;
}

/** A chain of binary operators: its operands and tokens in source order. */
interface Chain {
  readonly operands: SyntaxNode[];
  readonly tokens: string[];
}

/** Flatten the chain rooted at `root`, in source order. */
function flattenChain(root: SyntaxNode): Chain {
  const chain: Chain = { operands: [], tokens: [] };
  // Nodes to visit, last first; a string is a token.
  const pending: (SyntaxNode | string)[] = [root];
  while (pending.length > 0) {
    const next = pending.pop()!;
    if (typeof next === 'string') chain.tokens.push(next);
    else if (BINARY_OPERANDS[next.type] === undefined) chain.operands.push(next);
    else {
      const [left, right] = BINARY_OPERANDS[next.type]!;
      const token = applicationToken(next);
      const lhs = next.childForFieldName(left);
      const rhs = next.childForFieldName(right);
      if (token === undefined || lhs === null || rhs === null) chain.operands.push(next);
      else pending.push(rhs, token, lhs);
    }
  }
  return chain;
}

/** Regroup a chain by precedence, record each application no operand
 *  types, and return the kind of the chain's value. With `head`, the last
 *  operand runs on into a member access or a call. */
function readChain(
  root: SyntaxNode,
  head: { member: boolean } | undefined,
  record: ApplicationSink | undefined,
): OperandKind {
  const { operands, tokens } = flattenChain(root);
  const kinds = operands.map((operand, i) =>
    head !== undefined && i === operands.length - 1
      ? misparsedOperandKind(operand, head)
      : operandKind(operand),
  );
  // Shunting-yard over the kinds: each reduction is one application.
  const values: OperandKind[] = [kinds[0] ?? UNTYPED];
  const pendingOps: string[] = [];
  const reduce = () => {
    const token = pendingOps.pop()!;
    const rhs = values.pop()!;
    const lhs = values.pop()!;
    record?.(token, [lhs, rhs]);
    values.push(applicationKind(token, [lhs, rhs]));
  };
  tokens.forEach((token, i) => {
    const rank = PRECEDENCE[token] ?? 1;
    while (pendingOps.length > 0) {
      const top = PRECEDENCE[pendingOps.at(-1)!] ?? 1;
      if (top > rank || (top === rank && token !== '??')) reduce();
      else break;
    }
    pendingOps.push(token);
    values.push(kinds[i + 1] ?? UNTYPED);
  });
  while (pendingOps.length > 0) reduce();
  return values[0] ?? UNTYPED;
}

/** The kind of an application's value: `Bool` for a comparison or a
 *  logical operator; for a range, a range nothing types; else its operands'
 *  type, unless an overload of the token returns another type, which the
 *  name `(token)` asks the selector (`resultOfOperator`). */
function applicationKind(token: string, operands: readonly OperandKind[]): OperandKind {
  if (BOOLEAN_RESULTS.has(token)) return 'typed';
  if (RANGE_OPERATORS.has(token)) return UNTYPED;
  if (operands.some((kind) => typeof kind === 'object' && kind.names.length === 0)) return UNTYPED;
  if (operands.every((kind) => kind === 'contextual')) return 'contextual';
  return { names: [...operandNames(operands), resultOfOperator(token)] };
}

/** Range operators: their result is a range of the operands' type. */
const RANGE_OPERATORS: ReadonlySet<string> = new Set(['...', '..<']);

/** The name standing for a value an operator returns: typed when no
 *  overload of the token returns a type none of its operands has. */
export const resultOfOperator = (token: string): string => `(${token})`;

/** The last operand of a misparsed chain: a member's result, or a call of
 *  the operand. */
function misparsedOperandKind(operand: SyntaxNode, head: { member: boolean }): OperandKind {
  return head.member ? UNTYPED : calleeKind(operand);
}

/** How a call's type is known: a standard type's initializer (`Int(x)`,
 *  `[Int]()`) from the syntax; any other call (`make()`, `Model()`, which may
 *  be a function too) from what the name declares. */
function calleeKind(callee: SyntaxNode | null | undefined): OperandKind {
  if (callee?.type === 'simple_identifier') {
    const name = identifierText(callee.text);
    return STANDARD_TYPES.has(name) ? 'typed' : { names: [name] };
  }
  return callee !== null && callee !== undefined && TYPE_CALLEES.has(callee.type)
    ? 'typed'
    : UNTYPED;
}
/** Standard types: a literal's, and the wrappers. */
export const STANDARD_TYPES: ReadonlySet<string> = new Set([
  ...Object.values(LITERAL_TYPES).flat(),
  ...WRAPPER_TYPES,
]);
const TYPE_CALLEES: ReadonlySet<string> = new Set(['user_type', 'array_type', 'dictionary_type']);

/** How an operand's type is known, through `try`, `await`, parentheses, a
 *  force unwrap and a prefix operator. */
function operandKind(operand: SyntaxNode | null): OperandKind {
  let node = operand;
  while (node !== null) {
    if (TYPED_OPERANDS.has(node.type) || isKeyPathLiteral(node)) return 'typed';
    if (node.type === 'simple_identifier') return { names: [identifierText(node.text)] };
    if (node.type === 'call_expression') return calleeKind(node.namedChildren[0]);
    if (BINARY_OPERANDS[node.type] !== undefined) return readChain(node, undefined, undefined);
    if (node.type === 'prefix_expression') return prefixKind(node);
    node = wrappedOperand(node);
  }
  return UNTYPED;
}

/** An implicit member (`.x`), typed by the other operand, or a prefix
 *  operator's value. */
function prefixKind(node: SyntaxNode): OperandKind {
  if (node.child(0)?.type === '.') return 'contextual';
  const token = applicationToken(node);
  const operand = operandKind(node.childForFieldName('target'));
  return token === undefined ? operand : applicationKind(token, [operand]);
}

/** A key path the grammar splits into a member access (`\Model.id` reads
 *  as `(\Model).id`). */
function isKeyPathLiteral(node: SyntaxNode): boolean {
  let head: SyntaxNode | null | undefined = node;
  while (head?.type === 'navigation_expression') head = head.namedChildren[0];
  return head !== node && head?.type === 'key_path_expression';
}

/** The operand inside `try x`, `await x`, `(x)`, `x!` or an
 *  assignment's target; null for any other node. */
function wrappedOperand(node: SyntaxNode): SyntaxNode | null {
  switch (node.type) {
    case 'try_expression':
    case 'await_expression':
    case 'directly_assignable_expression':
      return node.namedChildren.at(-1) ?? null;
    case 'tuple_expression':
      return node.namedChildCount === 1 ? node.namedChildren[0]! : null;
    case 'postfix_expression':
      return node.childForFieldName('operation')?.type === 'bang'
        ? node.childForFieldName('target')
        : null;
    default:
      return null;
  }
}

/** The recorded applications, without those a name types: a binding with a
 *  written type visible at the application, or a type the file declares.
 *  By token, the names left (none when no name could type an application);
 *  a local bound without a type stands for no name, since it shadows any
 *  module declaration of it. */
function untypedApplications(
  byToken: ReadonlyMap<string, readonly Application[]>,
  state: UseState,
): Map<string, Set<string>> {
  const untyped = new Map<string, Set<string>>();
  for (const [token, applications] of byToken) {
    let names: Set<string> | undefined;
    for (const application of applications) {
      const left = untypedNames(application, state);
      if (left === undefined) continue;
      if (left.length === 0) {
        names = new Set();
        break;
      }
      names ??= new Set();
      for (const name of left) names.add(name);
    }
    if (names !== undefined) untyped.set(token, names);
  }
  return untyped;
}

/** The names of an application a module declaration could still type
 *  (none when no name can: an operand is a member's result or a local
 *  bound without a type); undefined when the file types every operand. */
function untypedNames(application: Application, state: UseState): string[] | undefined {
  const left: string[] = [];
  for (const name of application.names) {
    const binding = innermostBinding(state.bindings.get(name), application.at);
    if (binding === undefined ? state.types.has(name) : binding.typed) continue;
    if (binding !== undefined) return [];
    left.push(name);
  }
  return application.names.length > 0 && left.length === 0 ? undefined : left;
}

/** The innermost of `bindings` visible at `at`. */
function innermostBinding(
  bindings: readonly Binding[] | undefined,
  at: number,
): Binding | undefined {
  let innermost: Binding | undefined;
  for (const binding of bindings ?? [])
    if (
      binding.start <= at &&
      at < binding.end &&
      (innermost === undefined || binding.end - binding.start < innermost.end - innermost.start)
    )
      innermost = binding;
  return innermost;
}

/** Append `value` to the list `map` holds for `key`. */
function pushTo<T>(map: Map<string, T[]>, key: string, value: T): void {
  const values = map.get(key);
  if (values === undefined) map.set(key, [value]);
  else values.push(value);
}

/** A leaf after an implicit `.` names the member; a name error recovery
 *  left as a bare `ERROR` leaf (`consume x`) is written too. */
function readUseLeaf(cursor: ReturnType<SyntaxNode['walk']>, type: string, state: UseState): void {
  if (state.member === 'leaf') {
    const word = cursor.nodeIsNamed ? identifierText(cursor.nodeText) : type;
    if (IDENTIFIER_WORD.test(word)) {
      state.ids.add(word);
      state.implicit.add(word);
    }
    state.member = undefined;
  }
  if (type === 'ERROR') for (const word of cursor.nodeText.match(WORD) ?? []) state.ids.add(word);
}

/** Move past the node at the cursor; false at the end of the tree. */
function advanceUses(
  cursor: ReturnType<SyntaxNode['walk']>,
  dot: boolean,
  state: UseState,
): boolean {
  let moved = cursor.gotoNextSibling();
  if (moved && dot) state.member = 'next';
  while (!moved && cursor.gotoParent()) {
    state.parents.pop();
    state.starts.pop();
    state.ends.pop();
    state.member = undefined;
    moved = cursor.gotoNextSibling();
  }
  return moved;
}

/** The walk's names as recorded facts: sorted, implicit members as indices
 *  into `ids`. */
function usedNames(state: UseState): SwiftUsedNames {
  const idList = sortedNames(state.ids);
  const index = new Map(idList.map((name, i) => [name, i]));
  const implicitIndices =
    state.implicit.size === 0
      ? undefined
      : [...state.implicit].map((name) => index.get(name)!).sort((a, b) => a - b);
  const opList = sorted(state.ops);
  const literalList = sorted(state.literals);
  const untyped = untypedApplications(state.applications, state);
  const untypedMembers = untypedApplications(state.memberApplications, state);
  const chainRows = state.chains.size === 0 ? undefined : sortedRows(state.chains);
  const initList = sorted(state.inits);
  return {
    ids: idList,
    ...(implicitIndices ? { implicit: implicitIndices } : {}),
    ...(opList ? { ops: opList } : {}),
    ...(literalList ? { literals: literalList } : {}),
    ...(untyped.size ? { untypedOps: sortedRows(untyped) } : {}),
    ...(untypedMembers.size ? { untypedMembers: sortedRows(untypedMembers) } : {}),
    ...(chainRows ? { chains: chainRows } : {}),
    ...(initList ? { inits: initList } : {}),
  };
}

/** A file whose gathering failed: its declarations are unknown, and its
 *  aliases are read the way an unknown file's are, so a type reached through
 *  one is still reached. When that fails too, what its aliases stand for is
 *  lost. */
function failedDeclarations(root: SyntaxNode): ReturnType<typeof collectDeclarations> {
  try {
    return { declares: null, unknown: 'failure', aliases: collectAnyAliases(root) };
  } catch {
    return { declares: null, unknown: 'aliases-lost' };
  }
}

/** Gather the evidence used by indexed receivers separately from the module's
 * name facts. Missing arrayDeclarations tells the resolver that this file
 * could contain a shadow it could not inspect. */
function collectIndexFacts(
  root: SyntaxNode,
  indexSignatures: readonly SwiftIndexSignature[],
  unknown: SwiftUnknownDeclarations | undefined,
): Omit<SwiftCaptureSideChannel, 'kind' | 'nameFacts'> {
  try {
    if (
      root.hasError ||
      unknown === 'unknown-node' ||
      unknown === 'failure' ||
      unknown === 'aliases-lost'
    )
      return {};
    const types = root
      .descendantsOfType(['class_declaration', 'protocol_declaration'])
      .filter((node) => declarationKind(node) !== 'extension');
    const indexTypeAccess = types.map(
      (node) =>
        [node.startPosition.row + 1, node.startPosition.column, swiftDeclaredAccess(node)] as const,
    );
    // Record each generic clause once. Walking every nominal's ancestry is
    // quadratic in nested types, even when the file has no generic parameters.
    const indexTypeParameters = root.descendantsOfType('type_parameters').flatMap((clause) => {
      const declaration = clause.parent;
      if (!declaration) return [];
      const names = genericParameters(declaration);
      names.delete('Self');
      return names.size ? [[syntheticCapture('', declaration, '').range, [...names]] as const] : [];
    });
    // Even a private or local typealias can redirect an extension on a
    // subscript's owner or the result type visible in its declaration.
    const indexAliases = root.descendantsOfType('typealias_declaration').flatMap((node) => {
      const [name, ...right] = node.childrenForFieldName('name');
      return name === undefined
        ? []
        : [{ name: identifierText(name.text), of: sortedNames(aliasedNames(right)) }];
    });
    const arrayDeclarations = swiftArrayDeclarations(root);
    const arrayCallEffects = swiftArrayCallEffects(root);
    const arrayExtensionMethods = swiftArrayExtensionMethods(root);
    const testableModules = swiftTestableModules(root);
    return {
      ...(indexTypeAccess.length ? { indexTypeAccess } : {}),
      // An empty list proves that a nominal owner has no generic parameters.
      // A file with only generic functions still contributes shadowing names.
      ...(types.length || indexTypeParameters.length ? { indexTypeParameters } : {}),
      ...(indexAliases.length ? { indexAliases } : {}),
      ...(indexSignatures.length > 0 ? { indexSignatures } : {}),
      arrayDeclarations,
      ...(arrayCallEffects.length ? { arrayCallEffects } : {}),
      ...(arrayExtensionMethods.length ? { arrayExtensionMethods } : {}),
      ...(testableModules.length ? { testableModules } : {}),
    };
  } catch {
    return {};
  }
}

/** Record the name facts of `filePath` from its syntax tree. Gathering never
 *  throws: a failure leaves the declarations unknown or the uses absent, which
 *  keeps every edge the facts would decide. */
export function recordSwiftNameFacts(
  filePath: string,
  root: SyntaxNode,
  indexSignatures: readonly SwiftIndexSignature[] = [],
  wrappers?: SwiftWrapperFacts,
  nominalIndices: readonly SwiftNamedOptionalIndex[] = [],
): void {
  let declared: ReturnType<typeof collectDeclarations>;
  let uses: SwiftUsedNames | undefined;
  try {
    declared = collectDeclarations(root);
  } catch {
    declared = failedDeclarations(root);
  }
  try {
    // Imports are top-level statements: decide before walking the whole tree.
    // A file with a parse error records no uses: what it writes inside the
    // error cannot be read, so every edge of its imports is kept.
    if (!root.hasError && root.namedChildren.some((child) => child?.type === 'import_declaration'))
      uses = collectUses(root);
  } catch {
    uses = undefined;
  }
  latest = {
    filePath,
    facts: {
      kind: 'swift',
      // A malformed declaration can hide an Array/Optional shadow from the index scan.
      ...collectIndexFacts(root, indexSignatures, declared.unknown),
      ...(nominalIndices.length ? { nominalIndices } : {}),
      ...(wrappers && { wrappers }),
      nameFacts: {
        version: SWIFT_NAME_FACTS_VERSION,
        declares: declared.declares,
        ...(declared.unknown === undefined ? {} : { unknown: declared.unknown }),
        ...(declared.aliases?.length ? { aliases: declared.aliases } : {}),
        ...(uses === undefined ? {} : { uses }),
      },
    },
  };
}

/** Worker-side snapshot of the facts recorded for `filePath`; undefined when
 * another file was captured since. */
export function collectSwiftCaptureSideChannel(
  filePath: string,
): SwiftCaptureSideChannel | undefined {
  return latest !== null && latest.filePath === filePath ? latest.facts : undefined;
}

const isNameList = (value: unknown): value is readonly string[] =>
  value === undefined || (Array.isArray(value) && value.every((v) => typeof v === 'string'));
const isIndexList = (value: unknown, size: number): value is readonly number[] =>
  value === undefined ||
  (Array.isArray(value) && value.every((v) => Number.isInteger(v) && v >= 0 && v < size));

const isAliasList = (value: unknown): value is readonly SwiftAlias[] =>
  value === undefined ||
  (Array.isArray(value) &&
    value.every(
      (alias) =>
        typeof alias === 'object' &&
        alias !== null &&
        typeof alias.name === 'string' &&
        (alias.owner === undefined || typeof alias.owner === 'string') &&
        isNameList(alias.of) &&
        alias.of !== undefined,
    ));

/** Rows `[key, ...names]`, each with a key. */
const isRowList = (value: unknown): value is readonly (readonly string[])[] =>
  value === undefined ||
  (Array.isArray(value) &&
    value.every((entry) => Array.isArray(entry) && entry.length > 0 && isNameList(entry)));

const isDeclaredNames = (declares: Partial<SwiftDeclaredNames>): boolean =>
  isNameList(declares.top) &&
  isNameList(declares.ops) &&
  isRowList(declares.results) &&
  isRowList(declares.supers) &&
  isRowList(declares.bases) &&
  isNameList(declares.extended) &&
  isRowList(declares.params) &&
  isRowList(declares.members) &&
  isRowList(declares.macros) &&
  isRowList(declares.applied) &&
  isRowList(declares.stdOps) &&
  isNameList(declares.anyOps) &&
  isNameList(declares.retypeOps) &&
  isNameList(declares.types) &&
  isNameList(declares.ext) &&
  isNameList(declares.statics) &&
  isNameList(declares.extTypes);

const isUsedNames = (uses: Partial<SwiftUsedNames> | undefined): boolean =>
  uses === undefined ||
  (typeof uses === 'object' &&
    uses !== null &&
    Array.isArray(uses.ids) &&
    isNameList(uses.ids) &&
    isIndexList(uses.implicit, uses.ids.length) &&
    isNameList(uses.ops) &&
    isNameList(uses.literals) &&
    isRowList(uses.untypedOps) &&
    isRowList(uses.untypedMembers) &&
    isRowList(uses.chains) &&
    isNameList(uses.inits));

const nameSet = (names: readonly string[] | undefined): Set<string> => new Set(names ?? []);

/** Rows `[key, ...names]` as a map from each key to its names. */
const rowMap = (rows: readonly (readonly string[])[] | undefined): Map<string, Set<string>> =>
  new Map((rows ?? []).map(([key, ...names]) => [key!, new Set(names)]));

/** Recorded declarations as sets. */
const declaredSets = (declares: SwiftDeclaredNames): NonNullable<SwiftNameFacts['declares']> => ({
  top: nameSet(declares.top),
  ops: nameSet(declares.ops),
  stdOps: rowMap(declares.stdOps),
  anyOps: nameSet(declares.anyOps),
  retypeOps: nameSet(declares.retypeOps),
  types: nameSet(declares.types),
  results: rowMap(declares.results),
  supers: rowMap(declares.supers),
  bases: rowMap(declares.bases),
  extended: nameSet(declares.extended),
  params: rowMap(declares.params),
  members: rowMap(declares.members),
  macros: rowMap(declares.macros),
  applied: rowMap(declares.applied),
  ext: nameSet(declares.ext),
  statics: nameSet(declares.statics),
  extTypes: nameSet(declares.extTypes),
});

/** Recorded uses as sets. */
const usedSets = (uses: SwiftUsedNames): NonNullable<SwiftNameFacts['uses']> => ({
  ids: nameSet(uses.ids),
  implicit: new Set((uses.implicit ?? []).map((i) => uses.ids[i]!)),
  ops: nameSet(uses.ops),
  literals: nameSet(uses.literals),
  untypedOps: rowMap(uses.untypedOps),
  untypedMembers: rowMap(uses.untypedMembers),
  chains: rowMap(uses.chains),
  inits: nameSet(uses.inits),
});

const factsByPayload = new WeakMap<object, SwiftNameFacts | null>();

/** The name facts of `parsed`, or undefined when they are missing or not
 * trustworthy. Facts survive a cache round trip as plain JSON. */
export function readSwiftNameFacts(parsed: ParsedFile): SwiftNameFacts | undefined {
  const payload = parsed.captureSideChannel as Partial<SwiftCaptureSideChannel> | undefined;
  if (typeof payload !== 'object' || payload === null) return undefined;
  const cached = factsByPayload.get(payload);
  if (cached !== undefined) return cached ?? undefined;
  const facts = payload.kind === 'swift' ? payload.nameFacts : undefined;
  const declares = facts?.declares;
  const uses = facts?.uses;
  let read: SwiftNameFacts | null = null;
  if (
    facts?.version === SWIFT_NAME_FACTS_VERSION &&
    typeof declares === 'object' &&
    (declares === null || isDeclaredNames(declares)) &&
    isAliasList(facts.aliases) &&
    isUsedNames(uses)
  )
    read = {
      ...(declares === null ? {} : { declares: declaredSets(declares) }),
      aliases: facts.aliases ?? [],
      ...(facts.unknown === 'aliases-lost' ? { aliasesLost: true as const } : {}),
      ...(uses === undefined ? {} : { uses: usedSets(uses) }),
    };
  factsByPayload.set(payload, read);
  return read ?? undefined;
}
