/**
 * Tree-sitter query for R scope captures (RFC #909 Ring 3).
 *
 * R has no dedicated class syntax — R6 classes are `R6Class(...)` calls, S4/R5
 * classes are `setClass(...)`/`setRefClass(...)` calls — so this query mirrors
 * the shapes the legacy `R_QUERIES` (`tree-sitter-queries.ts`) already proved
 * queryable for structural extraction (the heritage shapes below have no
 * counterpart there), renamed onto the scope-resolution capture vocabulary
 * (`@scope.*`, `@declaration.*`, `@reference.*`, `@import.*`,
 * `@type-binding.*`).
 *
 * R specifics encoded here:
 *
 *   - Every `binary_operator` pattern is an assignment (`operator: ["<-" "<<-" "="]`, see
 *     `assignment.ts`) except one: the infix call `a %op% b` (`operator: "special"`), which
 *     only mints a call site and declares nothing. The grammar uses one node for every infix
 *     operator, so without the constraint `x + R6Class(...)` or `x == function() 1` would
 *     declare something.
 *
 *   - A Class scope spans the ENTIRE `R6Class(...)`/`setClass(...)` call
 *     (the whole `binary_operator` for the `name <- R6Class(...)` shape),
 *     not just `public = list(...)` — the `inherit=`/`contains=` argument
 *     must fall inside the scope's range so the `@reference.inherits` sites
 *     resolve against the deriving class's own scope.
 *
 *   - `@declaration.function`/`@declaration.class` anchor on the WHOLE
 *     `name <- <rhs>` assignment (matching the legacy `@definition.*`
 *     anchors exactly), so `resolveDefGraphId`'s position-based (Function)
 *     and qualifiedName-keyed (Class) reconciliation lands on the SAME
 *     graph node the legacy extractor already created.
 *
 *   - `@declaration.method` anchors on the `name = function(...)` ARGUMENT
 *     inside `public =`/`private =`/`active =`/`methods = list(...)`, or inside the second
 *     unnamed argument of `R6Class("X", list(...))` (the positional `public`).
 *
 *   - A def is owned by the innermost scope whose range EQUALS its anchor
 *     range (`scope-extractor.ts` Pass 2), and `resolveCallerGraphId` walks
 *     from a call site up to the first scope that owns a callable def. The
 *     blanket `(function_definition) @scope.function` is strictly narrower
 *     than the assignment/argument anchors, so on its own it never owns a
 *     def: every named function/method would be owned by the module or
 *     Class scope and every call in the file would be credited to the
 *     FIRST callable in it. So each named-callable anchor also gets a
 *     `@scope.function` on the SAME node, placed directly beside its
 *     `@declaration.*` pattern below (the two must stay in lockstep — a
 *     declaration anchor without a matching scope silently reverts that
 *     shape to first-callable attribution). The def's own binding still
 *     hoists to the PARENT scope (anchor range == scope range), so name
 *     lookup is unchanged. The blanket rule is kept: it still covers
 *     anonymous functions (`lapply(x, function(z) ...)`), which own nothing.
 *     Calls in a Class body outside any method (an R6 field default, a
 *     `setClass(validity = function...)` body) are credited to the Class.
 *
 *   - No `@declaration.qualified_name` is emitted for `@declaration.class`
 *     — R's legacy extractor has no `classExtractor`, so a Class node's
 *     `qualifiedName` today is the bare class-name text. Omitting the
 *     capture lets `buildDefFromDeclarationMatch` default `qualifiedName`
 *     to the bare name, matching the legacy node so `resolveDefGraphId`'s
 *     name-keyed fallback finds it.
 *
 *   - S4/setGeneric/setMethod declarations are deliberately NOT captured
 *     here — they are already produced by the legacy extractor via
 *     R_QUERIES, independent of scope-resolution, and none of the target
 *     scenarios needs a NEW declaration for them. Their inner
 *     `function_definition` bodies still get a `@scope.function` from the
 *     blanket rule below (an unnamed scope, harmless).
 *
 *   - `library()`/`require()` are wildcard imports (`@import.wildcard`) —
 *     the named local package's exported names become visible (every
 *     top-level name when it has no NAMESPACE file; see
 *     `rScopeResolver.expandsWildcardTo`, which filters by NAMESPACE).
 *     `source()` is a side-effect import (`@import.side-effect`) — it
 *     establishes a file dependency but binds no name; cross-file free
 *     calls into a `source()`d file resolve via `allowGlobalFreeCallFallback`
 *     instead (`rScopeResolver`).
 *
 *   - `obj$method()` (the `extract_operator`, R's `$`) is a member call with
 *     an explicit receiver — the same shape as Ruby's `obj.method`.
 *     `Type$new(...)` is R6's constructor spelling: captured separately as
 *     `@type-binding.constructor` so `x <- Type$new(...)` types `x`.
 *
 *   - `a$b$m()` and `Cls$new()$m()` (the receiver is itself an `extract_operator` or a `call`)
 *     are chained member calls. R never types through a chain (R6 fields and results carry no
 *     declared type), so `emitRScopeCaptures` mints `@reference.receiver-chain` with the shared
 *     codec's `truncated` marker: the shared fold refuses it and the call ends as an unresolved
 *     receiver (an outcome, no edge) instead of reaching a same-named free function. A chain
 *     with no variable base mints nothing at all (an invisible gap, see `rReceiverChain`).
 *
 * Exposes lazy `Parser` and `Query` singletons so callers don't pay
 * tree-sitter init cost per file.
 */

import Parser from 'tree-sitter';
import { SupportedLanguages } from 'gitnexus-shared';
import { getLanguageGrammar } from '../../../tree-sitter/parser-loader.js';
import { rCalleePattern } from './naming-argument.js';

/**
 * Exported for `value-ref-dispatchability.test.ts`-style whole-query readers.
 * Not part of the provider surface — nothing else should import it.
 */
export const R_SCOPE_QUERY = `
;; ── Scopes ───────────────────────────────────────────────────────────────

(program) @scope.module

(function_definition) @scope.function

;; R6 class via namespace call (ClassName <- R6::R6Class(...)) — the scope
;; spans the WHOLE assignment, including inherit=, so heritage sites resolve
;; inside the deriving class's own scope.
(binary_operator
  lhs: (identifier)
  operator: ["<-" "<<-" "="]
  rhs: (call
    function: (namespace_operator
      lhs: (identifier) @_r6pkg
      (#eq? @_r6pkg "R6")
      rhs: (identifier) @_r6ns_scope
      (#match? @_r6ns_scope "^R6Class$")))) @scope.class

;; R6 class via bare call (ClassName <- R6Class(...))
(binary_operator
  lhs: (identifier)
  operator: ["<-" "<<-" "="]
  rhs: (call
    function: (identifier) @_r6bare_scope
    (#match? @_r6bare_scope "^R6Class$"))) @scope.class

;; S4/R5 class (setClass(...) / setRefClass(...)) — scope spans the whole call.
(call
  function: ${rCalleePattern('_s4_scope')}
  (#match? @_s4_scope "^(setClass|setRefClass)$")) @scope.class

;; Braces that R evaluates in an environment of their own (\`local({...})\`, \`with(data, {...})\`,
;; \`within(data, {...})\`, testthat's \`test_that(desc, {...})\`, \`describe()\` and \`it()\`): a
;; definition inside binds in the block, not in the module or the enclosing function, so it is
;; reachable from those braces only. \`withr::with_*()\` and \`suppressWarnings({...})\` evaluate
;; their braces in the caller's frame and get no scope. Bare or \`pkg::\`-qualified.
(call
  function: (identifier) @_blkfn
  (#match? @_blkfn "^(local|test_that|describe|it|with|within)$")
  arguments: (arguments
    (argument
      value: (braced_expression) @scope.block)))

(call
  function: (namespace_operator
    rhs: (identifier) @_blkfn_ns
    (#match? @_blkfn_ns "^(local|test_that|describe|it|with|within)$"))
  arguments: (arguments
    (argument
      value: (braced_expression) @scope.block)))

;; ── Declarations — functions ──────────────────────────────────────────────

(binary_operator
  lhs: (identifier) @declaration.name
  operator: ["<-" "<<-" "="]
  rhs: (function_definition)) @declaration.function

;; Function scope on the SAME assignment node as the declaration above, so the
;; def is owned by its own scope (and calls inside the body attribute to it).
;; This pattern and the \`@declaration.function\` pattern above must stay in
;; lockstep — identical structure, identical anchor node (see file header).
(binary_operator
  lhs: (identifier)
  operator: ["<-" "<<-" "="]
  rhs: (function_definition)) @scope.function

;; ── Declarations — classes (name only; no qualified_name, see file header) ─
;;
;; The setClass/setRefClass declaration and the source/library/require imports
;; below capture EVERY string (imports: identifier or string) argument of the call.
;; \`emitRScopeCaptures\` keeps only the one that names the class or import
;; (\`isRNonNamingScopeMatch\`): the argument spelled with the first formal, else the
;; first unnamed one, so a leading comment or a named \`lib.loc =\` / \`local =\` does
;; not change the answer. A query-level anchor cannot skip an unbounded run of
;; leading comments and named arguments without a repeated sibling group, which
;; is quadratic in the argument count on every call.

(binary_operator
  lhs: (identifier) @declaration.name
  operator: ["<-" "<<-" "="]
  rhs: (call
    function: (namespace_operator
      lhs: (identifier) @_r6pkg
      (#eq? @_r6pkg "R6")
      rhs: (identifier) @_r6ns_decl
      (#match? @_r6ns_decl "^R6Class$")))) @declaration.class

(binary_operator
  lhs: (identifier) @declaration.name
  operator: ["<-" "<<-" "="]
  rhs: (call
    function: (identifier) @_r6bare_decl
    (#match? @_r6bare_decl "^R6Class$"))) @declaration.class

(call
  function: ${rCalleePattern('_s4_decl')}
  (#match? @_s4_decl "^(setClass|setRefClass)$")
  arguments: (arguments
    (argument
      value: (string
        content: (string_content) @declaration.name)))) @declaration.class

;; ── Declarations — R6/R5 methods ──────────────────────────────────────────

;; R6 methods via namespace call (inside public/private/active = list(...))
(binary_operator
  lhs: (identifier) @_class1
  operator: ["<-" "<<-" "="]
  rhs: (call
    function: (namespace_operator
      lhs: (identifier) @_r6pkg
      (#eq? @_r6pkg "R6")
      rhs: (identifier) @_r6ns_m
      (#match? @_r6ns_m "^R6Class$"))
    arguments: (arguments
      (argument
        name: (identifier) @_section1
        (#match? @_section1 "^(public|private|active)$")
        value: (call
          function: (identifier) @_listfn1
          (#match? @_listfn1 "^list$")
          arguments: (arguments
            (argument
              name: (identifier) @declaration.name
              value: (function_definition)) @declaration.method))))))

;; R6 methods via bare call (inside public/private/active = list(...))
(binary_operator
  lhs: (identifier) @_class2
  operator: ["<-" "<<-" "="]
  rhs: (call
    function: (identifier) @_r6bare_m
    (#match? @_r6bare_m "^R6Class$")
    arguments: (arguments
      (argument
        name: (identifier) @_section2
        (#match? @_section2 "^(public|private|active)$")
        value: (call
          function: (identifier) @_listfn2
          (#match? @_listfn2 "^list$")
          arguments: (arguments
            (argument
              name: (identifier) @declaration.name
              value: (function_definition)) @declaration.method))))))

;; R6 methods by position: R6Class("X", list(...)) binds the second unnamed argument to \`public\`.
;; Every unnamed list(...) argument is captured as @_positional; \`isRNonNamingScopeMatch\` keeps
;; only the one R matches to that formal (\`rPositionalMemberFormal\`, naming-argument.ts).
(binary_operator
  lhs: (identifier) @_class3
  operator: ["<-" "<<-" "="]
  rhs: (call
    function: (namespace_operator
      lhs: (identifier) @_r6pkg
      (#eq? @_r6pkg "R6")
      rhs: (identifier) @_r6ns_m3
      (#match? @_r6ns_m3 "^R6Class$"))
    arguments: (arguments
      (argument
        !name
        value: (call
          function: (identifier) @_listfn4
          (#match? @_listfn4 "^list$")
          arguments: (arguments
            (argument
              name: (identifier) @declaration.name
              value: (function_definition)) @declaration.method))) @_positional)))

(binary_operator
  lhs: (identifier) @_class4
  operator: ["<-" "<<-" "="]
  rhs: (call
    function: (identifier) @_r6bare_m3
    (#match? @_r6bare_m3 "^R6Class$")
    arguments: (arguments
      (argument
        !name
        value: (call
          function: (identifier) @_listfn5
          (#match? @_listfn5 "^list$")
          arguments: (arguments
            (argument
              name: (identifier) @declaration.name
              value: (function_definition)) @declaration.method))) @_positional)))

;; R5 methods (inside setRefClass(... methods = list(...))) — the call itself, assigned
;; or not, so \`setRefClass("A", methods = list(...))\` defines them like
;; \`A <- setRefClass(...)\`.
(call
  function: ${rCalleePattern('_refFn_m')}
  (#match? @_refFn_m "^setRefClass$")
  arguments: (arguments
    (argument
      name: (identifier) @_methods3
      (#match? @_methods3 "^methods$")
      value: (call
        function: (identifier) @_listfn3
        (#match? @_listfn3 "^list$")
        arguments: (arguments
          (argument
            name: (identifier) @declaration.name
            value: (function_definition)) @declaration.method)))))

;; Function scope on the SAME \`name = function(...)\` argument node that the
;; three \`@declaration.method\` patterns above anchor on, so each R6/R5 method
;; def is owned by its own Function scope (a child of the Class scope) rather
;; than by the Class scope. Deliberately generic — any named function-valued
;; argument — so it cannot drift from the three long nesting patterns above; it
;; is inert for non-method arguments (\`FUN = function...\`, \`error = function(e)\`
;; own no defs, and calls inside them walk up to the enclosing callable). The
;; declaration patterns above and this pattern must stay in lockstep.
(argument
  name: (identifier)
  value: (function_definition)) @scope.function

;; ── Imports ────────────────────────────────────────────────────────────────

;; source("path.R") — side-effect: establishes a file dependency, binds no name.
(call
  function: ${rCalleePattern('_srcfn')}
  (#match? @_srcfn "^source$")
  arguments: (arguments
    (argument
      value: (string) @import.source))) @import.side-effect

;; library("pkg") / require("pkg") — wildcard: the exported names of the
;; named local package become visible (rScopeResolver.expandsWildcardTo).
(call
  function: ${rCalleePattern('_libfn')}
  (#match? @_libfn "^(library|require)$")
  arguments: (arguments
    (argument
      value: [(identifier) (string)] @import.source))) @import.wildcard

;; ── Type bindings — R6 constructor (x <- Type$new(...)) ───────────────────

(binary_operator
  lhs: (identifier) @type-binding.name
  operator: ["<-" "<<-" "="]
  rhs: (call
    function: (extract_operator
      lhs: (identifier) @type-binding.type
      rhs: (identifier) @_newfn
      (#match? @_newfn "^new$")))) @type-binding.constructor

;; ── References — heritage: R6 inherit= ────────────────────────────────────

(binary_operator
  lhs: (identifier)
  operator: ["<-" "<<-" "="]
  rhs: (call
    function: (namespace_operator
      lhs: (identifier) @_r6pkg
      (#eq? @_r6pkg "R6")
      rhs: (identifier) @_r6ns_h
      (#match? @_r6ns_h "^R6Class$"))
    arguments: (arguments
      (argument
        name: (identifier) @_inh1
        (#match? @_inh1 "^inherit$")
        value: (identifier) @reference.inherits))))

(binary_operator
  lhs: (identifier)
  operator: ["<-" "<<-" "="]
  rhs: (call
    function: (identifier) @_r6bare_h
    (#match? @_r6bare_h "^R6Class$")
    arguments: (arguments
      (argument
        name: (identifier) @_inh2
        (#match? @_inh2 "^inherit$")
        value: (identifier) @reference.inherits))))

;; ── References — heritage: S4 contains= (single parent, incl. "VIRTUAL") ──

(call
  function: ${rCalleePattern('_s4h1')}
  (#match? @_s4h1 "^(setClass|setRefClass)$")
  arguments: (arguments
    (argument
      name: (identifier) @_contains1
      (#match? @_contains1 "^(contains)$")
      value: (string
        content: (string_content) @reference.inherits))))

;; ── References — heritage: S4 contains=c(...) (multiple parents) ──────────

(call
  function: ${rCalleePattern('_s4h2')}
  (#match? @_s4h2 "^(setClass|setRefClass)$")
  arguments: (arguments
    (argument
      name: (identifier) @_contains2
      (#match? @_contains2 "^(contains)$")
      value: (call
        function: (identifier) @_cfn2
        (#match? @_cfn2 "^c$")
        arguments: (arguments
          (argument
            value: (string
              content: (string_content) @reference.inherits)))))))

;; ── References — calls ────────────────────────────────────────────────────

;; Free calls: foo(x). emitRScopeCaptures renames the call to its setter (foo<-) when it sits in
;; an assignment target (foo(x) <- v), see isRReplacementCall in assignment.ts.
(call
  function: (identifier) @reference.name) @reference.call.free

;; Infix calls: a %op% b calls the function named %op%. The grammar gives every %...% operator (the base
;; %in%, %o%, %*%, %%, %/% and the pipe %>% included) the same token, so a site is minted for each;
;; it binds only when the repository defines a function of that name, as for any other free call.
;; The definition keeps its backticks as written; the name is compared through rBareName.
(binary_operator
  operator: "special" @reference.name) @reference.call.free

;; Bare magrittr stage: in x %>% f the stage f is an identifier, not a call, so the free-call
;; pattern above never sees it. The identifier is both the name and the anchor, so the site is
;; one call of f (a stage written f() is a call and is matched above, not here). Pipes only:
;; a %in% b does not call b. Nor does x %$% f: %$% evaluates its right-hand side with the
;; left-hand side's names in scope, so a bare name there is read, never called.
(binary_operator
  operator: "special" @_pipe
  (#match? @_pipe "^%(>|<>|T>)%$")
  rhs: (identifier) @reference.name @reference.call.free)

;; Namespaced calls: pkg::func() and pkg:::func(). The whole namespace_operator
;; is captured as the qualified name so the qualifier survives the parse cache.
(call
  function: (namespace_operator
    rhs: (identifier) @reference.name) @reference.qualified-name) @reference.call.free

;; Member calls via $: obj$method(). Only $: the grammar uses extract_operator for @ too, and
;; u@save() on an R6 instance is an error in R, not a member call (no site).
(call
  function: (extract_operator
    lhs: (identifier) @reference.receiver
    operator: "$"
    rhs: (identifier) @reference.name)) @reference.call.member

;; Chained member calls: a$b$m(), Cls$new()$m(). The receiver is itself an extract_operator or a
;; call; the pattern is disjoint from the one above (an identifier receiver), so no call is
;; matched twice. emitRScopeCaptures turns the receiver into a truncated chain, or drops the match
;; when the chain has no variable base (get_user()$m(), pkg::Cls$new()$m(), x[[1]]$f$m()).
(call
  function: (extract_operator
    lhs: [(extract_operator) (call)] @reference.receiver
    operator: "$"
    rhs: (identifier) @reference.name)) @reference.call.member
`;

let _parser: Parser | null = null;
let _query: Parser.Query | null = null;

/**
 * The R grammar, loaded on first use through the shared loader rather than by a static import:
 * a native binding that fails to load must disable R parsing, not every language that shares
 * this module graph.
 */
const getRGrammar = (): Parameters<Parser['setLanguage']>[0] =>
  getLanguageGrammar(SupportedLanguages.R) as Parameters<Parser['setLanguage']>[0];

export function getRParser(): Parser {
  if (_parser === null) {
    // Cache the parser only once its language is set: a failed grammar load must leave nothing
    // behind, so the next call retries (or throws again) instead of returning a language-less parser.
    const parser = new Parser();
    parser.setLanguage(getRGrammar());
    _parser = parser;
  }
  return _parser;
}

export function getRScopeQuery(): Parser.Query {
  if (_query === null) {
    _query = new Parser.Query(getRGrammar(), R_SCOPE_QUERY);
  }
  return _query;
}
