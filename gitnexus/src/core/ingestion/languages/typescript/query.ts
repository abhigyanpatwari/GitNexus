/**
 * Tree-sitter query for TypeScript scope captures (RFC §5.1).
 *
 * Captures the structural skeleton the generic scope-resolution pipeline
 * consumes: scopes (module/namespace/class/function), declarations (class-
 * likes, method-likes, properties, variables), imports (one anchor per
 * statement — decomposed in `import-decomposer.ts`), type bindings
 * (parameter annotations, variable annotations, constructor inference,
 * return types), and references (call sites, member writes).
 *
 * TypeScript specifics that shape this query:
 *
 *   - **Namespaces** (`namespace Foo { }`) use `internal_module` with a
 *     `namespace` anon keyword + `identifier` or `nested_identifier` name +
 *     `statement_block` body. Verified via Unit 1 probe.
 *   - **`this` / `super`** are NAMED nodes `(this)` / `(super)` — unlike
 *     C#'s `this`/`base` which are anonymous tokens. `(_)` wildcard matches
 *     them as the receiver child of `member_expression`, so we don't need
 *     explicit string patterns.
 *   - **Optional chaining** (`obj?.m()`) still matches the regular
 *     `member_expression > object: (_) / property: (property_identifier)`
 *     pattern; the `(optional_chain)` child sits between them but doesn't
 *     occupy a named field. Same query handles both.
 *   - **Dynamic imports** (`import('./mod')`) are `call_expression` whose
 *     `function` field is a named `import` node (not a regular identifier).
 *     Captured via a dedicated pattern.
 *   - **Function overloads** — `function f(x:string); function f(x:number);
 *     function f(x) { … }` emits two `function_signature` nodes plus one
 *     `function_declaration`. All three emit `@declaration.function`;
 *     arity metadata synthesis merges parameterTypes.
 *   - **Parameter properties** (`constructor(public name: string)`) — each
 *     parameter emits `@declaration.property` on the enclosing class; the
 *     same identifier also binds as a parameter in the constructor scope
 *     via the normal `required_parameter` → `@type-binding.parameter` path.
 *   - **Enum** — dual type+value. Emits `@scope.class` (enum body contains
 *     member declarations) + `@declaration.enum`. Enum member names
 *     are captured via `enum_assignment` (see below).
 *
 * Node types pinned via `scripts/_probe_typescript_grammar.ts`:
 *   internal_module, namespace_export, namespace_import, import_specifier,
 *   export_specifier, enum_declaration, type_alias_declaration,
 *   abstract_class_declaration, abstract_method_signature, method_signature,
 *   generator_function_declaration, optional_parameter, rest_pattern,
 *   required_parameter, public_field_definition, private_property_identifier,
 *   new_expression (constructor field), call_expression with (import) fn.
 *
 * Grammar version: tree-sitter-typescript pinned in gitnexus/package.json.
 *
 * Exposes lazy `Parser` and `Query` singletons so callers don't pay tree-
 * sitter init cost per file.
 */

import Parser from 'tree-sitter';
import { unboundCallableQuery } from './unbound-callables.js';
import { computedMethodKeyQuery, methodPropertyKeyQuery } from './identifiers.js';
import { bareIdentifierReadQuery } from './identifier-read-query.js';
import { callableFieldQuery } from './callable-fields.js';
import { propertyAssignmentQuery } from './property-assignment-loop.js';
import { nullTernaryQuery } from './null-ternary-query.js';
import { TSX_JSX_QUERY_SUFFIX } from './jsx.js';
import { awaitAliasQuery } from './awaited.js';
import { forOfQuery } from './iteration.js';
import TS from 'tree-sitter-typescript';
import {
  ARRAY_METHOD_NOT_ANY_OF_PREDICATE,
  DEFAULT_EXPORT_IDENTIFIER_NOT_ANY_OF_PREDICATE,
  TS_INITIALIZER_WRAPPERS,
  wrappedCallableDeclarationQueries,
} from '../../ts-js-hoc-utils.js';

// tree-sitter-typescript exports both `typescript` and `tsx` grammars on
// the default export. The package's `.d.ts` types the default export
// loosely; we narrow at the use site. The two grammars are NOT
// interchangeable: feeding a `.tsx` source to the `typescript` grammar
// mis-parses JSX as a sequence of less-than/greater-than expressions
// and silently drops every capture inside JSX elements. We therefore
// pick the grammar by file extension.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const TS_GRAMMAR = (TS as any).typescript as Parameters<Parser['setLanguage']>[0];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const TSX_GRAMMAR = (TS as any).tsx as Parameters<Parser['setLanguage']>[0];

/** True when the file should be parsed with the TSX grammar. The TSX
 *  grammar is a superset of TypeScript that adds JSX productions; it
 *  parses plain `.ts` files correctly too, but we keep `.ts` on the
 *  `typescript` grammar so the parser cache stays small and so any
 *  subtle TSX-only mis-parses don't bleed into non-TSX files. */
function isTsxFile(filePath: string): boolean {
  return filePath.endsWith('.tsx');
}

// Keep the terminal name for symbol lookup and the full spelling and range for
// namespace qualification, including when a local type has the same name.
const namedTypeReference = `[
  (type_identifier) @reference.name
  (nested_type_identifier name: (type_identifier) @reference.name) @reference.qualified-name
] @reference.type_reference`;

// Keep the full import for the projection. Its terminal name is a type,
// while the dotted expression would be interpreted as a receiver chain.
const projectedImportType = `(member_expression
  object: [(call_expression function: (import)) (member_expression)]
  property: (property_identifier) @type-binding.type) @type.projection`;

const inlineObject = `(object_type [
  (method_signature)
  (property_signature type: (type_annotation (type_identifier)))
])`;
const inlineObjectFields = `(object_type
  (property_signature
    name: (property_identifier) @type-binding.name
    "?"? @type.optional-member
    type: (type_annotation (type_identifier) @type-binding.type)) @type-binding.annotation)`;
// Anchor a grouped type on the same literal as an ungrouped one.
const inlineObjectType = (capture: string) => `[${capture} (parenthesized_type ${capture})]`;
const inlineParameterType = inlineObjectType(
  `${inlineObject} @type.projection @type-binding.type @type-binding.parameter`,
);
const inlineObjectBinding =
  '(object (method_definition)) @type-binding.alias @type-binding.value-owner';

// An import type restored under a type_query has a zero-width marker.
// A written typeof describes the constructor value instead.
const projectedAnnotation = `[
  (generic_type) @type-binding.type
  (lookup_type) @type-binding.type
  (intersection_type) @type-binding.type
  ${projectedImportType}
  ((type_query "typeof" @_module.marker
    (call_expression function: (import))) @type-binding.type @type.projection
    (#eq? @_module.marker "typeof"))
  ((type_query
    "typeof" @_import.marker
    (instantiation_expression function: ${projectedImportType}))
    (#eq? @_import.marker ""))
]`;

// A required inline property belongs to the variable or parameter declaring
// the object. Its type is looked up in that declaration's lexical scope.
const inlineIterableMember = `(object_type
  (property_signature
    name: (property_identifier) @type.iterable-member
    "?"? @type.optional-member
    type: (type_annotation [(array_type) (readonly_type) (generic_type)] @type-binding.type)))`;
const typeReferencePatterns = [
  'type_annotation',
  'type_predicate',
  'type_arguments',
  'constraint',
  'default_type',
  'array_type',
  'union_type',
  'intersection_type',
  'index_type_query',
  'lookup_type',
  'conditional_type',
  'infer_type "extends"',
  'mapped_type_clause type:',
  'mapped_type_clause alias:',
  'tuple_type',
  'optional_type',
  'rest_type',
  'parenthesized_type',
  'satisfies_expression',
  'as_expression',
]
  .map(
    (context) => `(${context} ${namedTypeReference})
(${context} (generic_type name: ${namedTypeReference}))`,
  )
  .join('\n');

// Quoted and identifier object keys name the same callable. Sharing their
// pattern avoids compiling the whole enclosing call once for each key form.
const callablePairName = `[
    (property_identifier) @declaration.name
    (string (string_fragment) @declaration.name)
  ]`;

const methodNamePatterns = `(property_identifier) (string) (number)
  (computed_property_name ${methodPropertyKeyQuery}) (computed_property_name (identifier))`;
const returnTypePatterns = `(type_identifier) (nested_type_identifier) (generic_type)
  (array_type) (readonly_type) (union_type) (conditional_type)`;

// The constructor parameter and its field share a name but bind in
// different scopes. A modifier is required even for an optional field.
const parameterProperties = ['required_parameter', 'optional_parameter']
  .map((kind) => {
    const pattern = `(${kind}
  [(accessibility_modifier) (override_modifier) "readonly"]
  pattern: [(identifier) (undefined)]`;
    return `${pattern} @declaration.name) @declaration.property

${pattern} @type-binding.name
  type: (type_annotation
    [${returnTypePatterns} (predefined_type)] @type-binding.type)) @type-binding.parameter-property`;
  })
  .join('\n');

const wrappedDeclarations = wrappedCallableDeclarationQueries(TS_INITIALIZER_WRAPPERS, {
  name: '@declaration.name',
  fn: ' @declaration.function',
  definition: '',
});

export const TYPESCRIPT_SCOPE_QUERY = `
${unboundCallableQuery('declaration.function')}
;; Scopes — module / namespace / class-likes / function-likes
(program) @scope.module

(internal_module) @scope.namespace

(class_declaration) @scope.class
(abstract_class_declaration) @scope.class
(interface_declaration) @scope.class
(enum_declaration) @scope.class
;; Class expressions: const Foo = class { ... } / const Foo = class Named { ... }.
;; tree-sitter-typescript uses (class) (NOT class_expression) -- same node
;; name as tree-sitter-javascript. The name field is optional (anonymous
;; class expressions omit it); ScopeExtractor tolerates missing names.
(class) @scope.class

;; \`@receiver-owner.this\` marks a scope that BINDS its own \`this\` rather
;; than inheriting one (#2701) — see \`Scope.ownsReceivers\`. Every function
;; form except \`arrow_function\` carries it: ECMA-262 gives an arrow
;; \`[[ThisMode]] = lexical\` (no \`this\` in its environment record, so the
;; lookup passes through), while every other form binds \`this\` at call time.
;; \`method_definition\` is marked too and is unaffected — it also carries a
;; synthesized \`this\` typeBinding, which the walk consults first.
;; The marker rides on the same node as \`@scope.function\`; it is outside the
;; \`@scope.\` namespace so \`anchorCaptureFor\` cannot mistake it for the anchor.
(function_declaration) @scope.function @receiver-owner.this
(generator_function_declaration) @scope.function @receiver-owner.this
(function_signature) @scope.function @receiver-owner.this
(method_definition type_parameters: (type_parameters)? @scope.type-parameters) @scope.function @receiver-owner.this
(method_signature type_parameters: (type_parameters)? @scope.type-parameters) @scope.function @receiver-owner.this
(abstract_method_signature type_parameters: (type_parameters)? @scope.type-parameters) @scope.function @receiver-owner.this
;; Signature parameters are local even without type parameters. Otherwise
;; a callback's annotation can overwrite a same-name parameter of its caller.
(function_type type_parameters: (type_parameters)? @scope.type-parameters) @scope.function
(constructor_type type_parameters: (type_parameters)? @scope.type-parameters) @scope.function
(call_signature type_parameters: (type_parameters)? @scope.type-parameters) @scope.function
(construct_signature type_parameters: (type_parameters)? @scope.type-parameters) @scope.function
(arrow_function type_parameters: (type_parameters)? @scope.type-parameters) @scope.function
(function_expression type_parameters: (type_parameters)? @scope.type-parameters) @scope.function @receiver-owner.this
;; \`function*(){}\` as an EXPRESSION. Absent from this list before #2701, so it
;; was not a scope at all and \`this\` inside one read as the enclosing method's.
(generator_function type_parameters: (type_parameters)? @scope.type-parameters) @scope.function @receiver-owner.this
;; ES2022 class static initialization blocks (§15.7.3.3): isolate \`var\` and
;; bind their own (class-static) \`this\` without creating a named callable node.
(class_static_block) @scope.function @receiver-owner.this

;; Object literals (the { ... } value expression, NOT object_type or
;; object_pattern) get their own scope boundary. Without it, a
;; method_definition/property-arrow's auto-hoist (scope-extractor.ts)
;; has nowhere to stop and leaks the name past the literal into whatever
;; lexically encloses it -- e.g. 'export default { async fetch(req) {} }'
;; would bind fetch at Module scope, letting an unrelated same-file
;; fetch(...) call (the platform global) incorrectly resolve to it
;; (#2545). Object (not Block or Class): object-literal members are
;; reachable only via property access, never as bare identifiers -- not
;; even by a SIBLING property's function body, unlike a real Block
;; (if/for/while, where a nested closure legitimately sees a sibling
;; let/const) or a Class (implicit-this sibling dispatch). Scope-chain
;; walkers (scope-resolution/scope/walkers.ts) skip an Object scope's
;; own bindings entirely while still treating it as a hoist boundary
;; (#2551).
(object) @scope.object

;; Inline method signatures belong to their exact annotation, so a parameter
;; and return type with identical spellings cannot borrow each other's members.
${[`${inlineObject} @scope.object`, inlineObjectFields]
  .map(
    (type) => `(type_annotation ${inlineObjectType(type)})
(constraint ${inlineObjectType(type)})
(type_annotation (union_type [${type} (union_type ${type})]))`,
  )
  .join('\n')}

;; Statement blocks are BINDING scopes (#2699). ECMAScript gives every block its
;; own environment record, so \`let\`/\`const\`/\`class\`/\`function\` declared in
;; sibling blocks of one function are DIFFERENT bindings — without this the
;; resolver sees both as function-level and a call in one branch resolves to
;; both. \`tsBindingScopeFor\` already implements the other half of the rule:
;; \`var\` hoists past blocks to the enclosing Function/Module, \`let\`/\`const\`
;; take the innermost scope, which is now the block.
[(statement_block) (switch_body)] @scope.block


;; The alias owns its type parameters, members and references on its right-hand side.
(type_alias_declaration) @scope.class

;; The mapped key is local to this object type, including its value and remapping.
(object_type
  (index_signature
    (mapped_type_clause name: (type_identifier) @scope.type-parameters))) @scope.block
;; Capture the declaration site. Only the true branch can reference an inferred name.
(infer_type . (comment)* . (type_identifier) @scope.type-parameters) @scope.block

;; Declarations — types
;; The type-parameter list is captured with \`?\` rather than as a second
;; pattern: a separate rule would make a GENERIC declaration match twice, and
;; both matches mint the same def id (filePath+range+type+name), so which one
;; survived — the one carrying the parameters or the one without — would be
;; decided by match order. An optional child keeps it at one match either way.
(class_declaration
  name: (type_identifier) @declaration.name
  type_parameters: (type_parameters)? @declaration.type-parameters) @declaration.class

(class
  name: (type_identifier) @declaration.name
  type_parameters: (type_parameters)? @declaration.type-parameters) @declaration.class @class.expression

(export_statement "default" @declaration.name
  value: (class !name
    type_parameters: (type_parameters)? @declaration.type-parameters) @declaration.class)
(parenthesized_expression (class !name
  type_parameters: (type_parameters)? @declaration.type-parameters) @declaration.class)
(variable_declarator value: (class !name
  type_parameters: (type_parameters)? @declaration.type-parameters) @declaration.class)

(abstract_class_declaration
  name: (type_identifier) @declaration.name
  type_parameters: (type_parameters)? @declaration.type-parameters) @declaration.class

(interface_declaration
  name: (type_identifier) @declaration.name
  type_parameters: (type_parameters)? @declaration.type-parameters) @declaration.interface

(enum_declaration
  name: (identifier) @declaration.name) @declaration.enum

;; Tagged @declaration.type_alias, NOT @declaration.type: normalizeNodeLabel
;; accepts typealias / type_alias and has no "type" case, so the old tag mapped
;; to no label and TypeScript aliases produced NO scope-resolution def at all.
;; Kotlin and Dart already spell it this way.
(type_alias_declaration
  name: (type_identifier) @declaration.name
  type_parameters: (type_parameters)? @declaration.type-parameters) @declaration.type_alias

(internal_module
  name: (identifier) @declaration.name) @declaration.namespace

;; Declarations — methods / functions / constructors
(function_declaration
  name: (identifier) @declaration.name
  type_parameters: (type_parameters)? @declaration.type-parameters
  return_type: (type_annotation (_) @declaration.return-type)?) @declaration.function

(generator_function_declaration
  name: (identifier) @declaration.name
  type_parameters: (type_parameters)? @declaration.type-parameters
  return_type: (type_annotation (_) @declaration.return-type)?) @declaration.function

(generator_function_declaration
  name: (identifier) @type-binding.name
  return_type: (type_annotation (generic_type) @type-binding.type @type.projection)) @type-binding.return

;; Function overload signatures (declaration-only; body in a separate
;; function_declaration). Extractors dedup by (name, parameterTypes).
(function_signature
  name: (identifier) @declaration.name @declaration.overload-signature
  type_parameters: (type_parameters)? @declaration.type-parameters
  return_type: (type_annotation (_) @declaration.return-type)?) @declaration.function

;; Arrow/function-expression assigned to a const/let/var — named by the
;; variable_declarator. Covers \`const fn = () => {}\` and its export
;; variant. Matches the legacy TYPESCRIPT_QUERIES pattern.
;;
;; The \`@declaration.function\` anchor sits on the INNER arrow_function /
;; function_expression node (NOT the wrapping lexical_declaration), so
;; \`anchor.range\` aligns with the corresponding \`@scope.function\` scope
;; range. \`pass2AttachDeclarations\` then resolves \`innermost\` to the
;; arrow's own scope (instead of the module scope) and the def is owned
;; by the arrow itself. Without this alignment, calls inside the arrow
;; body lose caller attribution: \`resolveCallerGraphId\` walks up past
;; the empty arrow scope into the module scope and grabs whichever
;; Function-like def appears first there — silently mis-attributing
;; every nested call (Zustand stores, TanStack hooks, Promise-all/map,
;; etc.). See \`typescript-hof-callbacks.test.ts\`.
(lexical_declaration
  (variable_declarator
    name: (identifier) @declaration.name
    value: (arrow_function) @declaration.function))

(lexical_declaration
  (variable_declarator
    name: (identifier) @declaration.name
    value: (function_expression) @declaration.function))

;; Generator expressions have the same callable binding and scope anchor.
(lexical_declaration
  (variable_declarator
    name: (identifier) @declaration.name
    value: (generator_function) @declaration.function))

(variable_declaration
  (variable_declarator
    name: (identifier) @declaration.name
    value: (arrow_function) @declaration.function))

(variable_declaration
  (variable_declarator
    name: (identifier) @declaration.name
    value: (function_expression) @declaration.function))

(variable_declaration
  (variable_declarator
    name: (identifier) @declaration.name
    value: (generator_function) @declaration.function))

;; CJS property-assignment exports (#2723) — see the matching block in
;; \`languages/javascript/query.ts\` for the rationale. Mirrored here because
;; \`.ts\` files in a CommonJS package use the same form, and because the JS
;; provider delegates several hooks to these TypeScript counterparts.
;; One pattern per receiver form, RHS forms folded into an inner LEAF
;; alternation — see the matching note in \`languages/javascript/query.ts\` for
;; why that shape is safe under the tree-sitter 0.21.1 alternation hazard.
(assignment_expression
  left: (member_expression
    object: (identifier) @_cjs.receiver
    property: (property_identifier) @declaration.name)
  right: [
    (arrow_function)
    (function_expression)
    (generator_function)
  ] @declaration.function)

;; \`this.X = fn\` at MODULE level of a CommonJS file — there \`this\` IS
;; \`module.exports\`, so this declares an export. The emitter drops unbound
;; top-level assignments. It labels instance assignments as Method in
;; standalone scripts and preserves the Function label used by Vue's graph.
(assignment_expression
  left: (member_expression
    object: (this)
    property: (property_identifier) @declaration.name)
  right: [
    (arrow_function)
    (function_expression)
    (generator_function)
  ] @declaration.function)

(assignment_expression
  left: (member_expression
    object: (member_expression
      object: (identifier) @_cjs.module
      property: (property_identifier) @_cjs.exports)
    property: (property_identifier) @declaration.name)
  right: [
    (arrow_function)
    (function_expression)
    (generator_function)
  ] @declaration.function
  (#eq? @_cjs.module "module")
  (#eq? @_cjs.exports "exports"))

;; Object-property arrows / function expressions named by their pair key:
;; \`{ addItem: (item) => ..., removeItem: (item) => ... }\`. The legacy
;; TYPESCRIPT_QUERIES emits the same shape; mirroring it here keeps
;; scope-resolution declarations in sync (issue #1166). Computed keys
;; (\`[K]: () => ...\`) intentionally fall through anonymous.
;;
;; Same anchor discipline as the \`lexical_declaration\` block above: the
;; \`@declaration.function\` capture must sit on the INNER \`arrow_function\`
;; / \`function_expression\` node — NOT the outer \`pair\`. The pair node
;; starts at the property-key token, BEFORE the arrow's
;; \`@scope.function\` range. \`pass2AttachDeclarations.atPosition(pair.startLine,
;; pair.startCol)\` therefore resolves to the PARENT scope (the enclosing
;; function-like, e.g. the \`(set) => ({...})\` callback in
;; \`persist((set) => ({...}))\`), not the inner arrow's own scope.
;;
;; With the anchor on \`pair\`, ALL pair-function defs from the same object
;; literal land in the same parent scope's \`ownedDefs\`. \`resolveCallerGraphId\`
;; walking up from a call inside any of those arrows then matches the
;; FIRST Function-like def via \`ownedDefs.find()\` — silently mis-attributing
;; every call to the first sibling. Multi-action Zustand stores
;; (\`{ addItem, removeItem, fetchData, … }\`) — the dominant 0%-capture
;; pattern in the bug report — would land all calls on \`addItem\`.
;;
;; With the anchor on the inner \`arrow_function\` / \`function_expression\`,
;; \`anchor.range\` matches the arrow's own \`@scope.function\` range; the
;; def lands in the arrow scope's own \`ownedDefs\` and \`pass2AttachDeclarations\`'s
;; auto-hoist (\`rangesEqual(anchor.range, innermost.range)\`) promotes
;; the BINDING to the parent scope (so importers and lookups still find
;; the name in the object's surrounding scope). Each pair-arrow becomes
;; an independent caller anchor in the walk.
(pair
  key: (property_identifier) @declaration.name
  value: [(arrow_function) (function_expression)] @declaration.function)

;; HOC-wrapped pair values: create: procedure.mutation(async ({ input }) => { ... }).
;; tRPC, Express route definitions, and similar frameworks use this pattern where
;; an object property's value is a call_expression (like .mutation()/.query()) that
;; wraps an arrow_function or function_expression as a callback argument.
;; Without these patterns, tRPC procedures are invisible — the arrow registers as
;; anonymous and all calls inside fall back to file-level attribution.
;;
;; AST shape:
;;   pair
;;     key: property_identifier "create"
;;     value: call_expression
;;       function: identifier | member_expression
;;       arguments: arguments
;;         arrow_function | function_expression
;;
;; Anchor discipline: same as direct pairs — on the inner arrow/function, not
;; the outer call_expression. The arrow's range matches its @scope.function range,
;; so pass2AttachDeclarations auto-hoists the binding to the parent scope.
((pair
  key: ${callablePairName}
  value: (call_expression
    function: (identifier) @hoc
    arguments: (arguments
      [(arrow_function) (function_expression)] @declaration.function)))
  ${DEFAULT_EXPORT_IDENTIFIER_NOT_ANY_OF_PREDICATE})

; Member-expression variants exclude callback-taking array methods —
; '{ visible: items.filter(item => item.active) }' is a value holding an
; array, not a Function — same exclusion as the HOC variable rules below.
((pair
  key: ${callablePairName}
  value: (call_expression
    function: (member_expression
      property: (property_identifier) @callee)
    arguments: (arguments
      [(arrow_function) (function_expression)] @declaration.function)))
  ${ARRAY_METHOD_NOT_ANY_OF_PREDICATE})

;; Curried pair HOC: create: publicProcedure.mutation(withAuth(async () => {})).
;; Existing pair-HOC rules require the arrow to be a DIRECT argument of the
;; pair's call_expression. They miss mutation's argument being another
;; call_expression (withAuth(...)). Object-pair only — do NOT add a
;; variable-level nested-HOC rule (\`const X = memo(forwardRef(...))\` must
;; stay a Variable; see typescript-hoc-wrapped.test.ts).
;;
;; AST shape:
;;   pair
;;     key: property_identifier | string
;;     value: call_expression
;;       function: identifier | member_expression
;;       arguments: arguments
;;         call_expression
;;           function: identifier
;;           arguments: arguments
;;             arrow_function | function_expression
((pair
  key: ${callablePairName}
  value: (call_expression
    function: (identifier) @hoc
    arguments: (arguments
      (call_expression
        function: (identifier)
        arguments: (arguments
          [(arrow_function) (function_expression)] @declaration.function)))))
  ${DEFAULT_EXPORT_IDENTIFIER_NOT_ANY_OF_PREDICATE})

((pair
  key: ${callablePairName}
  value: (call_expression
    function: (member_expression
      property: (property_identifier) @callee)
    arguments: (arguments
      (call_expression
        function: (identifier)
        arguments: (arguments
          [(arrow_function) (function_expression)] @declaration.function)))))
  ${ARRAY_METHOD_NOT_ANY_OF_PREDICATE})

;; HOC-wrapped variable declarations: \`const X = HOC((args) => { ... })\`.
;;
;; Covers the dominant React UI idiom (\`React.forwardRef\`, \`React.memo\`,
;; bare \`forwardRef\` / \`memo\` / \`observer\`), Hook callbacks
;; (\`useCallback\`, \`useMemo\`), and library-wrapper factories (\`debounce\`,
;; \`throttle\`, user-defined \`withErrorBoundary\` / \`createHook\`, etc.).
;; All produce the same AST shape:
;;
;;   lexical_declaration
;;     variable_declarator
;;       name: identifier "X"                          ← we want this name
;;       value: call_expression
;;         function: identifier | member_expression    ← any callee
;;         arguments: arguments
;;           arrow_function | function_expression      ← the actual code
;;
;; The pre-fix \`tsExtractFunctionName\` only handled \`variable_declarator\`
;; and \`pair\` parents, so HOC-wrapped arrows fell through anonymous. The
;; registry-primary \`query.ts\` had no pattern for this shape either —
;; \`const Button = forwardRef((p, r) => { ... })\` registered as a
;; \`Variable\` with no \`Function\` def, and every call inside the arrow
;; body lost caller attribution: \`resolveCallerGraphId\` walked up past
;; the empty arrow scope to the module's File fallback. Sourcerer-fe alone
;; has ~296 such declarations (57 forwardRef + 21 memo + 161 useCallback
;; + 57 useMemo) — all invisible to \`gitnexus_context\` /
;; \`gitnexus_impact\` for outgoing edges before this fix.
;;
;; Anchor discipline: same as the \`lexical_declaration\` / \`pair\` blocks
;; above — on the INNER \`arrow_function\` / \`function_expression\`, NOT
;; the outer \`call_expression\`. The arrow's range matches its own
;; \`@scope.function\` range, so \`pass2AttachDeclarations.atPosition\`
;; resolves \`innermost\` to the arrow's own scope and
;; \`rangesEqual(anchor.range, innermost.range)\` triggers the auto-hoist
;; that promotes the binding to the parent scope (where \`const X\`
;; lives).
;;
;; #1876 — chained array-method form: \`const x = arr.find((y) => p(y))\`
;; has the same syntactic shape and matches here too, naming the
;; \`.find\` callback as \`x\`. Because \`x\` holds a value (the method
;; result), not a callable, the spurious \`Function:x\` def is dropped
;; emit-side in captures.ts: \`isArrayMethodCallbackArrow\` skips any
;; \`@declaration.function\` whose enclosing call has a member-expression
;; callee with a known Array-method property (\`ARRAY_CALLBACK_METHODS\`:
;; \`map\` / \`filter\` / \`find\` / \`reduce\` / \`forEach\` / \`some\` /
;; \`every\` / …). Only the \`@declaration.variable\` survives, so the
;; binding is a single value def and calls inside the callback attribute
;; to the enclosing scope rather than \`Function:x\`.
;;
;; Residual (intentional): a user-defined fluent-API method with a
;; callback (\`qb.where(x => …)\`) is NOT in the blocklist and still
;; classifies as \`Function\` — there's no clean syntactic line beyond
;; the well-known Array surface, so the set is closed and easy to extend.
;;
;; Trade-off — multi-arrow arguments: \`const x = call(arrow1, arrow2)\`
;; would emit TWO matches with the same name \`x\`. tree-sitter-query
;; iterates all arrow_function direct children of \`arguments\`, so each
;; emits its own \`(name=x, function=...)\` pair. \`pass2AttachDeclarations\`
;; pushes both \`Function:x\` defs into the same arrow scopes (each in
;; its own arrow's \`ownedDefs\`) and hoists both bindings to the parent.
;; The downstream registry's qualified-name dedup then collapses them
;; via \`(filePath, type, qualifiedName)\` — second wins. Acceptable;
;; multi-arrow-callback APIs are rare (\`new Promise(executor)\` is the
;; main one and takes a single executor).
;;
;; NOTE: Split into identifier vs member_expression patterns. Member
;; expressions are filtered with a blocklist of common array methods
;; (map, filter, reduce, etc.) to avoid false positives like
;; \`const x = arr.map(a => ...)\` being classified as Function.
(lexical_declaration
  (variable_declarator
    name: (identifier) @declaration.name
    value: (call_expression
      function: (identifier)
      arguments: (arguments
        [(arrow_function) (function_expression)] @declaration.function))))

(lexical_declaration
  (variable_declarator
    name: (identifier) @declaration.name
    value: (call_expression
      function: (member_expression
        property: (property_identifier) @callee)
      arguments: (arguments
        [(arrow_function) (function_expression)] @declaration.function)))
  ${ARRAY_METHOD_NOT_ANY_OF_PREDICATE})

(variable_declaration
  (variable_declarator
    name: (identifier) @declaration.name
    value: (call_expression
      function: (identifier)
      arguments: (arguments
        [(arrow_function) (function_expression)] @declaration.function))))

(variable_declaration
  (variable_declarator
    name: (identifier) @declaration.name
    value: (call_expression
      function: (member_expression
        property: (property_identifier) @callee)
      arguments: (arguments
        [(arrow_function) (function_expression)] @declaration.function)))
  ${ARRAY_METHOD_NOT_ANY_OF_PREDICATE})

;; Wrapped callable initializers (#323): \`const F = (fn)\`, \`fn as T\`,
;; \`fn satisfies T\`, \`((p) => ...) as FC\`, \`forwardRef((p, r) => ...) as FC\`.
;; The shapes of the plain and HOC-wrapped rules above under one wrapper
;; chain (\`TS_INITIALIZER_WRAPPERS\`), with the same anchors.
${wrappedDeclarations}

;; HOC-wrapped default exports: \`export default defineEventHandler(async (e) => { ... })\`.
;; The emit phase rewrites @declaration.name to a file-derived name so
;; wrappers like \`defineEventHandler\` / \`React.memo\` do not collapse
;; unrelated modules onto the same symbol name.
((export_statement
  value: (call_expression
    function: (identifier) @hoc
    arguments: (arguments
      [(arrow_function) (function_expression)] @declaration.function)))
  ${DEFAULT_EXPORT_IDENTIFIER_NOT_ANY_OF_PREDICATE})

((export_statement
  value: (call_expression
    function: (member_expression
      property: (property_identifier) @callee)
    arguments: (arguments
      [(arrow_function) (function_expression)] @declaration.function)))
  ${ARRAY_METHOD_NOT_ANY_OF_PREDICATE})

;; Method definitions — regular + private (#field) methods.
;; These match inside both class_declaration and class (class expression)
;; bodies. The @scope.class for class expressions (see (class) above)
;; ensures methods inside class expressions get the correct Class scope parent.
(method_definition
  name: [${methodNamePatterns} (private_property_identifier)] @declaration.name
  type_parameters: (type_parameters)? @declaration.type-parameters
  return_type: (type_annotation (_) @declaration.return-type)?) @declaration.method

;; Abstract method signatures in abstract classes.
(abstract_method_signature
  name: [${methodNamePatterns}] @declaration.name
  type_parameters: (type_parameters)? @declaration.type-parameters
  return_type: (type_annotation (_) @declaration.return-type)?) @declaration.method

;; Interface method signatures.
(method_signature
  name: [${methodNamePatterns}] @declaration.name @declaration.overload-signature
  type_parameters: (type_parameters)? @declaration.type-parameters
  return_type: (type_annotation (_) @declaration.return-type)?) @declaration.method

;; Members of a declared SHAPE — interface bodies and object-type aliases both
;; spell them as property_signature (A4). The sibling method_signature rule
;; above declared interface METHODS, so only properties were missing: a typed
;; receiver resolved to the shape's scope and then found no member there, and
;; the field's consumers were unreachable. TypeScript sets
;; fieldFallbackOnMethodLookup:false, so there is no name-based safety net
;; here — the precise path is the only one, and it needs the declaration.
;; ANCHORED to declared shapes — see the matching rule in TYPESCRIPT_QUERIES
;; for why. Unanchored this matched inline parameter and return types and
;; nested object types, whose members then collided onto the enclosing
;; class/interface/alias.
(interface_body
  (property_signature
    name: (property_identifier) @declaration.name) @declaration.property)

;; Resolve the next member in a chain from the interface field's own type.
(interface_body
  (property_signature
    name: (property_identifier) @type-binding.name
    type: (type_annotation [(type_identifier) (nested_type_identifier)] @type-binding.type)) @type-binding.annotation)

;; Object-literal keys of a NAMED object — the scope-resolution half of the
;; matching rule in TYPESCRIPT_QUERIES. The parse query mints the Property NODE;
;; this mints the DEF a precise read can resolve to.
(variable_declarator
  name: (identifier)
  value: (object
    (pair
      key: (property_identifier) @declaration.name) @declaration.property))

(variable_declarator
  name: (identifier)
  value: (call_expression
    function: (member_expression
      object: (identifier) @_ts.identity.obj
      property: (property_identifier) @_ts.identity.fn)
    arguments: (arguments
      (object
        (pair
          key: (property_identifier) @declaration.name) @declaration.property)))
  (#eq? @_ts.identity.obj "Object")
  (#match? @_ts.identity.fn "^(freeze|seal|preventExtensions)$"))

(type_alias_declaration
  value: (object_type
    (property_signature
      name: (property_identifier) @declaration.name) @declaration.property))

;; Declarations — class fields
(public_field_definition
  name: (property_identifier) @declaration.name) @declaration.property

(public_field_definition
  name: (private_property_identifier) @declaration.name) @declaration.property

${callableFieldQuery('public_field_definition', 'scope')}

;; Enum members: enum Color { Red, Green = 1, Blue }.
;; Bare members (no value): Red, Blue — property_identifier inside enum_body.
;; Members with value: Green = 1 — enum_assignment with name field.
(enum_body
  (property_identifier) @declaration.name @declaration.property)

(enum_body
  (string) @declaration.name @declaration.property @enum.member)

(enum_assignment
  name: (_) @declaration.name) @declaration.property @enum.member

${parameterProperties}

;; Declarations — variables (let / const / var)
(lexical_declaration
  (variable_declarator
    name: (identifier) @declaration.name)) @declaration.variable

(variable_declaration
  (variable_declarator
    name: (identifier) @declaration.name)) @declaration.variable

;; Imports — single anchor per statement; decomposer emits per-specifier markers.
(import_statement) @import.statement


;; Re-exports: \`export { X } from './y'\` / \`export * from './y'\` /
;; \`export * as ns from './y'\` / \`export type { X } from './y'\`.
;; Only re-exports (those with a \`from\` clause) emit @import.statement;
;; local \`export { X }\` (no source) is just visibility metadata, not an
;; import. The decomposer filters by source presence.
(export_statement
  source: (string)) @import.statement

;; Dynamic imports: \`import('./m')\` / \`await import(x)\`. tree-sitter-
;; typescript represents \`import\` as a named leaf node; the call_expression's
;; function field points at it.
(call_expression
  function: (import)) @import.dynamic

;; Use the type's own span. The parameter or variable can contain another
;; object in its initializer, which must not supply the declared field.
${['required_parameter', 'optional_parameter']
  .map(
    (kind) => `(${kind}
  pattern: (identifier) @type-binding.name
  type: (type_annotation
    ${inlineParameterType}))`,
  )
  .join('\n')}
(variable_declarator
  name: (identifier) @type-binding.name
  type: (type_annotation
    ${inlineObjectType(`${inlineObject} @type.projection @type-binding.type @type-binding.annotation`)}))

;; Type bindings — parameter annotations: \`function f(u: User)\`
;; Rest parameters keep their written sequence type until an element is
;; selected. A call on the array cannot dispatch to an element method.
(formal_parameters
  (required_parameter
    pattern: (rest_pattern (identifier) @type-binding.name)
    type: (type_annotation
      [(array_type) (tuple_type) (readonly_type) (type_identifier) (nested_type_identifier) (generic_type)]
      @type-binding.type @type.projection))
    @type-binding.parameter)

(required_parameter
  pattern: (identifier) @type-binding.name
  type: (type_annotation
    [(type_identifier) (nested_type_identifier)] @type-binding.type)) @type-binding.parameter

;; typeof a class names its constructor value. Keep the query intact until
;; the provider can verify the declaration in the value namespace.
(required_parameter
  pattern: (identifier) @type-binding.name
  type: (type_annotation
    (type_query [(identifier) (member_expression) @type.projection] @type.constructor-value) @type-binding.type)) @type-binding.parameter

[(required_parameter
   pattern: (identifier) @type-binding.name
   type: (type_annotation ${inlineIterableMember}))
 (variable_declarator
   name: (identifier) @type-binding.name
   type: (type_annotation ${inlineIterableMember}))] @type-binding.inline-iterable

(required_parameter
  pattern: (identifier) @type-binding.name
  type: (type_annotation ${projectedAnnotation})) @type-binding.parameter

;; In a parameter binding the TypeScript grammar names the legal spelling undefined separately.
(required_parameter
  pattern: [(identifier) (undefined)] @type-binding.name
  type: (type_annotation
    (predefined_type) @type-binding.type)) @type-binding.parameter

;; Parameter with union / array / readonly wrappers: \`users: readonly User[]\`,
;; \`x: User | null\`, \`xs: User[]\`. interpret strips wrappers to the
;; discriminating type.
(required_parameter
  pattern: (identifier) @type-binding.name
  type: (type_annotation
    [(union_type) (conditional_type)] @type-binding.type)) @type-binding.parameter

(required_parameter
  pattern: (identifier) @type-binding.name
  type: (type_annotation
    [(array_type) (tuple_type)] @type-binding.type)) @type-binding.parameter

(required_parameter
  pattern: (identifier) @type-binding.name
  type: (type_annotation
    (readonly_type) @type-binding.type)) @type-binding.parameter

(optional_parameter
  pattern: (identifier) @type-binding.name
  type: (type_annotation
    [(type_identifier) (nested_type_identifier)] @type-binding.type)) @type-binding.parameter

(optional_parameter
  pattern: (identifier) @type-binding.name
  type: (type_annotation ${projectedAnnotation})) @type-binding.parameter

;; A parameter named undefined can itself be omitted. Its bare annotation does
;; not establish the type at a use of that identifier.
(optional_parameter
  pattern: (identifier) @type-binding.name
  type: (type_annotation
    (predefined_type) @type-binding.type)) @type-binding.parameter

(optional_parameter
  pattern: (identifier) @type-binding.name
  type: (type_annotation
    [(union_type) (conditional_type)] @type-binding.type)) @type-binding.parameter

(optional_parameter
  pattern: (identifier) @type-binding.name
  type: (type_annotation
    (array_type) @type-binding.type)) @type-binding.parameter

(optional_parameter
  pattern: (identifier) @type-binding.name
  type: (type_annotation
    (readonly_type) @type-binding.type)) @type-binding.parameter

;; Type bindings — variable annotations: \`let u: User = ...\` / \`const u: User\`.
(variable_declarator
  name: (identifier) @type-binding.name
  type: (type_annotation
    [(type_identifier) (nested_type_identifier)] @type-binding.type)) @type-binding.annotation

(variable_declarator
  name: (identifier) @type-binding.name
  type: (type_annotation ${projectedAnnotation})) @type-binding.annotation

;; Keep constructor aliases on the value path. For ambient declarations and
;; object initializers, a written query names the same type as a literal key.
${['!value', 'value: (object)']
  .map(
    (value) => `((variable_declarator
  name: (identifier) @type-binding.name
  type: (type_annotation
    (type_query "typeof" @_value.marker
      (member_expression object: (call_expression function: (import))
        property: (property_identifier) @type-binding.type) @type.projection))
  ${value}) @type-binding.annotation
  (#eq? @_value.marker "typeof"))`,
  )
  .join('\n')}

(variable_declarator
  name: (identifier) @type-binding.name
  type: (type_annotation
    (predefined_type) @type-binding.type)) @type-binding.annotation

;; Union types like \`User | null\` / \`User | undefined\` — interpret's
;; stripNullableUnion collapses to the discriminating arm.
(variable_declarator
  name: (identifier) @type-binding.name
  type: (type_annotation
    [(union_type) (conditional_type)] @type-binding.type)) @type-binding.annotation

;; Array types: \`User[]\` / \`readonly User[]\` — stripArraySuffix unwraps.
(variable_declarator
  name: (identifier) @type-binding.name
  type: (type_annotation
    [(array_type) (tuple_type)] @type-binding.type)) @type-binding.annotation

(variable_declarator
  name: (identifier) @type-binding.name
  type: (type_annotation
    (readonly_type) @type-binding.type)) @type-binding.annotation

;; The assigned variable keeps the structural method declared by its
;; object initializer, even after a compatible class instance is assigned.
(lexical_declaration
  kind: "let"
  (variable_declarator
    name: (identifier) @type-binding.name @type-binding.type
    !type
    value: [${inlineObjectBinding} (parenthesized_expression ${inlineObjectBinding})]))

;; Type bindings — constructor-inferred: \`const u = new User()\`.
;; The variable_declarator's \`value\` field carries the new_expression; its
;; \`constructor\` field is the type identifier. Covers both typed (\`:User = \`)
;; and untyped declarations — the annotation pattern above wins if both
;; fire, via the scope-extractor's source-strength tie-break in
;; pass4CollectTypeBindings.
(variable_declarator
  name: (identifier) @type-binding.name
  value: (new_expression
    constructor: [(identifier) (undefined)] @type-binding.type)) @type-binding.constructor

;; The returned type belongs to the selected overload. A constant cannot be
;; reassigned between the initializer and its use as an argument. Anchor
;; at the binding name because the call can start in a synthetic guard scope.
(lexical_declaration
  kind: "const"
  (variable_declarator
    name: (identifier) @call-result-assignment.lhs @call-result-assignment.scope
    !type
    value: (call_expression) @call-result-assignment.call))

;; The same for a call arm beside a null arm: \`const u = c ? parse(1) : null\`.
(lexical_declaration
  kind: "const"
  (variable_declarator
    name: (identifier) @call-result-assignment.lhs @call-result-assignment.scope
    !type
    value: (ternary_expression
      consequence: (call_expression) @call-result-assignment.call
      alternative: (null))))

(lexical_declaration
  kind: "const"
  (variable_declarator
    name: (identifier) @call-result-assignment.lhs @call-result-assignment.scope
    !type
    value: (ternary_expression
      consequence: (null)
      alternative: (call_expression) @call-result-assignment.call)))

;; Qualified constructor: \`const u = new models.User()\`. Captures the
;; member_expression's text as the type — resolver's QualifiedNameIndex
;; handles the dotted lookup.
(variable_declarator
  name: (identifier) @type-binding.name
  value: (new_expression
    constructor: [(member_expression) (parenthesized_expression) (subscript_expression)] @type-binding.type)) @type-binding.constructor

;; Cast-wrapped constructor: \`const u = new User() as any\` /
;; \`const u = new User()!\`. The \`as T\` pattern also captures T itself
;; via the assertion clause above, but T is usually a non-discriminating
;; type (\`any\`, \`unknown\`) in these idioms; interpretTsTypeBinding
;; drops those so the constructor-inferred binding survives.
(variable_declarator
  name: (identifier) @type-binding.name
  value: (as_expression
    (new_expression
      constructor: (identifier) @type-binding.type))) @type-binding.constructor

(variable_declarator
  name: (identifier) @type-binding.name
  value: (non_null_expression
    (new_expression
      constructor: (identifier) @type-binding.type))) @type-binding.constructor

;; Other wrapper stacks around \`new\` — \`(new User())\`, \`((new User()))\`,
;; \`new User() satisfies Shape\`, \`(new User() satisfies Shape)\` — are peeled
;; in captures.ts (synthesizeWrappedConstructorBindings): a query pattern
;; can only match a fixed nesting depth.

;; Double-cast: \`const u = new User() as unknown as any\` — as_expression
;; nested inside as_expression, with new_expression at the core.
(variable_declarator
  name: (identifier) @type-binding.name
  value: (as_expression
    (as_expression
      (new_expression
        constructor: (identifier) @type-binding.type)))) @type-binding.constructor

;; Type bindings — call-result alias: \`const u = find()\`. Chain-follow
;; walks \`find\`'s return type via propagateImportedReturnTypes for cross-
;; file; same-file covered by explicit return annotations.
(variable_declarator
  name: (identifier) @type-binding.name
  value: (call_expression
    function: (identifier) @type-binding.type)) @type-binding.alias

;; Type bindings — member-call alias: \`const u = svc.getUser()\`. The
;; callee is captured as a full \`member_expression\` text (\`svc.getUser\`)
;; so compound-receiver can resolve the receiver object before looking up
;; the method's hoisted return-type binding.
(variable_declarator
  name: (identifier) @type-binding.name
  value: (call_expression
    function: (member_expression) @type-binding.type)) @type-binding.alias

;; Type bindings — await chain: \`const u = await find()\` / \`await svc.m()\`.
${awaitAliasQuery}

;; Recovered calls can be grouped under await. Keep the written type arguments
;; on the exact call and the result on the unannotated constant.
(lexical_declaration
  kind: "const"
  (variable_declarator
    name: (identifier) @call-result-assignment.lhs @call-result-assignment.scope
    !type
    value: (await_expression
      "await" @call-result-assignment.element
      [
        (call_expression
          function: (identifier)
          type_arguments: (type_arguments)) @call-result-assignment.call
        (parenthesized_expression
          (call_expression
            function: [(identifier) (member_expression)]
            type_arguments: (type_arguments)) @call-result-assignment.call)
      ])))

;; Awaited generic calls re-associate: \`await fn<T>(...)\` parses as
;; \`call_expression(function: await_expression(identifier), type_arguments, arguments)\`
;; — NOT as an await_expression wrapping a call_expression. Handle both
;; free and member forms so the chain-follow picks up the inner callee.
(variable_declarator
  name: (identifier) @type-binding.name
  value: (call_expression
    function: (await_expression
      [(identifier) (member_expression)] @type-binding.type) @type-binding.awaited)) @type-binding.alias

;; Type bindings — null ternary: \`const u = id ? new User() : null\` /
;; \`const u = id ? findUser(id) : null\` / \`const u = c ? user : null\`.
;; A null arm adds no receiver type, so the other arm's binding holds. Limited
;; to a literal null arm (same rule as Python's \`x if c else None\`); see
;; null-ternary-query.ts for why \`undefined\` is excluded.
${nullTernaryQuery('typescript')}
;; Type bindings — member-access alias: \`const addr = user.address\`.
;; Full \`member_expression\` text feeds compound-receiver Case 3b.
(variable_declarator
  name: (identifier) @type-binding.name
  value: (member_expression) @type-binding.type) @type-binding.member-alias

;; Type bindings — identifier alias: \`const alias = user\`. Chain-follow
;; resolves alias via user's binding.
(variable_declarator
  name: (identifier) @type-binding.name
  value: (identifier) @type-binding.type) @type-binding.alias

;; Specializing a generic value does not change the declaration it names.
(variable_declarator
  name: (identifier) @type-binding.name
  value: (instantiation_expression
    (identifier) @type-binding.type)) @type-binding.alias

(variable_declarator
  name: (identifier) @type-binding.name
  value: (instantiation_expression
    (member_expression) @type-binding.type)) @type-binding.member-alias

;; Type bindings — \`as\` assertion: \`const u = x as User\`. Prefer
;; the assertion's target type over RHS inference. as_expression's right
;; child is the target type (positional; no field name).
(variable_declarator
  name: (identifier) @type-binding.name
  value: (as_expression
    (_)
    [(type_identifier) (nested_type_identifier)] @type-binding.type)) @type-binding.assertion

(variable_declarator
  name: (identifier) @type-binding.name
  value: (as_expression
    (_)
    (generic_type) @type-binding.type)) @type-binding.assertion

;; Type bindings — non-null assertion: \`const u = find()!\`. Unwrap to the
;; underlying call's function identifier (matches the call-alias pattern).
(variable_declarator
  name: (identifier) @type-binding.name
  value: (non_null_expression
    (call_expression
      function: (identifier) @type-binding.type))) @type-binding.alias

${forOfQuery}

;; Type bindings — class field annotation: \`private city: City\`.
(public_field_definition
  name: (property_identifier) @type-binding.name
  type: (type_annotation
    [(type_identifier) (nested_type_identifier)] @type-binding.type)) @type-binding.annotation

(public_field_definition
  name: (property_identifier) @type-binding.name
  type: (type_annotation
    (generic_type) @type-binding.type)) @type-binding.annotation

(public_field_definition
  name: (property_identifier) @type-binding.name
  type: (type_annotation
    (predefined_type) @type-binding.type)) @type-binding.annotation

;; Class field with union / array / readonly wrappers:
;; \`private users: User[]\`, \`private repos: readonly Repo[]\`,
;; \`private x: City | null\`. interpret strips wrappers to the
;; discriminating type so chain-follow unwraps to the element.
(public_field_definition
  name: (property_identifier) @type-binding.name
  type: (type_annotation
    [(union_type) (conditional_type)] @type-binding.type)) @type-binding.annotation

(public_field_definition
  name: (property_identifier) @type-binding.name
  type: (type_annotation
    (array_type) @type-binding.type)) @type-binding.annotation

(public_field_definition
  name: (property_identifier) @type-binding.name
  type: (type_annotation
    (readonly_type) @type-binding.type)) @type-binding.annotation

;; Private class field annotation: \`#city: City\`.
(public_field_definition
  name: (private_property_identifier) @type-binding.name
  type: (type_annotation
    [(type_identifier) (nested_type_identifier)] @type-binding.type)) @type-binding.annotation

;; Type bindings — class field constructor-inferred: \`private p = new Outer()\`.
;; The annotation patterns above cover a field that DECLARES its type; a field
;; whose type must be inferred from its initializer matched nothing, so it had
;; no typeBinding, so \`this.p\` could not be typed and the receiver fold declined
;; the whole chain — losing even the first, ordinary named link (#2807).
;;
;; Anchored on \`public_field_definition\` exactly like the annotation patterns,
;; so the binding lands in the same (class body) scope with no bindingScopeFor
;; override. \`annotation\` outranks \`constructor-inferred\` in
;; typeBindingStrength, so \`private p: Outer = new Outer()\` still resolves
;; through its annotation regardless of which pattern matches first.
;;
;; Kotlin and Swift express both a local and a stored property with ONE grammar
;; node (property_declaration) and so needed no separate field pattern; the
;; TypeScript grammar splits them (variable_declarator vs
;; public_field_definition), which is why only the local form was ever covered.
(public_field_definition
  name: (property_identifier) @type-binding.name
  value: (new_expression
    constructor: [(identifier) (undefined)] @type-binding.type)) @type-binding.constructor

;; Qualified: \`private p = new models.Outer()\` — mirrors the local form above;
;; the member_expression's text is resolved via QualifiedNameIndex.
(public_field_definition
  name: (property_identifier) @type-binding.name
  value: (new_expression
    constructor: (member_expression) @type-binding.type)) @type-binding.constructor

;; Private-name field: \`#p = new Outer()\`.
(public_field_definition
  name: (private_property_identifier) @type-binding.name
  value: (new_expression
    constructor: [(identifier) (undefined)] @type-binding.type)) @type-binding.constructor

;; Type bindings — method return type: \`save(): User { … }\` / \`function f(): User { … }\`.
;; Function/method return-type is the type_annotation that is a direct
;; child of the function node (not the parameter's annotation). Anchor on
;; the function node so bindingScopeFor can hoist if the language requests
;; (TS keeps it on the method scope; we emit here and let the resolver
;; decide via hoistTypeBindingsToModule).
;;
;; Wrapper forms covered: plain \`User\`, generic \`Promise<User>\`,
;; array \`User[]\`, readonly \`readonly User[]\`, union \`User | null\`.
;; \`stripArraySuffix\` / \`stripReadonly\` / \`stripNullableUnion\` in
;; interpret reduce these to the discriminating element so chain-follow
;; can unwrap iterators returned from \`getUsers(): User[]\`.
(function_declaration
  name: (identifier) @type-binding.name
  return_type: (type_annotation
    [(type_identifier) (nested_type_identifier)] @type-binding.type)) @type-binding.return

(function_declaration
  name: (identifier) @type-binding.name
  return_type: (type_annotation
    (generic_type) @type-binding.type)) @type-binding.return

(function_declaration
  name: (identifier) @type-binding.name
  return_type: (type_annotation
    (array_type) @type-binding.type)) @type-binding.return

(function_declaration
  name: (identifier) @type-binding.name
  return_type: (type_annotation
    (readonly_type) @type-binding.type)) @type-binding.return

(function_declaration
  name: (identifier) @type-binding.name
  return_type: (type_annotation
    [(union_type) (conditional_type)] @type-binding.type)) @type-binding.return

(function_signature
  name: (identifier) @type-binding.name
  return_type: (type_annotation
    [(type_identifier) (nested_type_identifier)] @type-binding.type)) @type-binding.return

(function_signature
  name: (identifier) @type-binding.name
  return_type: (type_annotation
    (generic_type) @type-binding.type)) @type-binding.return

(function_signature
  name: (identifier) @type-binding.name
  return_type: (type_annotation
    (array_type) @type-binding.type)) @type-binding.return

(function_signature
  name: (identifier) @type-binding.name
  return_type: (type_annotation
    (readonly_type) @type-binding.type)) @type-binding.return

(function_signature
  name: (identifier) @type-binding.name
  return_type: (type_annotation
    [(union_type) (conditional_type)] @type-binding.type)) @type-binding.return

(method_definition
  name: [${methodNamePatterns} (private_property_identifier)] @type-binding.name
  return_type: (type_annotation [${returnTypePatterns}] @type-binding.type)) @type-binding.return

(method_signature
  name: [${methodNamePatterns}] @type-binding.name
  return_type: (type_annotation [${returnTypePatterns}] @type-binding.type)) @type-binding.return

(abstract_method_signature
  name: [${methodNamePatterns}] @type-binding.name
  return_type: (type_annotation
    [(type_identifier) (nested_type_identifier) (generic_type)] @type-binding.type)) @type-binding.return

;; Type bindings — assignment rebind: \`u = new User()\` (no \`const\`).
(assignment_expression
  left: (identifier) @type-binding.name
  right: (new_expression
    constructor: [(identifier) (undefined)] @type-binding.type)) @type-binding.constructor

;; Type bindings — field assigned through \`this\`: \`this.p = new Outer()\` on a
;; field that declares no type (#2807). The rebind pattern above only matches a
;; bare identifier LHS, so an unannotated field assigned in the constructor had
;; no typeBinding at all. (An ANNOTATED field does not need this — its
;; annotation already types it, which is why \`private p: Outer;\` + the same
;; assignment always resolved.)
;;
;; The nesting is the whole safety property. \`this.x = new Y()\` is a legal
;; statement ANYWHERE, and the binding it produces is hoisted onto the nearest
;; enclosing Class — so a context-free version of this pattern typed a class's
;; field from an assignment whose \`this\` was some OTHER object, overwriting the
;; field's real type (pass4CollectTypeBindings resolves a same-source tie in
;; favour of the LATER match). Requiring the chain
;; \`class_body → method_definition → statement_block → expression_statement\`
;; makes the marker fire only where \`this\` provably IS an instance of the class
;; the binding lands on. It rejects, in order of how easily each was hit:
;; a non-arrow callback inside a method (\`function () { this.x = new Y(); }\` —
;; \`this\` is the call's receiver), an object-literal method (also a
;; \`method_definition\`, but under \`object\`, not \`class_body\`), and module top
;; level (no enclosing Class at all, where the hoist used to fall back to the
;; innermost scope and could overwrite a module local of the same name).
;;
;; This mirrors \`synthesizeConstructorFieldBindings\` in
;; \`languages/javascript/captures.ts\`, which walks only \`method_definition\`
;; bodies and only their DIRECT \`expression_statement\` children — the two
;; languages must not read the same source differently. TypeScript accepts any
;; method rather than only \`constructor\` (a later \`setUp()\` assignment types
;; the field just as well), which is the one intended divergence.
;;
;; Two shapes are deliberately NOT matched, both erring toward no binding:
;; an assignment nested in a block (\`if (…) { this.p = new Outer(); }\`) and one
;; inside an arrow (\`() => { this.p = new Outer(); }\`, where \`this\` IS the
;; instance). Both are only ever a MISSING binding, never a wrong one, and JS
;; declines them too.
;;
;; \`@type-binding.this-field\` is a MARKER, not the anchor: it sits on the narrow
;; \`(this)\` node, so anchorCaptureFor's broadest-range rule keeps the whole
;; assignment_expression (@type-binding.constructor) as the anchor and the
;; source stays \`constructor-inferred\`. tsBindingScopeFor reads the marker to
;; hoist the binding onto the enclosing Class scope — without that hoist the
;; binding would land on the method's own Function scope, where
;; typeOfMemberOnClass never looks. The marker must stay specific to THIS
;; pattern: hoisting every constructor-inferred binding would move method-local
;; \`const o = new Outer()\` out of its own scope.
;;
;; One constraint the grammar cannot carry: \`static\` is an ANONYMOUS token on
;; \`method_definition\` with no field name, and tree-sitter patterns cannot
;; negate one. \`this\` in a static method is the class object, so that last
;; wrong receiver is dropped by \`emitTsScopeCaptures\` instead.
(class_body
  (method_definition
    body: (statement_block
      (expression_statement
        (assignment_expression
          left: (member_expression
            object: (this) @type-binding.this-field
            property: (property_identifier) @type-binding.name)
          right: (new_expression
            constructor: [(identifier) (undefined) (member_expression)] @type-binding.type)) @type-binding.constructor))))

(assignment_expression
  left: (identifier) @type-binding.name
  right: (call_expression
    function: (identifier) @type-binding.type)) @type-binding.alias

(assignment_expression
  left: (identifier) @type-binding.name
  right: (identifier) @type-binding.type) @type-binding.alias

;; References — free calls: \`fn(args)\`. Exclude the dynamic-import form,
;; which would otherwise double-classify as a call to a built-in \`import\`.
;; tree-sitter can't negate (import) with #not-eq?; the captures.ts layer
;; filters dynamic-imports BEFORE the free-call is consumed.
(call_expression
  function: [(identifier) (parenthesized_expression)] @reference.name) @reference.call.free

;; Non-null asserted free call: \`fn!(args)\`, for an optional callback.
(call_expression
  function: (non_null_expression
    (identifier) @reference.name)) @reference.call.free

;; Awaited free call with generics: \`await fn<T>(...)\` — re-associated
;; by tree-sitter as \`call_expression(function: await_expression(identifier))\`.
(call_expression
  function: (await_expression
    (identifier) @reference.name)) @reference.call.free

;; NOTE: Curried applications f(x)(y) are deliberately NOT anchored here. The
;; inner f(x) call is captured by the plain free-call pattern above; anchoring
;; the outer application would record f as called with (y) — wrong arity and
;; argument types for overload resolution (see free-call-fallback's
;; site.arity / site.argumentTypes filtering).

;; References — constructor calls: \`new User()\` / \`new ns.User()\`.
(call_expression
  function: (super) @reference.receiver) @reference.call.member

(new_expression
  constructor: [(identifier) (undefined) (parenthesized_expression) (subscript_expression)] @reference.name) @reference.call.constructor

(new_expression
  constructor: (member_expression
    property: (property_identifier) @reference.name) @reference.call.constructor.qualified @reference.qualified-name) @reference.call.constructor

;; A dot access or constant subscript supplies the receiver and name for a member
;; reference. The emitter uses the enclosing operation, across grouping parentheses,
;; to distinguish reads, method calls and writes. Constructors and JSX have their own rules.
(member_expression
  object: (_) @reference.receiver
  property: (property_identifier) @reference.name) @reference.read.member

(member_expression
  object: (_) @reference.receiver
  property: (private_property_identifier) @reference.name) @reference.read.member

;; A literal subscript names the same property as its declaration.
(subscript_expression
  object: (_) @reference.receiver
  index: ${methodPropertyKeyQuery} @reference.name @reference.literal-key) @reference.read.member

${computedMethodKeyQuery}

;; References — value position (#2437): a function identifier assigned as an
;; object-literal property value (\`{ emitScopeCaptures: emitCppScopeCaptures }\`)
;; or shorthand (\`{ emitHook }\`). Resolution keeps only callable targets
;; (MethodRegistry), so plain-value pairs (\`{ port: DEFAULT_PORT }\`) emit
;; nothing; the emitted edge is a reference-class USES (registration ≠
;; invocation). \`@reference.property-key\` records the key so the
;; property-dispatch pass can synthesize CALLS at \`x.<key>()\` sites; for
;; shorthand the key IS the name (both tags on one node). Two separate
;; patterns — never combined in \`[...]\` (tree-sitter 0.21 drops alternation
;; siblings around predicates). Destructuring shorthand is a different node
;; (\`shorthand_property_identifier_pattern\`), so \`const { a } = o\` cannot
;; match; string/computed keys carry no \`property_identifier\` and register
;; without a dispatch key.
(pair
  key: (property_identifier) @reference.property-key
  value: (identifier) @reference.name @reference.value-ref)

;; The provider unwraps a grouped identifier before checking ownership,
;; just as for a bare identifier. Other expressions are not registrations.
(pair
  key: (property_identifier) @reference.property-key
  value: (parenthesized_expression) @reference.value-ref)

(object
  (shorthand_property_identifier) @reference.name @reference.property-key @reference.value-ref)

;; Same registration through property assignment (#70): \`api.getUser = getUser\`.
;; The write.member rule still records the write; this adds the key so
;; \`api.getUser()\` in another file dispatches to \`getUser\`. The owner is
;; captured so dispatch reaches only calls whose receiver binds that object.
${propertyAssignmentQuery}

${bareIdentifierReadQuery}

;; References — TYPE POSITION (R2-2). An annotation naming a declared type is
;; the only thing that makes that type's declaration reachable from the code
;; that depends on it, and TypeScript captured none: only cpp and csharp emitted
;; type references at all. So an exported API-contract type owned its members
;; (round 1) but had \`incoming: {}\`, and "what breaks if I remove this field?"
;; — the question a contract type exists to answer — had no edge to walk.
;;
;; The resolution path was already complete on the other side:
;; \`type-reference\` routes to the ClassRegistry, whose CLASS_KINDS already
;; lists TypeAlias, Interface and Enum, and \`edges.ts\` already maps the kind to
;; USES. Only the capture was missing.
;;
;; Anchored to the CONTEXTS a type is used in — annotations, type arguments,
;; and heritage \`implements\` — never a bare \`(type_identifier)\`. A blanket rule
;; would also match the identifier in \`type X = …\` and \`interface X\`, making
;; every declaration a consumer of itself.
${typeReferencePatterns}
(function_type return_type: ${namedTypeReference})
(constructor_type type: ${namedTypeReference})
(function_type return_type: (generic_type name: ${namedTypeReference}))
(constructor_type type: (generic_type name: ${namedTypeReference}))
(type_alias_declaration value: ${namedTypeReference})
(type_alias_declaration value: (generic_type name: ${namedTypeReference}))
`;

// Include JSX patterns in the value-reference dispatchability contract.
export { TSX_JSX_QUERY_SUFFIX };

let _tsParser: Parser | null = null;
let _tsxParser: Parser | null = null;
let _tsQuery: Parser.Query | null = null;
let _tsxQuery: Parser.Query | null = null;
let compactTsQuery: Parser.Query | null = null;
let compactTsxQuery: Parser.Query | null = null;
const compactScopeQuery = TYPESCRIPT_SCOPE_QUERY.replace(wrappedDeclarations, '');
const outerWrappers = [...new Set(TS_INITIALIZER_WRAPPERS.map(([outer]) => outer))];
const callableExpressions = ['arrow_function', 'function_expression', 'generator_function'];
const compactByRoot = new WeakMap<Parser.SyntaxNode, boolean>();

/**
 * Every omitted pattern needs a wrapped declarator value containing a callable.
 * Leave the exact chain, HOC arguments and exclusions to the full native query.
 * Definition and scope extraction normally share the same parsed root.
 */
export function canSkipWrappedCallables(root: Parser.SyntaxNode): boolean {
  if (root.type !== 'program' || root.hasError !== false || root.hasChanges) return false;
  const cached = compactByRoot.get(root);
  if (cached !== undefined) return cached;
  // Visit wrappers in source order. A negative search covers every nested
  // initializer in that value, including declarations inside object methods.
  let scannedUntil = 0;
  const canSkip = !root.descendantsOfType(outerWrappers).some((value) => {
    if (value.startIndex < scannedUntil || value.parent?.type !== 'variable_declarator')
      return false;
    scannedUntil = value.endIndex;
    return value.descendantsOfType(callableExpressions).length > 0;
  });
  compactByRoot.set(root, canSkip);
  return canSkip;
}

/**
 * Return the right tree-sitter parser for `filePath` (or the TS parser
 * when no path is given — the legacy callsite shape).
 */
export function getTsParser(filePath?: string): Parser {
  if (filePath !== undefined && isTsxFile(filePath)) {
    if (_tsxParser === null) {
      _tsxParser = new Parser();
      _tsxParser.setLanguage(TSX_GRAMMAR);
    }
    return _tsxParser;
  }
  if (_tsParser === null) {
    _tsParser = new Parser();
    _tsParser.setLanguage(TS_GRAMMAR);
  }
  return _tsParser;
}

/**
 * Return the right tree-sitter Query (compiled against the same grammar
 * as the parser). A Query bound to the `typescript` grammar can NOT be
 * executed against a Tree produced by the `tsx` grammar — tree-sitter
 * matches by node-type id, and the two grammars have separate id
 * spaces.
 *
 * The TSX query is compiled with the JSX-as-call patterns appended.
 * Those patterns reference `jsx_self_closing_element` /
 * `jsx_opening_element` which exist only in the TSX grammar — embedding
 * them in the plain TS query would throw `Query.InvalidNodeType` at
 * compile time (and even if it didn't, the patterns would never fire on
 * `.ts` source).
 */
export function getTsScopeQuery(filePath?: string): Parser.Query {
  if (filePath !== undefined && isTsxFile(filePath)) {
    if (_tsxQuery === null) {
      _tsxQuery = new Parser.Query(TSX_GRAMMAR, TYPESCRIPT_SCOPE_QUERY + TSX_JSX_QUERY_SUFFIX);
    }
    return _tsxQuery;
  }
  if (_tsQuery === null) {
    _tsQuery = new Parser.Query(TS_GRAMMAR, TYPESCRIPT_SCOPE_QUERY);
  }
  return _tsQuery;
}

/** Once the full query exists for this grammar, no more tree scans are needed. */
export function getTsScopeQueryForTree(filePath: string, root: Parser.SyntaxNode): Parser.Query {
  const tsx = isTsxFile(filePath);
  const full = tsx ? _tsxQuery : _tsQuery;
  if (full) return full;
  if (!canSkipWrappedCallables(root)) return getTsScopeQuery(filePath);
  if (tsx) {
    compactTsxQuery ??= new Parser.Query(TSX_GRAMMAR, compactScopeQuery + TSX_JSX_QUERY_SUFFIX);
    return compactTsxQuery;
  }
  compactTsQuery ??= new Parser.Query(TS_GRAMMAR, compactScopeQuery);
  return compactTsQuery;
}

/**
 * Validate that a cached `Tree` was produced by the grammar matching
 * `filePath` (TSX vs TypeScript). Native tree-sitter exposes `language`;
 * other Tree implementations expose `getLanguage()`. The .d.ts is
 * incomplete, so we reach via a cast. Identity
 * comparison against `TSX_GRAMMAR` / `TS_GRAMMAR` is exact: the same
 * module instance produces both. If neither grammar accessor is available for
 * any reason, return true to keep behavior backwards-compatible (the
 * original code never validated grammar at all).
 */
export function tsCachedTreeMatchesGrammar(tree: unknown, filePath: string): boolean {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const lang = (tree as any)?.getLanguage?.() ?? (tree as any)?.language;
  if (lang === undefined || lang === null) return true;
  return isTsxFile(filePath) ? lang === TSX_GRAMMAR : lang === TS_GRAMMAR;
}
