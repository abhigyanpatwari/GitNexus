import Parser from 'tree-sitter';
import CPP from 'tree-sitter-cpp';

export const CPP_DECLARATOR_LAYERS = 8;

// Match an identifier under a function declarator at every supported
// pointer depth. A pointer variable or function pointer has a different leaf.
export function cppPointerReturns(name: '@name' | '@declaration.name', start = 2) {
  let pattern = `(function_declarator declarator: (identifier) ${name})`;
  const alternatives: string[] = [];
  for (let depth = 1; depth <= CPP_DECLARATOR_LAYERS; depth++) {
    pattern = `(pointer_declarator declarator: ${pattern})`;
    if (depth >= start) alternatives.push(pattern);
  }
  return `[${alternatives.join('\n')}]`;
}

const CPP_SCOPE_QUERY = `
;; ─── Scopes ──────────────────────────────────────────────────────────
(translation_unit) @scope.module
(namespace_definition) @scope.namespace
(class_specifier) @scope.class
(struct_specifier) @scope.class
(union_specifier name: [(type_identifier) (template_type)]) @scope.class
(type_definition
  type: (union_specifier !name body: (field_declaration_list)) @scope.class)
(function_definition) @scope.function
(lambda_expression) @scope.function
(compound_statement) @scope.block
(if_statement) @scope.block
(for_statement) @scope.block
(for_range_loop) @scope.block
(while_statement) @scope.block
(do_statement) @scope.block
(switch_statement) @scope.block
(case_statement) @scope.block
(try_statement) @scope.block
(catch_clause) @scope.block

;; ─── Declarations — namespace ────────────────────────────────────────
(namespace_definition
  name: (namespace_identifier) @declaration.name) @declaration.namespace

;; Anonymous namespace (no name child) — captured as scope only, names
;; inside are marked file-local by captures.ts.

;; ─── Declarations — class / struct / union (named) ───────────────────
(class_specifier
  name: (type_identifier) @declaration.name
  body: (field_declaration_list)) @declaration.class

(class_specifier
  name: (template_type
    (type_identifier) @declaration.name
    (template_argument_list) @declaration.template-arguments)
  body: (field_declaration_list)) @declaration.class

(struct_specifier
  name: (type_identifier) @declaration.name
  body: (field_declaration_list)) @declaration.struct

(union_specifier
  name: (type_identifier) @declaration.name
  body: (field_declaration_list)) @declaration.union

(struct_specifier
  name: (template_type
    (type_identifier) @declaration.name
    (template_argument_list) @declaration.template-arguments)
  body: (field_declaration_list)) @declaration.struct

(union_specifier
  name: (template_type
    (type_identifier) @declaration.name
    (template_argument_list) @declaration.template-arguments)
  body: (field_declaration_list)) @declaration.union

;; ─── Declarations — class / struct inside template_declaration ───────
;; \`parameters:\` is the DECLARED parameter list (\`template <class T>\`), which
;; lives on the template_declaration and not on the specifier — the opposite
;; nesting from \`@declaration.template-arguments\` above, which is part of the
;; specifier's own NAME. A partial specialization carries both, and that pairing
;; is the only thing separating it from a full specialization written against
;; the identical arguments.
;;
;; These four patterns are TWINS of the four standalone specifier patterns
;; above: a templated struct matches both, minting two defs with one id, and
;; only this half can see the parameter list. The duplicate-declaration backfill
;; in scope-extractor.ts is what stops match order from deciding which twin
;; keeps the parameters.
(template_declaration
  parameters: (template_parameter_list) @declaration.type-parameters
  (class_specifier
    name: (type_identifier) @declaration.name
    body: (field_declaration_list)) @declaration.class)

(template_declaration
  parameters: (template_parameter_list) @declaration.type-parameters
  (class_specifier
    name: (template_type
      (type_identifier) @declaration.name
      (template_argument_list) @declaration.template-arguments)
    body: (field_declaration_list)) @declaration.class)

(template_declaration
  parameters: (template_parameter_list) @declaration.type-parameters
  (struct_specifier
    name: (type_identifier) @declaration.name
    body: (field_declaration_list)) @declaration.struct)

(template_declaration
  parameters: (template_parameter_list) @declaration.type-parameters
  (struct_specifier
    name: (template_type
      (type_identifier) @declaration.name
      (template_argument_list) @declaration.template-arguments)
    body: (field_declaration_list)) @declaration.struct)

;; A primary template declared without a body still supplies the parameters
;; and defaults of its specializations. Class lookups prefer a definition.
(template_declaration
  parameters: (template_parameter_list) @declaration.type-parameters
  (class_specifier
    name: (type_identifier) @declaration.name
    !body) @declaration.class @declaration.forward)

(template_declaration
  parameters: (template_parameter_list) @declaration.type-parameters
  (struct_specifier
    name: (type_identifier) @declaration.name
    !body) @declaration.struct @declaration.forward)

;; ─── Declarations — enum ─────────────────────────────────────────────
(enum_specifier
  name: (type_identifier) @declaration.name) @declaration.enum

;; ─── Declarations — enum constants ───────────────────────────────────
(enumerator
  name: (identifier) @declaration.name) @declaration.const

;; ─── Declarations — function definition (plain identifier) ──────────
(function_definition
  declarator: (function_declarator
    declarator: (identifier) @declaration.name)) @declaration.function

;; Lambda bindings (\`auto f = [](int x){ … };\`). The \`@declaration.function\`
;; anchor sits on the INNER lambda_expression so its range aligns with
;; \`(lambda_expression) @scope.function\` above; otherwise the def is owned by
;; the enclosing scope and calls inside the lambda lose caller attribution.
;; Mirrors the TypeScript arrow patterns (#2687).
(declaration
  declarator: (init_declarator
    declarator: (identifier) @declaration.name
    value: (lambda_expression) @declaration.function))

;; ─── Declarations — function definition with pointer/reference return ─
(function_definition
  declarator: (pointer_declarator
    declarator: (function_declarator
      declarator: (identifier) @declaration.name))) @declaration.function

(function_definition
  declarator: (reference_declarator
    (function_declarator
      declarator: (identifier) @declaration.name))) @declaration.function

;; Pointer or reference to a pointer: User** data(), User*& slot()
(function_definition
  declarator: (pointer_declarator
    declarator: (reference_declarator
      (function_declarator declarator: (identifier) @declaration.name)))) @declaration.function
(function_definition
  declarator: ${cppPointerReturns('@declaration.name')}) @declaration.function

;; Unwrap return-type declarators in the provider. An ordinary function with
;; a bare name has its own query above and needs no detached-owner lookup.
;; Matching (qualified_identifier) directly captures out-of-line conversion
;; operators (A::B::C::operator T() const {}) at arbitrary qualifier depth.
(function_definition
  declarator: [
    (function_declarator declarator: [(qualified_identifier) (parenthesized_declarator)])
    (qualified_identifier)
    (pointer_declarator)
    (reference_declarator)
    (parenthesized_declarator)
  ]) @declaration.qualified-candidate

;; ─── Declarations — template function definition ────────────────────
(template_declaration
  (function_definition
    declarator: (function_declarator
      declarator: (identifier) @declaration.name)) @declaration.function)

;; ─── Declarations — inline method in class body (field_identifier) ──
;; tree-sitter-cpp uses field_identifier for names inside class bodies
(function_definition
  declarator: (function_declarator
    declarator: (field_identifier) @declaration.name)) @declaration.method

;; Inline operator method in class body: Point operator+(Point) const { ... }
(function_definition
  declarator: (function_declarator
    declarator: (operator_name) @declaration.name)) @declaration.method

;; Inline conversion operator in class body: operator double() const { ... }
(field_declaration_list
  (function_definition
    declarator: (operator_cast) @declaration.name) @declaration.method)

;; tree-sitter-cpp wraps an operator_cast prototype in declaration, including inside a class.
(field_declaration_list
  (declaration
    declarator: (operator_cast) @declaration.name) @declaration.method)

;; ─── Declarations — inline method with pointer return (field_identifier) ──
;; Covers: User* lookup(int id) { ... } inside a class body
;; AST: function_definition > pointer_declarator > function_declarator > field_identifier
(function_definition
  declarator: (pointer_declarator
    declarator: (function_declarator
      declarator: (field_identifier) @declaration.name))) @declaration.method

;; ─── Declarations — inline method with reference return (field_identifier) ──
;; Covers: User& getRef() { ... } inside a class body
(function_definition
  declarator: (reference_declarator
    (function_declarator
      declarator: (field_identifier) @declaration.name))) @declaration.method

;; Inline operator method with reference return: Point& operator+=(Point) { ... }
(field_declaration_list
  (function_definition
    declarator: (reference_declarator
      (function_declarator
        declarator: (operator_name) @declaration.name))) @declaration.method)

;; Free operator definition with reference return: std::ostream& operator<<(...) { ... }
(translation_unit
  (function_definition
    declarator: (reference_declarator
      (function_declarator
        declarator: (operator_name) @declaration.name))) @declaration.function)

(namespace_definition
  body: (declaration_list
    (function_definition
      declarator: (reference_declarator
        (function_declarator
          declarator: (operator_name) @declaration.name))) @declaration.function))

;; ─── Declarations — function prototype (forward declaration) ────────
(declaration
  declarator: (function_declarator
    declarator: (identifier) @declaration.name)) @declaration.function

;; tree-sitter-cpp 0.23 represents a deleted free function as an
;; init_declarator whose value is a delete_expression.
(declaration
  declarator: (init_declarator
    declarator: (function_declarator
      declarator: (identifier) @declaration.name)
    value: (delete_expression))) @declaration.function

;; Deleted free operator declaration.
(declaration
  declarator: (init_declarator
    declarator: (function_declarator
      declarator: (operator_name) @declaration.name)
    value: (delete_expression))) @declaration.function

;; Deleted free function with a pointer or reference return type.
(declaration
  declarator: (init_declarator
    declarator: (pointer_declarator
      declarator: (function_declarator
        declarator: (identifier) @declaration.name))
    value: (delete_expression))) @declaration.function

(declaration
  declarator: (init_declarator
    declarator: (reference_declarator
      (function_declarator
        declarator: (identifier) @declaration.name))
    value: (delete_expression))) @declaration.function

;; Free operator prototype: std::ostream& operator<<(std::ostream&, T)
(declaration
  declarator: (function_declarator
    declarator: (operator_name) @declaration.name)) @declaration.function

;; ─── Declarations — function prototype with pointer/reference return ──
(declaration
  declarator: (pointer_declarator
    declarator: (function_declarator
      declarator: (identifier) @declaration.name))) @declaration.function

(declaration
  declarator: (reference_declarator
    (function_declarator
      declarator: (identifier) @declaration.name))) @declaration.function

(declaration
  declarator: (pointer_declarator
    declarator: (reference_declarator
      (function_declarator declarator: (identifier) @declaration.name)))) @declaration.function

;; Match the graph's outer pointer column even when two namespaces share
;; a line. Keep the whole declaration for type and parameter extraction.
(declaration
  declarator: ${cppPointerReturns('@declaration.name')} @declaration.graph-position) @declaration.function

;; Free operator prototype with reference return.
(declaration
  declarator: (reference_declarator
    (function_declarator
      declarator: (operator_name) @declaration.name))) @declaration.function

;; ─── Declarations — typedef ─────────────────────────────────────────
;; Capture the tag alone for an inline definition, never its whole body.
;; Keep the elaborated spelling on a declaration without a body, since
;; it can introduce a previously undeclared class.
(type_definition
  type: [
    (struct_specifier name: (_) @declaration.field-type body: (_))
    (class_specifier name: (_) @declaration.field-type body: (_))
    (union_specifier name: (_) @declaration.field-type body: (_))
    (enum_specifier name: (_) @declaration.field-type body: (_))
    (_ !body) @declaration.field-type
    ;; Use the first direct declarator as the owner, even after a pointer.
    (class_specifier !name body: (_))
    (struct_specifier !name body: (_))
    (union_specifier !name body: (_))
    (enum_specifier !name body: (_))
  ]
  declarator: [
    (type_identifier) @declaration.name
    (pointer_declarator) @declaration.name
    (reference_declarator) @declaration.name
    (function_declarator) @declaration.name
    (array_declarator) @declaration.name
  ]) @declaration.typedef

(namespace_alias_definition
  name: (namespace_identifier) @import.name
  . (_) @import.source) @import.namespace-alias @import.statement

;; ─── Declarations — type alias (using Name = Type) ──────────────────
(alias_declaration
  name: (type_identifier) @declaration.name
  type: (_) @declaration.field-type) @declaration.typedef

;; ─── Declarations — method prototype in class body (forward decl) ────
;; Covers: class User { void save(); std::string getName(); };
;; AST: field_declaration > function_declarator > field_identifier
(field_declaration
  declarator: (function_declarator
    declarator: (field_identifier) @declaration.name)) @declaration.method

;; Operator method prototype in class body: Point operator+(Point) const;
(field_declaration
  declarator: (function_declarator
    declarator: (operator_name) @declaration.name)) @declaration.method

;; Method prototype with pointer return: User* lookup(int id);
(field_declaration
  declarator: (pointer_declarator
    declarator: (function_declarator
      declarator: (field_identifier) @declaration.name))) @declaration.method

;; Constructor prototype in class body: User(int id);
(field_declaration_list
  (declaration
    declarator: (function_declarator
      declarator: (identifier) @declaration.name)) @declaration.method)

;; Method prototype with reference return: User& getRef();
(field_declaration
  declarator: (reference_declarator
    (function_declarator
      declarator: (field_identifier) @declaration.name))) @declaration.method

(field_declaration
  declarator: (reference_declarator
    (function_declarator
      declarator: (operator_name) @declaration.name))) @declaration.method

;; ─── Declarations — fields ──────────────────────────────────────────
(field_declaration
  declarator: (field_identifier) @declaration.name) @declaration.field

;; Declarations — fields (pointer)
(field_declaration
  declarator: (pointer_declarator
    declarator: (field_identifier) @declaration.name)) @declaration.field

;; Declarations — fields (reference)
(field_declaration
  declarator: (reference_declarator
    (field_identifier) @declaration.name)) @declaration.field

;; ─── Declarations — variables (with initializer) ────────────────────
(declaration
  declarator: (init_declarator
    declarator: (identifier) @declaration.name)) @declaration.variable

;; ─── Declarations — variables (without initializer) ─────────────────
;; Covers non-leading declarators in mixed declaration lists.
(declaration
  declarator: (identifier) @declaration.name) @declaration.variable

(declaration
  declarator: (pointer_declarator
    declarator: (identifier) @declaration.name)) @declaration.variable

;; A pointer declaration claims a variable, even without an initializer.
(declaration
  declarator: (function_declarator
    declarator: (parenthesized_declarator
      (pointer_declarator declarator: (identifier) @declaration.name)))) @declaration.variable

;; The grammar reads int (*fp)(); as two calls. A primitive type cast
;; cannot itself be called. Do not apply this rule to callable objects.
(expression_statement
  (call_expression
    function: (call_expression
      function: (primitive_type)
      arguments: (argument_list . (pointer_expression
        operator: "*" argument: (identifier) @declaration.name) .)))) @declaration.variable

;; ─── Declarations — macro definitions ───────────────────────────────
(preproc_def
  name: (identifier) @declaration.name) @declaration.macro

(preproc_function_def
  name: (identifier) @declaration.name) @declaration.macro

;; ─── Imports — #include ─────────────────────────────────────────────
(preproc_include) @import.statement

;; ─── Imports — using declaration ─────────────────────────────────────
;; Both "using namespace std;" and "using std::vector;" are
;; using_declaration nodes in tree-sitter-cpp. The captures.ts
;; differentiates between them by checking for a "namespace" anonymous
;; child token.
(using_declaration) @import.using-decl

;; ─── Type bindings — parameter annotations ──────────────────────────
(parameter_declaration
  type: (_) @type-binding.type
  declarator: (identifier) @type-binding.name) @type-binding.parameter

;; A function pointer or reference parameter owns its name. Capture only
;; that claim. The function's return type is not the parameter's type.
(parameter_declaration
  declarator: (function_declarator
    declarator: (parenthesized_declarator [
      (pointer_declarator declarator: (identifier) @type-binding.name)
      (reference_declarator (identifier) @type-binding.name)
    ]))) @type-binding.parameter
(optional_parameter_declaration
  declarator: (function_declarator
    declarator: (parenthesized_declarator [
      (pointer_declarator declarator: (identifier) @type-binding.name)
      (reference_declarator (identifier) @type-binding.name)
    ]))) @type-binding.parameter

;; Type bindings — reference parameter (const std::string& name)
(parameter_declaration
  type: (_) @type-binding.type
  declarator: (reference_declarator
    (identifier) @type-binding.name)) @type-binding.parameter

;; Type bindings — pointer parameter (User* ptr or User** ptr).
;; The capture pass walks nested pointer declarators to the identifier.
(parameter_declaration
  type: (_) @type-binding.type
  declarator: (pointer_declarator
    declarator: [(identifier) (pointer_declarator)] @type-binding.name)) @type-binding.parameter

(declaration
  type: (_) @type-binding.type
  declarator: [
    (pointer_declarator declarator: (pointer_declarator) @type-binding.name)
    (init_declarator
      declarator: (pointer_declarator declarator: (pointer_declarator) @type-binding.name))
  ]) @type-binding.annotation

;; ─── Type bindings — variable with type (init_declarator) ───────────
;; Covers: User user("alice"), User user = ..., int x = 0
(declaration
  type: (_) @type-binding.type
  declarator: (init_declarator
    declarator: (identifier) @type-binding.name)) @type-binding.assignment

;; ─── Type bindings — plain declaration (no initializer) ─────────────
;; Covers: User user;
(declaration
  type: (type_identifier) @type-binding.type
  declarator: (identifier) @type-binding.name) @type-binding.annotation

;; Covers: List<User> users;
(declaration
  type: (template_type) @type-binding.type
  declarator: (identifier) @type-binding.name) @type-binding.annotation

;; Covers: rp::C x; std::vector<User> users;
;; A QUALIFIED type is a qualified_identifier wrapping the type_identifier or
;; template_type, so the two rules above never matched it and rp::C x; bound
;; nothing — the receiver of x.m() was untyped. Matched on the OUTER node, one
;; pattern per declarator shape like the qualified field rules below (depth- and
;; genericity-agnostic, no alternation). The spelling is kept as written and
;; resolved by the qualifier-aware route (resolveQualifiedTypeSpellings).
(declaration
  type: (qualified_identifier) @type-binding.type
  declarator: (identifier) @type-binding.name) @type-binding.annotation

;; A pointer or reference can be declared before its class is complete.
;; Capture the written type even without an initializer (extern Handle& ref).
(declaration
  type: [(type_identifier) (qualified_identifier) (template_type)] @type-binding.type
  declarator: [
    (pointer_declarator declarator: (identifier) @type-binding.name)
    (reference_declarator (identifier) @type-binding.name)
  ]) @type-binding.annotation

;; An initializer wraps the same declarator in init_declarator.
(declaration
  type: [(type_identifier) (qualified_identifier) (template_type)] @type-binding.type
  declarator: (init_declarator
    declarator: [
      (pointer_declarator declarator: (identifier) @type-binding.name)
      (reference_declarator (identifier) @type-binding.name)
    ])) @type-binding.annotation

;; ─── Type bindings — auto + constructor call ────────────────────────
;; Covers: auto user = User("alice")
;; AST: declaration > placeholder_type_specifier/auto > init_declarator > identifier + call_expression > identifier
(declaration
  type: (placeholder_type_specifier)
  declarator: (init_declarator
    declarator: (identifier) @type-binding.name
    value: (call_expression
      function: (identifier) @type-binding.type))) @type-binding.constructor

;; ─── Type bindings — auto + brace-init (compound_literal_expression) ─
;; Covers: auto user = User{}, auto user = User{args}
;; AST: declaration > placeholder_type_specifier/auto > init_declarator > identifier + compound_literal_expression > type_identifier
(declaration
  type: (placeholder_type_specifier)
  declarator: (init_declarator
    declarator: (identifier) @type-binding.name
    value: (compound_literal_expression
      type: (type_identifier) @type-binding.type))) @type-binding.constructor

;; ─── Type bindings — auto + scoped brace-init (qualified) ───────────
;; Covers: auto client = ns::HttpClient{}
;; AST: compound_literal_expression > qualified_identifier > type_identifier
;; The WHOLE qualified spelling is captured, not its tail: \`ns::HttpClient\` is
;; resolved by the qualifier-aware route (\`resolveQualifiedTypeSpellings\`),
;; while the tail \`HttpClient\` bound whichever same-named class was nearer — a
;; global one through another include, or the enclosing namespace's own
;; (\`auto x = a::Config{}\` inside a \`namespace b\` declaring Config). Matching
;; the outer node is also depth-agnostic (\`a::b::T{}\`).
(declaration
  type: (placeholder_type_specifier)
  declarator: (init_declarator
    declarator: (identifier) @type-binding.name
    value: (compound_literal_expression
      type: (qualified_identifier) @type-binding.type))) @type-binding.constructor

;; ─── Type bindings — auto + new expression ──────────────────────────
;; Covers: auto user = new User(name)
;; AST: declaration > placeholder_type_specifier/auto > init_declarator > identifier + new_expression > type_identifier
(declaration
  type: (placeholder_type_specifier)
  declarator: (init_declarator
    declarator: (identifier) @type-binding.name
    value: (new_expression
      type: (type_identifier) @type-binding.type))) @type-binding.constructor

;; Qualified factories use the assignment capture. The provider distinguishes
;; standard wrapper constructors from calls returning a different type.
;; ─── Type bindings — auto + bare template factory (make_shared<Dog>()) ───────
;; Same but without qualified_identifier wrapper — one fewer nesting level
(declaration
  type: (placeholder_type_specifier)
  declarator: (init_declarator
    declarator: (identifier) @type-binding.name
    value: (call_expression
      function: (template_function
        arguments: (template_argument_list
          (type_descriptor
            type: (type_identifier) @type-binding.type)))))) @type-binding.constructor

;; ─── Type bindings — auto alias assignment ──────────────────────────
;; Covers: auto alias = existingVar (RHS is a plain identifier)
;; AST: declaration > placeholder_type_specifier/auto > init_declarator > identifier + identifier
(declaration
  type: (placeholder_type_specifier)
  declarator: (init_declarator
    declarator: (identifier) @type-binding.name
    value: (identifier) @type-binding.type)) @type-binding.alias

;; ─── Type bindings — auto + member access (field_expression) ────────
;; Covers: auto addr = user.address (RHS is obj.field)
;; AST: declaration > placeholder_type_specifier > init_declarator > identifier + field_expression
;; We capture the field name as @type-binding.type so the compound-receiver
;; chain resolver can look it up on the receiver class scope.
;; The full obj.field text is synthesized by interpret.ts into a dotted
;; rawName for chain-follow resolution.
(declaration
  type: (placeholder_type_specifier)
  declarator: (init_declarator
    declarator: (identifier) @type-binding.name
    value: (field_expression
      argument: (_) @type-binding.member-access-receiver
      field: (field_identifier) @type-binding.type))) @type-binding.member-access

;; ─── Type bindings — function return type ───────────────────────────
;; Covers: User getUser() { ... }
;; AST: function_definition > type_identifier + function_declarator > identifier
(function_definition
  type: [(type_identifier) (qualified_identifier)] @type-binding.type
  declarator: (function_declarator
    declarator: (identifier) @type-binding.name)) @type-binding.return

;; Out-of-class method definitions (\`User Class::getUser() { ... }\`) must NOT emit
;; \`@type-binding.return\` under the bare method name in the enclosing Module or
;; Namespace scope: the member's return type already binds on the class via its
;; in-class \`field_declaration\`, and a module-level bare binding overwrites any
;; same-name free function's return type (#4562).

;; Return type — pointer/reference return: User* getUser() / User& getUser() { ... }
(function_definition
  type: [(type_identifier) (qualified_identifier)] @type-binding.type
  declarator: (pointer_declarator
    declarator: (function_declarator
      declarator: (identifier) @type-binding.name))) @type-binding.return

(function_definition
  type: [(type_identifier) (qualified_identifier)] @type-binding.type
  declarator: (reference_declarator
    (function_declarator
      declarator: (identifier) @type-binding.name))) @type-binding.return

;; ─── Type bindings — free-function PROTOTYPE return type ─────────────
;; Covers: D makeD();  D* makeDp();  D& makeDr();  namespace rp { C make(); }
;; The usual layout is "header declares, .cpp defines", and a .cpp is never
;; included — so the header prototype is the only return-type fact an includer
;; can see. Only definitions carried one, which left \`auto x = makeD(); x.m()\`
;; and \`makeD().m()\` untyped in every file that merely includes the header.
;; Inside a function body the same syntax declares a BLOCK-scope function (the
;; most vexing parse, \`D x();\`), whose binding would be hoisted to the module
;; like any return type; captures.ts keeps only the matches at namespace scope
;; (isCppNamespaceScopeDeclaration).
(declaration
  type: [(type_identifier) (qualified_identifier)] @type-binding.type
  declarator: (function_declarator
    declarator: (identifier) @type-binding.name)) @type-binding.return

;; Prototype pointer/reference return: D* makeDp(); / D& makeDr();
(declaration
  type: [(type_identifier) (qualified_identifier)] @type-binding.type
  declarator: (pointer_declarator
    declarator: (function_declarator
      declarator: (identifier) @type-binding.name))) @type-binding.return

(declaration
  type: [(type_identifier) (qualified_identifier)] @type-binding.type
  declarator: (reference_declarator
    (function_declarator
      declarator: (identifier) @type-binding.name))) @type-binding.return

;; ─── Type bindings — inline method return type ──────────────────────
;; Covers: class Foo { User getUser() { ... } };
(function_definition
  type: [(type_identifier) (qualified_identifier)] @type-binding.type
  declarator: (function_declarator
    declarator: (field_identifier) @type-binding.name)) @type-binding.return

;; Inline method pointer/reference return type: User* / User& lookup(int) { ... }
(function_definition
  type: [(type_identifier) (qualified_identifier)] @type-binding.type
  declarator: (pointer_declarator
    declarator: (function_declarator
      declarator: (field_identifier) @type-binding.name))) @type-binding.return

(function_definition
  type: [(type_identifier) (qualified_identifier)] @type-binding.type
  declarator: (reference_declarator
    (function_declarator
      declarator: (field_identifier) @type-binding.name))) @type-binding.return

;; ─── Type bindings — method prototype return type in class body ──────
;; Covers: class User { User* lookup(int); std::string getName(); };
;; AST: field_declaration > function_declarator > field_identifier
(field_declaration
  type: [(type_identifier) (qualified_identifier)] @type-binding.type
  declarator: (function_declarator
    declarator: (field_identifier) @type-binding.name)) @type-binding.return

;; Method prototype pointer/reference return type: User* / User& lookup(int id);
(field_declaration
  type: [(type_identifier) (qualified_identifier)] @type-binding.type
  declarator: (pointer_declarator
    declarator: (function_declarator
      declarator: (field_identifier) @type-binding.name))) @type-binding.return

(field_declaration
  type: [(type_identifier) (qualified_identifier)] @type-binding.type
  declarator: (reference_declarator
    (function_declarator
      declarator: (field_identifier) @type-binding.name))) @type-binding.return

;; ─── Type bindings — field type declarations (class members) ────────
;; Covers: class User { Address address; };
(field_declaration
  type: (type_identifier) @type-binding.type
  declarator: (field_identifier) @type-binding.name) @type-binding.field

;; Field pointer type: Address* address;
(field_declaration
  type: (type_identifier) @type-binding.type
  declarator: (pointer_declarator
    declarator: (field_identifier) @type-binding.name)) @type-binding.field

;; Field reference type: Address& address;
(field_declaration
  type: (type_identifier) @type-binding.type
  declarator: (reference_declarator
    (field_identifier) @type-binding.name)) @type-binding.field

;; Generic field type: Repo<User> repo; (#2833)
;; The three rules above all require type: (type_identifier), so a member whose
;; type carries template arguments is a template_type and matched NONE of them —
;; the field got no type binding at all, and every call through it lost its edge
;; in BOTH spellings (repo.save() and this->repo.save()), while the same type in
;; a LOCAL resolved fine because the local declaration rules gained their
;; template_type variant long ago (see "Covers: List<User> users;" above).
;; These three mirror the three above, one per declarator shape. Written as
;; separate patterns rather than one alternation: a node-type alternation in a
;; field position is the tree-sitter 0.21 hazard this repo has been bitten by
;; before.
(field_declaration
  type: (template_type) @type-binding.type
  declarator: (field_identifier) @type-binding.name) @type-binding.field

;; Generic field, pointer: Repo<User>* repo;
(field_declaration
  type: (template_type) @type-binding.type
  declarator: (pointer_declarator
    declarator: (field_identifier) @type-binding.name)) @type-binding.field

;; Generic field, reference: Repo<User>& repo;
(field_declaration
  type: (template_type) @type-binding.type
  declarator: (reference_declarator
    (field_identifier) @type-binding.name)) @type-binding.field

;; ─── Field type, QUALIFIED: ns::Address addr; std::vector<Item> items; ─
;; The six rules above require the type node to BE a type_identifier or a
;; template_type, and a qualified member type is NEITHER: tree-sitter-cpp parses
;; ns::Address as a qualified_identifier WRAPPING the type_identifier, and
;; std::vector<Item> as one wrapping the template_type. So every qualified
;; member — generic or not — matched none of the six and bound nothing, which
;; covers the commonest member spellings in real C++ (std::string, std::mutex,
;; std::vector<T>, ns::Config).
;;
;; ONE PATTERN PER DECLARATOR SHAPE, MATCHING THE OUTER qualified_identifier,
;; and that is the whole design. A tree-sitter query cannot match a node at
;; arbitrary nesting depth, and a::b::c::Repo<User> nests one
;; qualified_identifier per qualifier — so enumerating the inner node instead
;; costs 3 patterns per depth per genericity and STILL ends at whatever depth
;; the last author enumerated (that boundary was real: depth 3 was uncaptured).
;; Matching the outer node is depth-agnostic and genericity-agnostic, and it is
;; a single node type in the field position, not an alternation — the
;; tree-sitter 0.21 hazard this repo has been bitten by before.
;;
;; For a GENERIC member the QUALIFIER IS THEN DROPPED, by cppQualifiedTail in
;; interpret.ts, not here. resolveClassBindingForName's template-argument match
;; (the one that prefers a Repo<User> specialization over the primary Repo<T>)
;; looks up the BASE name, and C++ indexes ns::Repo under Repo, so only the tail
;; reaches it. A NON-GENERIC member keeps its qualifier and resolves through the
;; qualifier-aware route (ScopeResolver.resolveQualifiedTypeSpellings): its tail
;; bound the NEAREST same-named class, which inside a namespace declaring its
;; own Config made a::Config cfg; type cfg as that one. A qualified spelling
;; that names no workspace class (std::string with no namespace std in the
;; repo) binds nothing and emits nothing.
;;
;; Like the six above, each requires the declarator to reach the field_identifier
;; DIRECTLY, so a method whose return type is qualified (ns::Thing method();)
;; still captures no field — a function_declarator sits in between and none of
;; these match it. Same for a function-pointer member, a using/typedef alias, a
;; friend declaration and an operator declaration.
(field_declaration
  type: (qualified_identifier) @type-binding.type
  declarator: (field_identifier) @type-binding.name) @type-binding.field

;; Qualified field, pointer: ns::Address* addr; std::unique_ptr<Repo>* repo;
(field_declaration
  type: (qualified_identifier) @type-binding.type
  declarator: (pointer_declarator
    declarator: (field_identifier) @type-binding.name)) @type-binding.field

;; Qualified field, reference: ns::Address& addr; std::vector<Item>& items;
(field_declaration
  type: (qualified_identifier) @type-binding.type
  declarator: (reference_declarator
    (field_identifier) @type-binding.name)) @type-binding.field

;; ─── References — constructor calls (new Foo()) ─────────────────────
(new_expression
  type: (type_identifier) @reference.name) @reference.call.constructor

;; Constructor call with qualified type: new ns::Foo()
(new_expression
  type: (qualified_identifier
    name: (type_identifier) @reference.name)) @reference.call.constructor

;; ─── References — free calls ────────────────────────────────────────
(call_expression
  function: (identifier) @reference.name) @reference.call.free

;; ─── References — qualified calls (Namespace func or Class method) ───
;; Capture the LHS of scope-resolution as the explicit receiver so
;; qualified static member calls route through receiver-bound-calls
;; Case 2 (class-name receiver) path. Without the receiver capture,
;; qualified calls have no explicit receiver and class methods cannot
;; resolve through receiver-bound paths.
(call_expression
  function: (qualified_identifier
    scope: (_) @reference.receiver
    name: (identifier) @reference.name)) @reference.call.qualified

;; Nested qualified receivers have one qualified_identifier per component.
;; An explicit template argument wraps the final identifier in template_function.
(call_expression
  function: (qualified_identifier
    name: [(qualified_identifier) (template_function)]) @reference.qualified-name) @reference.call.qualified

;; ::make() names a function of the global namespace.
(call_expression
  function: (qualified_identifier
    !scope
    name: (identifier)) @reference.qualified-name) @reference.call.qualified

;; ─── References — member calls (obj.method() / ptr->method()) ───────
(call_expression
  function: (field_expression
    argument: (_) @reference.receiver
    field: [
      (field_identifier) @reference.name
      (qualified_identifier) @reference.qualified-name
      (template_method) @reference.qualified-name
      (dependent_name (template_method) @reference.qualified-name)
    ])) @reference.call.member

;; Conservative operator-call support (#1636): model a + b as a
;; member-style operator+ lookup, and lhs << rhs as a free
;; operator<< lookup. Free operator+(T,T), member operator<<, and
;; complex operand expressions remain false negatives for now.
;; Built-in operators remain unresolved because no user-defined
;; operator target exists.
(binary_expression
  left: (_) @reference.receiver
  operator: "+" @reference.operator
  right: (_)) @reference.call.member

(binary_expression
  left: (_)
  operator: "<<" @reference.operator
  right: (_)) @reference.call.free

;; ─── References — template calls (func<T>()) ────────────────────────
(call_expression
  function: (template_function
    name: (identifier) @reference.name)) @reference.call.free

;; ─── References — field reads ───────────────────────────────────────
(field_expression
  argument: (_) @reference.receiver
  field: (field_identifier) @reference.name) @reference.read

;; ─── References — field writes (assignment) ─────────────────────────
(assignment_expression
  left: (field_expression
    argument: (_) @reference.receiver
    field: (field_identifier) @reference.name)) @reference.write
`;

let _parser: Parser | null = null;
let _query: Parser.Query | null = null;

export function getCppParser(): Parser {
  if (_parser === null) {
    _parser = new Parser();
    _parser.setLanguage(CPP as Parameters<Parser['setLanguage']>[0]);
  }
  return _parser;
}

export function getCppScopeQuery(): Parser.Query {
  if (_query === null) {
    _query = new Parser.Query(CPP as Parameters<Parser['setLanguage']>[0], CPP_SCOPE_QUERY);
  }
  return _query;
}
