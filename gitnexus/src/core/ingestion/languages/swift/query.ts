/**
 * Tree-sitter query for Swift scope captures (RFC §5.1).
 *
 * Captures the structural skeleton the generic scope-resolution
 * pipeline consumes: scopes (module/class/function), declarations
 * (class-likes, methods, init, properties), imports, type bindings
 * (parameter annotations, property/field annotations, constructor
 * inference, receiver self), and references (call sites, member calls).
 *
 * Swift specifics that shape this query (all verified against
 * tree-sitter-swift 0.7.1 live s-expressions):
 *
 *   - `class`, `struct`, AND `extension` all parse to a single node
 *     type `class_declaration`. They are distinguished by the `name:`
 *     field node type: class/struct name is a bare `(type_identifier)`,
 *     while an extension's name field wraps the extended type in a
 *     `(user_type (type_identifier))`. The capture below grabs all
 *     three under `@scope.class` + `@declaration.class`; the captures
 *     orchestrator (`captures.ts`) re-tags extensions via the
 *     user_type discriminator so extension members hoist onto the
 *     extended type.
 *   - `protocol_declaration` is its own node; its bodyless method
 *     requirements are `protocol_function_declaration` (NOT
 *     `function_declaration`).
 *   - `init_declaration` has no `name:` field — identity is the `init`
 *     keyword. The captures layer synthesizes its `@declaration.name`.
 *   - Inside a `parameter`, BOTH the label and the type use the field
 *     name `name:` — disambiguate by child node type (simple_identifier
 *     = label, user_type = type). Parameter type bindings are therefore
 *     synthesized in `captures.ts`, not matched here.
 *   - A labeled call argument wraps its label in a dedicated
 *     `value_argument_label` node.
 *   - `self` is its own node `self_expression`; a `self.member()` call
 *     is `call_expression > navigation_expression(target: self_expression,
 *     suffix: navigation_suffix > simple_identifier)`.
 *   - `import_declaration` carries the module path as an `(identifier
 *     (simple_identifier)+)` — one `simple_identifier` per dotted
 *     segment. `@testable` and other attributes surface as a leading
 *     `(modifiers (attribute (user_type (type_identifier))))`.
 *
 * Exposes lazy `Parser` and `Query` singletons so callers don't pay
 * tree-sitter init cost per file.
 */

import Parser from 'tree-sitter';
import { SupportedLanguages } from 'gitnexus-shared';
// `tree-sitter-swift` is an optional/vendored grammar that may be absent on a
// default install. It is loaded lazily + guarded via parser-loader rather than
// statically imported: this module is pulled onto the main thread eagerly by
// the scope-resolution registry and the language-provider index, so a top-level
// `import Swift from 'tree-sitter-swift'` would throw ERR_MODULE_NOT_FOUND at
// module-load and crash `analyze` even for repos with no Swift files (#2091,
// #2093). The grammar is only ever needed inside the lazy getters below.
import { getLanguageGrammar } from '../../../tree-sitter/parser-loader.js';

const SWIFT_SCOPE_QUERY = `
;; ── Scopes ──────────────────────────────────────────────────────────
(source_file) @scope.module

;; class / struct / extension all parse to class_declaration; the
;; captures orchestrator splits extensions out via the user_type
;; name discriminator.
(class_declaration) @scope.class
(protocol_declaration) @scope.class

(function_declaration) @scope.function
(protocol_function_declaration) @scope.function
(init_declaration) @scope.function
(deinit_declaration) @scope.function

;; ── Declarations — types ────────────────────────────────────────────
;; class / struct: name is a bare type_identifier.
(class_declaration
  name: (type_identifier) @declaration.name) @declaration.class

;; extension: name is (user_type (type_identifier)). Captured separately
;; so captures.ts can re-tag it as an extension of the wrapped type.
(class_declaration
  name: (user_type) @declaration.name) @declaration.extension

(protocol_declaration
  name: (type_identifier) @declaration.name) @declaration.interface

;; ── Declarations — methods / init / properties ──────────────────────
(function_declaration
  name: (simple_identifier) @declaration.name) @declaration.method

(protocol_function_declaration
  name: (simple_identifier) @declaration.name) @declaration.method

;; init has no name field — captures.ts synthesizes @declaration.name = "init".
(init_declaration) @declaration.constructor

(property_declaration
  name: (pattern
    bound_identifier: (simple_identifier) @declaration.name)) @declaration.property

;; ── Imports ─────────────────────────────────────────────────────────
;; Single anchor per import; the captures layer decomposes the module
;; path (and detects @testable) into @import.kind/source/name markers.
(import_declaration) @import.statement

;; ── Type bindings — property annotations: \`var owner: Owner\` ─────────
(property_declaration
  name: (pattern
    bound_identifier: (simple_identifier) @type-binding.name)
  (type_annotation
    (user_type (type_identifier) @type-binding.type))) @type-binding.annotation

;; Array sugar: \`var users: [User]\` / \`var pending: [User]?\`. The whole
;; written type is captured so the index step reads its element (SWIFT-05).
(property_declaration
  name: (pattern
    bound_identifier: (simple_identifier) @type-binding.name)
  (type_annotation
    [(array_type) (optional_type (array_type))] @type-binding.type)) @type-binding.annotation

;; Optional property annotations: \`var owner: Owner?\` (#2807). The pattern
;; above requires the \`user_type\` to be a DIRECT child of the annotation;
;; an optional inserts an \`optional_type\` level between them, so an optional
;; field was never typed at all and \`self.owner!.method()\` could not resolve
;; its receiver. Declaring a field optional and assigning it later is the
;; idiomatic Swift way to express a field that has no value at init time, so
;; this is the common shape, not an edge case.
;;
;; The INNER \`type_identifier\` is captured, so the binding is \`Owner\` with no
;; reliance on \`stripOptional\` reducing a \`Owner?\` spelling.
(property_declaration
  name: (pattern
    bound_identifier: (simple_identifier) @type-binding.name)
  (type_annotation
    (optional_type
      (user_type (type_identifier) @type-binding.type)))) @type-binding.annotation

;; ── Type bindings — stored / local-var constructor inference:
;; \`let p = Product(...)\` (constructor) and \`let u = getUser()\`
;; (free-call result; chain-follow resolves getUser → its return type).
;; property_declaration is the node for both class-level stored
;; properties AND let/var inside a function body. ───────────────────
(property_declaration
  name: (pattern
    bound_identifier: (simple_identifier) @type-binding.name)
  value: (call_expression
    (simple_identifier) @type-binding.type)) @type-binding.constructor

;; \`let u = await fetchUser()\` — unwrap the await wrapper to the call.
(property_declaration
  name: (pattern
    bound_identifier: (simple_identifier) @type-binding.name)
  value: (await_expression
    (call_expression
      (simple_identifier) @type-binding.type))) @type-binding.constructor

;; \`let r = try parseRepo()\` — unwrap the try wrapper to the call.
(property_declaration
  name: (pattern
    bound_identifier: (simple_identifier) @type-binding.name)
  value: (try_expression
    (call_expression
      (simple_identifier) @type-binding.type))) @type-binding.constructor

;; \`let u = try await fetchUser()\` — unwrap both wrappers to the call.
(property_declaration
  name: (pattern
    bound_identifier: (simple_identifier) @type-binding.name)
  value: (try_expression
    (await_expression
      (call_expression
        (simple_identifier) @type-binding.type)))) @type-binding.constructor

;; ── Optional binding anchors: if-let / guard-let / while-let. In
;; tree-sitter-swift 0.7.1 these are if_statement / guard_statement /
;; while_statement with a flat shape — a \`bound_identifier:\` field for the
;; name plus separate \`condition:\` children (one of which is the bound value
;; expression). A static .scm pattern can't pair the name with the value
;; across those sibling condition fields, so we only ANCHOR the statement
;; here and synthesize the bindings in captures.ts (synthesizeOptionalBindings)
;; by walking the node. (A nonexistent if_let_binding node type would throw
;; TSQueryErrorNodeType and break the WHOLE query — do not reintroduce it.)
;; Every such statement is anchored: an \`if case .some(let l) = o\` binds its
;; names inside a \`pattern\`, not through the statement's \`bound_identifier\`.
(if_statement) @optional.binding
(guard_statement) @optional.binding
(while_statement) @optional.binding

;; ── Loop variable anchor: \`for u in users\`, \`for (i, u) in …\`, \`for case
;; let u? in …\`. Like the optional bindings above, the bindings are
;; synthesized in captures.ts (synthesizeForInBindings) and confined to the
;; loop (#4483).
(for_statement) @loop.binding

;; ── Pattern binding anchors (#4483): a \`switch\` case, a \`catch\` clause, a
;; closure's parameters and capture list, and a tuple \`let (a, b) = t\` each
;; declare names over a span; captures.ts synthesizes their bindings.
(switch_entry) @case.binding
(catch_block) @catch.binding
(lambda_literal) @closure.binding
(property_declaration
  name: (pattern (pattern))) @tuple.binding

;; NOTE: parameter-type bindings (\`func f(u: User)\`) and function
;; return-type bindings (\`func getUser() -> User\`) are NOT matched by
;; tree-sitter patterns here. Swift's grammar reuses the SAME \`name:\`
;; field for the function name, each parameter's label, AND the return
;; type, so a two-\`name:\`-field query cross-assigns and produces garbage
;; bindings (\`save: save\`). They are synthesized in code instead —
;; \`captures.ts\` reads the function node via
;; \`swiftMethodConfig.extractParameters\` / \`extractReturnType\`, which
;; handle the grammar correctly. (Mirrors how receiver + arity are
;; synthesized rather than queried.)

;; ── References — field reads: \`u.address\` (member access that is NOT a
;; call callee or assignment LHS). Emit-side filtering in captures.ts
;; drops call targets and write LHS so only genuine reads emit ACCESSES.
(navigation_expression
  target: (_) @reference.receiver
  suffix: (navigation_suffix
    suffix: (simple_identifier) @reference.name)) @reference.read.member

;; ── References — free calls: \`foo(...)\` ─────────────────────────────
(call_expression
  (simple_identifier) @reference.name) @reference.call.free

;; The grammar attaches the final call suffix of \`left() + right(args)\`
;; to the additive expression. Swift applies that suffix to the RHS name.
;; Parenthesized callable expressions have a separate node and do not match.
(call_expression
  (additive_expression
    rhs: (simple_identifier) @reference.name)
  (call_suffix)) @reference.additive-call

;; Exact identity for \`let lhs = callee()\`. The call-expression anchor is
;; byte-identical to @reference.call.free / member for downstream position join.
(property_declaration
  name: (pattern
    bound_identifier: (simple_identifier) @call-result-assignment.lhs)
  value: (call_expression) @call-result-assignment.call)

(property_declaration
  name: (pattern
    bound_identifier: (simple_identifier) @call-result-assignment.lhs)
  value: (await_expression
    (call_expression) @call-result-assignment.call))

(property_declaration
  name: (pattern
    bound_identifier: (simple_identifier) @call-result-assignment.lhs)
  value: (try_expression
    (call_expression) @call-result-assignment.call))

(property_declaration
  name: (pattern
    bound_identifier: (simple_identifier) @call-result-assignment.lhs)
  value: (try_expression
    (await_expression
      (call_expression) @call-result-assignment.call)))

;; ── References — member / method calls: \`obj.method(...)\` ───────────
;; navigation_expression carries the receiver (target:) and the member
;; (suffix > navigation_suffix > simple_identifier). \`self\` is a
;; self_expression; other receivers are simple_identifier / nested
;; navigation_expression — capture the whole target as @reference.receiver.
(call_expression
  (navigation_expression
    target: (_) @reference.receiver
    suffix: (navigation_suffix
      suffix: (simple_identifier) @reference.name))) @reference.call.member

;; ── References — constructor calls handled via @reference.call.free
;; (a Swift \`Foo(...)\` is a call_expression with a simple_identifier
;; callee; pickConstructorOrClass in free-call fallback targets the
;; type's Constructor). No separate object_creation node in Swift.
`;

let _parser: Parser | null = null;
let _query: Parser.Query | null = null;

export function getSwiftParser(): Parser {
  if (_parser === null) {
    _parser = new Parser();
    _parser.setLanguage(
      getLanguageGrammar(SupportedLanguages.Swift) as Parameters<Parser['setLanguage']>[0],
    );
  }
  return _parser;
}

export function getSwiftScopeQuery(): Parser.Query {
  if (_query === null) {
    _query = new Parser.Query(
      getLanguageGrammar(SupportedLanguages.Swift) as Parameters<Parser['setLanguage']>[0],
      SWIFT_SCOPE_QUERY,
    );
  }
  return _query;
}
