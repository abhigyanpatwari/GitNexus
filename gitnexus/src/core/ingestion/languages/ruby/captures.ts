import type { Capture, CaptureMatch, NameClaim } from 'gitnexus-shared';
import { makeScopeId } from 'gitnexus-shared';
import { recordRubyMemberDispatch } from './member-dispatch.js';
import {
  findChild,
  nodeIfType,
  nodeToCapture,
  syntheticCapture,
  walkNamedTree,
  type SyntaxNode,
} from '../../utils/ast-helpers.js';
import { getRubyParser, getRubyScopeQuery } from './query.js';
import { rubySuperCalls } from './super-calls.js';
import { recordRubyCacheHit, recordRubyCacheMiss } from './cache-stats.js';
import { synthesizeRubyReceiverBinding, findEnclosingClassOrModule } from './receiver-binding.js';
import { getTreeSitterBufferSize } from '../../constants.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { splitQualifiedName } from '../../utils/qualified-name.js';
import { encodeMarker } from '../../utils/heritage-marker.js';
import { synthesizeCallableFlowCaptures } from '../../utils/callable-flow-captures.js';
import { synthesizeReceiverChainCapture } from '../../utils/receiver-chain-captures.js';
import { classifyUntypedMethodReturn } from '../../utils/untyped-method-return.js';

const RUBY_NESTED_SCOPE_TYPES = new Set([
  'method',
  'singleton_method',
  'lambda',
  'class',
  'module',
  'singleton_class',
]);

function rubyEnclosingClassName(fnNode: SyntaxNode): string | undefined {
  const lexicalOwner = findEnclosingClassOrModule(fnNode);
  return lexicalOwner?.type === 'class' ? lexicalOwner.childForFieldName('name')?.text : undefined;
}

function attachRubyQualifiedType(
  captures: Record<string, Capture>,
  nodes: Readonly<Record<string, SyntaxNode>>,
): void {
  const anchor = captures['@declaration.class'] ?? captures['@declaration.trait'];
  if (!anchor) return;
  const name = nodes[anchor.name]?.childForFieldName('name');
  if (name?.type !== 'scope_resolution') return;
  let qualifier = name.childForFieldName('scope');
  while (qualifier?.type === 'scope_resolution') qualifier = qualifier.childForFieldName('scope');
  if (qualifier && qualifier.type !== 'constant') return;
  captures[anchor.name] = {
    ...anchor,
    declaration: { qualifiedName: buildEnclosingQualifiedName(name) },
  };
}

function rubyReturnValue(expr: SyntaxNode): SyntaxNode {
  let value = expr;
  while (value.type === 'parenthesized_statements' && value.namedChildCount === 1) {
    const inner = value.namedChild(0);
    if (!inner) break;
    value = inner;
  }
  return value;
}

function rubyConstructsOwner(expr: SyntaxNode, fnNode: SyntaxNode): boolean {
  if (expr.type !== 'call' || expr.childForFieldName('method')?.text !== 'new') return false;
  const receiver = expr.childForFieldName('receiver');
  if (!receiver || (receiver.type !== 'constant' && receiver.type !== 'scope_resolution'))
    return false;
  const name = rubyEnclosingClassName(fnNode);
  if (!name) return false;
  if (receiver.text === name) return true;
  // Compare the entire namespace. A different module may define the same leaf.
  return splitQualifiedName(receiver.text).join('.') === buildEnclosingQualifiedName(fnNode);
}

function classifyRubyUntypedMethodReturn(fnNode: SyntaxNode) {
  if (!isRubyLexicalMethod(fnNode)) return 'unknown';
  const body = fnNode.childForFieldName('body');
  return (
    classifyUntypedMethodReturn(body, {
      nestedScopeTypes: RUBY_NESTED_SCOPE_TYPES,
      returnNodeType: 'return',
      allowImplicitLastExpr: true,
      unwrapReturnExpr: (ret) => {
        const argList = ret.namedChild(0);
        if (argList?.type !== 'argument_list') return argList;
        return argList.namedChildCount === 1 ? argList.namedChild(0) : null;
      },
      isSelfExpr: (expr) => rubyReturnValue(expr).type === 'self',
      isSelfConstructionExpr: (expr) => rubyConstructsOwner(rubyReturnValue(expr), fnNode),
      isSuperCallExpr: (expr) => {
        const value = rubyReturnValue(expr);
        return (
          value.type === 'super' ||
          (value.type === 'call' && value.childForFieldName('method')?.type === 'super')
        );
      },
      aliasName: (expr) => (expr.type === 'identifier' ? expr.text : undefined),
      parseSimpleAssignment: (stmt) => {
        if (stmt.type !== 'assignment') return null;
        const left = stmt.childForFieldName('left');
        if (left?.type !== 'identifier') return null;
        return { targetName: left.text, valueNode: stmt.childForFieldName('right') };
      },
    }) ?? 'unknown'
  );
}

const FUNCTION_NODE_TYPES = ['method', 'singleton_method'] as const;
const HERITAGE_CALL_NAMES: ReadonlySet<string> = new Set(['include', 'extend', 'prepend']);
const ATTR_CALL_NAMES: ReadonlySet<string> = new Set([
  'attr_accessor',
  'attr_reader',
  'attr_writer',
]);

const RUBY_CALLABLE_CAPTURE_OPTIONS = {
  functionNodeTypes: new Set(['method', 'singleton_method', 'lambda']),
  callNodeTypes: new Set(['call']),
  parameterListNodeTypes: new Set(['method_parameters', 'argument_list']),
  parameterNodeTypes: new Set([
    'identifier',
    'optional_parameter',
    'splat_parameter',
    'hash_splat_parameter',
    'block_parameter',
  ]),
  bindingNodeTypes: new Set(['assignment']),
  assignmentNodeTypes: new Set(['assignment', 'operator_assignment']),
  identifierNodeTypes: new Set([
    'identifier',
    'constant',
    'instance_variable',
    'class_variable',
    'global_variable',
  ]),
  functionScopedValueBindings: true,
  callableProtocolMethods: new Set(['call']),
  // A Ruby `call` holds its arguments in its own `arguments` field; one
  // without it (`run_with do … end`, `items.each { … }`, `obj.run`) passes
  // none. Left to the generic fallback, a call with no list searches its
  // whole subtree and takes the first NESTED list as its own: a block's call
  // (`run_with do helper(cb) end` passed `cb` to `run_with`), a receiver
  // chain's inner call (`a.b(cb).c`), a nested `def`'s parameters, and the
  // arity of an invoke (`proc { helper(1) }.call` counted one argument). That
  // search also cost O(block size) per call, O(depth^2) over a nest of blocks.
  extractCallArguments: (call: SyntaxNode) =>
    call.childForFieldName('arguments') === null ? [] : undefined,
  // A bare receiver-less identifier in value position is a method CALL in
  // Ruby (`action = process` stores process's RETURN value) — only explicit
  // reference forms (method(:x), &:x, lambda/proc) reference the callable.
  bareNamesAreCalls: true,
  valueAlternatives: (node: SyntaxNode) => rubyValueAlternatives(node),
  extractCallableReference: (node: SyntaxNode) => {
    if (node.type !== 'call') return undefined;
    const method = node.childForFieldName('method');
    if (method?.text !== 'method' && method?.text !== 'public_method') return undefined;
    const args = node.childForFieldName('arguments');
    const symbol = args?.namedChildren.find(
      (child): child is SyntaxNode => child !== null && child.type === 'simple_symbol',
    );
    if (symbol === undefined) return undefined;
    const name = symbol.text.replace(/^:/, '');
    return name.length === 0 ? undefined : { name, anchor: symbol };
  },
} as const;

/**
 * Branches of a statement-bodied `if` / `unless` / `elsif` (#3354). They field
 * `condition` / `consequence` / `alternative` like a ternary, but their
 * branches are `then` / `else` STATEMENT LISTS, so the shared ternary rule
 * would dig an identifier out of whichever statement it found (`g = h; 0`
 * flowed `h`, although the branch evaluates to `0`). A branch holding one
 * statement is that statement's value. A longer branch is skipped: it adds
 * no alternative, while the other branches still flow. Every alternative
 * emitted is a value the conditional really evaluates to, so skipping cannot
 * add an edge. It only drops the skipped branch's own value. The `elsif`
 * chain is walked here, so one multi-statement `elsif` no longer hides the
 * branches after it. When no branch is a single statement, the whole
 * conditional stays one opaque source. The `c ? a : b` ternary
 * (`conditional`) is left to the shared rule.
 */
function rubyValueAlternatives(node: SyntaxNode): readonly SyntaxNode[] | undefined {
  if (node.type !== 'if' && node.type !== 'unless' && node.type !== 'elsif') return undefined;
  const branches: SyntaxNode[] = [];
  for (let link: SyntaxNode | null = node; link !== null; ) {
    const consequence: SyntaxNode | null = link.childForFieldName('consequence');
    const alternative: SyntaxNode | null = link.childForFieldName('alternative');
    link = alternative?.type === 'elsif' ? alternative : null;
    for (const branch of [consequence, link === null ? alternative : null]) {
      if (branch === null) continue;
      const statements = branch.namedChildren.filter(
        (child): child is SyntaxNode => child !== null && child.type !== 'comment',
      );
      const [statement] = statements;
      if (statements.length === 1 && statement !== undefined) branches.push(statement);
    }
  }
  return branches.length > 0 ? branches : [node];
}

/**
 * Build the full `.`-joined qualified owner name for a heritage/attr call by
 * walking ALL enclosing class/module ancestors (not just the immediate one),
 * so a same-tail nested owner (`module Outer; class Inner`) is keyed by its
 * full path `Outer.Inner` instead of the bare tail `Inner` — which otherwise
 * collapses both same-tail owners onto one `__heritage__`/`__property__` marker
 * key (last-wins) and cross-wires their mixin / attr_accessor edges (#1982).
 * Handles the compact `class Outer::Inner` form (name is a `scope_resolution`)
 * via the shared normalizer, so the marker owner byte-matches the resolution
 * def's `qualifiedName`. Returns undefined when there is no enclosing class/module.
 */
function buildEnclosingQualifiedName(callNode: SyntaxNode): string | undefined {
  const segments: string[] = [];
  let current: SyntaxNode | null = callNode.parent;
  while (current !== null) {
    if (current.type === 'class' || current.type === 'module') {
      const nameNode = current.childForFieldName('name');
      if (nameNode !== null) segments.unshift(...splitQualifiedName(nameNode.text));
    }
    // Stop at the file root — nothing above `program` contributes a Ruby
    // class/module scope segment (#1982 perf; avoids walking to the very top
    // for every heritage/attr call).
    if (current.type === 'program') break;
    current = current.parent;
  }
  return segments.length > 0 ? segments.join('.') : undefined;
}

/**
 * Does this `@ivar` write land on an INSTANCE of the enclosing LEXICAL class?
 *
 * In Ruby an instance variable belongs to whatever `self` is at the point of
 * the write, so this is really a question about `self`, and `self` is an
 * instance of the enclosing lexical class only inside an ordinary `def` whose
 * own definition site is that class's body. Every other arrangement writes an
 * ivar some instance of this class will never see:
 *
 *   class C
 *     @shared = Outer.new        # class body:       self == C
 *     def self.build             # singleton_method: self == C
 *       @pool = Outer.new
 *     end
 *     class << self              # singleton_class:  self == C
 *       def warm; @cache = Outer.new; end
 *     end
 *     Other.class_eval do        # block receiver:   self == Other
 *       def warm; @far = Outer.new; end
 *     end
 *     other.instance_eval { @alien = Outer.new }   # self == other
 *     def run; @pool.inner; end  # reads nil — @pool was never set on an instance
 *   end
 *
 * So the walk stops on the FIRST ancestor that decides who `self` is, and
 * answers true only for an ordinary `method` reached without crossing any
 * boundary that could have moved `self` elsewhere. `method` alone is NOT
 * sufficient — a `def` nested in a `class << self` body, or in a `class_eval`
 * block, is reached through a `method` node first — hence the flag rather than
 * an early return (#2807).
 *
 * ── WHY BLOCKS ARE A HARD STOP, WITHOUT LOOKING AT THE CALL THEY BELONG TO ──
 *
 * A block is the one construct whose `self` (and whose "default definee", the
 * class a `def` inside it attaches to) is chosen by its RECEIVER, not by its
 * syntax. `Foo.class_eval do … end`, `Class.new do … end`, `Struct.new(:x) do …
 * end`, `Data.define(:x) do … end`, `Module.new`, `refine`, `define_method`,
 * `instance_eval`, `instance_exec`, `module_eval` and `class_exec` all rebind
 * it; `[1].each do … end` does not.
 *
 * Telling those apart would need an enumeration of every method that rebinds a
 * block's `self`, and that set is OPEN: any user-defined method can do it to a
 * block it merely receives —
 *
 *   def helper(&blk) = Foo.class_eval(&blk)
 *   helper { def warm; @far = Outer.new; end }   # attaches to Foo, not here
 *
 * — so no allow-list of "safe" call names is sound, and a deny-list of known
 * rebinders is exactly the incomplete enumeration that produced this bug. The
 * only complete answer available from the block's own syntax is that ownership
 * is unprovable, so every block boundary is a stop. That over-discards a plain
 * `each`/`tap` block, whose `self` really is the instance; per the safety
 * doctrine (see `scope-resolution/passes/compound-receiver.ts`) a missed edge is
 * the acceptable cost and a fabricated edge on the wrong class is not.
 *
 * A `class` / `module` keyword nested INSIDE a block still terminates the walk
 * with a true answer, and correctly so: that keyword sets the definee lexically
 * no matter what surrounds it, so `Class.new do class Inner; def m; @a = …`
 * writes a real `Inner` instance field.
 *
 * ── FORMS THAT CANNOT REACH HERE AT ALL ────────────────────────────────────
 *
 * `obj.instance_variable_set(:@a, Outer.new)` is a `call`, not an `assignment`,
 * and `Foo.class_eval "def warm; @a = Outer.new; end"` hides its body in a
 * `string` node. Neither parses into the `(assignment left: (instance_variable)
 * …)` pattern in query.ts, so neither ever produces the marker this gate reads.
 *
 * Deliberately conservative. A write this returns false for simply binds no
 * type at all, which costs at most a missed edge; returning true too eagerly
 * invents a call from a receiver that is always nil.
 */
function isRubyInstanceIvarWrite(ivarNode: SyntaxNode | undefined): boolean {
  if (ivarNode === undefined) return false;
  let insideMethodBody = false;
  for (let ancestor = ivarNode.parent; ancestor !== null; ancestor = ancestor.parent) {
    switch (ancestor.type) {
      // `def self.x` / `def obj.x`, and `class << self` / `class << obj`.
      case 'singleton_method':
      case 'singleton_class':
        return false;
      // Every block body: `do … end` and `{ … }` are the only two the grammar
      // produces. `lambda` (`->`) always wraps its body in one of them, so it
      // can never be the first boundary today — it is listed because the
      // boundary IS the lambda, and a grammar change must not silently
      // un-guard it.
      case 'do_block':
      case 'block':
      case 'lambda':
        return false;
      // `BEGIN { … }` / `END { … }` are program-level bodies whose execution is
      // relocated out of the enclosing method (before the program, and at exit);
      // Ruby warns when they appear in a method body at all. Rather than assert
      // whose `self` runs them, the doctrine applies: unprovable, so discard.
      // Reachable — tree-sitter parses `END { @a = Outer.new }` inside a `def`
      // as an `end_block` under that method's body.
      case 'begin_block':
      case 'end_block':
        return false;
      case 'method':
        insideMethodBody = true;
        break;
      // The owning body. Reaching it without crossing any of the boundaries
      // above means the write is an instance write exactly when a `def` body
      // enclosed it.
      case 'class':
      case 'module':
      case 'program':
        return insideMethodBody;
      // Everything else is control flow that cannot move `self`: `if`/`unless`
      // (`then`), `case`/`when`, `while`, `for`/`do`, `begin`/`rescue`/`ensure`.
      default:
        break;
    }
  }
  return false;
}

/** Whether an ordinary `def` has a provable lexical class/module definee. */
function isRubyLexicalMethod(node: SyntaxNode): boolean {
  if (node.type !== 'method') return false;
  for (let ancestor = node.parent; ancestor !== null; ancestor = ancestor.parent) {
    switch (ancestor.type) {
      // Singleton bodies choose a different definee. A block's receiver can
      // also rebind it, including through user helpers (see the ivar gate).
      case 'singleton_method':
      case 'singleton_class':
      case 'do_block':
      case 'block':
      case 'lambda':
      case 'begin_block':
      case 'end_block':
        return false;
      case 'class':
      case 'module':
      case 'program':
        return true;
    }
  }
  return false;
}

// ─── Bare identifier reads (RUBY-04) ──────────────────────────────────────
//
// `(body_statement (identifier)) @reference.call.free` captures a receiver-
// less, paren-less name that is a statement of its own as a zero-arity call.
// Ruby decides that question LEXICALLY: the name is a variable read when a
// formal parameter, a block parameter or an assignment seen earlier in the
// enclosing scope has bound it, and a method call otherwise (`target()`,
// `self.target` and `target arg` call the method regardless). Emitting the
// call for a bound name produced `run → Host#target` for
// `def target; end; def run(target); target; end` — a wrong edge, not a
// missing one — so the capture is dropped when the name is bound.
//
// Scopes, from tree-sitter-ruby: a `method` / `singleton_method` body sees
// its own parameters and nothing outside itself; a `block` / `do_block` /
// `lambda` body sees its own parameters (and `|x; y|` block locals) plus
// every enclosing scope's names; `class` / `module` / `singleton_class` /
// `program` bodies hold their own locals and close the walk. Every binding
// is POSITIONAL: it counts only when it starts before the read. Ruby registers
// a local when the parser passes its assignment (`target; target = 1` still
// calls) and a parameter when it passes the parameter's NAME, left to right —
// so a default expression sees the parameters declared before it and the
// parameter it belongs to (`def run(target = … target …)` reads the nil local,
// a circular reference), but not a later one (`def run(x = … target …,
// target: nil)` calls the method). A nested scope's bindings never leak out
// (a block's `|target|` or its `target = a` is invisible after the block, so
// a bare `target` there is a call again). A header expression Ruby evaluates
// in the ENCLOSING scope — a singleton method's receiver (`def (target =
// x).run`), a class's or module's name expression (`class (target =
// Object)::Inner`), a class's superclass, a `class << value` value — binds in
// that enclosing scope, not in the body, and a read inside such a header is
// answered by the enclosing scope. A `BEGIN { … }` / `END { … }` body shares
// the locals of the scope around it, so it is neither a scope nor a boundary.
// A pattern's expression parts (a string / regex / symbol / subshell
// `interpolation`, a `lambda` pattern's parameters, a `^pin`) are not binding
// positions, and neither is a hash argument that tree-sitter-ruby parses as a
// pattern match (`put !x => target`).
//
// One place where source order is not parse order: Ruby lexes a heredoc body
// when it reaches the body's `<<~EOS` token, before the rest of that line. A
// read inside a body is therefore compared as if it sat at its opener: what
// was bound before the token (a parameter, an earlier local, an earlier part
// of the line, an earlier body of the same line) makes it a read, while an
// assignment later on the opener line has not happened yet — in
// `other(<<~EOS, target = 1)` a read inside the body is a call.
//
// Each scope's bindings are indexed once per file at their earliest parse
// position and cached by scope node id, and every read of the file is
// classified in one walk that carries the bindings of the open scope chain
// down the tree (`rubyBoundReadIds`), so the check costs O(file) however deep
// blocks nest. Files with heredocs also get a parse-order index: their bodies
// belong at the opener, including when the opener's method or block closes
// before the physical body. Both binding collection and the read walk follow
// that same connection.

/**
 * Scopes whose body sees nothing bound outside them. `begin_block` /
 * `end_block` (`BEGIN { … }` / `END { … }`) are deliberately absent, and are
 * not open scopes either: they share the locals of the scope around them
 * (Ruby's own example shares one local across `BEGIN`, `END` and the
 * program), so an assignment inside one binds the enclosing scope and a read
 * inside one sees it. (The ivar walker's `self` boundary is a different
 * question.)
 */
const RUBY_CLOSED_LOCAL_SCOPES: ReadonlySet<string> = new Set([
  'method',
  'singleton_method',
  'class',
  'module',
  'singleton_class',
  'program',
]);

/**
 * Header fields of a scope node that Ruby evaluates in the ENCLOSING scope:
 * a `singleton_method`'s receiver (`object`), a `class`'s `name` and
 * `superclass`, a `module`'s `name`, a `singleton_class`'s `value`. Their
 * bindings belong to the scope that contains the header, never to the body.
 * A plain constant name binds nothing; only an expression such as
 * `class (target = Object)::Inner` does.
 */
const RUBY_SCOPE_HEADER_FIELDS: ReadonlyMap<string, readonly string[]> = new Map([
  ['singleton_method', ['object']],
  ['class', ['name', 'superclass']],
  ['module', ['name']],
  ['singleton_class', ['value']],
]);

/** The header-field children of `node`, when it is a scope kind that has them. */
function rubyScopeHeaderNodes(node: SyntaxNode): SyntaxNode[] {
  const fields = RUBY_SCOPE_HEADER_FIELDS.get(node.type);
  if (fields === undefined) return [];
  const out: SyntaxNode[] = [];
  for (const field of fields) {
    const child = node.childForFieldName(field);
    if (child !== null) out.push(child);
  }
  return out;
}

/** Scopes whose body also sees every enclosing scope's bindings. */
const RUBY_OPEN_LOCAL_SCOPES: ReadonlySet<string> = new Set(['block', 'do_block', 'lambda']);

/**
 * Nodes that bind a local name at a position seen before the rest of the
 * scope, with the field holding the binding target: `assignment` /
 * `operator_assignment` `left` (`target = …`, `a, target = …`, `target ||= …`),
 * `for` `pattern`, `rescue` `variable` (`rescue => target`), and the patterns
 * of `case … in`, `expr => pattern` and `expr in pattern`.
 */
const RUBY_LOCAL_BINDING_SITES: ReadonlyMap<string, string> = new Map([
  ['assignment', 'left'],
  ['operator_assignment', 'left'],
  ['for', 'pattern'],
  ['rescue', 'variable'],
  ['in_clause', 'pattern'],
  ['match_pattern', 'pattern'],
  ['test_pattern', 'pattern'],
]);

/** Containers an assignment / `for` / `rescue` target passes through to the names it binds. */
const RUBY_LHS_CONTAINERS: ReadonlySet<string> = new Set([
  'left_assignment_list',
  'destructured_left_assignment',
  'rest_assignment',
  'exception_variable',
]);

/** Name → earliest parse position at which one scope binds it. */
export type RubyScopeBindings = ReadonlyMap<string, number>;
/**
 * `site` is the `assignment` / `operator_assignment` node when the name is its
 * whole target (`target = …`, `target ||= …`), the one shape whose assigned
 * value says what the local holds.
 */
type RubyBindingVisitor = (name: string, start: number, site?: SyntaxNode) => void;

/** One written binding of a local: where the name is written, and by which plain assignment. */
interface RubyLocalDeclaration {
  readonly name: string;
  readonly start: number;
  readonly site: SyntaxNode | null;
  /** Written in a nested block to a local or parameter of the scope that lists it. */
  readonly captured?: boolean;
}

/**
 * Names a `method_parameters` / `block_parameters` / `lambda_parameters` node
 * declares, each at its NAME node's offset. Optional, keyword, splat,
 * hash-splat and block parameters carry the name in a `name` field; a
 * destructured parameter `(a, b)` nests plain identifiers; block locals
 * (`|x; target|`) are plain identifiers too. A default VALUE is an
 * expression, not a declared name.
 */
function collectRubyParameterNames(paramsNode: SyntaxNode | null, visit: RubyBindingVisitor): void {
  if (paramsNode === null) return;
  for (let i = 0; i < paramsNode.namedChildCount; i++) {
    const child = paramsNode.namedChild(i);
    if (child === null) continue;
    if (child.type === 'identifier') {
      visit(child.text, child.startIndex);
    } else if (child.type === 'destructured_parameter') {
      collectRubyParameterNames(child, visit);
    } else {
      const name = child.childForFieldName('name');
      if (name !== null && name.type === 'identifier') visit(name.text, name.startIndex);
    }
  }
}

/**
 * Names an assignment-like target binds itself (not a receiver it writes
 * into), each at ITS OWN offset: in `a[… target …], target = …` the first
 * target's subscript is parsed before the second target declares the name,
 * so a bare read there is still a call.
 */
function collectRubyLhsNames(target: SyntaxNode, visit: RubyBindingVisitor): void {
  if (target.type === 'identifier') {
    visit(target.text, target.startIndex);
    return;
  }
  if (!RUBY_LHS_CONTAINERS.has(target.type)) return;
  for (let i = 0; i < target.namedChildCount; i++) {
    const child = target.namedChild(i);
    if (child !== null) collectRubyLhsNames(child, visit);
  }
}

/**
 * Pattern nodes whose named children are themselves patterns (tree-sitter-
 * ruby `_pattern_top_expr_body` / `_pattern_expr` / `_pattern_expr_basic`).
 * Everything else a pattern position can hold is a VALUE, not a binding
 * position: literals, `string` / `regex` / `delimited_symbol` / `subshell` /
 * heredoc bodies (whose `interpolation` holds expressions), a `lambda` (its
 * parameters are its own), a `^target` / `^(expr)` pin, a `constant` /
 * `scope_resolution` (also the `class` field of an array / find / hash
 * pattern), and ranges. `keyword_pattern`, `as_pattern`, `splat_parameter`
 * and `hash_splat_parameter` are handled by name below.
 */
const RUBY_PATTERN_CONTAINERS: ReadonlySet<string> = new Set([
  'array_pattern',
  'find_pattern',
  'hash_pattern',
  'alternative_pattern',
  'parenthesized_pattern',
]);

/**
 * Names a `case … in` / `=>` / `in` pattern binds, each where it is written.
 * Only true binding positions count (`RUBY_PATTERN_CONTAINERS`); an
 * expression nested in a pattern — `"x#{target}"`, `/#{target}/`,
 * `->(target) { }`, `^(target)` — reads or declares nothing in the enclosing
 * scope.
 */
function collectRubyPatternNames(pattern: SyntaxNode, visit: RubyBindingVisitor): void {
  switch (pattern.type) {
    case 'identifier':
      visit(pattern.text, pattern.startIndex);
      return;
    case 'keyword_pattern': {
      const value = pattern.childForFieldName('value');
      if (value !== null) {
        collectRubyPatternNames(value, visit);
        return;
      }
      // `{target:}` — a key with no value binds a local of the key's name.
      // The quoted form `{"target":}` binds the string's content; a key with
      // interpolation is a SyntaxError in a pattern and binds nothing here.
      const key = pattern.childForFieldName('key');
      if (key === null) return;
      if (key.type === 'string') {
        const content = key.namedChildCount === 1 ? key.namedChild(0) : null;
        if (content !== null && content.type === 'string_content') {
          visit(content.text, key.startIndex);
        }
        return;
      }
      visit(key.text.replace(/:$/, ''), key.startIndex);
      return;
    }
    case 'as_pattern': {
      const bound = pattern.childForFieldName('name');
      if (bound !== null) visit(bound.text, bound.startIndex);
      const value = pattern.childForFieldName('value');
      if (value !== null) collectRubyPatternNames(value, visit);
      return;
    }
    case 'splat_parameter':
    case 'hash_splat_parameter': {
      const bound = pattern.childForFieldName('name');
      if (bound !== null) visit(bound.text, bound.startIndex);
      return;
    }
    default: {
      // Only a pattern CONTAINER is entered; a value (literal, string with
      // interpolation, regex, lambda, pin, constant, range) binds nothing.
      if (!RUBY_PATTERN_CONTAINERS.has(pattern.type)) return;
      for (let i = 0; i < pattern.namedChildCount; i++) {
        const child = pattern.namedChild(i);
        if (child !== null) collectRubyPatternNames(child, visit);
      }
    }
  }
}

/** Containers whose elements are arguments, where Ruby reads `key => value` as a hash pair. */
const RUBY_ARGUMENT_CONTAINERS: ReadonlySet<string> = new Set([
  'argument_list',
  'array',
  'element_reference',
]);

/**
 * Whether a `match_pattern` / `test_pattern` node is tree-sitter-ruby's
 * reading of a hash argument. The grammar parses `s.put !x => target` as
 * `argument_list (unary operand: (match_pattern …))` with no ERROR node (also
 * `put :a, -x => target`, `[!x => target]`, `s[!x => target]`), while Ruby
 * reads the hash `{ !x => target }`, which binds nothing. A rightward pattern
 * match is a statement, so climbing through the `unary` wrappers and landing
 * in an argument container means it is an association; the statement
 * `!x => target` (its `unary` sits in a statement list) still binds.
 */
function rubyPatternMatchIsHashArgument(node: SyntaxNode): boolean {
  let container = node.parent;
  while (container !== null && container.type === 'unary') container = container.parent;
  return container !== null && RUBY_ARGUMENT_CONTAINERS.has(container.type);
}

/**
 * Names bound at the binding site of a `RUBY_LOCAL_BINDING_SITES` node, each
 * at the offset where it is WRITTEN. That is the one rule Ruby's parser
 * follows: a local exists from the point its name appears in a binding
 * position, so anything parsed before that point — an earlier target's
 * subscript, the value of a rightward `=>` / `in` pattern — still calls.
 */
function collectRubyBindingSiteNames(node: SyntaxNode, visit: RubyBindingVisitor): void {
  const field = RUBY_LOCAL_BINDING_SITES.get(node.type);
  if (field === undefined) return;
  const site = node.childForFieldName(field);
  if (site === null) return;
  switch (node.type) {
    case 'assignment':
    case 'operator_assignment':
      if (site.type === 'identifier') visit(site.text, site.startIndex, node);
      else collectRubyLhsNames(site, visit);
      return;
    case 'for':
    case 'rescue':
      collectRubyLhsNames(site, visit);
      return;
    case 'match_pattern':
    case 'test_pattern':
      if (rubyPatternMatchIsHashArgument(node)) return;
      // A rightward `value => pattern` / `value in pattern` parses the VALUE
      // before the pattern declares anything, so a bare read inside the value
      // (`[1].each do |a| target end => target`) is still a call.
      collectRubyPatternNames(site, visit);
      return;
    case 'in_clause':
      collectRubyPatternNames(site, visit);
      return;
    default:
      return;
  }
}

/**
 * Visits every binding one scope declares — its own parameters plus every
 * binding site inside it that is not inside a nested scope (whose locals do
 * not leak), plus the header expressions of nested scopes (evaluated here,
 * not in them), minus this scope's own header expressions (evaluated in ITS
 * enclosing scope) — each at the offset where the name is written.
 */
function forEachRubyScopeBinding(
  scope: SyntaxNode,
  visit: RubyBindingVisitor,
  heredocs: RubyHeredocLayout | null,
): void {
  collectRubyParameterNames(scope.childForFieldName('parameters'), visit);
  const ownHeaders = new Set(rubyScopeHeaderNodes(scope).map((n) => n.id));
  const pending: SyntaxNode[] = [];
  for (let i = 0; i < scope.namedChildCount; i++) {
    const child = scope.namedChild(i);
    if (child !== null && !ownHeaders.has(child.id)) pending.push(child);
  }
  while (pending.length > 0) {
    const node = pending.pop()!;
    // A physical body may be outside the scope that opened it. Only enter
    // it through its opener; otherwise its assignments leak into this scope.
    if (node.type === 'heredoc_body') continue;
    if (node.type === 'heredoc_beginning') {
      const body = heredocs?.bodies.get(node.id);
      if (body !== undefined) {
        for (const child of body.namedChildren) pending.push(child);
      }
      continue;
    }
    if (RUBY_CLOSED_LOCAL_SCOPES.has(node.type) || RUBY_OPEN_LOCAL_SCOPES.has(node.type)) {
      // A nested scope's bindings do not leak into this one — but its header
      // expressions run here.
      pending.push(...rubyScopeHeaderNodes(node));
      continue;
    }
    collectRubyBindingSiteNames(node, visit);
    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i);
      if (child !== null) pending.push(child);
    }
  }
}

/**
 * One scope's bindings keyed by name with the earliest parse position it binds
 * at. Built once per scope and cached for the file's capture pass.
 */
function rubyScopeBindings(
  scope: SyntaxNode,
  cache: Map<number, RubyScopeBindings>,
  heredocs: RubyHeredocLayout | null,
): RubyScopeBindings {
  const cached = cache.get(scope.id);
  if (cached !== undefined) return cached;
  const earliest = new Map<string, number>();
  const declarations: RubyLocalDeclaration[] = [];
  forEachRubyScopeBinding(
    scope,
    (name, start, site) => {
      declarations.push({ name, start, site: site ?? null });
      const position = heredocs === null ? start : heredocs.order.get(start);
      if (position === undefined) return;
      const prev = earliest.get(name);
      if (prev === undefined || position < prev) earliest.set(name, position);
    },
    heredocs,
  );
  cache.set(scope.id, earliest);
  let byScope = rubyDeclarationPositions.get(cache);
  if (byScope === undefined) rubyDeclarationPositions.set(cache, (byScope = new Map()));
  byScope.set(scope.id, declarations);
  return earliest;
}

/**
 * Every heredoc body paired with its opener, in one pass over the file's
 * bodies and openers. Ruby lexes a body as soon as it reaches that body's
 * `<<~EOS` token, so the opener is where the body's reads and bindings sit
 * in parse order.
 *
 * tree-sitter-ruby does not link a body to its opener. The bodies opened on
 * one line are contiguous siblings in token order (a run), and the first
 * starts at that line's end, so a body's index in its run picks its opener
 * among the `heredoc_beginning` nodes of the run's line that end before the
 * run. When the counts disagree, the run is left unpaired: guessing an
 * opener could assign a body's locals to another scope.
 *
 * Each body is placed in its run through one sibling step, and each run
 * finds its line's openers by binary search, so a line with H heredocs costs
 * O(H log H), not the O(H^2) of searching the run and the line per body.
 */
function rubyHeredocOpeners(
  root: SyntaxNode,
  physicalBodies: readonly SyntaxNode[],
): { bodies: Map<number, SyntaxNode>; openers: SyntaxNode[] } {
  // Openers by start row, in document order (so by increasing endIndex).
  const openersByRow = new Map<number, SyntaxNode[]>();
  for (const opener of root.descendantsOfType('heredoc_beginning')) {
    const row = opener.startPosition.row;
    let list = openersByRow.get(row);
    if (list === undefined) openersByRow.set(row, (list = []));
    list.push(opener);
  }
  // Runs of contiguous sibling bodies. Document order visits a run's members
  // in order (a body nested in another's interpolation comes between them,
  // but is never their sibling), so each body extends its previous sibling's run.
  const runOf = new Map<number, SyntaxNode[]>();
  const runs: SyntaxNode[][] = [];
  for (const body of physicalBodies) {
    const prev = body.previousNamedSibling;
    const run =
      prev !== null && prev.type === 'heredoc_body' && prev.endIndex === body.startIndex
        ? runOf.get(prev.id)
        : undefined;
    if (run === undefined) {
      const fresh = [body];
      runs.push(fresh);
      runOf.set(body.id, fresh);
    } else {
      run.push(body);
      runOf.set(body.id, run);
    }
  }
  const bodies = new Map<number, SyntaxNode>();
  const openers: SyntaxNode[] = [];
  for (const run of runs) {
    const [first] = run;
    const line = first === undefined ? undefined : openersByRow.get(first.startPosition.row);
    if (first === undefined || line === undefined) continue;
    // The line's openers that end before the run: a prefix of `line`.
    let lo = 0;
    let hi = line.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((line[mid]?.endIndex ?? Infinity) <= first.startIndex) lo = mid + 1;
      else hi = mid;
    }
    if (lo !== run.length) continue;
    run.forEach((body, i) => {
      const opener = line[i];
      if (opener === undefined) return;
      bodies.set(opener.id, body);
      openers.push(opener);
    });
  }
  return { bodies, openers };
}

/** The body of every heredoc whose opener is known, by opener id. */
export function rubyHeredocBodies(root: SyntaxNode): ReadonlyMap<number, SyntaxNode> {
  return rubyHeredocOpeners(root, root.descendantsOfType('heredoc_body')).bodies;
}

interface RubyHeredocLayout {
  /** Opener id → physical body. */
  bodies: ReadonlyMap<number, SyntaxNode>;
  /** Every opener that has a body, grouped by line in source order. */
  openers: readonly SyntaxNode[];
  /** Source offset → parse position, visiting a body at its opener. */
  order: ReadonlyMap<number, number>;
}

// Keyed by the capture pass's cache, so no tree survives that pass's lifetime.
const rubyHeredocLayouts = new WeakMap<Map<number, RubyScopeBindings>, RubyHeredocLayout | null>();

/**
 * Build the lexical connections and parse order once, only for files with
 * heredocs. An unmatched body is omitted: neither its reads nor its bindings
 * can prove a local read. Ordinary files continue to compare source offsets.
 */
function rubyHeredocLayout(
  root: SyntaxNode,
  cache: Map<number, RubyScopeBindings>,
): RubyHeredocLayout | null {
  const cached = rubyHeredocLayouts.get(cache);
  if (cached !== undefined) return cached;
  const physicalBodies = root.descendantsOfType('heredoc_body');
  if (physicalBodies.length === 0) {
    rubyHeredocLayouts.set(cache, null);
    return null;
  }
  const { bodies, openers } = rubyHeredocOpeners(root, physicalBodies);
  const order = new Map<number, number>();
  const pending = [root];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (node.type === 'heredoc_body') continue;
    if (!order.has(node.startIndex)) order.set(node.startIndex, order.size);
    const children = (bodies.get(node.id) ?? node).namedChildren;
    for (const child of children.reverse()) pending.push(child);
  }
  const layout = { bodies, openers, order };
  rubyHeredocLayouts.set(cache, layout);
  return layout;
}

/** One name's visibility on the scope chain open at a point of the bare-read walk. */
interface RubyVisibleBinding {
  /** The closed scope (method, class, …) whose chain this entry belongs to. */
  readonly chain: number;
  /** Earliest position the chain, from its closed scope down to here, binds the name at. */
  readonly earliest: number;
  /** Id of the scope node whose local the name is: a block that assigns a captured local keeps the outer owner. */
  readonly owner: number;
}

interface RubySelfContext {
  readonly inClass: boolean;
  methods: number;
  readonly parameters: Map<string, number>;
}

/** A scope frame of the bare-read walk: opened after its headers, closed after its body. */
interface RubyBareReadFrame {
  readonly scope: SyntaxNode;
  readonly closed: boolean;
  /** Set when the frame opens: the names it pushed and the chain it replaced. */
  names: RubyScopeBindings;
  outerChain: number;
  parameters: string[];
  outerSelf: RubySelfContext;
  outerCaller: SyntaxNode | null;
}

const NO_RUBY_BINDINGS: RubyScopeBindings = new Map();

type RubyBareReadStep =
  | { readonly kind: 'visit'; readonly node: SyntaxNode }
  | { readonly kind: 'open'; readonly frame: RubyBareReadFrame }
  | { readonly kind: 'close'; readonly frame: RubyBareReadFrame }
  | { readonly kind: 'self-open'; readonly frame: RubyBareReadFrame }
  | { readonly kind: 'self-close'; readonly frame: RubyBareReadFrame };

// Keyed by the capture pass's cache, so no tree survives that pass's lifetime.
const rubyBoundReads = new WeakMap<Map<number, RubyScopeBindings>, ReadonlySet<number>>();
const rubySelfReceivers = new WeakMap<Map<number, RubyScopeBindings>, ReadonlySet<number>>();
const rubyHeredocCallers = new WeakMap<
  Map<number, RubyScopeBindings>,
  ReadonlyMap<number, SyntaxNode>
>();
const rubyDeclarationPositions = new WeakMap<
  Map<number, RubyScopeBindings>,
  Map<number, RubyLocalDeclaration[]>
>();
// Keyed by scope node id: two wrappers of one node are not always identical.
const rubyLocalDeclarations = new WeakMap<
  Map<number, RubyScopeBindings>,
  Map<number, RubyLocalDeclaration[]>
>();

/**
 * The ids of every identifier in the file that names a parameter or local
 * bound before it on its scope chain, found in ONE walk of the tree. The
 * per-read alternative — climbing from each read through every enclosing
 * block to its method — costs O(reads x depth), O(depth^2) for a nest that
 * reads at every level; this walk costs O(file) however deep blocks nest.
 *
 * A read sees the scopes on its chain: each enclosing block / lambda, up to
 * and including the nearest method, class, module or program body. The walk
 * keeps, per name, a stack with one entry per open scope that binds it, each
 * holding the earliest position its chain binds the name at so far. A closed
 * scope starts a new chain, so an entry of an outer chain is invisible inside
 * it. A read is then one peek: bound when the top entry belongs to the
 * current chain and binds before the read (`earliest < readStart`, the same
 * per-scope comparison the climb made, folded with `min` along the chain).
 *
 * The walk follows the connections the climb followed: a closed scope's
 * header expressions are visited in the enclosing chain before the scope's
 * own frame opens, and a heredoc body is visited at its opener (its physical
 * position is skipped), so an unmatched body is never visited and none of its
 * reads is bound.
 */
function rubyBoundReadIds(
  root: SyntaxNode,
  cache: Map<number, RubyScopeBindings>,
): ReadonlySet<number> {
  const cached = rubyBoundReads.get(cache);
  if (cached !== undefined) return cached;
  const heredocs = rubyHeredocLayout(root, cache);
  const bound = new Set<number>();
  const selfReceivers = new Set<number>();
  const heredocCallers = new Map<number, SyntaxNode>();
  const localDeclarations = new Map<number, RubyLocalDeclaration[]>();
  let caller: SyntaxNode | null = null;
  let self: RubySelfContext = { inClass: false, methods: 0, parameters: new Map() };
  const visible = new Map<string, RubyVisibleBinding[]>();
  // No chain is open above the root; `program` opens the first.
  let chain = -1;
  const steps: RubyBareReadStep[] = [{ kind: 'visit', node: root }];
  for (let step = steps.pop(); step !== undefined; step = steps.pop()) {
    if (step.kind === 'self-open') {
      const frame = step.frame;
      frame.outerSelf = self;
      const type = frame.scope.type;
      if (type === 'class' || type === 'module' || type === 'program') {
        self = { inClass: type !== 'program', methods: 0, parameters: new Map() };
      }
      const method = type === 'method' || type === 'singleton_method';
      if (method) self.methods++;
      frame.parameters =
        self.inClass && (method || RUBY_OPEN_LOCAL_SCOPES.has(type))
          ? rubyScopeLexicalNames(frame.scope)
          : [];
      for (const name of frame.parameters)
        self.parameters.set(name, (self.parameters.get(name) ?? 0) + 1);
      continue;
    }
    if (step.kind === 'self-close') {
      for (const name of step.frame.parameters) {
        const count = self.parameters.get(name)! - 1;
        if (count === 0) self.parameters.delete(name);
        else self.parameters.set(name, count);
      }
      if (step.frame.scope.type === 'method' || step.frame.scope.type === 'singleton_method')
        self.methods--;
      self = step.frame.outerSelf;
      continue;
    }
    if (step.kind === 'open') {
      const frame = step.frame;
      frame.outerCaller = caller;
      if (frame.scope.type === 'method' || frame.scope.type === 'singleton_method')
        caller = frame.scope;
      else if (frame.closed) caller = null;
      frame.outerChain = chain;
      if (frame.closed) chain = frame.scope.id;
      frame.names = rubyScopeBindings(frame.scope, cache, heredocs);
      const declarations = rubyDeclarationPositions.get(cache)?.get(frame.scope.id) ?? [];
      const parameters = new Set(
        declarations.length === 0 ? [] : rubyScopeLexicalNames(frame.scope),
      );
      const locals = declarations.filter((declaration) => {
        const { name, start } = declaration;
        if (parameters.has(name)) return false;
        const entries = visible.get(name);
        const outer = entries?.[entries.length - 1];
        const position = heredocs === null ? start : heredocs.order.get(start);
        // Assignment to an already visible outer local is a capture, not a
        // new block-local declaration. Method bodies start a fresh chain.
        const local =
          frame.closed ||
          outer === undefined ||
          outer.chain !== chain ||
          position === undefined ||
          outer.earliest >= position;
        if (!local) {
          // A write through a captured cell invalidates its enclosing type fact
          // too. The new claim activates at the write, preserving earlier reads.
          const writes = localDeclarations.get(outer.owner) ?? [];
          writes.push({ ...declaration, captured: true });
          localDeclarations.set(outer.owner, writes);
        }
        return local;
      });
      if (locals.length > 0) localDeclarations.set(frame.scope.id, locals);
      for (const [name, position] of frame.names) {
        let entries = visible.get(name);
        if (entries === undefined) visible.set(name, (entries = []));
        const top = entries[entries.length - 1];
        const earliest =
          top !== undefined && top.chain === chain ? Math.min(top.earliest, position) : position;
        const capturesOuter =
          !frame.closed &&
          !parameters.has(name) &&
          top !== undefined &&
          top.chain === chain &&
          top.earliest < position;
        entries.push({ chain, earliest, owner: capturesOuter ? top.owner : frame.scope.id });
      }
      continue;
    }
    if (step.kind === 'close') {
      caller = step.frame.outerCaller;
      for (const name of step.frame.names.keys()) visible.get(name)?.pop();
      chain = step.frame.outerChain;
      continue;
    }
    const node = step.node;
    // Visited through its opener, never where it physically sits.
    if (node.type === 'heredoc_body') continue;
    if (
      heredocs !== null &&
      caller !== null &&
      (node.startIndex < caller.startIndex || node.endIndex > caller.endIndex)
    ) {
      heredocCallers.set(node.id, caller);
    }
    if (node.type === 'identifier') {
      const localEntries = visible.get(node.text);
      const local = localEntries?.[localEntries.length - 1];
      if (
        self.inClass &&
        self.methods > 0 &&
        (self.parameters.has(node.text) || local?.chain === chain)
      )
        selfReceivers.add(node.id);
      const readStart = heredocs === null ? node.startIndex : heredocs.order.get(node.startIndex);
      if (readStart !== undefined) {
        const entries = visible.get(node.text);
        const top = entries?.[entries.length - 1];
        if (top !== undefined && top.chain === chain && top.earliest < readStart) {
          bound.add(node.id);
        }
      }
    }
    const children = (heredocs?.bodies.get(node.id) ?? node).namedChildren;
    const closed = RUBY_CLOSED_LOCAL_SCOPES.has(node.type);
    if (!closed && !RUBY_OPEN_LOCAL_SCOPES.has(node.type)) {
      for (const child of children.reverse()) steps.push({ kind: 'visit', node: child });
      continue;
    }
    // Pushed in reverse, so they run as: header expressions (enclosing
    // chain), open this scope's frame, the rest of its children, close it.
    const headers = rubyScopeHeaderNodes(node);
    const headerIds = new Set(headers.map((header) => header.id));
    const frame: RubyBareReadFrame = {
      scope: node,
      closed,
      names: NO_RUBY_BINDINGS,
      outerChain: chain,
      parameters: [],
      outerSelf: self,
      outerCaller: caller,
    };
    // Receiver ownership follows the syntax scope through its headers too;
    // local-read activation still opens only after those headers are visited.
    steps.push({ kind: 'self-close', frame });
    steps.push({ kind: 'close', frame });
    for (const child of children.reverse()) {
      if (!headerIds.has(child.id)) steps.push({ kind: 'visit', node: child });
    }
    steps.push({ kind: 'open', frame });
    for (const header of headers.reverse()) steps.push({ kind: 'visit', node: header });
    steps.push({ kind: 'self-open', frame });
  }
  rubyBoundReads.set(cache, bound);
  rubySelfReceivers.set(cache, selfReceivers);
  rubyHeredocCallers.set(cache, heredocCallers);
  rubyLocalDeclarations.set(cache, localDeclarations);
  return bound;
}

/**
 * Whether a bare `identifier` statement reads a parameter or local that is
 * bound before that point in an enclosing scope — in which case it is not a
 * method call and the `@reference.call.free` capture must not be emitted.
 * The first call for a file indexes every read of it (`rubyBoundReadIds`);
 * each call after that is a set lookup. Exported for the unit tests that pin
 * the ordering rule on parsed trees, including default-expression shapes the
 * statement pattern never captures, and the cost of the check.
 */
export function rubyBareNameIsLocalRead(
  identifier: SyntaxNode,
  cache: Map<number, RubyScopeBindings>,
): boolean {
  return rubyBoundReadIds(identifier.tree.rootNode, cache).has(identifier.id);
}

export function emitRubyScopeCaptures(
  sourceText: string,
  _filePath: string,
  cachedTree?: unknown,
): readonly CaptureMatch[] {
  let tree = cachedTree as ReturnType<ReturnType<typeof getRubyParser>['parse']> | undefined;
  if (tree === undefined) {
    try {
      tree = parseSourceSafe(getRubyParser(), sourceText, undefined, {
        bufferSize: getTreeSitterBufferSize(sourceText),
      });
    } catch (err) {
      throw scopeExtractionError('parse', _filePath, err);
    }
    recordRubyCacheMiss();
  } else {
    recordRubyCacheHit();
  }

  let rawMatches: ReturnType<ReturnType<typeof getRubyScopeQuery>['matches']>;
  try {
    rawMatches = getRubyScopeQuery().matches(tree.rootNode);
  } catch (err) {
    throw scopeExtractionError('scope query', _filePath, err);
  }

  recordRubyMemberDispatch(tree.rootNode, _filePath);
  const out: CaptureMatch[] = [];
  // Per-scope binding index for the bare-identifier read check (RUBY-04),
  // built lazily and shared across every match of this file.
  const bareReadBindings = new Map<number, RubyScopeBindings>();
  /** The method that a call in a heredoc body belongs to, when the body's text is outside of it. */
  const heredocCallerScope = (node: SyntaxNode): CaptureMatch => {
    rubyBoundReadIds(tree.rootNode, bareReadBindings);
    const caller = rubyHeredocCallers.get(bareReadBindings)?.get(node.id);
    if (caller === undefined) return {};
    return {
      '@reference.caller-scope': syntheticCapture(
        '@reference.caller-scope',
        node,
        makeScopeId({
          filePath: _filePath,
          kind: 'Function',
          range: nodeToCapture('', caller).range,
        }),
      ),
    };
  };
  const receiverlessCallSites = new Set<string>();
  // The node behind each scope match that can hold local claims. A position
  // cannot stand for it: `program` and a first-token `def` both start at 1:0.
  const localScopeNodes = new Map<CaptureMatch, SyntaxNode>();

  for (const m of rawMatches) {
    const grouped: Record<string, Capture> = {};
    // Parallel tag -> captured SyntaxNode map. The query already hands us each
    // matched node as c.node, so anchors are used directly (via nodeIfType)
    // instead of re-deriving them with findNodeAtRange(tree.rootNode, ...) per
    // match — the O(matches x rootChildren) root-walk fixed for go #1915 /
    // python #1918, mirrored here.
    const nodeMap: Record<string, SyntaxNode> = {};
    for (const c of m.captures) {
      const tag = '@' + c.name;
      if (tag.startsWith('@_')) continue;
      grouped[tag] = nodeToCapture(tag, c.node);
      nodeMap[tag] = c.node;
    }
    if (Object.keys(grouped).length === 0) continue;
    const localScope = rubyLocalScopeOf(nodeMap);
    if (localScope !== undefined) localScopeNodes.set(grouped, localScope);
    const freeCall = nodeIfType(nodeMap['@reference.call.free'], 'call');
    if (freeCall !== null && freeCall.childForFieldName('receiver') === null) {
      receiverlessCallSites.add(
        `${freeCall.startPosition.row + 1}:${freeCall.startPosition.column}`,
      );
    }

    // A tree-sitter pattern cannot say "and no singleton ancestor", so the
    // ownership test is a walk and the whole binding is dropped here when `self`
    // is the class object rather than an instance.
    //
    // Dropping the MARKER alone is not enough, and the class-body shape is why:
    // with the marker gone `rubyBindingScopeFor` declines to hoist and the
    // binding falls back to its innermost scope — which for `@shared = Outer.new`
    // written straight in the class body already IS the Class scope. It would
    // arrive at the wrong place by default. Discarding the match is the only
    // uniform answer, and it costs nothing that existed before: these ivar
    // patterns are new in #2807, so a class-object ivar simply goes back to
    // binding nothing, exactly as it did before the pattern was added.
    if (
      grouped['@type-binding.ivar-field'] !== undefined &&
      !isRubyInstanceIvarWrite(nodeMap['@type-binding.ivar-field'])
    ) {
      continue;
    }

    // Decompose require/require_relative/load into import captures
    if (grouped['@import.statement'] !== undefined) {
      const anchor = grouped['@import.statement']!;
      const callNode = nodeIfType(nodeMap['@import.statement'], 'call');
      if (callNode !== null) {
        const decomposed = decomposeRubyImport(callNode, anchor);
        if (decomposed !== null) {
          out.push(decomposed);
          continue;
        }
      }
      // Structural receiver chain for a call whose receiver is itself an
      // expression, so resolution can type it by folding over structure
      // instead of re-parsing the receiver's source text. Self-gating: a
      // non-call match, an absent receiver, or a chain with no nameable base
      // all leave `grouped` untouched.
      synthesizeReceiverChainCapture(grouped, nodeMap['@reference.receiver']);
      out.push(grouped);
      continue;
    }

    // Synthesize self receiver bindings for methods inside class/module
    if (grouped['@scope.function'] !== undefined) {
      const fnNode = nodeIfType(nodeMap['@scope.function'], ...FUNCTION_NODE_TYPES);
      if (fnNode !== null) {
        const enclosingNode = findEnclosingClassOrModule(fnNode);
        const receiver = synthesizeRubyReceiverBinding(fnNode, enclosingNode);
        if (receiver !== null) out.push(receiver);
        attachRubyLexicalNames(grouped, fnNode);
      }
      // Structural receiver chain for a call whose receiver is itself an
      // expression, so resolution can type it by folding over structure
      // instead of re-parsing the receiver's source text. Self-gating: a
      // non-call match, an absent receiver, or a chain with no nameable base
      // all leave `grouped` untouched.
      synthesizeReceiverChainCapture(grouped, nodeMap['@reference.receiver']);
      out.push(grouped);
      continue;
    }

    // A block scope (`do … end` / `{ … }`) lists the parameters it declares,
    // so the receiver walk stops on them (RUBY-03). The match carries only
    // `@scope.block`, so nothing below this branch applies to it.
    if (grouped['@scope.block'] !== undefined) {
      const block = nodeMap['@scope.block'];
      attachRubyLexicalNames(grouped, block);
      if (block?.parent?.type === 'lambda') {
        emitRubyLambdaDefaultScopes(block.parent, out);
      }
      out.push(grouped);
      continue;
    }

    // Keep the compact class declaration's full identity for owner and MRO lookup.
    attachRubyQualifiedType(grouped, nodeMap);

    // Reclassify declaration.function as declaration.method + attach arity
    if (grouped['@declaration.function'] !== undefined) {
      const fnNode = nodeIfType(nodeMap['@declaration.function'], ...FUNCTION_NODE_TYPES);
      if (fnNode !== null) {
        const enclosingNode = findEnclosingClassOrModule(fnNode);
        if (enclosingNode !== null) {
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
          const untypedKind = classifyRubyUntypedMethodReturn(fnNode);
          const method = grouped['@declaration.method'];
          if (method && untypedKind) {
            grouped['@declaration.method'] = {
              ...method,
              declaration: { untypedReturnKind: untypedKind },
            };
          }
        }

        // Preserve AST classification across declaration.function → method
        // reclassification. Parsing the source prefix here would confuse
        // `def target.target` with an ordinary def and miss comments after def.
        if (isRubyLexicalMethod(fnNode)) {
          grouped['@declaration.lexical-method'] = syntheticCapture(
            '@declaration.lexical-method',
            fnNode,
            'true',
          );
        }

        const arity = computeRubyDeclarationArity(fnNode);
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
        if (arity.parameterTypes !== undefined) {
          grouped['@declaration.parameter-types'] = syntheticCapture(
            '@declaration.parameter-types',
            fnNode,
            JSON.stringify(arity.parameterTypes),
          );
        }
      }
      // Structural receiver chain for a call whose receiver is itself an
      // expression, so resolution can type it by folding over structure
      // instead of re-parsing the receiver's source text. Self-gating: a
      // non-call match, an absent receiver, or a chain with no nameable base
      // all leave `grouped` untouched.
      synthesizeReceiverChainCapture(grouped, nodeMap['@reference.receiver']);
      out.push(grouped);
      continue;
    }

    // A bare identifier statement that names a parameter or an earlier-bound
    // local is a variable read, not a call (RUBY-04; see the section above).
    // Only the paren-less form is in question — the pattern anchors
    // `@reference.call.free` on the `body_statement` and `@reference.name` on
    // the bare `identifier`; a `call` anchor (`target()`, `target arg`,
    // `self.target`) is a call whatever is bound.
    if (
      grouped['@reference.call.free'] !== undefined &&
      nodeIfType(nodeMap['@reference.call.free'], 'body_statement') !== null
    ) {
      const bare = nodeIfType(nodeMap['@reference.name'], 'identifier');
      if (bare !== null && rubyBareNameIsLocalRead(bare, bareReadBindings)) continue;
    }

    // Intercept heritage calls (include/extend/prepend) — encode as
    // special imports so emitHeritageEdges can emit IMPLEMENTS edges.
    if (grouped['@reference.call.free'] !== undefined && grouped['@reference.name'] !== undefined) {
      const callName = grouped['@reference.name']!.text;
      if (HERITAGE_CALL_NAMES.has(callName)) {
        const callNode = nodeIfType(nodeMap['@reference.call.free'], 'call');
        if (callNode !== null) {
          const ownerName = buildEnclosingQualifiedName(callNode);
          if (ownerName) {
            const argList = callNode.childForFieldName('arguments');
            if (argList !== null) {
              // Ruby adds the last argument first, so `include A, B` puts A before B.
              for (let ai = argList.namedChildCount - 1; ai >= 0; ai--) {
                const arg = argList.namedChild(ai);
                if (arg !== null && (arg.type === 'constant' || arg.type === 'scope_resolution')) {
                  // Normalize a qualified mixin arg (`Outer::Mixin`) to its dotted
                  // form (`Outer.Mixin`) BEFORE embedding it in the ':'-delimited
                  // __heritage__ marker: the raw `::` collides with the marker's `:`
                  // field separator and emitRubyMixinEdges mis-splits it, dropping
                  // the edge (#1982). The dotted form also matches the mixin def's
                  // qualifiedName key for resolution. Simple names are unchanged.
                  const mixinName = splitQualifiedName(arg.text).join('.');
                  out.push({
                    '@import.statement': grouped['@reference.call.free']!,
                    '@import.kind': syntheticCapture('@import.kind', callNode, 'namespace'),
                    '@import.source': syntheticCapture(
                      '@import.source',
                      callNode,
                      encodeMarker('heritage', [callName, mixinName, ownerName]),
                    ),
                    '@import.name': syntheticCapture('@import.name', callNode, mixinName),
                  });
                }
              }
            }
          }
        }
        continue;
      }

      // Intercept attr_accessor/attr_reader/attr_writer — encode as special
      // imports so emitHeritageEdges can create Property nodes + HAS_PROPERTY.
      // Also emit @declaration.property captures so each property ends up in
      // localDefs and gets reconciled into model.fields, enabling write-access
      // resolution via receiver-bound-calls (Case 4 → findOwnedMember).
      if (ATTR_CALL_NAMES.has(callName)) {
        const callNode = nodeIfType(nodeMap['@reference.call.free'], 'call');
        if (callNode !== null) {
          const ownerName = buildEnclosingQualifiedName(callNode);
          if (ownerName) {
            const argList = callNode.childForFieldName('arguments');
            if (argList !== null) {
              for (let ai = 0; ai < argList.namedChildCount; ai++) {
                const arg = argList.namedChild(ai);
                if (arg !== null && arg.type === 'simple_symbol') {
                  const propName = arg.text.replace(/^:/, '');
                  out.push({
                    '@import.statement': grouped['@reference.call.free']!,
                    '@import.kind': syntheticCapture('@import.kind', callNode, 'namespace'),
                    '@import.source': syntheticCapture(
                      '@import.source',
                      callNode,
                      encodeMarker('property', [callName, propName, ownerName]),
                    ),
                    '@import.name': syntheticCapture('@import.name', callNode, propName),
                  });
                  // Emit a property declaration so the property flows into
                  // localDefs → model.fields for receiver-bound write access.
                  out.push({
                    '@declaration.property': syntheticCapture(
                      '@declaration.property',
                      arg,
                      propName,
                    ),
                    '@declaration.name': syntheticCapture('@declaration.name', arg, propName),
                  });
                }
              }
            }
          }
        }
        continue;
      }
    }

    // Attach call arity for call expressions
    const callTag = (['@reference.call.free', '@reference.call.member'] as const).find(
      (t) => grouped[t] !== undefined,
    );
    if (callTag !== undefined && grouped['@reference.arity'] === undefined) {
      const callNode = nodeIfType(nodeMap[callTag], 'call');
      if (callNode !== null) {
        const arity = computeRubyCallArity(callNode);
        grouped['@reference.arity'] = syntheticCapture('@reference.arity', callNode, String(arity));
      }
    }

    // Explicit calls always dispatch on self, even beside a same-named
    // parameter. Surviving bare calls have already passed the local-read
    // check above. Give both an explicit receiver when a lexical claim would
    // otherwise stop free-call lookup; retain the arity from the call node.
    const nameNode = nodeMap['@reference.name'];
    if (nameNode !== undefined && callTag !== undefined)
      Object.assign(grouped, heredocCallerScope(nameNode));
    if (
      grouped['@reference.call.free'] !== undefined &&
      nameNode !== undefined &&
      rubyBareCallNeedsSelfReceiver(nameNode, bareReadBindings)
    ) {
      grouped['@reference.call.member'] = grouped['@reference.call.free']!;
      delete grouped['@reference.call.free'];
      grouped['@reference.receiver'] = syntheticCapture('@reference.receiver', nameNode, 'self');
    }

    // `super.name` calls `name` on what the parent method returned, not the
    // parent's `name`. Spell it as the call it is, so it is not taken for a
    // `super` call (those are added below).
    if (nodeMap['@reference.receiver']?.type === 'super') {
      grouped['@reference.receiver'] = syntheticCapture(
        '@reference.receiver',
        nodeMap['@reference.receiver'],
        'super()',
      );
    }

    // Structural receiver chain for a call whose receiver is itself an
    // expression, so resolution can type it by folding over structure
    // instead of re-parsing the receiver's source text. Self-gating: a
    // non-call match, an absent receiver, or a chain with no nameable base
    // all leave `grouped` untouched.
    synthesizeReceiverChainCapture(grouped, nodeMap['@reference.receiver']);
    out.push(grouped);
  }

  // `super` names no method in the source: it continues the enclosing one.
  if (sourceText.includes('super')) {
    const bodies = rubyHeredocLayout(tree.rootNode, bareReadBindings)?.bodies ?? new Map();
    for (const { node, methodName, arity, asked } of rubySuperCalls(tree.rootNode, bodies)) {
      if (asked) continue;
      out.push({
        ...heredocCallerScope(node),
        '@reference.call.member': nodeToCapture('@reference.call.member', node),
        '@reference.receiver': nodeToCapture('@reference.receiver', node),
        '@reference.name': syntheticCapture('@reference.name', node, methodName),
        ...(arity !== undefined
          ? { '@reference.arity': syntheticCapture('@reference.arity', node, String(arity)) }
          : {}),
      });
    }
  }

  // Second pass: member-call-return type bindings
  // Synthesize compound type bindings for `x = recv.method(...)` assignments.
  // The query-level @type-binding.call-return pattern only captures free calls
  // (!receiver). For member calls we need `x → recv.method()` so the compound
  // receiver resolver can chain-follow through the receiver's class scope.
  for (const assignNode of tree.rootNode.descendantsOfType('assignment')) {
    const left = assignNode.childForFieldName('left');
    const right = assignNode.childForFieldName('right');
    if (left === null || right === null) continue;
    if (left.type !== 'identifier' && left.type !== 'constant') continue;
    if (right.type !== 'call') continue;
    const recvNode = right.childForFieldName('receiver');
    const methodNode = right.childForFieldName('method');
    if (recvNode === null || methodNode === null) continue;
    // Skip .new calls — already handled by the constructor-inference query patterns
    if (methodNode.text === 'new') continue;
    const compoundName = `${recvNode.text}.${methodNode.text}()`;
    out.push({
      '@type-binding.call-return': syntheticCapture(
        '@type-binding.call-return',
        assignNode,
        assignNode.text,
      ),
      '@type-binding.name': syntheticCapture('@type-binding.name', assignNode, left.text),
      '@type-binding.type': syntheticCapture('@type-binding.type', assignNode, compoundName),
    });
  }

  // Third pass: YARD comment annotations (@param, @return, @type)
  for (const comment of tree.rootNode.descendantsOfType('comment')) {
    const text = comment.text;

    // @param name [Type]
    const paramMatch = text.match(/@param\s+(\w+)\s+\[([^\]]+)\]/);
    if (paramMatch) {
      const [, paramName, typeName] = paramMatch;
      const methodNode = findFollowingMethod(comment);
      if (
        methodNode !== null &&
        paramName &&
        typeName &&
        yardParamNameIsBindable(methodNode, paramName)
      ) {
        out.push({
          '@type-binding.parameter': syntheticCapture('@type-binding.parameter', methodNode, text),
          '@type-binding.name': syntheticCapture('@type-binding.name', methodNode, paramName),
          '@type-binding.type': syntheticCapture(
            '@type-binding.type',
            methodNode,
            normalizeYardType(typeName),
          ),
        });
      }
    }

    // @param [Type] name (alternate YARD order)
    const paramAltMatch = text.match(/@param\s+\[([^\]]+)\]\s+(\w+)/);
    if (!paramMatch && paramAltMatch) {
      const [, typeName, paramName] = paramAltMatch;
      const methodNode = findFollowingMethod(comment);
      if (
        methodNode !== null &&
        paramName &&
        typeName &&
        yardParamNameIsBindable(methodNode, paramName)
      ) {
        out.push({
          '@type-binding.parameter': syntheticCapture('@type-binding.parameter', methodNode, text),
          '@type-binding.name': syntheticCapture('@type-binding.name', methodNode, paramName),
          '@type-binding.type': syntheticCapture(
            '@type-binding.type',
            methodNode,
            normalizeYardType(typeName),
          ),
        });
      }
    }

    // @return [Type]
    const returnMatch = text.match(/@return\s+\[([^\]]+)\]/);
    if (returnMatch) {
      const [, typeName] = returnMatch;
      const methodNode = findFollowingMethod(comment);
      if (methodNode !== null && typeName) {
        const methodName = methodNode.childForFieldName('name')?.text;
        if (methodName) {
          out.push({
            '@type-binding.return': syntheticCapture('@type-binding.return', methodNode, text),
            '@type-binding.name': syntheticCapture('@type-binding.name', methodNode, methodName),
            '@type-binding.type': syntheticCapture(
              '@type-binding.type',
              methodNode,
              normalizeYardType(typeName),
            ),
          });
        }
      } else if (typeName) {
        // YARD @return before attr_accessor/attr_reader/attr_writer: the
        // comment precedes a `call` node (not a method). Extract the
        // property name from the attr call's arguments and bind it to
        // the annotated return type. This enables field-type chains
        // like `user.address.save → Address#save`.
        const attrNode = findFollowingAttrCall(comment);
        if (attrNode !== null) {
          const argList = attrNode.childForFieldName('arguments');
          if (argList !== null) {
            for (let ai = 0; ai < argList.namedChildCount; ai++) {
              const arg = argList.namedChild(ai);
              if (arg !== null && arg.type === 'simple_symbol') {
                const propName = arg.text.replace(/^:/, '');
                out.push({
                  '@type-binding.return': syntheticCapture('@type-binding.return', attrNode, text),
                  '@type-binding.name': syntheticCapture('@type-binding.name', attrNode, propName),
                  '@type-binding.type': syntheticCapture(
                    '@type-binding.type',
                    attrNode,
                    normalizeYardType(typeName),
                  ),
                });
              }
            }
          }
        }
      }
    }
  }

  // Fourth pass: constructor-return inference for methods.
  // When a method's body ends with `ClassName.new(...)`, synthesize a
  // return-type binding `methodName → ClassName` on the method node.
  // This enables cross-file return-type propagation for factory methods
  // like `def self.get_user; User.new; end` → `get_user → User`.
  // Keys of methods that already got a return binding from the YARD pass above,
  // precomputed once. The previous `out.some(...)` per method was
  // O(methods x out.length) ~ O(n^2); this makes the dedup O(1) per method.
  // Key = `<name>:<return-binding startLine>`, matching the old AND condition.
  //
  // Snapshot-vs-live note (PR #1918 tri-review P3): the old `out.some` was
  // evaluated LIVE, so it also saw constructor-return bindings this very loop
  // pushed in earlier iterations. That made the old code suppress the 2nd of
  // two same-named methods one source row apart whose bodies both end in
  // `Const.new` (the 1st's pushed binding startLine == the 2nd's row via the
  // 1-based/0-based offset below). The snapshot is built from the YARD pass
  // only, so it no longer cross-suppresses — both bindings are emitted, which
  // is the intended behavior (the cross-suppression was unintended). This
  // corner is absent from fixtures, so the capture fingerprint is unchanged;
  // ruby-captures-golden.test.ts pins it explicitly.
  const yardReturnKeys = new Set<string>();
  for (const m of out) {
    const ret = m['@type-binding.return'];
    const name = m['@type-binding.name'];
    if (ret !== undefined && name !== undefined) {
      yardReturnKeys.add(`${name.text}:${ret.range.startLine}`);
    }
  }
  for (const methodNode of [
    ...tree.rootNode.descendantsOfType('method'),
    ...tree.rootNode.descendantsOfType('singleton_method'),
  ]) {
    const methodName = methodNode.childForFieldName('name')?.text;
    if (methodName === undefined) continue;
    // Skip if a YARD @return already created a return binding for this method.
    if (yardReturnKeys.has(`${methodName}:${methodNode.startPosition.row}`)) {
      continue;
    }
    const body = methodNode.childForFieldName('body');
    if (body === null) continue;
    // Find the last expression in the method body
    const lastChild = body.namedChildCount > 0 ? body.namedChild(body.namedChildCount - 1) : null;
    if (lastChild === null) continue;
    // Check if the last expression is a `ClassName.new(...)` call
    if (lastChild.type === 'call') {
      const recv = lastChild.childForFieldName('receiver');
      const meth = lastChild.childForFieldName('method');
      if (
        recv !== null &&
        meth !== null &&
        meth.text === 'new' &&
        (recv.type === 'constant' || recv.type === 'scope_resolution')
      ) {
        out.push({
          '@type-binding.return': syntheticCapture(
            '@type-binding.return',
            methodNode,
            `constructor-return: ${recv.text}.new`,
          ),
          '@type-binding.name': syntheticCapture('@type-binding.name', methodNode, methodName),
          '@type-binding.type': syntheticCapture('@type-binding.type', methodNode, recv.text),
        });
      }
    }
  }

  // Fifth pass: superclass inheritance (`class Foo < Bar`).
  // Emit `@reference.inherits` captures so the registry-primary scope-
  // resolution path produces EXTENDS edges (issue #1951). This mirrors the
  // C#/C++ inheritance synthesis: Ruby's superclass edges previously came
  // only from the legacy heritage-capture query (removed in #942), which the
  // worker pipeline drops for registry-primary languages → 0 inheritance edges
  // in worker mode. Mixins (include/extend/prepend) are NOT touched here — they
  // flow through `emitHeritageEdges` (the `__heritage__:` import path above),
  // an independent lane that stays intact when the legacy heritage leg is gated off.
  out.push(...synthesizeRubySuperclassReferences(tree.rootNode));
  for (const match of synthesizeCallableFlowCaptures(
    tree.rootNode,
    RUBY_CALLABLE_CAPTURE_OPTIONS,
  )) {
    // Ruby invokes a callable local through `.call` or `.()`, never `name()`.
    // Drop only invocation facts for receiver-less AST calls; `.()` also
    // uses the generic indirect kind but must retain its callable-cell fact.
    const invoke = match['@callable-flow.invoke'];
    if (
      invoke !== undefined &&
      match['@callable-flow.invocation-kind']?.text === 'indirect' &&
      receiverlessCallSites.has(`${invoke.range.startLine}:${invoke.range.startCol}`)
    )
      continue;
    out.push(match);
  }

  attachRubyLocalClaims(out, localScopeNodes, tree.rootNode, bareReadBindings, sourceText);
  return out;
}

/** The class `site` constructs: `target = K.new(…)`, the shape the constructor type binding is captured from. */
function rubyConstructedClass(site: SyntaxNode): string | null {
  const value = site.childForFieldName('right');
  if (value === null || value.type !== 'call') return null;
  if (value.childForFieldName('method')?.text !== 'new') return null;
  const receiver = value.childForFieldName('receiver');
  if (receiver === null) return null;
  return receiver.type === 'constant' || receiver.type === 'scope_resolution'
    ? receiver.text
    : null;
}

/**
 * The declarations of one scope that need no claim of their own: a write that
 * leaves the local holding an instance of the class it already holds changes
 * nothing a read can observe. A scope keeps ONE type fact per name, and the
 * shared lookup drops that fact for a read whose claim is not the claim in
 * force where the fact was written; so two claims for `repo = Repo.new` in
 * the two arms of an `if` left every read under the first one untyped. One
 * claim per run of consecutive such writes keeps the fact for all of them,
 * and a write of anything else still starts a new claim.
 *
 * `target = K.new` continues a run of `K`. `target ||= …` continues any run:
 * an instance is truthy, so the local keeps it. A first `target ||= K.new`
 * starts a run only for a local this scope declares, which is nil until then;
 * a captured write may meet a parameter's value instead.
 */
function rubyRedundantDeclarations(
  locals: readonly RubyLocalDeclaration[],
  orderOf: (start: number) => number,
): ReadonlySet<RubyLocalDeclaration> {
  const redundant = new Set<RubyLocalDeclaration>();
  const byName = new Map<string, RubyLocalDeclaration[]>();
  for (const declaration of locals) {
    const sameName = byName.get(declaration.name);
    if (sameName === undefined) byName.set(declaration.name, [declaration]);
    else sameName.push(declaration);
  }
  for (const sameName of byName.values()) {
    if (sameName.length < 2) continue;
    sameName.sort((a, b) => orderOf(a.start) - orderOf(b.start));
    let held: string | null = null;
    sameName.forEach((declaration, i) => {
      const site = declaration.site;
      if (site === null) {
        held = null;
      } else if (site.type === 'assignment') {
        const constructed = rubyConstructedClass(site);
        if (constructed !== null && constructed === held) redundant.add(declaration);
        else held = constructed;
      } else if (site.childForFieldName('operator')?.text !== '||=') {
        held = null;
      } else if (held !== null) {
        redundant.add(declaration);
      } else if (i === 0 && declaration.captured !== true) {
        held = rubyConstructedClass(site);
      }
    });
  }
  return redundant;
}

/** Heredoc openers and bodies of one file, indexed for its local claims. */
interface RubyHeredocSpans {
  /** Opener id → physical body. */
  readonly bodies: ReadonlyMap<number, SyntaxNode>;
  /** Openers that have a body, per 0-based row, in source order. */
  readonly byRow: ReadonlyMap<number, readonly SyntaxNode[]>;
  /** Bodies by start offset; `parent` indexes the body that contains this one, or is -1. */
  readonly nested: ReadonlyArray<{
    readonly opener: SyntaxNode;
    readonly body: SyntaxNode;
    readonly parent: number;
  }>;
}

function rubyHeredocSpans(layout: RubyHeredocLayout): RubyHeredocSpans {
  const byRow = new Map<number, SyntaxNode[]>();
  const nested: Array<{ opener: SyntaxNode; body: SyntaxNode; parent: number }> = [];
  for (const opener of layout.openers) {
    const body = layout.bodies.get(opener.id);
    if (body === undefined) continue;
    const row = opener.startPosition.row;
    const line = byRow.get(row);
    if (line === undefined) byRow.set(row, [opener]);
    else line.push(opener);
    nested.push({ opener, body, parent: -1 });
  }
  nested.sort((a, b) => a.body.startIndex - b.body.startIndex);
  const open: number[] = [];
  nested.forEach((entry, i) => {
    for (let top = open[open.length - 1]; top !== undefined; top = open[open.length - 1]) {
      const outer = nested[top];
      if (outer !== undefined && outer.body.endIndex > entry.body.startIndex) break;
      open.pop();
    }
    entry.parent = open[open.length - 1] ?? -1;
    open.push(i);
  });
  return { bodies: layout.bodies, byRow, nested };
}

/** The count of leading elements of `sorted` for which `before` holds (a prefix). */
function rubyPrefixLength<T>(sorted: readonly T[], before: (element: T) => boolean): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const element = sorted[mid];
    if (element !== undefined && before(element)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Where a declaration at `start` is visible, as alternating start and end
 * offsets, when a heredoc makes that differ from "from `start` on"; null when
 * it does not. Ruby reads a heredoc body where it meets the opener, before
 * the rest of the opener's line. So a declaration inside a body is also
 * visible on the rest of each enclosing opener's line (which sits before the
 * body in the file), and a declaration written after an opener on its line is
 * not visible in the bodies opened before it (which sit after it in the file).
 * Only openers inside `scope` count: outside it the claim is never consulted.
 */
function rubyDeclarationSpans(
  start: number,
  row: number,
  scope: SyntaxNode,
  heredocs: RubyHeredocSpans,
  lineStarts: readonly number[],
  sourceLength: number,
): number[] | null {
  const { nested } = heredocs;
  const spans: number[] = [];
  // The innermost body holding `start` is the last body that begins at or
  // before it, or one of that body's ancestors.
  let enclosing = rubyPrefixLength(nested, (entry) => entry.body.startIndex <= start) - 1;
  for (let entry = nested[enclosing]; entry !== undefined; entry = nested[enclosing]) {
    if (entry.body.endIndex > start) {
      const opener = entry.opener;
      if (opener.startIndex < scope.startIndex || opener.endIndex > scope.endIndex) break;
      // Innermost first, each pair end before start; reversed into source order below.
      spans.push(lineStarts[opener.startPosition.row + 1] ?? sourceLength, opener.endIndex);
    }
    enclosing = entry.parent;
  }
  spans.reverse();
  spans.push(start);
  const line = heredocs.byRow.get(row);
  if (line !== undefined) {
    // The line's openers that end before the declaration are a prefix of
    // `line`; of those, the ones inside the scope are a suffix of that prefix.
    const before = rubyPrefixLength(line, (opener) => opener.endIndex <= start);
    const outside = rubyPrefixLength(line, (opener) => opener.startIndex < scope.startIndex);
    const firstBody = outside < before ? heredocs.bodies.get(line[outside]?.id ?? -1) : undefined;
    const lastBody = outside < before ? heredocs.bodies.get(line[before - 1]?.id ?? -1) : undefined;
    if (firstBody !== undefined && lastBody !== undefined)
      spans.push(firstBody.startIndex, lastBody.endIndex);
  }
  return spans.length === 1 ? null : spans;
}

/** The scope a capture match opens, under whichever scope tag captured it.
 *  One reader for the node map and for the match, so the two cannot drift. */
function rubyLocalScopeOf<T>(byTag: Readonly<Record<string, T | undefined>>): T | undefined {
  return byTag['@scope.function'] ?? byTag['@scope.block'] ?? byTag['@scope.module'];
}

/**
 * Ordered local declarations stop the type walk without hiding earlier
 * accessor reads. A claim belongs to the scope NODE that declares the local:
 * `scopeNodes` names the node behind each function, block and program match.
 * A local never names what `name(...)` calls, so every claim is `neverCallee`.
 */
function attachRubyLocalClaims(
  matches: CaptureMatch[],
  scopeNodes: ReadonlyMap<CaptureMatch, SyntaxNode>,
  root: SyntaxNode,
  bindings: Map<number, RubyScopeBindings>,
  sourceText: string,
): void {
  rubyBoundReadIds(root, bindings);
  const declarations = rubyLocalDeclarations.get(bindings);
  if (declarations === undefined || declarations.size === 0) return;
  const layout = rubyHeredocLayout(root, bindings);
  const heredocs = layout === null ? null : rubyHeredocSpans(layout);
  // Parse order: a heredoc body counts where its opener is.
  const orderOf = (start: number): number =>
    layout === null ? start : (layout.order.get(start) ?? Number.MAX_SAFE_INTEGER);
  const lineStarts = [0];
  for (let i = 0; i < sourceText.length; i++) if (sourceText[i] === '\n') lineStarts.push(i + 1);
  const rowOf = (offset: number): number =>
    rubyPrefixLength(lineStarts, (lineStart) => lineStart <= offset) - 1;
  const positionAt = (offset: number): { startLine: number; startCol: number } => {
    const row = rowOf(offset);
    return { startLine: row + 1, startCol: offset - (lineStarts[row] ?? 0) };
  };
  // A closure binding has a declaration spanning its initializer, rather
  // than only the identifier. The claim must contain that declaration so
  // the shared name-claim filter can retain the callable binding.
  const callableRanges = new Map<string, Capture['range']>();
  for (const match of matches) {
    const name = match['@declaration.name'];
    const declaration = match['@declaration.function'];
    if (name !== undefined && declaration !== undefined) {
      callableRanges.set(
        `${name.text}:${name.range.startLine}:${name.range.startCol}`,
        declaration.range,
      );
    }
  }
  for (const [i, match] of matches.entries()) {
    const scope = scopeNodes.get(match);
    const anchor = rubyLocalScopeOf(match);
    if (scope === undefined || anchor === undefined) continue;
    const locals = declarations.get(scope.id);
    if (locals === undefined) continue;
    const redundant = rubyRedundantDeclarations(locals, orderOf);
    const claims: NameClaim[] = [];
    for (const declaration of locals) {
      if (redundant.has(declaration)) continue;
      const { name, start } = declaration;
      const position = positionAt(start);
      const callableRange = callableRanges.get(
        `${name}:${position.startLine}:${position.startCol}`,
      );
      const spans =
        heredocs === null
          ? null
          : rubyDeclarationSpans(
              start,
              position.startLine - 1,
              scope,
              heredocs,
              lineStarts,
              sourceText.length,
            );
      const order = spans === null ? undefined : layout?.order.get(start);
      claims.push({
        name,
        kind: 'binding',
        inactive: 'outer',
        availableFrom: position,
        range: callableRange ?? {
          ...position,
          endLine: position.startLine,
          endCol: position.startCol + name.length,
        },
        neverCallee: true,
        // Heredoc bodies are read at their opener: say where the local is
        // visible, and where it ranks among the scope's other declarations.
        ...(spans === null || order === undefined
          ? {}
          : { availableSpans: spans.map(positionAt), order }),
      });
    }
    if (claims.length === 0) continue;
    matches[i] = {
      ...match,
      '@scope.name-claims': { ...anchor, name: '@scope.name-claims', text: JSON.stringify(claims) },
    };
  }
}

/**
 * Synthesize `@reference.inherits` captures from Ruby `class Foo < Bar`
 * superclass declarations so the shared `preEmitInheritanceEdges` pass can
 * resolve the base to a Class def and emit an EXTENDS edge.
 *
 * Scope is `class` nodes whose `superclass` field holds either a bare
 * `constant` base (`class D < Super`) or a qualified/scoped
 * `scope_resolution` base (`class C < Outer::Super`, `class E < A::B::C`) —
 * exactly the two shapes the config-driven legacy heritage alternation
 * captured (heritage-extractors/configs/ruby.ts
 * `rubyHeritageShapes: ['constant', 'scope_resolution']`). In prose: the
 * legacy query matched a `class` whose name is a `constant` and whose
 * `superclass` is either a `constant` or a `scope_resolution`, capturing the
 * superclass constant as the inherited base.
 *
 * Previously this pass emitted only for a direct `(constant)` child, so the
 * production registry-primary path silently dropped `Outer::Super`
 * superclasses while the legacy heritage leg captured them — the exact
 * EXTENDS/IMPLEMENTS-drop bug of #1951.
 *
 * THE PARITY CONTRACT: the `@reference.name` bare text must equal the legacy
 * leg's `normalizeSupertypeName(baseNode)` reduction. For a `scope_resolution`
 * (`Outer::Super`, `A::B::C`) the normalizer recurses into the `name:` field
 * and returns the trailing `constant` (`Super` / `C`); this synth mirrors that
 * by reading the same `name:` tail. A bare `constant` is unchanged
 * (byte-identical to the prior emission). `module` nodes are excluded (no
 * superclass field). Mixins (include/extend/prepend) are untouched — they flow
 * through the `__heritage__:` import lane above.
 *
 * Edge type (EXTENDS vs IMPLEMENTS) is decided downstream from the resolved
 * target's symbol kind — this pass only emits `@reference.inherits`.
 */
function synthesizeRubySuperclassReferences(root: SyntaxNode): CaptureMatch[] {
  const out: CaptureMatch[] = [];
  walkNamedTree(root, (node) => {
    if (node.type !== 'class') return;
    const superclass = node.childForFieldName('superclass');
    if (superclass === null) return;
    const baseNode = extractRubySuperclassBaseNode(superclass);
    if (baseNode === null) return;
    out.push({
      '@reference.inherits': nodeToCapture('@reference.inherits', baseNode),
      '@reference.name': nodeToCapture('@reference.name', baseNode),
    });
  });
  return out;
}

/**
 * Reduce a Ruby `superclass` node to the bare `constant` the resolver should
 * look up, at parity with the legacy heritage leg's
 * `normalizeSupertypeName(baseNode)`:
 *
 *   - direct `(constant)` child (`class D < Super`)       → that constant
 *     (unchanged from the original emission — kept byte-identical)
 *   - `(scope_resolution)` child (`class C < Outer::Super`,
 *     `class E < A::B::C`)                                → the trailing
 *     `name:` constant (`Super` / `C`)
 *
 * A `scope_resolution` nests qualifier-first, name-last
 * (`scope: (...) name: (constant)`), so the `name:` field is always the
 * trailing simple identifier — the same tail `normalizeSupertypeName` reaches
 * by recursing through its `name` field. Any other shape returns null (no
 * edge), keeping this emitter at parity with the legacy alternation
 * (`['constant', 'scope_resolution']`).
 */
function extractRubySuperclassBaseNode(superclass: SyntaxNode): SyntaxNode | null {
  const directConstant = findChild(superclass, 'constant');
  if (directConstant !== null) return directConstant;
  const scoped = findChild(superclass, 'scope_resolution');
  if (scoped !== null) {
    const tail = scoped.childForFieldName('name');
    if (tail !== null && tail.type === 'constant') return tail;
  }
  return null;
}

function decomposeRubyImport(callNode: SyntaxNode, anchor: Capture): CaptureMatch | null {
  const methodNode = callNode.childForFieldName('method');
  if (methodNode === null) return null;
  const methodName = methodNode.text;
  if (methodName !== 'require' && methodName !== 'require_relative' && methodName !== 'load') {
    return null;
  }

  const argsNode = callNode.childForFieldName('arguments');
  const argNode = argsNode !== null ? argsNode.namedChild(0) : callNode.namedChild(1);
  if (argNode === null) return null;

  let sourcePath: string;
  if (argNode.type === 'string') {
    const contentChild = argNode.namedChild(0);
    sourcePath =
      contentChild !== null && contentChild.type === 'string_content'
        ? contentChild.text
        : argNode.text.replace(/^['"]|['"]$/g, '');
  } else {
    return null;
  }

  if (sourcePath === '') return null;

  // require_relative always resolves from this file, including a bare sibling
  // spelling. Preserve that distinction for the provider's import resolver.
  if (
    methodName === 'require_relative' &&
    !sourcePath.startsWith('./') &&
    !sourcePath.startsWith('../') &&
    !sourcePath.startsWith('/')
  ) {
    sourcePath = `./${sourcePath}`;
  }

  const segments = sourcePath.replace(/\\/g, '/').split('/');
  const lastSegment = segments[segments.length - 1]!;
  const moduleName = lastSegment.replace(/\.rb$/, '');

  return {
    '@import.statement': anchor,
    '@import.kind': syntheticCapture('@import.kind', callNode, 'wildcard'),
    '@import.source': syntheticCapture('@import.source', callNode, sourcePath),
    '@import.name': syntheticCapture('@import.name', callNode, moduleName),
  };
}

function computeRubyDeclarationArity(fnNode: SyntaxNode): {
  parameterCount?: number;
  requiredParameterCount?: number;
  parameterTypes?: string[];
} {
  const params = fnNode.childForFieldName('parameters');
  if (params === null) return { parameterCount: 0, requiredParameterCount: 0 };

  let totalCount = 0;
  let requiredCount = 0;
  const paramTypes: string[] = [];

  for (let i = 0; i < params.namedChildCount; i++) {
    const child = params.namedChild(i);
    if (child === null) continue;

    switch (child.type) {
      case 'identifier':
        totalCount++;
        requiredCount++;
        paramTypes.push('');
        break;
      case 'optional_parameter':
        totalCount++;
        paramTypes.push('');
        break;
      case 'splat_parameter':
        totalCount++;
        paramTypes.push('*args');
        break;
      case 'hash_splat_parameter':
        totalCount++;
        paramTypes.push('**kwargs');
        break;
      case 'block_parameter':
        // &block not counted in arity
        break;
      case 'keyword_parameter': {
        totalCount++;
        const hasDefault = child.childForFieldName('value') !== null;
        if (!hasDefault) requiredCount++;
        paramTypes.push('');
        break;
      }
      default:
        totalCount++;
        requiredCount++;
        paramTypes.push('');
        break;
    }
  }

  return {
    parameterCount: totalCount,
    requiredParameterCount: requiredCount,
    parameterTypes: paramTypes.length > 0 ? paramTypes : undefined,
  };
}

function computeRubyCallArity(callNode: SyntaxNode): number {
  const argList = callNode.childForFieldName('arguments');
  if (argList === null) return 0;

  let count = 0;
  for (let i = 0; i < argList.namedChildCount; i++) {
    const child = argList.namedChild(i);
    if (child !== null && child.type !== 'block') count++;
  }
  return count;
}

function scopeExtractionError(stage: string, filePath: string, err: unknown): Error {
  const reason = err instanceof Error ? err.message : String(err);
  return new Error(
    `[ruby] tree-sitter ${stage} failed for ${filePath}: ${reason}; skipping scope extraction for this file`,
  );
}

/**
 * Every node kind that can (re)bind a local name, with the field (or `null`
 * for the whole node) holding its binding positions, and — per kind — the
 * walker that decides whether the name is BOUND there rather than merely
 * mentioned (`siteBinds`). Enumerated from tree-sitter-ruby:
 *
 *   - `assignment` / `operator_assignment` `left`, `for` `pattern`: the
 *     target binds the name only when it IS the identifier or reaches it
 *     through `left_assignment_list` / `destructured_left_assignment` /
 *     `rest_assignment` (`a, user = …`, `(a, user), b = …`, `a, *user = …`).
 *     A `call` or `element_reference` target writes INTO a receiver
 *     (`user.name = x`, `user[0] = 1`, `user.a, user.b = …`, `user.count += 1`)
 *     and binds nothing.
 *   - `rescue` `variable` (`rescue => user`).
 *   - `in_clause` / `match_pattern` / `test_pattern` `pattern`: identifiers in
 *     binding positions of a `case … in` / `=>` / `in` pattern — array/find/
 *     hash/alternative/parenthesized patterns, `=> name` (`as_pattern`),
 *     `*rest` / `**rest`, a `keyword_pattern` value, and the hash shorthand
 *     `{user:}` whose `keyword_pattern` has a key and no value. A pinned
 *     `^user` (`variable_reference_pattern`) or `^(expr)`
 *     (`expression_reference_pattern`) only READS and binds nothing.
 *
 * Parameter shadows belong to their own scopes, including lambda defaults
 * (RUBY-03), so they do not rebind the outer tagged parameter.
 *
 * Known rebindings the AST cannot show (documented gaps, not guarded): a
 * regex named capture `/(?<user>…)/ =~ s`, `binding.local_variable_set`, `eval`.
 */
const REBINDING_POSITIONS: ReadonlyMap<string, string | null> = new Map([
  ['assignment', 'left'],
  ['operator_assignment', 'left'],
  ['for', 'pattern'],
  ['rescue', 'variable'],
  ['in_clause', 'pattern'],
  ['match_pattern', 'pattern'],
  ['test_pattern', 'pattern'],
]);

/**
 * Parameter names a `method_parameters` / `block_parameters` /
 * `lambda_parameters` node binds, in source order. Optional, keyword, splat,
 * hash-splat and block parameters carry the name in a `name` field; a
 * destructured parameter `(a, b)` nests plain identifiers; block locals
 * (`|x; user|`) are plain identifiers too. A default VALUE is not a name.
 */
function rubyParameterNames(paramsNode: SyntaxNode | null): string[] {
  const names: string[] = [];
  if (paramsNode === null) return names;
  const visit = (node: SyntaxNode): void => {
    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i);
      if (child === null) continue;
      if (child.type === 'identifier') {
        names.push(child.text);
      } else if (child.type === 'destructured_parameter') {
        visit(child);
      } else {
        const name = child.childForFieldName('name');
        if (name !== null && name.type === 'identifier') names.push(name.text);
      }
    }
  };
  visit(paramsNode);
  return names;
}

/**
 * The parameters a scope node DECLARES, for `@scope.lexical-names` (RUBY-03).
 *
 * The shared receiver walk stops at the nearest scope that owns the receiver's
 * name, and a scope owns a name it holds no type for only through its lexical
 * names. Without them an untyped `|user|` was invisible, and the walk climbed
 * past it to a same-named outer binding: `user = User.new; items.each { |user|
 * user.save }` resolved the block's `user.save` to `User#save`.
 *
 * - `method` / `singleton_method` and `do_block` / `block` hold their own
 *   `parameters` field (a block's includes block locals, `|x; user|`).
 * - A stabby lambda's parameter list is a SIBLING of its body block
 *   (`(lambda parameters: (lambda_parameters) body: (block))`), and the body is
 *   the scope, so the lambda's names are listed on its body.
 *
 * Numbered (`_1`) and `it` parameters are not declared: the grammar parses them
 * as plain identifiers, `_1` cannot name an outer local, and `it` reads an
 * outer local of that name when one exists. Locals are not listed: in a block a
 * name the enclosing scope already binds is the SAME variable, so listing it
 * would cut a real capture; in a method a local does not exist before its first
 * assignment (`user.save` there still calls a `user` reader), and lexical names
 * carry no position.
 */
function rubyScopeLexicalNames(scopeNode: SyntaxNode): string[] {
  const names = rubyParameterNames(scopeNode.childForFieldName('parameters'));
  const parent = scopeNode.parent;
  if (parent !== null && parent.type === 'lambda') {
    const body = parent.childForFieldName('body');
    if (body !== null && body.id === scopeNode.id) {
      names.push(...rubyParameterNames(parent.childForFieldName('parameters')));
    }
  }
  return names;
}

/** Does a method call cross a parameter claim with an available self binding? */
function rubyBareCallNeedsSelfReceiver(
  identifier: SyntaxNode,
  bindings: Map<number, RubyScopeBindings>,
): boolean {
  rubyBoundReadIds(identifier.tree.rootNode, bindings);
  return rubySelfReceivers.get(bindings)!.has(identifier.id);
}

/** Publish the parameters `scopeNode` declares on its scope match, when it declares any. */
function attachRubyLexicalNames(
  grouped: Record<string, Capture>,
  scopeNode: SyntaxNode | undefined,
): void {
  if (scopeNode === undefined) return;
  const names = rubyScopeLexicalNames(scopeNode);
  if (names.length === 0) return;
  grouped['@scope.lexical-names'] = syntheticCapture(
    '@scope.lexical-names',
    scopeNode,
    JSON.stringify(names),
  );
}

/** Lambda defaults live outside the body block and see only earlier binders. */
function emitRubyLambdaDefaultScopes(lambda: SyntaxNode, out: CaptureMatch[]): void {
  const params = lambda.childForFieldName('parameters');
  if (params === null) return;
  const boundAt = new Map<string, number>();
  collectRubyParameterNames(params, (name, offset) => boundAt.set(name, offset));
  for (const parameter of params.namedChildren) {
    const value = parameter.childForFieldName('value');
    if (value === null) continue;
    const names = new Set<string>();
    // Store only claims used by this expression, not every preceding name:
    // N defaults reading one parameter must emit O(N), not O(N²), metadata.
    walkNamedTree(value, (node) => {
      if (node.type !== 'identifier') return;
      const offset = boundAt.get(node.text);
      if (offset !== undefined && offset < value.startIndex) names.add(node.text);
    });
    if (names.size === 0) continue;
    out.push({
      '@scope.block': nodeToCapture('@scope.block', value),
      '@scope.lexical-names': syntheticCapture(
        '@scope.lexical-names',
        value,
        JSON.stringify([...names]),
      ),
    });
  }
}

/** Containers an assignment / `for` target passes through to the names it binds. */
const LHS_CONTAINERS: ReadonlySet<string> = new Set([
  'left_assignment_list',
  'destructured_left_assignment',
  'rest_assignment',
  'exception_variable',
]);

/** Does an assignment-like TARGET bind `name` itself (not a receiver it writes into)? */
function lhsBinds(target: SyntaxNode, name: string): boolean {
  if (target.type === 'identifier') return target.text === name;
  if (!LHS_CONTAINERS.has(target.type)) return false;
  for (let i = 0; i < target.namedChildCount; i++) {
    const child = target.namedChild(i);
    if (child !== null && lhsBinds(child, name)) return true;
  }
  return false;
}

/** Does a `case … in` / `=>` / `in` pattern bind `name`? */
function patternBinds(pattern: SyntaxNode, name: string): boolean {
  switch (pattern.type) {
    case 'identifier':
      return pattern.text === name;
    case 'variable_reference_pattern':
    case 'expression_reference_pattern':
      // `^user` / `^(expr)` READ the local or the expression; they bind
      // nothing. (An assignment nested inside a pinned expression is a corner
      // that is accepted unseen.)
      return false;
    case 'keyword_pattern': {
      const value = pattern.childForFieldName('value');
      if (value !== null) return patternBinds(value, name);
      // `{user:}` — key with no value binds a local of the key's name.
      const key = pattern.childForFieldName('key');
      return key !== null && key.text.replace(/:$/, '') === name;
    }
    case 'as_pattern': {
      const bound = pattern.childForFieldName('name');
      if (bound !== null && bound.text === name) return true;
      const value = pattern.childForFieldName('value');
      return value !== null && patternBinds(value, name);
    }
    case 'splat_parameter':
    case 'hash_splat_parameter': {
      const bound = pattern.childForFieldName('name');
      return bound !== null && bound.text === name;
    }
    default: {
      // array/find/hash/alternative/parenthesized patterns and anything else:
      // recurse, so an unknown pattern kind errs toward declining.
      for (let i = 0; i < pattern.namedChildCount; i++) {
        const child = pattern.namedChild(i);
        if (child !== null && patternBinds(child, name)) return true;
      }
      return false;
    }
  }
}

/** Is `name` BOUND (not merely mentioned) at the binding site of a `REBINDING_POSITIONS` node? */
function siteBinds(nodeType: string, site: SyntaxNode, name: string): boolean {
  switch (nodeType) {
    case 'assignment':
    case 'operator_assignment':
    case 'for':
    case 'rescue':
      return lhsBinds(site, name);
    case 'in_clause':
    case 'match_pattern':
    case 'test_pattern':
      return patternBinds(site, name);
    default:
      return false;
  }
}

/**
 * True when `name` can be rebound anywhere in the method body — any of the
 * `REBINDING_POSITIONS`, at any depth. A nested block, lambda body or `def`
 * that declares the name is not a rebinding: it lists the name on its own
 * scope, where the receiver walk stops (RUBY-03), so an untyped same-named
 * local inside it no longer climbs to the outer tag.
 */
function isReboundInMethod(methodNode: SyntaxNode, name: string): boolean {
  for (const node of methodNode.descendantsOfType([...REBINDING_POSITIONS.keys()])) {
    const field = REBINDING_POSITIONS.get(node.type);
    const site = field === null || field === undefined ? node : node.childForFieldName(field);
    if (site !== null && siteBinds(node.type, site, name)) return true;
  }
  return false;
}

/**
 * Whether a YARD `@param` tag may type `name` inside `methodNode`.
 *
 * The tag's binding lives in the method's own scope (`rubyBindingScopeFor`
 * pins `@type-binding.parameter` there), where Pass 4 keeps the STRONGER of
 * two same-named facts: `parameter-annotation` (strength 2) outranks a
 * local's `constructor-inferred` type (strength 1, `typeBindingStrength`), so
 * `# @param user [AuditLog]` would override `user = User.new` in the body and
 * type `user.save` as `AuditLog#save` — before the pin the local won by scope
 * order. The tag therefore binds only a name that IS one of the method's
 * formal parameters (so a doc-drifted name types nothing), that is never
 * rebound anywhere in the body (`isReboundInMethod`), and that is not `self`
 * (the provider binds `self` itself; a `@param self` must not overwrite it).
 * Declining costs a missing edge; accepting would cost a wrong one.
 */
function yardParamNameIsBindable(methodNode: SyntaxNode, name: string): boolean {
  if (name === 'self') return false;
  if (!rubyParameterNames(methodNode.childForFieldName('parameters')).includes(name)) return false;
  return !isReboundInMethod(methodNode, name);
}

/**
 * Walk forward from a comment node, skipping consecutive comments,
 * and return the next `method` or `singleton_method` node (if any).
 */
function findFollowingMethod(commentNode: SyntaxNode): SyntaxNode | null {
  let sibling = commentNode.nextNamedSibling;
  while (sibling !== null && sibling.type === 'comment') {
    sibling = sibling.nextNamedSibling;
  }
  if (sibling === null) return null;
  if (sibling.type === 'method' || sibling.type === 'singleton_method') return sibling;
  // In tree-sitter-ruby, YARD comments before a method inside a class body
  // are children of `class`, while the method is inside `body_statement`.
  // Walk into body_statement to find the method.
  if (sibling.type === 'body_statement') {
    const first = sibling.firstNamedChild;
    if (first !== null && (first.type === 'method' || first.type === 'singleton_method')) {
      return first;
    }
  }
  return null;
}

/**
 * Walk forward from a comment node, skipping consecutive comments,
 * and return the next `call` node whose method is attr_accessor /
 * attr_reader / attr_writer (if any). Used to attach YARD `@return`
 * annotations to property declarations.
 */
function findFollowingAttrCall(commentNode: SyntaxNode): SyntaxNode | null {
  let sibling = commentNode.nextNamedSibling;
  while (sibling !== null && sibling.type === 'comment') {
    sibling = sibling.nextNamedSibling;
  }
  if (sibling === null) return null;
  if (sibling.type === 'body_statement') sibling = sibling.firstNamedChild;
  if (sibling === null) return null;
  if (sibling.type === 'call') {
    const methodNode = sibling.childForFieldName('method');
    if (methodNode !== null && ATTR_CALL_NAMES.has(methodNode.text)) {
      return sibling;
    }
  }
  return null;
}

/**
 * Normalize a YARD type string: for single-parameter generics like
 * `Array<User>` or `Array[User]` keep the inner type; for multi-param
 * generics like `Hash<Symbol, User>` strip the generic and return the
 * outer type name only.
 */
function normalizeYardType(raw: string): string {
  const trimmed = raw.trim();

  // Check for angle-bracket generics: Type<Inner> or Type<A, B>
  const angleMatch = trimmed.match(/^(\w+)<(.+)>$/);
  if (angleMatch) {
    const inner = angleMatch[2]!;
    // Single-param generic → return the inner type
    if (!inner.includes(',')) return inner.trim();
    // Multi-param generic → return the outer type
    return angleMatch[1]!;
  }

  // Check for bracket generics: Type[Inner]  (YARD sometimes uses this)
  const bracketMatch = trimmed.match(/^(\w+)\[(.+)\]$/);
  if (bracketMatch) {
    const inner = bracketMatch[2]!;
    if (!inner.includes(',')) return inner.trim();
    return bracketMatch[1]!;
  }

  return trimmed;
}
