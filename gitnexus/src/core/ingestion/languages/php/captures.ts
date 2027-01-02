/**
 * `emitScopeCaptures` for PHP (RFC #909 Ring 3 LANG-php).
 *
 * Drives the PHP scope query against tree-sitter-php and groups raw
 * matches into `CaptureMatch[]` for the central extractor. Layers two
 * synthesized streams on top:
 *
 *   1. **Decomposed use declarations** — each `namespace_use_declaration`
 *      is re-emitted with `@import.kind/source/name/alias` markers so
 *      `interpretPhpImport` can recover the ParsedImport shape without
 *      re-parsing raw text. Grouped uses fan out to one match per clause.
 *
 *   2. **Receiver-binding synthesis** — `$this` and `parent` type-bindings
 *      are synthesized on every non-static method entry. PHP's grammar
 *      does not express "implicit receiver of a non-static class method"
 *      via a clean `.scm` pattern, so we walk up the AST in code.
 *
 *   3. **Arity metadata synthesis** — `@declaration.parameter-count` /
 *      `@declaration.required-parameter-count` / `@declaration.parameter-types`
 *      are synthesized on function-like declarations so the registry can
 *      narrow overloads.
 *
 *   4. **PHPDoc synthesis** — @param and @return annotations in comment
 *      nodes preceding method/function declarations are extracted and emitted
 *      as `@type-binding.parameter` and `@type-binding.return` matches.
 *
 *   5. **Foreach loop synthesis** — `foreach ($users as $user)` emits
 *      a `@type-binding.alias` match binding the loop variable to the
 *      element type of the iterable (resolved from PHPDoc or scopeEnv).
 *
 *   6. **PHPDoc `@var` property synthesis** — a docblock on an UNTYPED
 *      property emits the `@type-binding.annotation` + `@declaration.property`
 *      pair the native typed-property rules emit, which is the only way PHP
 *      can declare a generic field type (#2833).
 *
 * Pure given the input source text. No I/O, no globals consulted.
 */

import type { Capture, CaptureMatch } from 'gitnexus-shared';
import { compareCodeUnits } from '../../../../lib/utils.js';
import {
  nodeIfType,
  nodeToCapture,
  sourceRangeKey,
  syntheticCapture,
  walkNamedTree,
} from '../../utils/ast-helpers.js';
import {
  refusedLiteralIndex,
  synthesizeReceiverChainCapture,
} from '../../utils/receiver-chain-captures.js';
import { phpSubscriptSelectsElement } from './index-operand.js';
import { unwrapTransparentReceiver } from '../../utils/call-analysis.js';
import { asciiLowerCase } from './qualified-function.js';
import { classifyUntypedMethodReturn } from '../../utils/untyped-method-return.js';
import { splitNamespaceUseDeclaration } from './import-decomposer.js';
import { computePhpArityMetadata } from './arity-metadata.js';
import { phpMethodConfig } from '../../method-extractors/configs/php.js';
import { storePhpFluentArguments, type PhpFluentArguments } from './fluent-arguments.js';
import {
  PHP_OWN_CLASS_NAMES,
  phpSelfReturnType,
  synthesizePhpReceiverBinding,
} from './receiver-binding.js';
import { getPhpParser, getPhpScopeQuery } from './query.js';
import {
  phpExpressionJoin,
  phpHolds,
  unparenthesized,
  type PhpExpressionArm,
} from './expression-flow.js';
import { PhpVariableWrites, type PhpWrite } from './variable-writes.js';
import { recordCacheHit, recordCacheMiss } from './cache-stats.js';
import { getTreeSitterBufferSize } from '../../constants.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { synthesizeCallableFlowCaptures } from '../../utils/callable-flow-captures.js';

type SyntaxNode = ReturnType<ReturnType<typeof getPhpParser>['parse']>['rootNode'];

function capturePhpReceiverChain(grouped: Record<string, Capture>, receiver?: SyntaxNode): void {
  if (!receiver) return;
  let rejected = false;
  synthesizeReceiverChainCapture(grouped, receiver, undefined, (node) => {
    if (phpSubscriptSelectsElement(node)) return true;
    rejected = true;
    return { kind: 'rejected' };
  });
  const tag = '@reference.receiver-chain';
  if (rejected && grouped[tag] === undefined)
    grouped[tag] = syntheticCapture(tag, receiver, refusedLiteralIndex);
}

const PHP_CALLABLE_CAPTURE_OPTIONS = {
  functionNodeTypes: new Set([
    'function_definition',
    'method_declaration',
    'anonymous_function',
    'arrow_function',
  ]),
  callNodeTypes: new Set(['function_call_expression']),
  parameterListNodeTypes: new Set(['formal_parameters', 'arguments']),
  // tree-sitter-php has no 'optional_parameter' node (defaults ride on
  // simple_parameter); property promotion is constructor-only and carries no
  // callable-flow value (#2522 review).
  parameterNodeTypes: new Set(['simple_parameter', 'variadic_parameter']),
  bindingNodeTypes: new Set(['assignment_expression']),
  assignmentNodeTypes: new Set(['assignment_expression']),
  identifierNodeTypes: new Set(['name', 'qualified_name', 'namespace_name']),
  functionScopedValueBindings: true,
  emitCanonicalInvokeReference: true,
  extractCallableReference: (node: SyntaxNode) => {
    if (node.type !== 'function_call_expression') return undefined;
    const args = node.childForFieldName('arguments');
    const isFirstClass =
      args?.namedChildren.some(
        (child) => child !== null && child.type === 'variadic_placeholder',
      ) === true;
    const target = node.childForFieldName('function');
    if (!isFirstClass || target === null || target.type === 'variable_name') return undefined;
    return { name: target.text.replace(/^\\+/, ''), anchor: target };
  },
} as const;

const PHP_NESTED_SCOPE_TYPES = new Set([
  ...PHP_CALLABLE_CAPTURE_OPTIONS.functionNodeTypes,
  'class_declaration',
  'anonymous_class',
]);

const PHP_RETURN_BLOCKS = new Set(['compound_statement', 'colon_block']);
const PHP_HERITAGE_DECLARATIONS = new Set([
  'class_declaration',
  'trait_declaration',
  'interface_declaration',
]);

function phpEnclosingClassName(fnNode: SyntaxNode): SyntaxNode | null {
  let cur = fnNode.parent;
  while (cur !== null) {
    if (cur.type === 'class_declaration') return cur.childForFieldName('name');
    if (cur.type === 'anonymous_class' || cur.type === 'trait_declaration') return null;
    cur = cur.parent;
  }
  return null;
}

export function phpNamespaceOf(node: SyntaxNode): string {
  let root = node;
  while (root.parent && root.parent.type !== 'program') {
    root = root.parent;
    if (root.type === 'namespace_definition') return root.childForFieldName('name')?.text ?? '';
  }
  for (let prev = root.previousNamedSibling; prev; prev = prev.previousNamedSibling) {
    if (prev.type === 'namespace_definition') return prev.childForFieldName('name')?.text ?? '';
  }
  return '';
}

function phpConstructsOwner(expr: SyntaxNode, className: SyntaxNode | null): boolean {
  if (!className || expr.type !== 'object_creation_expression') return false;
  const ctor = expr.namedChild(0);
  if (!ctor) return false;
  const name = asciiLowerCase(ctor.text);
  const local = asciiLowerCase(className.text);
  if (ctor.type === 'name') return name === 'self' || name === local;
  if (ctor.type === 'relative_name') return name === `namespace\\${local}`;
  if (ctor.type !== 'qualified_name' || !name.startsWith('\\')) return false;
  const namespace = asciiLowerCase(phpNamespaceOf(className));
  return name.slice(1) === [namespace, local].filter(Boolean).join('\\');
}

function phpReturnsCurrentClass(expr: SyntaxNode, bound: boolean): boolean {
  if (expr.type === 'variable_name') return bound && expr.text === '$this';
  const ctor = expr.type === 'object_creation_expression' ? expr.namedChild(0) : null;
  return ctor?.type === 'name' && asciiLowerCase(ctor.text) === 'static';
}

function phpDelegatesToParent(expr: SyntaxNode, methodName: string): boolean {
  if (expr.type !== 'scoped_call_expression') return false;
  const scope = expr.childForFieldName('scope');
  const name = expr.childForFieldName('name');
  return (
    scope?.type === 'relative_scope' &&
    asciiLowerCase(scope.text) === 'parent' &&
    name?.type === 'name' &&
    asciiLowerCase(name.text) === methodName &&
    expr.childForFieldName('arguments')?.namedChild(0)?.type !== 'variadic_placeholder'
  );
}

function phpReturnBranchArms(stmt: SyntaxNode): SyntaxNode[] | null {
  if (stmt.type !== 'if_statement') return null;
  const first = stmt.childForFieldName('body');
  const arms = stmt.childrenForFieldName('alternative');
  if (!first || arms.at(-1)?.type !== 'else_clause') return null;
  const bodies = arms.map((arm) => arm.childForFieldName('body'));
  return bodies.every((body) => body !== null) ? [first, ...bodies] : null;
}

function phpMethodYields(body: SyntaxNode): boolean {
  return body.descendantsOfType('yield_expression').some((expr) => {
    let owner = expr.parent;
    while (owner && owner.id !== body.id && !PHP_NESTED_SCOPE_TYPES.has(owner.type))
      owner = owner.parent;
    return owner?.id === body.id;
  });
}

function classifyPhpUntypedMethodReturn(fnNode: SyntaxNode, methodName: string | undefined) {
  const native = fnNode.childForFieldName('return_type');
  const className = phpEnclosingClassName(fnNode);
  if (native && (!className || asciiLowerCase(native.text) !== asciiLowerCase(className.text)))
    return undefined;
  const unknown = native ? undefined : 'unknown';
  const body = fnNode.childForFieldName('body');
  if (!body || !methodName || phpMethodYields(body)) return unknown;
  const name = asciiLowerCase(methodName);
  const bound = !fnNode.namedChildren.some((child) => child.type === 'static_modifier');
  const kind = classifyUntypedMethodReturn(body, {
    nestedScopeTypes: PHP_NESTED_SCOPE_TYPES,
    blockTypes: PHP_RETURN_BLOCKS,
    returnNodeType: 'return_statement',
    unwrapReturnExpr: (ret) => {
      const value = ret.namedChild(0);
      return value && unwrapTransparentReceiver(value);
    },
    isSelfExpr: (expr) => phpReturnsCurrentClass(expr, bound),
    isSelfConstructionExpr: (expr) => phpConstructsOwner(expr, className),
    isSuperCallExpr: (expr) => phpDelegatesToParent(expr, name),
    extractExhaustiveBranchArms: phpReturnBranchArms,
  });
  if (native && kind !== 'self') return undefined;
  return kind ?? unknown;
}

function attachPhpMethodReturn(grouped: Record<string, Capture>, fnNode: SyntaxNode): void {
  const anchor = grouped['@declaration.method'];
  const returnType = fnNode.childForFieldName('return_type')?.text;
  const untypedReturnKind = classifyPhpUntypedMethodReturn(
    fnNode,
    grouped['@declaration.name']?.text,
  );
  if (!anchor || (!untypedReturnKind && !returnType)) return;
  grouped['@declaration.method'] = {
    ...anchor,
    declaration: {
      ...(returnType && { returnType }),
      ...(untypedReturnKind && { untypedReturnKind }),
    },
  };
}

const FUNCTION_DECL_TAGS = ['@declaration.method', '@declaration.function'] as const;

/** tree-sitter-php node types that the method extractor accepts. */
const FUNCTION_NODE_TYPES = [
  'method_declaration',
  'function_definition',
  'anonymous_function',
  'arrow_function',
] as const;

/** A callable on the receiver spine cannot be encoded as an ordinary invocation. */
function receiverCreatesCallable(
  node: SyntaxNode | undefined,
  cache: Map<number, boolean>,
): boolean {
  let current: SyntaxNode | null | undefined = node;
  const path: number[] = [];
  let result = false;
  while (current != null) {
    const cached = cache.get(current.id);
    if (cached !== undefined) {
      result = cached;
      break;
    }
    path.push(current.id);
    if (
      current
        .childForFieldName('arguments')
        ?.namedChildren.some((child) => child.type === 'variadic_placeholder')
    ) {
      result = true;
      break;
    }
    // Follow the receiver/callee, never a regular call's argument values.
    current =
      current.type === 'function_call_expression'
        ? current.childForFieldName('function')
        : current.firstNamedChild;
  }
  for (const id of path) cache.set(id, result);
  return result;
}

/** The untyped property rule overlaps the typed one. The assignment rules can also
 * cover stores which the PHP positional write pass observes. Keep one capture per anchor. */
function phpQueryAnchors(matches: ReturnType<ReturnType<typeof getPhpScopeQuery>['matches']>) {
  const assignments = new Set<number>();
  const typedPropertyAnchorIds = new Set<number>();
  const anonymousMethodIds = new Set<number>();
  for (const match of matches) {
    const binding = match.captures.find(
      (entry) => entry.name === 'type-binding.constructor' || entry.name === 'type-binding.alias',
    );
    const property = match.captures.find((entry) => entry.name === 'declaration.property');
    if (binding) assignments.add(binding.node.id);
    if (property) typedPropertyAnchorIds.add(property.node.id);
    for (const { name, node } of match.captures) {
      if (name !== 'scope.class' || node.type !== 'anonymous_class') continue;
      for (const member of node.childForFieldName('body')?.namedChildren ?? [])
        anonymousMethodIds.add(member.id);
    }
  }
  return { assignments, typedPropertyAnchorIds, anonymousMethodIds };
}

function appendPhpVariableWrites(
  out: CaptureMatch[],
  branchMemo: PhpBranchMemo,
  docParamDecisions: PhpDocParamDecisions,
): void {
  for (const write of branchMemo.writes.extra) {
    if (!isDeclinedPhpDocParamLocal(write.anchor, write.name, docParamDecisions))
      out.push(
        ...confineBranchRebinding(phpWriteCapture(write), write.anchor, write.name, branchMemo),
      );
  }
  for (const read of branchMemo.writes.loopReads) {
    if (!isDeclinedPhpDocParamLocal(read.anchor, read.name, docParamDecisions))
      out.push(phpWriteCapture(read));
  }
}

export function emitPhpScopeCaptures(
  sourceText: string,
  filePath: string,
  cachedTree?: unknown,
): readonly CaptureMatch[] {
  storePhpFluentArguments(filePath);
  const fluentArgs: PhpFluentArguments = { formals: {}, named: {}, heads: [] };
  // Skip the parse when the caller already produced a Tree for this source.
  // The cachedTree parameter is typed as `unknown` at the LanguageProvider
  // contract layer; cast here at the use site.
  let tree = cachedTree as ReturnType<ReturnType<typeof getPhpParser>['parse']> | undefined;
  if (tree === undefined) {
    tree = parseSourceSafe(getPhpParser(), sourceText, undefined, {
      bufferSize: getTreeSitterBufferSize(sourceText),
    });
    recordCacheMiss();
  } else {
    recordCacheHit();
  }

  const rawMatches = getPhpScopeQuery().matches(tree.rootNode);
  const out: CaptureMatch[] = [];
  const receiverCallableCache = new Map<number, boolean>();
  // One PHPDoc `@param` decision per callable, shared by the scope mask, the
  // parameter and foreach bindings, and the local-inference drop below.
  const docParamDecisions = createPhpDocParamDecisions();
  const { assignments, typedPropertyAnchorIds, anonymousMethodIds } = phpQueryAnchors(rawMatches);
  const writes = new PhpVariableWrites(tree.rootNode, assignments, PHP_SUPERGLOBALS);
  const branchMemo = createPhpBranchMemo(writes, docParamDecisions);

  // The one full-tree walk: class/trait heritage, and PHPDoc `@var` on an
  // untyped property. Run BEFORE the match loop rather than appended after it,
  // because the property declarations the `@var` half claims must join
  // `typedPropertyAnchorIds`: it emits the same `@declaration.property` the
  // typed rule does, so without this the loose `@declaration.variable`
  // catch-all would declare the very same node a second time under its
  // `$`-sigilled name — exactly the duplicate the set above exists to suppress.
  // Its matches are still appended in the original order after the loop.
  const walked = synthesizePhpTreeWalkCaptures(tree.rootNode);
  for (const id of walked.docPropertyAnchorIds) typedPropertyAnchorIds.add(id);
  const hiddenOuterVariables = phpHiddenOuterVariables(tree.rootNode);

  for (const m of rawMatches) {
    // Group captures by their tag name. Tree-sitter strips the leading
    // `@`; we put it back so the central extractor's prefix lookups work.
    const grouped: Record<string, Capture> = {};
    // Parallel tag -> captured SyntaxNode map: the query hands us each matched
    // node as c.node, so anchors resolve via a type-guarded lookup (nodeIfType)
    // instead of re-deriving them with findNodeAtRange(tree.rootNode, ...) per
    // match — the O(matches x rootChildren) root-walk fixed for go #1915 /
    // python #1918, mirrored here.
    const nodeMap: Record<string, SyntaxNode> = {};
    for (const c of m.captures) {
      const tag = '@' + c.name;
      grouped[tag] = nodeToCapture(tag, c.node);
      nodeMap[tag] = c.node;
    }
    if (Object.keys(grouped).length === 0) continue;

    // Cross-match dedup for the typed-property double-match described above:
    // skip @declaration.variable matches whose anchor was already captured as
    // @declaration.property in an earlier match.
    if (grouped['@declaration.variable'] !== undefined) {
      const varCap = m.captures.find((c) => c.name === 'declaration.variable');
      if (varCap !== undefined && typedPropertyAnchorIds.has(varCap.node.id)) continue;
    }

    // A local inference binding (`$x = new A()`, `$x = $y`, `$x = f()`,
    // `$x = $o->m()`) for a documented formal whose `@param` tag was declined
    // would type every use of the name in that callable and defeat its mask
    // (`phpDeclinedDocParamsCapture`); drop it.
    const localBindingAnchor =
      nodeMap['@type-binding.constructor'] ?? nodeMap['@type-binding.alias'];
    const localBindingName = grouped['@type-binding.name']?.text;
    if (
      localBindingAnchor !== undefined &&
      localBindingName !== undefined &&
      isDeclinedPhpDocParamLocal(localBindingAnchor, localBindingName, docParamDecisions)
    )
      continue;

    // Normalize PHP property declarations: strip leading `$` from
    // `@declaration.name` for @declaration.property matches. PHP stores
    // field names WITHOUT the `$` sigil in the graph so that member access
    // lookups like `$user->address` can find the property named `address`
    // (not `$address`). `@type-binding.annotation` already strips `$` in
    // `interpretPhpTypeBinding`; this mirrors that for the declaration side.
    //
    // Only applies to `@declaration.property` — typed class properties and
    // constructor-promoted parameters. Untyped `@declaration.variable` keeps
    // its `$` prefix (those defs are Variable type and not in the field
    // registry, so their name doesn't affect member lookup).
    if (
      grouped['@declaration.property'] !== undefined &&
      grouped['@declaration.name'] !== undefined
    ) {
      const nameCap = grouped['@declaration.name'];
      if (nameCap.text.startsWith('$')) {
        grouped['@declaration.name'] = { ...nameCap, text: nameCap.text.slice(1) };
      }
    }

    // Normalize PHP receiver expressions so the compound-receiver resolver
    // can walk chains expressed with `->` (PHP) as if they used `.` (the
    // resolver's canonical separator). Without this, `$user->address->save()`
    // has receiver text `$user->address` — the resolver sees no `.` separator,
    // treats it as a bare identifier, and cannot walk field types.
    //
    // Transformation applied to `@reference.receiver` captures:
    //   1. Replace `->` with `.`           ($user->address → $user.address)
    //   2. Strip leading `$` from each segment ($user.address → user.address)
    //   3. Strip trailing `?` on null-safe receivers ($user? → user)
    //
    // This is a PHP-local normalization — no shared pipeline code is changed.
    if (grouped['@reference.receiver'] !== undefined) {
      const recvCap = grouped['@reference.receiver']!;
      // `SELF::`, `Static::` and `PARENT::` are the same keywords in any case.
      const normalized =
        nodeMap['@reference.receiver']?.type === 'relative_scope'
          ? recvCap.text.toLowerCase()
          : normalizePhpReceiver(recvCap.text);
      if (normalized !== recvCap.text) {
        grouped['@reference.receiver'] = { ...recvCap, text: normalized };
      }
    }

    // Normalize static property write: strip leading `$` from `@reference.name`
    // so `User::$count` resolves to property `count` (stored without `$` in graph).
    if (grouped['@reference.write.static'] !== undefined) {
      const nameCap = grouped['@reference.name'];
      if (nameCap !== undefined && nameCap.text.startsWith('$')) {
        grouped['@reference.name'] = {
          ...nameCap,
          text: nameCap.text.slice(1),
        };
      }
      // Re-tag as @reference.write.member so downstream passes see a uniform write kind.
      grouped['@reference.write.member'] = grouped['@reference.write.static']!;
      delete grouped['@reference.write.static'];
    }

    // Decompose each `namespace_use_declaration` so `interpretPhpImport`
    // sees the kind/source/name/alias markers it consumes.
    if (grouped['@import.statement'] !== undefined) {
      const stmtNode = nodeIfType(nodeMap['@import.statement'], 'namespace_use_declaration');
      if (stmtNode !== null) {
        const decomposed = splitNamespaceUseDeclaration(stmtNode);
        if (decomposed.length > 0) {
          for (const d of decomposed) out.push(d);
          continue;
        }
      }
      // Defensive fallback: emit the raw match.
      // Structural receiver chain for a call whose receiver is itself an
      // expression, so resolution can type it by folding over structure
      // instead of re-parsing the receiver's source text. Self-gating: a
      // non-call match, an absent receiver, or a chain with no nameable base
      // all leave `grouped` untouched.
      if (!receiverCreatesCallable(nodeMap['@reference.receiver'], receiverCallableCache))
        capturePhpReceiverChain(grouped, nodeMap['@reference.receiver']);
      out.push(grouped);
      continue;
    }

    // Synthesize `$this` / `parent` receiver type-bindings on every
    // non-static method-like. Mirrors C#'s `this` / `base` synthesis.
    if (grouped['@scope.function'] !== undefined) {
      // Structural receiver chain for a call whose receiver is itself an
      // expression, so resolution can type it by folding over structure
      // instead of re-parsing the receiver's source text. Self-gating: a
      // non-call match, an absent receiver, or a chain with no nameable base
      // all leave `grouped` untouched.
      if (!receiverCreatesCallable(nodeMap['@reference.receiver'], receiverCallableCache))
        capturePhpReceiverChain(grouped, nodeMap['@reference.receiver']);
      const fnNode = nodeIfType(nodeMap['@scope.function'], ...FUNCTION_NODE_TYPES);
      const docParams = fnNode === null ? NO_PHP_DOC_PARAMS : docParamDecisions(fnNode);
      // Shadow every declined `@param` name on this callable's own scope.
      const declinedMask =
        fnNode === null ? undefined : phpDeclinedDocParamsCapture(fnNode, docParams);
      if (declinedMask !== undefined) grouped[PHP_DECLINED_DOC_PARAMS_TAG] = declinedMask;
      // An anonymous class has no name to type `self` and `static` with. Stop the
      // lookup at its methods, or they would name the class around it.
      const hidden =
        fnNode === null
          ? []
          : [
              ...(hiddenOuterVariables.get(fnNode.id) ?? []),
              ...(anonymousMethodIds.has(fnNode.id) ? PHP_OWN_CLASS_NAMES : []),
            ];
      if (hidden.length > 0)
        grouped['@scope.lexical-names'] = syntheticCapture(
          '@scope.lexical-names',
          fnNode,
          JSON.stringify(hidden),
        );
      out.push(grouped);
      if (fnNode !== null) {
        for (const synth of synthesizePhpReceiverBinding(fnNode)) {
          out.push(synth);
        }
        // Synthesize PHPDoc @param and @return type bindings for this fn.
        for (const synth of synthesizePhpDocBindings(fnNode, docParams)) {
          out.push(synth);
        }
        // Synthesize foreach loop variable bindings inside this fn body.
        for (const synth of synthesizeForeachBindings(
          fnNode,
          docParams,
          docParamDecisions,
          branchMemo,
        )) {
          out.push(synth);
        }
      }
      continue;
    }

    // Synthesize arity metadata on function-like declarations so the
    // registry can narrow overloads.
    const declTag = FUNCTION_DECL_TAGS.find((t) => grouped[t] !== undefined);
    if (declTag !== undefined) {
      const fnNode = nodeIfType(nodeMap[declTag], ...FUNCTION_NODE_TYPES);
      if (fnNode !== null) {
        recordPhpMethodResult(fnNode, sourceText, grouped, fluentArgs);
        const arity = computePhpArityMetadata(fnNode);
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
        if (declTag === '@declaration.method') attachPhpMethodReturn(grouped, fnNode);
      }
    }

    // Synthesize `@reference.arity` on every call site so the registry's
    // arity filter can narrow overloads. Count the `argument` children of
    // the backing `arguments` node. Mirrors C#'s pattern (csharp/captures.ts
    // lines 149-186). PHP needs this for arity-based dispatch (Cluster H).
    const callTag = (
      ['@reference.call.free', '@reference.call.member', '@reference.call.constructor'] as const
    ).find((t) => grouped[t] !== undefined);
    if (callTag !== undefined || grouped['@type-binding.alias'] !== undefined) {
      const possibleFirstClass =
        callTag !== undefined
          ? nodeIfType(nodeMap[callTag], 'function_call_expression')
          : nodeIfType(nodeMap['@type-binding.alias'], 'assignment_expression')?.childForFieldName(
              'right',
            );
      const argumentsNode = possibleFirstClass?.childForFieldName('arguments');
      const calleeNode = possibleFirstClass?.childForFieldName('function');
      if (
        possibleFirstClass &&
        calleeNode &&
        argumentsNode &&
        (grouped['@reference.qualified-name'] !== undefined ||
          grouped['@type-binding.qualified-callee'] !== undefined)
      ) {
        // The grammar treats some PHP identifier bytes as whitespace outside
        // the callee. Refuse that shortened name instead of borrowing a factory.
        const gap = possibleFirstClass.namedChildren
          .filter(
            (node) =>
              node.type === 'comment' &&
              node.startIndex >= calleeNode.endIndex &&
              node.endIndex <= argumentsNode.startIndex,
          )
          .reduce(
            (text, comment) => text.replace(comment.text, ''),
            sourceText.slice(calleeNode.endIndex, argumentsNode.startIndex),
          );
        if (/[^\S\x00-\x7F]/u.test(gap)) continue;
      }
      if (
        argumentsNode?.namedChildren.some(
          (child) => child !== null && child.type === 'variadic_placeholder',
        ) === true
      ) {
        // PHP 8.1 `target(...)` creates a Closure; it does not invoke target.
        // Callable-flow synthesis below owns this site as a seed.
        continue;
      }
    }
    if (callTag !== undefined && grouped['@reference.arity'] === undefined) {
      const callNode = nodeIfType(
        nodeMap[callTag],
        'function_call_expression',
        'member_call_expression',
        'nullsafe_member_call_expression',
        'scoped_call_expression',
        'object_creation_expression',
      );
      if (callNode !== null) {
        const argList = callNode.childForFieldName('arguments');
        const args: SyntaxNode[] = [];
        if (argList !== null) {
          for (let i = 0; i < argList.namedChildCount; i++) {
            const child = argList.namedChild(i);
            if (child !== null && child.type === 'argument') args.push(child);
          }
        }
        grouped['@reference.arity'] = syntheticCapture(
          '@reference.arity',
          callNode,
          String(args.length),
        );
        recordNamedArguments(callTag, grouped, args, fluentArgs);
        recordGroupedReceiverHead(callTag, grouped, callNode, fluentArgs);
        // Infer argument types from literal nodes for type-based narrowing.
        // Non-literal arguments emit empty string ("unknown" = any-match).
        const argTypes = args.map((arg) => inferPhpArgType(arg));
        grouped['@reference.parameter-types'] = syntheticCapture(
          '@reference.parameter-types',
          callNode,
          JSON.stringify(argTypes),
        );
      }
    }

    // Structural receiver chain for a call whose receiver is itself an
    // expression, so resolution can type it by folding over structure
    // instead of re-parsing the receiver's source text. Self-gating: a
    // non-call match, an absent receiver, or a chain with no nameable base
    // all leave `grouped` untouched.
    if (!receiverCreatesCallable(nodeMap['@reference.receiver'], receiverCallableCache))
      capturePhpReceiverChain(grouped, nodeMap['@reference.receiver']);
    if (localBindingAnchor !== undefined && localBindingName !== undefined)
      out.push(
        ...confineBranchRebinding(grouped, localBindingAnchor, localBindingName, branchMemo),
      );
    else out.push(grouped);
  }

  appendPhpVariableWrites(out, branchMemo, docParamDecisions);
  out.push(...walked.inheritance);
  out.push(...walked.docProperties);
  out.push(...synthesizeCallableFlowCaptures(tree.rootNode, PHP_CALLABLE_CAPTURE_OPTIONS));

  storePhpFluentArguments(filePath, fluentArgs);
  return out;
}

// ─── PHP whole-tree synthesis ────────────────────────────────────────────────

/**
 * The single `walkNamedTree` pass of `emitPhpScopeCaptures`, dispatching every
 * synthesis that needs to see the whole tree.
 *
 * ONE walk, not one per synthesis. A tree-sitter node walk is not cheap next to
 * the work it feeds: measured on a 1.2k-line PHP source (9.6k nodes), a single
 * `walkNamedTree` pass costs 7.4 ms against 2.1 ms to PARSE the file, because
 * every step materializes node wrappers across the N-API boundary. So a new
 * node kind is a branch here rather than a pass of its own — the two below emit
 * into separate arrays, and `emitPhpScopeCaptures` appends them in the order
 * they were appended when they were two passes.
 *
 * The `@reference.inherits` half exists so the registry-primary
 * scope-resolution path emits EXTENDS / IMPLEMENTS edges (mirrors C#
 * `synthesizeCsharpInheritanceReferences` / C++ `emitCppInheritanceCaptures`).
 * Without it, PHP inheritance edges came only from the legacy heritage-capture
 * leg (removed in #942), which the worker pipeline drops for registry-primary
 * languages (issue #1951). See {@link emitPhpDocPropertyBinding} for the other.
 */
function synthesizePhpTreeWalkCaptures(root: SyntaxNode): {
  readonly inheritance: readonly CaptureMatch[];
  readonly docProperties: readonly CaptureMatch[];
  readonly docPropertyAnchorIds: ReadonlySet<number>;
} {
  const inheritance: CaptureMatch[] = [];
  const docProperties: CaptureMatch[] = [];
  const docPropertyAnchorIds = new Set<number>();
  walkNamedTree(root, (node) => {
    if (PHP_HERITAGE_DECLARATIONS.has(node.type)) {
      emitPhpHeritageReferences(node, inheritance);
    } else if (node.type === 'property_declaration') {
      emitPhpDocPropertyBinding(node, docProperties, docPropertyAnchorIds);
    }
  });
  return { inheritance, docProperties, docPropertyAnchorIds };
}

/**
 * Interface parents use EXTENDS. For class and trait declarations, the
 * inheritance pass selects EXTENDS or IMPLEMENTS from the resolved target.
 */
function emitPhpHeritageReferences(node: SyntaxNode, out: CaptureMatch[]): void {
  if (node.type === 'interface_declaration') {
    const bases = findNamedChild(node, 'base_clause');
    if (bases) {
      const parents: CaptureMatch[] = [];
      emitPhpBaseNames(bases, parents);
      const kind = syntheticCapture('@reference.heritage-kind', bases, 'EXTENDS');
      for (const parent of parents) out.push({ ...parent, '@reference.heritage-kind': kind });
    }
    return;
  }
  if (node.type === 'class_declaration') {
    // extends: single base_clause child carrying one base name.
    const baseClause = findNamedChild(node, 'base_clause');
    if (baseClause !== null) emitPhpBaseNames(baseClause, out);
    // implements: class_interface_clause may list several interfaces.
    const ifaceClause = findNamedChild(node, 'class_interface_clause');
    if (ifaceClause !== null) emitPhpBaseNames(ifaceClause, out);
  }
  // trait use: `use TraitName;` inside the class body, and trait-uses-trait:
  // `use OtherTrait;` inside a trait body.
  emitPhpTraitUses(node, out);
}

/**
 * Emit `@reference.inherits` for every `use_declaration` (trait use) in the
 * declaration body of `node` (a class_declaration or trait_declaration).
 * Class-body `use_declaration` is the trait-use node (distinct from the
 * top-level `namespace_use_declaration` import node).
 */
function emitPhpTraitUses(node: SyntaxNode, out: CaptureMatch[]): void {
  const body = node.childForFieldName('body');
  if (body === null || body.type !== 'declaration_list') return;
  for (let i = 0; i < body.namedChildCount; i++) {
    const child = body.namedChild(i);
    if (child !== null && child.type === 'use_declaration') {
      emitPhpBaseNames(child, out);
    }
  }
}

/**
 * Walk the named children of a heritage clause (`base_clause`,
 * `class_interface_clause`, or `use_declaration`) and emit one
 * `@reference.inherits` match per `name` / `qualified_name` base. The lookup
 * name is the bare tail identifier so `findClassBindingInScope` resolves it.
 */
function emitPhpBaseNames(clause: SyntaxNode, out: CaptureMatch[]): void {
  for (let i = 0; i < clause.namedChildCount; i++) {
    const base = clause.namedChild(i);
    if (base === null) continue;
    if (base.type !== 'name' && base.type !== 'qualified_name') continue;
    const bareName = phpBareBaseName(base);
    if (bareName === '') continue;
    out.push({
      '@reference.inherits': nodeToCapture('@reference.inherits', base),
      '@reference.name': syntheticCapture('@reference.name', base, bareName),
    });
  }
}

/**
 * Normalize a PHP base node to its bare simple identifier:
 *   `Base`            (name)          → `Base`
 *   `Foo\Bar\Base`    (qualified_name)→ `Base`  (last `name` child)
 *   `\Foo\Base`       (qualified_name)→ `Base`
 * Mirrors C#'s `terminalTypeNameNode`: strip the qualifier tail so the V1
 * simple-name scope-chain lookup resolves the target def.
 */
function phpBareBaseName(base: SyntaxNode): string {
  if (base.type === 'name') return base.text;
  if (base.type === 'qualified_name') {
    // qualified_name holds one or more `name` children (plus `\` separators);
    // the bare class is the last `name` child.
    for (let i = base.namedChildCount - 1; i >= 0; i--) {
      const child = base.namedChild(i);
      if (child !== null && child.type === 'name') return child.text;
    }
    // Fallback: split the raw text on the namespace separator.
    const segs = base.text.split('\\').filter((s) => s.length > 0);
    return segs.length > 0 ? segs[segs.length - 1]! : '';
  }
  return '';
}

/** Find the first named child of `node` with the given type. */
function findNamedChild(node: SyntaxNode, type: string): SyntaxNode | null {
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (child !== null && child.type === type) return child;
  }
  return null;
}

/** Pre-order walk over named children, invoking `cb` on each node. */
// ─── PHP receiver normalization ──────────────────────────────────────────────

/**
 * Normalize a PHP receiver expression so the language-agnostic
 * compound-receiver resolver (which splits on `.`) can walk field-type chains.
 *
 * The compound-receiver resolver:
 *   - splits on `.` to get chain segments
 *   - looks up the first segment in `typeBindings` (keyed with `$` for variables)
 *   - walks subsequent segments as field names (stored without `$` in the graph)
 *
 * Transformation:
 *   1. Replace `->` and `?->` with `.` so the resolver's splitter works
 *   2. Strip any bare `?` fragment left by null-safe chain ends
 *   3. Strip `$` from all segments EXCEPT the first (which is a variable
 *      and must keep `$` for typeBindings lookup — e.g. `$user → User`)
 *
 * Examples:
 *   `$user`                 → `$user`         (bare variable — unchanged)
 *   `$user->address`        → `$user.address`
 *   `$user->address->city`  → `$user.address.city`
 *   `$user?`                → `$user`         (null-safe trailing `?` stripped)
 *   `$this`                 → `$this`         (receiverBinding uses `$this`)
 *   `parent`                → `parent`        (super-receiver check)
 */
function normalizePhpReceiver(raw: string): string {
  // Keep `$this`, `parent`, and `self` as-is.
  if (raw === '$this' || raw === 'parent' || raw === 'self') return raw;

  // Replace `?->` (null-safe) and plain `->` with `.`.
  let text = raw.replace(/\?->/g, '.').replace(/->/g, '.');
  // Strip a trailing `?` (null-safe fragment on the last object node).
  text = text.replace(/\?$/, '');
  // Keep argument spelling, including the first-class callable placeholder `...`.
  // Strip trailing dot.
  text = text.replace(/\.$/, '');

  // Split on `.` and strip `$` from all segments EXCEPT the first.
  // The first segment is a PHP variable (typeBinding key includes `$`).
  // Subsequent segments are property/method names (stored without `$`).
  const segments = text.split('.');
  for (let i = 1; i < segments.length; i++) {
    const s = segments[i];
    if (s !== undefined && s.startsWith('$')) segments[i] = s.slice(1);
  }
  return segments.join('.');
}

function recordPhpMethodResult(
  method: SyntaxNode,
  source: string,
  grouped: Record<string, Capture>,
  facts: PhpFluentArguments,
): void {
  if (method.type !== 'method_declaration') return;
  const modifier = method.namedChildren.find((node) => node.type === 'visibility_modifier');
  const access = modifier?.text.toLowerCase();
  if (modifier && (access === 'private' || access === 'protected')) {
    grouped['@declaration.restricted-visibility'] = syntheticCapture(
      '@declaration.restricted-visibility',
      modifier,
      access,
    );
  }
  const origin = phpSelfReturnType(method, source);
  if (!origin) return;
  const parameters = method.childForFieldName('parameters')?.namedChildren;
  if (parameters?.some((parameter) => parameter.childForFieldName('reference_modifier'))) return;
  facts.formals[sourceRangeKey(grouped['@declaration.name'].range)] = {
    origin,
    parameters: phpMethodConfig
      .extractParameters(method)
      .map(({ name, isOptional, isVariadic, rawType }) => ({
        name,
        isOptional,
        isVariadic,
        rawType,
      })),
  };
}

/**
 * `($q->where())->run()`: the receiver is wrapped in parentheses, so the call that
 * produces it does not start where the outer call does. Only a receiver that is
 * exactly one member call, however many parentheses wrap it, has a head; a
 * conditional, a `??`, `new` or `clone` inside the group does not.
 */
function recordGroupedReceiverHead(
  callTag: string,
  grouped: CaptureMatch,
  callNode: SyntaxNode,
  facts: PhpFluentArguments,
): void {
  if (callTag !== '@reference.call.member') return;
  let receiver = callNode.childForFieldName('object');
  if (receiver?.type !== 'parenthesized_expression') return;
  while (receiver?.type === 'parenthesized_expression') receiver = receiver.firstNamedChild;
  if (receiver?.type !== 'member_call_expression') return;
  const head = syntheticCapture('@reference.call.member', receiver, '').range;
  facts.heads?.push({ call: grouped[callTag].range, head });
}

function recordNamedArguments(
  callTag: string,
  grouped: CaptureMatch,
  args: readonly SyntaxNode[],
  facts: PhpFluentArguments,
): void {
  if (callTag !== '@reference.call.member') return;
  const key = sourceRangeKey(grouped[callTag].range);
  if (args.some((arg) => arg.firstNamedChild?.type === 'variadic_unpacking')) {
    facts.named[key] = 'unpacked';
    return;
  }
  const labels = args.map((arg) => arg.childForFieldName('name')?.text ?? null);
  const literalTypes = args.map((arg) => phpLiteralKind(arg));
  // `site.argumentTypes` stands for every other call; it knows neither a named
  // argument nor the kinds `phpLiteralKind` adds (`true` and `false` apart, an
  // array, a closure).
  const coarse = args.map((arg) => inferPhpArgType(arg));
  if (labels.some((name) => name !== null) || literalTypes.some((kind, i) => kind !== coarse[i])) {
    facts.named[key] = { labels, literalTypes };
  }
}

// ─── PHP argument type inference ─────────────────────────────────────────────

/**
 * The kind of a literal argument as `declare(strict_types=1)` typing sees it:
 * what `inferPhpArgType` reports, with `true` and `false` told apart (a
 * standalone `true` or `false` parameter type takes only its own), and an array
 * or a closure named. Empty for any other expression.
 */
function phpLiteralKind(arg: SyntaxNode): string {
  const value = arg.lastNamedChild ?? arg;
  switch (value.type) {
    case 'boolean':
    case 'true':
    case 'false':
      return value.text.toLowerCase();
    case 'array_creation_expression':
      return 'array';
    case 'anonymous_function':
    case 'arrow_function':
      return 'closure';
    case 'unary_op_expression':
      return signedNumberKind(arg, value);
    default:
      return inferPhpArgType(arg, value);
  }
}

/** `-1` and `+2.5` are numeric literals; any other unary expression has no known kind. */
function signedNumberKind(arg: SyntaxNode, value: SyntaxNode): string {
  const operand = value.lastNamedChild;
  const sign = value.firstChild?.type;
  const numeric = operand?.type === 'integer' || operand?.type === 'float';
  return numeric && (sign === '-' || sign === '+') ? inferPhpArgType(arg, operand) : '';
}

/**
 * Infer the PHP type of a call argument from its literal shape.
 * Returns an empty string for non-literals (treated as "unknown" = any-match).
 * Mirrors C#'s `inferArgType` helper.
 */
function inferPhpArgType(argNode: SyntaxNode, value = argNode.firstNamedChild): string {
  const expr = value ?? argNode;
  switch (expr.type) {
    case 'integer':
      return 'int';
    case 'float':
      return 'float';
    case 'string':
    case 'encapsed_string':
    case 'heredoc':
    case 'nowdoc':
      return 'string';
    case 'boolean':
    case 'true':
    case 'false':
      return 'bool';
    case 'null':
      return 'null';
    default:
      return '';
  }
}

// ─── PHPDoc synthesis ─────────────────────────────────────────────────────────

/** PHP 8+ attribute_list nodes that appear between PHPDoc and method. */
const SKIP_SIBLING_TYPES = new Set(['attribute_list', 'attribute', 'comment']);

/**
 * Containers through which a destructuring TARGET reaches the variable it
 * binds: `[$a, $x] = …`, `list($x) = …`, nested lists, `foreach (… as $k => $x)`
 * pairs and `&$x` by-reference wrappers. A `variable_name` reached only
 * through these is (re)bound; one reached through a member, subscript,
 * nullsafe or static-property access is READ as the base of a write INTO it
 * (`$x->p = …`, `$x[0] = …`, `unset($x->p)`, `[$x->p => $item] = …`) and is
 * not rebound. A plain variable used as a destructuring KEY (`[$k => $v]`)
 * is also counted as bound — a false decline, in the safe direction.
 */
const PHP_DESTRUCTURING_CONTAINERS: ReadonlySet<string> = new Set([
  'list_literal',
  'array_creation_expression',
  'array_element_initializer',
  'pair',
  'by_ref',
]);

/** Calls that write locals the AST cannot name; see `phpBodyWriteFacts`. */
const PHP_OPAQUE_WRITE_CALLS: ReadonlySet<string> = new Set(['extract', 'eval', 'parse_str']);

/**
 * `$name` spellings of a callable's formal parameters (simple, variadic,
 * promoted). A promoted by-reference formal (`public &$user`) wraps its
 * `variable_name` in a `by_ref` node; it is a formal like any other.
 */
function phpParameterNames(fnNode: SyntaxNode): string[] {
  return [...phpFormalParameters(fnNode).keys()];
}

function phpFormalParameters(callable: SyntaxNode): ReadonlyMap<string, SyntaxNode> {
  const formals = new Map<string, SyntaxNode>();
  for (const parameter of callable.childForFieldName('parameters')?.namedChildren ?? []) {
    let variable = parameter.childForFieldName('name');
    if (variable?.type === 'by_ref') variable = variable.firstNamedChild;
    if (variable?.type === 'variable_name') formals.set(variable.text, parameter);
  }
  return formals;
}

/**
 * Add to `out` every variable that `target` — an assignment left side, a
 * `foreach` value, an `unset` operand, a `global` entry — binds ITSELF: the
 * variable node, or a variable reached only through destructuring containers.
 * Never one reached through a member/subscript/property access, whose base is
 * read, not rebound.
 */
function collectBoundVariables(target: SyntaxNode | null, out: Set<string>): void {
  if (target === null) return;
  if (target.type === 'variable_name') {
    out.add(target.text);
    return;
  }
  if (!PHP_DESTRUCTURING_CONTAINERS.has(target.type)) return;
  for (let i = 0; i < target.namedChildCount; i++) collectBoundVariables(target.namedChild(i), out);
}

/**
 * The binding positions of `foreach (<iterable> as $v)` / `as $k => $v` /
 * `as [$a, $b]` / `as &$v`: every named child after the iterable (the first
 * one, which is only READ) and before the body.
 */
function foreachBindingSites(node: SyntaxNode): SyntaxNode[] {
  const body = node.childForFieldName('body');
  const sites: SyntaxNode[] = [];
  for (let i = 1; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (child !== null && (body === null || child.id !== body.id)) sites.push(child);
  }
  return sites;
}

/** Every named child of `node` as a binding target (`global $a, $b;`, `unset($a, $b->p)`, `f(&$a)`). */
function collectChildBindings(node: SyntaxNode, out: Set<string>): void {
  for (let i = 0; i < node.namedChildCount; i++) collectBoundVariables(node.namedChild(i), out);
}

/** The parameters of a NESTED callable (closure, arrow function, nested named function): they shadow the outer variables inside it. */
function collectParameterBindings(params: SyntaxNode, out: Set<string>): void {
  for (let i = 0; i < params.namedChildCount; i++) {
    let pname = params.namedChild(i)?.childForFieldName('name') ?? null;
    if (pname !== null && pname.type === 'by_ref') pname = pname.firstNamedChild;
    if (pname !== null && pname.type === 'variable_name') out.add(pname.text);
  }
}

/**
 * Add to `out` every local that `node` (re)binds. One clause per grammar
 * position:
 *
 *   - `assignment_expression` / `augmented_assignment_expression`: the LEFT
 *     side is the target (`$x = …`, `[$a, $x] = …`, `$x ??= …`).
 *   - `reference_assignment_expression`: `$x =& $y` rebinds `$x`, and `$y =& $x`
 *     exposes `$x` to writes through `$y` — EITHER side counts.
 *   - `foreach_statement`: every binding site after the iterable (`$v`,
 *     `$k => $v`, `[$a, $b]`, `&$v`).
 *   - `catch_clause`: the `name` field.
 *   - `formal_parameters` of a nested callable: a same-named parameter
 *     shadows the outer variable inside it.
 *   - `static_variable_declaration` (`static $x`), `global_declaration`
 *     (`global $x`), `unset_statement` (`unset($x)` — but not `unset($x->p)`).
 *   - `by_ref` anywhere in the body (`[&$x]`, `use (&$x)`, `as &$x`) and the
 *     `reference_modifier` of a call-time by-reference `argument` (`f(&$x)`,
 *     removed in PHP 5.4): the alias can be written through later. The
 *     modifier is collected rather than every `argument`, since it is rare.
 *   - `formal_parameters` of a nested NAMED function count too: the inner
 *     body would otherwise climb to the outer tag for its own untyped `$x`.
 *
 * A by-VALUE closure capture (`use ($x)`) is not a rebinding: it copies the
 * value when the closure is created, and an assignment inside the closure
 * body is already seen by the assignment clause, since the scan covers nested
 * bodies. A variable handed to a by-reference PARAMETER of a callee
 * (`preg_match($re, $s, $m)`, a user `fill(&$out)`) is not seen either: the
 * guard does not read callee signatures.
 *
 * Writes the grammar cannot name (`$$name = …`, `extract()`, …) are handled by
 * `phpBodyWriteFacts.opaque`, which declines every tag of the callable.
 */
function collectReboundNames(node: SyntaxNode, out: Set<string>): void {
  switch (node.type) {
    case 'assignment_expression':
    case 'augmented_assignment_expression':
      collectBoundVariables(node.childForFieldName('left'), out);
      return;
    case 'reference_assignment_expression':
      collectBoundVariables(node.childForFieldName('left'), out);
      collectBoundVariables(node.childForFieldName('right'), out);
      return;
    case 'foreach_statement':
      for (const site of foreachBindingSites(node)) collectBoundVariables(site, out);
      return;
    case 'catch_clause':
      collectBoundVariables(node.childForFieldName('name'), out);
      return;
    case 'formal_parameters':
      collectParameterBindings(node, out);
      return;
    case 'global_declaration':
    case 'unset_statement':
      collectChildBindings(node, out);
      return;
    case 'static_variable_declaration':
      collectBoundVariables(node.childForFieldName('name'), out);
      return;
    // A reference taken in the body — `[&$x]`, `use (&$x)`, `as &$x` —
    // aliases the variable, and a write through the alias later rebinds it unseen.
    case 'by_ref':
      collectBoundVariables(node, out);
      return;
    // `f(&$x)`: a call-time by-reference argument is the same alias escape.
    // (A `reference_modifier` on a parameter or a callable is not a write.)
    case 'reference_modifier': {
      const argument = node.parent;
      if (argument !== null && argument.type === 'argument') collectChildBindings(argument, out);
      return;
    }
    default:
      return;
  }
}

const PHP_REBINDING_NODE_TYPES: readonly string[] = [
  'assignment_expression',
  'augmented_assignment_expression',
  'reference_assignment_expression',
  'foreach_statement',
  'catch_clause',
  'formal_parameters',
  'global_declaration',
  'unset_statement',
  'static_variable_declaration',
  'by_ref',
  'reference_modifier',
];

/** PHP's predefined variables that are in every scope without a `global` declaration. */
const PHP_SUPERGLOBALS = new Set([
  '$GLOBALS',
  '$_SERVER',
  '$_GET',
  '$_POST',
  '$_FILES',
  '$_COOKIE',
  '$_SESSION',
  '$_REQUEST',
  '$_ENV',
]);

interface PhpVariableScope {
  readonly node: SyntaxNode;
  readonly parent?: PhpVariableScope;
  readonly outerBoundary?: PhpVariableScope;
  readonly depth: number;
  readonly end: number;
  readonly hidden: Set<string>;
  readonly bound: Set<string>;
  readonly referenced: Set<string>;
  readonly imported: Set<string>;
}

function phpVariableScope(node: SyntaxNode, parent?: PhpVariableScope): PhpVariableScope {
  const outerBoundary = parent?.node.type === 'arrow_function' ? parent.outerBoundary : parent;
  return {
    node,
    parent,
    outerBoundary,
    depth: (parent?.depth ?? -1) + 1,
    end: node.endIndex,
    hidden: new Set(),
    bound: new Set(),
    referenced: new Set(),
    imported: new Set(),
  };
}

function collectPhpScopeVariables(scope: PhpVariableScope, node: SyntaxNode): void {
  if (node.type === 'variable_name') {
    scope.referenced.add(node.text);
    return;
  }
  if (node.type === 'dynamic_variable_name') {
    if (isPhpInterpolatedPlainVariable(node)) scope.referenced.add(`$${node.firstNamedChild.text}`);
    return;
  }
  if (node.type === 'anonymous_function_use_clause') {
    collectChildBindings(node, scope.imported);
    collectChildBindings(node, scope.bound);
    return;
  }
  collectReboundNames(node, scope.bound);
  if (node.type === 'global_declaration') collectChildBindings(node, scope.imported);
}

/** Record each read at the callable that blocks it, including reads through nested arrows. */
function recordPhpMasks(
  scope: PhpVariableScope,
  ancestorBindings: ReadonlyMap<string, number[]>,
): void {
  const arrow = scope.node.type === 'arrow_function';
  for (const name of scope.referenced) {
    if (name === '$this' || PHP_SUPERGLOBALS.has(name)) continue;
    const bindingDepth = ancestorBindings.get(name)?.at(-1);
    if (bindingDepth === undefined) continue;
    const capturesOuter = arrow ? !scope.bound.has(name) : scope.imported.has(name);
    if (!capturesOuter) {
      scope.hidden.add(name);
      continue;
    }
    // Free reads traverse arrows by value. An intervening parameter or import
    // supplies the name. Otherwise the nearest ordinary callable hides the
    // outer binding, even when only a deeply nested arrow mentions the name.
    const boundary = scope.outerBoundary;
    if (boundary !== undefined && bindingDepth < boundary.depth) boundary.hidden.add(name);
  }
  if (
    (arrow || scope.node.type === 'anonymous_function') &&
    scope.node.namedChildren.some((child) => child.type === 'static_modifier')
  )
    scope.hidden.add('$this');
}

function pushPhpBindings(scope: PhpVariableScope, levels: Map<string, number[]>): void {
  for (const name of scope.bound) {
    const stack = levels.get(name);
    if (stack === undefined) levels.set(name, [scope.depth]);
    else stack.push(scope.depth);
  }
}

const PHP_VARIABLE_SCOPE_NODES = [
  ...FUNCTION_NODE_TYPES,
  ...PHP_REBINDING_NODE_TYPES,
  'anonymous_function_use_clause',
  'dynamic_variable_name',
  'variable_name',
];

/** Preorder keeps each callable on the scope stack until its last descendant. */
function phpVariableScopes(root: SyntaxNode): PhpVariableScope[] {
  const file = phpVariableScope(root);
  const scopes = [file];
  const callables = root.descendantsOfType([...FUNCTION_NODE_TYPES]);
  if (callables.length === 0) return scopes;
  const callableIds = new Set(callables.map((node) => node.id));
  const path = [file];
  for (const node of root.descendantsOfType(PHP_VARIABLE_SCOPE_NODES)) {
    const start = node.startIndex;
    while (path.length > 1 && path.at(-1).end <= start) path.pop();
    const enclosing = path.at(-1);
    if (callableIds.has(node.id)) {
      const scope = phpVariableScope(node, enclosing);
      path.push(scope);
      scopes.push(scope);
    } else {
      collectPhpScopeVariables(enclosing, node);
    }
  }
  return scopes;
}

/**
 * A function hides file and outer locals with the same spelling as its own
 * reads and writes. A closure's `use` and an arrow's free variables cross
 * the boundary. Visit callables in source order, carrying just the binding
 * names on the current ancestry, so sibling functions never copy a file's
 * unrelated globals into their masks.
 */
function phpHiddenOuterVariables(root: SyntaxNode): ReadonlyMap<number, readonly string[]> {
  const [file, ...scopes] = phpVariableScopes(root);
  const hidden = new Map<number, readonly string[]>();
  const levels = new Map<string, number[]>();
  const path = [file];
  pushPhpBindings(file, levels);
  for (const scope of scopes) {
    while (path.at(-1) !== scope.parent) {
      for (const name of path.pop().bound) levels.get(name).pop();
    }
    recordPhpMasks(scope, levels);
    pushPhpBindings(scope, levels);
    path.push(scope);
  }
  for (const scope of scopes) {
    if (scope.hidden.size > 0) hidden.set(scope.node.id, [...scope.hidden].sort(compareCodeUnits));
  }
  return hidden;
}

/**
 * Callee spellings `phpBodyWriteFacts` must inspect. A call can only reach
 * `extract`, `eval` or `parse_str` if the body's text contains that name
 * (case-insensitively; PHP identifiers cannot be split), so a body without it
 * never materializes its call nodes.
 */
const PHP_OPAQUE_CALL_TEXT_RE = /extract|eval|parse_str/i;

/**
 * The builtin a call invokes, lower-cased (PHP function names are
 * case-insensitive), when it is spelled as a bare `name` (`extract`,
 * `EXTRACT`) or a fully qualified global `qualified_name` with no namespace
 * prefix (`\\extract`). `Foo\\extract`, `\\Foo\\extract` and
 * `namespace\\extract` are other functions and yield null.
 */
function phpBuiltinCallee(call: SyntaxNode): string | null {
  const fn = call.childForFieldName('function');
  if (fn === null) return null;
  if (fn.type === 'name') return fn.text.toLowerCase();
  if (fn.type === 'qualified_name') {
    // `prefix` is a MULTIPLE field: `\\extract` has only the anonymous `\\`
    // token there, while `Foo\\extract` and `\\Foo\\extract` also carry a
    // named `namespace_name` (for the latter AFTER the leading `\\`, so the
    // first prefix child alone cannot tell them apart). Any named prefix child
    // names a function in another namespace.
    if (fn.childrenForFieldName('prefix').some((child) => child !== null && child.isNamed))
      return null;
    const tail = fn.namedChild(fn.namedChildCount - 1);
    return tail === null || tail.type !== 'name' ? null : tail.text.toLowerCase();
  }
  return null;
}

/** The `argument` nodes of a call, in order — `comment` children are not arguments. */
function phpCallArguments(call: SyntaxNode): SyntaxNode[] {
  const args = call.childForFieldName('arguments');
  if (args === null) return [];
  const out: SyntaxNode[] = [];
  for (let i = 0; i < args.namedChildCount; i++) {
    const child = args.namedChild(i);
    if (child !== null && child.type === 'argument') out.push(child);
  }
  return out;
}

/** The value expression of an `argument` (the named child that is not its `name:` label). */
function phpArgumentValue(arg: SyntaxNode): SyntaxNode | null {
  const label = arg.childForFieldName('name');
  for (let i = arg.namedChildCount - 1; i >= 0; i--) {
    const child = arg.namedChild(i);
    if (child !== null && child.type !== 'comment' && (label === null || child.id !== label.id))
      return child;
  }
  return null;
}

/**
 * How a `parse_str` call writes: `'target'` when it is the two-argument
 * positional form (it writes only into its second argument, an ordinary
 * target — read by `phpBodyWriteFacts`), `'opaque'` for the one-argument
 * form (it writes the current symbol table), for any named argument
 * (`result: $x` — the writer is the label, not the position, so the call is
 * treated like the one-argument form rather than modelled), and for a
 * first-class callable `parse_str(...)`.
 */
function phpParseStrMode(call: SyntaxNode): 'target' | 'opaque' {
  const args = phpCallArguments(call);
  if (args.length < 2) return 'opaque';
  if (args.some((arg) => arg.childForFieldName('name') !== null)) return 'opaque';
  return 'target';
}

/**
 * `"${name}"` / heredoc `${name}`: string interpolation of a plain variable,
 * spelled with braces. The grammar gives it a `dynamic_variable_name` whose
 * only named child is a bare `name`, but it READS `$name` and writes nothing.
 * `"${$x}"` and `"${expr}"` (a variable variable inside the string) do not
 * match and stay opaque.
 */
function isPhpInterpolatedPlainVariable(node: SyntaxNode): boolean {
  const parent = node.parent;
  if (parent === null || (parent.type !== 'encapsed_string' && parent.type !== 'heredoc_body'))
    return false;
  return node.namedChildCount === 1 && node.firstNamedChild?.type === 'name';
}

/** A call to `extract()`, `eval()` or an opaque-form `parse_str()` (see `phpParseStrMode`). */
function isPhpOpaqueWriteCall(call: SyntaxNode): boolean {
  const callee = phpBuiltinCallee(call);
  if (callee === null || !PHP_OPAQUE_WRITE_CALLS.has(callee)) return false;
  return callee !== 'parse_str' || phpParseStrMode(call) === 'opaque';
}

/**
 * Everything the `@param` guard needs to know about one callable body, from
 * ONE descendant scan, so the cost is linear in the body however many tags
 * the docblock carries.
 *
 * `opaque` is true when the body writes locals the AST cannot name: a
 * `dynamic_variable_name` (`$$name = …`, `${'user'} = …` — the overwritten
 * variable is a runtime value; a `$$x` READ trips it too, since the grammar
 * does not distinguish the two uses, but `"${name}"` interpolation does not —
 * see `isPhpInterpolatedPlainVariable`), or a call to `extract()`, `eval()`,
 * or `parse_str()` in its opaque forms, spelled bare, upper-cased or fully
 * qualified (`\\extract`); a first-class callable `extract(...)` counts too.
 * `rebound` holds every local rebound anywhere in the body — any
 * `collectReboundNames` position at any depth (a nested closure's own
 * `$x = …` is counted too, a false decline in the safe direction), and the
 * target of a positional two-argument `parse_str($q, $x)`.
 */
interface PhpBodyWriteFacts {
  readonly opaque: boolean;
  readonly rebound: ReadonlySet<string>;
}

function phpBodyWriteFacts(body: SyntaxNode): PhpBodyWriteFacts {
  const rebound = new Set<string>();
  let opaque = false;
  const types = PHP_OPAQUE_CALL_TEXT_RE.test(body.text)
    ? [...PHP_REBINDING_NODE_TYPES, 'dynamic_variable_name', 'function_call_expression']
    : [...PHP_REBINDING_NODE_TYPES, 'dynamic_variable_name'];
  for (const node of body.descendantsOfType(types)) {
    if (node.type === 'dynamic_variable_name') {
      if (!isPhpInterpolatedPlainVariable(node)) opaque = true;
    } else if (node.type === 'function_call_expression') {
      if (isPhpOpaqueWriteCall(node)) opaque = true;
      else if (phpBuiltinCallee(node) === 'parse_str') {
        const out = phpCallArguments(node)[1];
        collectBoundVariables(out === undefined ? null : phpArgumentValue(out), rebound);
      }
    } else {
      collectReboundNames(node, rebound);
    }
  }
  return { opaque, rebound };
}

/**
 * What one callable's PHPDoc `@param` tags may do, decided ONCE per callable
 * and shared by every consumer: the parameter binding
 * (`synthesizePhpDocBindings`), the foreach element type (`synthesizeForeachBindings`),
 * the scope mask (`phpDeclinedDocParamsCapture`) and the local-inference drop
 * (`isDeclinedPhpDocParamLocal`).
 *
 *   - `types` — `$name → normalized type` for every tag allowed to type its
 *     formal. The standard `@param Type $name` order wins over the alternate
 *     `@param $name Type` order; a repeated tag keeps the last type, which is
 *     what the per-tag emission used to leave in the scope.
 *   - `declined` — formals whose tag would have typed them but was refused:
 *     the name is rebound somewhere in the body, or the body has opaque
 *     writes. These are SHADOWED, not just left untyped (see
 *     `phpDeclinedDocParamsCapture`).
 *
 * A tag on a name that is not a formal (doc drift) or on `$this` (the
 * provider binds the receiver itself) is in neither set: it types nothing and
 * shadows nothing. Why a rebound documented formal is declined at all: the
 * scope keeps the STRONGER of two same-named facts, and a
 * `parameter-annotation` outranks a local's `constructor-inferred` type
 * (`typeBindingStrength`), so `@param AuditLog $user` beside
 * `$user = new User()` would type `$user->save()` as `AuditLog::save`.
 * Mirrors the Ruby provider's `yardParamNameIsBindable`.
 */
interface PhpDocParamDecision {
  readonly types: ReadonlyMap<string, string>;
  readonly declined: ReadonlySet<string>;
}

const NO_PHP_DOC_PARAMS: PhpDocParamDecision = { types: new Map(), declined: new Set() };

/** `$name → normalized type` for every `@param` tag in a comment block (standard order first). */
function phpDocParamTags(commentBlock: string): Map<string, string> {
  const tags = new Map<string, string>();
  PHPDOC_PARAM_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PHPDOC_PARAM_RE.exec(commentBlock)) !== null) {
    const typeName = normalizePhpDocType(m[1]);
    if (typeName !== null) tags.set('$' + m[2], typeName);
  }
  const standard = new Set(tags.keys());
  PHPDOC_PARAM_ALT_RE.lastIndex = 0;
  while ((m = PHPDOC_PARAM_ALT_RE.exec(commentBlock)) !== null) {
    const paramName = '$' + m[1];
    if (standard.has(paramName)) continue;
    const typeName = normalizePhpDocType(m[2]);
    if (typeName !== null) tags.set(paramName, typeName);
  }
  return tags;
}

function decidePhpDocParams(fnNode: SyntaxNode): PhpDocParamDecision {
  const commentBlock = collectPrecedingComments(fnNode);
  if (commentBlock === '') return NO_PHP_DOC_PARAMS;
  const tags = phpDocParamTags(commentBlock);
  if (tags.size === 0) return NO_PHP_DOC_PARAMS;
  const formals = new Set(phpParameterNames(fnNode));
  const body = fnNode.childForFieldName('body');
  let facts: PhpBodyWriteFacts | undefined;
  const types = new Map<string, string>();
  const declined = new Set<string>();
  for (const [name, typeName] of tags) {
    if (name === '$this' || !formals.has(name)) continue;
    if (body !== null) {
      facts ??= phpBodyWriteFacts(body);
      if (facts.opaque || facts.rebound.has(name)) {
        declined.add(name);
        continue;
      }
    }
    types.set(name, typeName);
  }
  return types.size === 0 && declined.size === 0 ? NO_PHP_DOC_PARAMS : { types, declined };
}

/** Per-file memo of `decidePhpDocParams`, keyed by the callable node's id. */
type PhpDocParamDecisions = (fnNode: SyntaxNode) => PhpDocParamDecision;

function createPhpDocParamDecisions(): PhpDocParamDecisions {
  const memo = new Map<number, PhpDocParamDecision>();
  return (fnNode) => {
    let decision = memo.get(fnNode.id);
    if (decision === undefined) {
      decision = decidePhpDocParams(fnNode);
      memo.set(fnNode.id, decision);
    }
    return decision;
  };
}

/** The capture that carries a callable's shadowed names; read by `phpScopeOwnsReceivers`. */
const PHP_DECLINED_DOC_PARAMS_TAG = '@receiver-owner.declined-doc-params';

/** The callables whose `@param` tags become type bindings (`synthesizePhpDocBindings`). */
function isPhpDocumentedCallable(node: SyntaxNode): boolean {
  return node.type === 'method_declaration' || node.type === 'function_definition';
}

/** The nearest enclosing callable of `node` — the scope a binding anchored there lands in. */
function enclosingPhpCallable(node: SyntaxNode): SyntaxNode | null {
  for (let cur = node.parent; cur !== null; cur = cur.parent) {
    if ((FUNCTION_NODE_TYPES as readonly string[]).includes(cur.type)) return cur;
  }
  return null;
}

/**
 * A declined tag SHADOWS its name. Declining alone left the name to whatever
 * other evidence the engine holds, none of it flow-sensitive: one binding per
 * name per scope, so a later `$x = new A()` typed an EARLIER `$x->m()`; a
 * call-result alias `$x = $x->where()` typed the name by method name; the
 * single-owner method-name fallback (`php-unresolved-receiver-fallback`)
 * picked the one workspace class with that method; and the walk climbed to a
 * same-named module-scope variable. Each turned an edge the tag got right
 * into a wrong one.
 *
 * So the declaring callable's scope MASKS every declined formal — the
 * `Scope.ownsReceivers` contract (`isReceiverOwnedButUnbound`): a receiver the
 * scope owns but cannot type is a definitive negative, recorded as a
 * `receiver-owned-but-unbound` suppression BEFORE lookup, and the lexical walk
 * stops there instead of climbing. The mask yields to a binding in the same
 * scope, so the local inference bindings for a declined name are dropped in
 * the same callable (`isDeclinedPhpDocParamLocal`); a native type hint on the
 * formal is not dropped and still wins, as before.
 *
 * Rides the callable's own `@scope.function` match, outside the `@scope.`
 * namespace so `anchorCaptureFor` cannot mistake it for the anchor. Returns
 * `undefined` when nothing is declined, so every other callable's capture set
 * is unchanged. Names are sorted so the capture text is order-stable.
 */
function phpDeclinedDocParamsCapture(
  fnNode: SyntaxNode,
  decision: PhpDocParamDecision,
): Capture | undefined {
  if (decision.declined.size === 0 || !isPhpDocumentedCallable(fnNode)) return undefined;
  return syntheticCapture(
    PHP_DECLINED_DOC_PARAMS_TAG,
    fnNode,
    JSON.stringify([...decision.declined].sort()),
  );
}

/**
 * `LanguageProvider.scopeOwnsReceivers` for PHP — the read side of
 * `phpDeclinedDocParamsCapture`, kept beside it so the tag has one producer
 * and one consumer.
 */
export function phpScopeOwnsReceivers(match: CaptureMatch): ReadonlySet<string> | undefined {
  const raw = match[PHP_DECLINED_DOC_PARAMS_TAG]?.text;
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  const names = parsed.filter(
    (name): name is string => typeof name === 'string' && name.length > 0,
  );
  return names.length > 0 ? new Set(names) : undefined;
}

/**
 * True when a local inference binding for `name` anchored at `anchor` would
 * land in the scope of a callable that declined its `@param` tag for `name`.
 * Such a binding (`$x = new A()`, `$x = $y`, `$x = f()`, `$x = $o->m()`, a
 * foreach element type) is dropped: the engine applies it to every use of the
 * name in the scope, before and after the write alike, and it would also
 * defeat the mask (`phpDeclinedDocParamsCapture`). Cost: a documented formal
 * that is reassigned from a constructor before use (`$x = new User();
 * $x->save();`) loses that edge too — the engine cannot tell it from the
 * write-after-use order.
 */
function isDeclinedPhpDocParamLocal(
  anchor: SyntaxNode,
  name: string,
  decisions: PhpDocParamDecisions,
): boolean {
  const callable = enclosingPhpCallable(anchor);
  return (
    callable !== null && isPhpDocumentedCallable(callable) && decisions(callable).declined.has(name)
  );
}

/** Regex for PHPDoc @param: standard `@param Type $name` */
const PHPDOC_PARAM_RE = /@param\s+(\S+)\s+\$(\w+)/g;
/** Regex for PHPDoc @param: alternate `@param $name Type` */
const PHPDOC_PARAM_ALT_RE = /@param\s+\$(\w+)\s+(\S+)/g;
/** Regex for PHPDoc @return: `@return Type` */
const PHPDOC_RETURN_RE = /@return\s+(\S+)/;

/**
 * Normalize a PHP type string to a simple class name for binding purposes.
 * Returns null for primitives or uninformative types.
 * Mirrors `normalizePhpType` in `interpret.ts` but operates on raw PHPDoc strings.
 */
function normalizePhpDocType(raw: string): string | null {
  let type = raw.trim();
  // Strip nullable prefix
  if (type.startsWith('?')) type = type.slice(1).trim();
  // Strip array suffix: User[] → User
  if (type.endsWith('[]')) type = type.slice(0, -2).trim();
  // Strip union with null/false/void
  if (type.includes('|')) {
    const parts = type
      .split('|')
      .map((p) => p.trim())
      .filter((p) => p !== 'null' && p !== 'false' && p !== 'void' && p !== 'mixed' && p !== '');
    if (parts.length !== 1) return null;
    type = parts[0];
  }
  // Strip intersection: take first part
  if (type.includes('&')) {
    const first = type.split('&')[0].trim();
    if (first === '') return null;
    type = first;
  }
  // Strip generic wrapper: Collection<User> → User
  const genericMatch = type.match(/^\w[\w\\]*\s*<([^,<>]+)>$/);
  if (genericMatch) {
    type = genericMatch[1].trim();
    // Strip array suffix again inside generic
    if (type.endsWith('[]')) type = type.slice(0, -2).trim();
  }
  // Strip namespace qualifier: \App\Models\User → User
  if (type.includes('\\')) {
    const segs = type.split('\\').filter(Boolean);
    type = segs[segs.length - 1] ?? type;
  }
  // Reject primitives
  if (PHP_PRIMITIVES.has(type.toLowerCase())) return null;
  // Must be a simple identifier
  if (!/^\w+$/.test(type)) return null;
  return type;
}

const PHP_PRIMITIVES = new Set([
  'int',
  'integer',
  'float',
  'double',
  'string',
  'bool',
  'boolean',
  'array',
  'object',
  'callable',
  'iterable',
  'null',
  'void',
  'never',
  'mixed',
  'false',
  'true',
  'self',
  'static',
  'parent',
]);

/**
 * The comment siblings immediately preceding `node`, in SOURCE order (the
 * nearest comment last), stopping at the first named sibling that is not a
 * comment or a PHP 8+ attribute.
 *
 * The single implementation of that chain walk. Every PHPDoc reader in this
 * file wants the same siblings under the same stop rule — `@param`/`@return` on
 * a method, `@var` for a foreach element type, `@var` for a field type — and
 * three hand-copied walks meant a fix to the stop rule (attributes between the
 * docblock and the declaration, say) could land on one reader and not the
 * others, which shows up as a field typed differently from its own foreach
 * element type.
 */
function precedingCommentSiblings(node: SyntaxNode): SyntaxNode[] {
  const comments: SyntaxNode[] = [];
  let sibling = node.previousSibling;
  while (sibling !== null) {
    if (sibling.type === 'comment') {
      comments.unshift(sibling);
    } else if (sibling.isNamed && !SKIP_SIBLING_TYPES.has(sibling.type)) {
      break;
    }
    sibling = sibling.previousSibling;
  }
  return comments;
}

/**
 * First match of `re` over {@link precedingCommentSiblings}, searched from the
 * NEAREST comment outward — a docblock written directly above the declaration
 * wins over one further up, and an earlier comment is still reached when the
 * nearest one carries no such tag.
 */
function nearestPrecedingCommentMatch(node: SyntaxNode, re: RegExp): RegExpExecArray | null {
  const comments = precedingCommentSiblings(node);
  for (let i = comments.length - 1; i >= 0; i--) {
    const m = re.exec(comments[i].text);
    if (m !== null) return m;
  }
  return null;
}

/**
 * Collect comment text from siblings immediately before `fnNode`.
 * Skips PHP 8+ attribute_list nodes.
 */
function collectPrecedingComments(fnNode: SyntaxNode): string {
  return precedingCommentSiblings(fnNode)
    .map((comment) => comment.text)
    .join('\n');
}

/**
 * Synthesize PHPDoc @param and @return type-binding captures for a
 * method_declaration or function_definition node.
 *
 * PHPDoc @param Type $name → `@type-binding.parameter` match (anchored at fn body/return_type).
 * PHPDoc @return Type → `@type-binding.return` match (anchored at fn name).
 *
 * The `@param` half emits only what the callable's `PhpDocParamDecision`
 * allows: a formal parameter, never rebound in the body, in a body without
 * opaque writes, and not `$this`. The foreach element-type consumer
 * (`synthesizeForeachBindings`) reads the same decision.
 */
function synthesizePhpDocBindings(
  fnNode: SyntaxNode,
  docParams: PhpDocParamDecision,
): CaptureMatch[] {
  if (!isPhpDocumentedCallable(fnNode)) return [];

  const commentBlock = collectPrecedingComments(fnNode);
  if (commentBlock === '') return [];

  const out: CaptureMatch[] = [];

  // Anchor for parameter type-bindings: the function body (or return_type as fallback).
  // The binding must be inside the function scope so it's visible to body statements.
  const bodyNode = fnNode.childForFieldName('body');
  const anchorNode = bodyNode ?? fnNode;

  // ── @param annotations ────────────────────────────────────────────────────
  for (const [paramName, typeName] of docParams.types) {
    out.push({
      '@type-binding.parameter': nodeToCapture('@type-binding.parameter', anchorNode),
      '@type-binding.name': syntheticCapture('@type-binding.name', anchorNode, paramName),
      '@type-binding.type': syntheticCapture('@type-binding.type', anchorNode, typeName),
    });
  }

  // ── @return annotation ────────────────────────────────────────────────────
  const returnMatch = PHPDOC_RETURN_RE.exec(commentBlock);
  if (returnMatch !== null) {
    const rawType = returnMatch[1];
    const typeName = normalizePhpDocType(rawType);
    if (typeName !== null) {
      // @return bindings must be anchored at the method name and hoisted to Module scope
      // by phpBindingScopeFor (which checks for @type-binding.return presence).
      // Use the function_definition/method_declaration node itself as the anchor — it
      // coincides with the innermost scope's range, so auto-hoist kicks in.
      const nameNode = fnNode.childForFieldName('name') ?? fnNode;
      out.push({
        '@type-binding.return': nodeToCapture('@type-binding.return', fnNode),
        '@type-binding.name': syntheticCapture('@type-binding.name', nameNode, nameNode.text),
        '@type-binding.type': syntheticCapture('@type-binding.type', nameNode, typeName),
      });
    }
  }

  return out;
}

// ─── Foreach synthesis ───────────────────────────────────────────────────────

/**
 * Walk all `foreach_statement` nodes inside `fnNode` and synthesize
 * `@type-binding.alias` captures binding the loop variable to the
 * element type of the iterable.
 *
 * Supports:
 *   - `foreach ($users as $user)` — simple iterable variable
 *   - `foreach ($users as $k => $user)` — key→value pair
 *   - `foreach ($this->users as $user)` — member access iterable
 *   - `foreach (getUsers() as $user)` — NOT yet supported (needs return type)
 *
 * The element type is resolved by:
 *   1. Looking up the iterable name in PHPDoc @param bindings already
 *      collected for this function (passed via typeBindingsByName).
 *   2. Direct resolution when iterable's env type IS the element type
 *      (because PHPDoc normalizes `User[]` → `User` already).
 */
function synthesizeForeachBindings(
  fnNode: SyntaxNode,
  docParams: PhpDocParamDecision,
  decisions: PhpDocParamDecisions,
  memo: PhpBranchMemo,
): CaptureMatch[] {
  if (
    fnNode.type !== 'method_declaration' &&
    fnNode.type !== 'function_definition' &&
    fnNode.type !== 'anonymous_function' &&
    fnNode.type !== 'arrow_function'
  ) {
    return [];
  }

  const out: CaptureMatch[] = [];

  // `$paramName → elementTypeName`: exactly the tags the callable's one
  // `PhpDocParamDecision` (memoised per callable) lets type their formal, so
  // the foreach element type can never resurrect a tag the parameter binding
  // declined (a rebound `$users`, a doc-drifted name). PHPDoc `User[]` is
  // already normalized to `User`.
  const paramTypeMap = docParams.types;

  // Walk the function body for foreach_statement nodes.
  const bodyNode = fnNode.childForFieldName('body');
  if (bodyNode === null) return [];
  collectForeachBindings(bodyNode, fnNode, paramTypeMap, decisions, memo, out);

  return out;
}

/**
 * Walk a subtree and collect foreach_statement bindings.
 * Recursively descends into all child nodes.
 */
function collectForeachBindings(
  node: SyntaxNode,
  fnNode: SyntaxNode,
  paramTypeMap: ReadonlyMap<string, string>,
  decisions: PhpDocParamDecisions,
  memo: PhpBranchMemo,
  out: CaptureMatch[],
): void {
  if (node.type === 'foreach_statement') {
    out.push(...synthesizeSingleForeach(node, fnNode, paramTypeMap, decisions, memo));
  }
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (child !== null) {
      collectForeachBindings(child, fnNode, paramTypeMap, decisions, memo, out);
    }
  }
}

/**
 * Synthesize a single `@type-binding.alias` match for a `foreach_statement`,
 * with its branch-arm spans (see `confineBranchRebinding`).
 *
 * AST structure for foreach_statement (tree-sitter-php):
 *   foreach ( <iterable> as <value_or_pair> ) <body>
 * Named children (excluding body): first = iterable, second = value or pair.
 */
function synthesizeSingleForeach(
  foreachNode: SyntaxNode,
  fnNode: SyntaxNode,
  paramTypeMap: ReadonlyMap<string, string>,
  decisions: PhpDocParamDecisions,
  memo: PhpBranchMemo,
): CaptureMatch[] {
  // Collect non-body named children: [iterable, value_or_pair]
  const bodyNode = foreachNode.childForFieldName('body');
  const children: SyntaxNode[] = [];
  for (let i = 0; i < foreachNode.namedChildCount; i++) {
    const child = foreachNode.namedChild(i);
    if (child !== null && child !== bodyNode) children.push(child);
  }
  // An empty loop over known slots already supplied its exact post-loop binding.
  if (children.length < 2 || memo.writes.completedForeach.has(foreachNode.id)) return [];

  const iterableNode = children[0];
  const valueOrPair = children[1];

  // Determine the loop variable node
  let loopVarNode: SyntaxNode;
  if (valueOrPair.type === 'pair') {
    // $key => $value — use the last named child of the pair
    const lastChild = valueOrPair.namedChild(valueOrPair.namedChildCount - 1);
    if (lastChild === null) return [];
    loopVarNode =
      lastChild.type === 'by_ref' ? (lastChild.firstNamedChild ?? lastChild) : lastChild;
  } else {
    loopVarNode =
      valueOrPair.type === 'by_ref' ? (valueOrPair.firstNamedChild ?? valueOrPair) : valueOrPair;
  }

  // Loop variable must be a variable_name
  if (loopVarNode.type !== 'variable_name') return [];
  const loopVarName = loopVarNode.text; // e.g. '$user'
  // A documented formal whose tag was declined is shadowed in its callable;
  // an element type for it would type every use of the name in that scope.
  if (isDeclinedPhpDocParamLocal(foreachNode, loopVarName, decisions)) return [];

  // Resolve the element type from the iterable
  let elementType: string | null = null;

  if (iterableNode.type === 'variable_name') {
    // foreach ($users as $user) — look up $users in param map
    const iterableName = iterableNode.text; // e.g. '$users'
    elementType = paramTypeMap.get(iterableName) ?? null;
  } else if (iterableNode.type === 'member_access_expression') {
    // foreach ($this->users as $user) — property name is the field. Only
    // `$this` names the enclosing class's property: another object's
    // property of the same name is unrelated, so its element stays unknown.
    const propNameNode = iterableNode.childForFieldName('name');
    const objectNode = iterableNode.childForFieldName('object');
    if (
      propNameNode !== null &&
      objectNode?.type === 'variable_name' &&
      objectNode.text === '$this'
    ) {
      // A constructor's promoted parameter is the property itself, so its
      // `@param` tag types it. Any other parameter spelled like the property
      // is unrelated: the enclosing class's declaration decides.
      const propKey = '$' + propNameNode.text;
      elementType =
        (isPhpPromotedParameter(fnNode, propKey) ? paramTypeMap.get(propKey) : undefined) ??
        findClassPropertyElementType(iterableNode, fnNode);
    }
  } else if (iterableNode.type === 'function_call_expression') {
    // foreach (getUsers() as $user) — use the function name as a type alias.
    // The function's @return annotation produces a @type-binding.return binding
    // in the Module scope (e.g. getUsers → User). The scope-extractor's
    // followChainedRef will resolve $user → getUsers → User.
    const funcNode = iterableNode.childForFieldName('function');
    if (funcNode !== null && funcNode.type === 'name') {
      elementType = funcNode.text; // e.g. 'getUsers' — chain will be resolved later
    }
  } else if (iterableNode.type === 'member_call_expression') {
    // foreach ($this->getUsers() as $user) — use the method name as a type alias.
    const methodNameNode = iterableNode.childForFieldName('name');
    if (methodNameNode !== null) {
      elementType = methodNameNode.text; // e.g. 'getUsers'
    }
  }

  // An element of unknown type that reuses a parameter's name still hides the
  // parameter from the loop on: an untyped binding, so the name has no fact
  // there rather than the parameter's (#4483). The type text is a placeholder.
  const untyped = elementType === null && isPhpParameterOf(foreachNode, loopVarName);
  if (elementType === null && !untyped) return [];

  // Anchor the binding on the loop variable itself: PHP variables are
  // function-scoped, so the value variable owns its name from its binding
  // site to the end of the callable, after the loop too. Anchoring on the
  // body made a reused parameter name take over only after the loop (#4483).
  // A reused parameter name is confined to the loop like a branch arm, since
  // the loop may run zero times: after it the name continues untyped.
  const anchorNode = loopVarNode;

  return confineBranchRebinding(
    {
      '@type-binding.alias': nodeToCapture('@type-binding.alias', anchorNode),
      '@type-binding.name': syntheticCapture('@type-binding.name', anchorNode, loopVarName),
      '@type-binding.type': syntheticCapture(
        '@type-binding.type',
        anchorNode,
        elementType ?? loopVarName,
      ),
      ...(untyped
        ? { '@type-binding.untyped': syntheticCapture('@type-binding.untyped', anchorNode, '') }
        : {}),
    },
    anchorNode,
    loopVarName,
    memo,
  );
}

/** `fnNode` promotes its parameter `name` to a property (`private User $name`). */
function isPhpPromotedParameter(fnNode: SyntaxNode, name: string): boolean {
  const params = fnNode.childForFieldName('parameters');
  if (params === null) return false;
  return params.namedChildren.some((param) => {
    if (param.type !== 'property_promotion_parameter') return false;
    let id = param.childForFieldName('name');
    if (id?.type === 'by_ref') id = id.firstNamedChild;
    return id?.text === name;
  });
}

/** A parameter of the callable holding `node` is named `name`. */
function isPhpParameterOf(node: SyntaxNode, name: string): boolean {
  const callable = enclosingPhpCallable(node);
  return callable !== null && phpParameterNames(callable).includes(name);
}

/**
 * One file's answers for `confineBranchRebinding`. Every rebinding of a name
 * in a branch asks that branch the same questions (its arms, whether an arm
 * ends the function, which statement last writes the name, whether every arm
 * constructs one class), so each is answered once per node and name: a branch
 * with many writes to one formal stays linear (#4483).
 */
interface PhpBranchMemo {
  readonly writes: PhpVariableWrites;
  readonly parameters: Map<number, ReadonlyMap<string, SyntaxNode>>;
  readonly docParams: PhpDocParamDecisions;
  readonly untypedFormalCalls: Map<number, Set<number>>;
  readonly ifArms: Map<number, PhpIfArms>;
  readonly ends: Map<number, boolean>;
  readonly firstJumps: Map<number, number>;
  readonly finalWrites: Map<number, ReadonlyMap<string, SyntaxNode>>;
  readonly constructions: Map<string, string | null>;
}

function createPhpBranchMemo(
  writes: PhpVariableWrites,
  docParams: PhpDocParamDecisions,
): PhpBranchMemo {
  return {
    writes,
    parameters: new Map(),
    docParams,
    untypedFormalCalls: new Map(),
    ifArms: new Map(),
    ends: new Map(),
    firstJumps: new Map(),
    finalWrites: new Map(),
    constructions: new Map(),
  };
}

function memoized<K, V>(cache: Map<K, V>, key: K, compute: () => V): V {
  if (cache.has(key)) return cache.get(key) as V;
  const value = compute();
  cache.set(key, value);
  return value;
}

/** A continuation carries only this binding. An earlier range must not follow it into the next arm. */
function phpContinuationBinding(match: CaptureMatch): Record<string, Capture> {
  const binding: Record<string, Capture> = {};
  for (const [key, capture] of Object.entries(match)) {
    if (key === '@type-binding.resume' || key === '@type-binding.extent') continue;
    if (key.startsWith('@type-binding.') || key.startsWith('@type.')) binding[key] = capture;
  }
  return binding;
}

function phpContinuationFrom(binding: Record<string, Capture>) {
  return (resume: SyntaxNode, typed: boolean, extent: SyntaxNode | undefined): CaptureMatch => ({
    ...binding,
    '@type-binding.resume': nodeToCapture('@type-binding.resume', resume),
    ...(typed
      ? {}
      : { '@type-binding.untyped': syntheticCapture('@type-binding.untyped', resume, '') }),
    ...(extent ? { '@type-binding.extent': nodeToCapture('@type-binding.extent', extent) } : {}),
  });
}

interface PhpRebindingPath {
  levels: PhpBranchLevel[];
  callable: SyntaxNode | null;
}

const PHP_BRANCH_CALLABLES = new Set<string>(FUNCTION_NODE_TYPES);

function phpRebindingPath(
  declaration: SyntaxNode,
  memo: PhpBranchMemo,
): PhpRebindingPath | undefined {
  const levels: PhpBranchLevel[] = [];
  const jump = memo.writes.jumpPast(declaration);
  if (jump?.definite) return undefined;
  if (jump) {
    const expression: PhpExpressionArm = {
      arm: jump.label,
      execution: 'conditional',
      alternatives: [declaration, null],
    };
    levels.push({
      kind: 'expression',
      statement: jump.origin,
      arm: jump.label,
      join: jump.label,
      expression,
    });
  }
  for (let node = declaration.parent; node; node = node.parent) {
    if (PHP_BRANCH_CALLABLES.has(node.type)) return { levels, callable: node };
    const expression = memo.writes.expressionArm(node, declaration);
    if (expression?.execution === 'skipped') return undefined;
    if (expression)
      levels.push({
        kind: 'expression',
        statement: node,
        arm: expression.arm,
        join: node,
        expression,
      });
    else {
      const level = phpBranchLevel(node, declaration, memo);
      if (level) levels.push(level);
    }
  }
  return { levels, callable: null };
}

/** An untyped argument can implement the called method with a different return type. */
function phpCallsIncomingFormal(
  declaration: SyntaxNode,
  name: string,
  writes: PhpVariableWrites,
  untypedCalls: ReadonlySet<number>,
): boolean {
  const rhs = declaration.childForFieldName('right');
  if (rhs?.type !== 'member_call_expression' && rhs?.type !== 'nullsafe_member_call_expression')
    return false;
  const receiver = rhs.childForFieldName('object');
  return (
    receiver?.type === 'variable_name' &&
    receiver.text === name &&
    !writes.hasReceiverAssignment(name, receiver, untypedCalls)
  );
}

/** The incoming value of a rebound untyped formal lasts until an assignment executes. */
function phpFormalWrite(
  match: CaptureMatch,
  declaration: SyntaxNode,
  name: string,
  path: PhpRebindingPath,
  memo: PhpBranchMemo,
): { readonly initial: CaptureMatch[]; readonly binding: CaptureMatch } | undefined {
  const callable = path.callable;
  if (!callable) return undefined;
  const parameters = memoized(memo.parameters, callable.id, () => phpFormalParameters(callable));
  const formal = parameters.get(name);
  if (!formal) return undefined;
  const doc = memo.docParams(callable);
  if (formal.childForFieldName('type') || doc.types.has(name) || doc.declined.has(name))
    return { initial: [], binding: match };

  const initial: CaptureMatch[] = [];
  let untypedCalls = memo.untypedFormalCalls.get(formal.id);
  if (!untypedCalls) {
    untypedCalls = new Set<number>();
    memo.untypedFormalCalls.set(formal.id, untypedCalls);
    initial.push(phpWriteCapture({ name, anchor: formal }));
  }
  const result = phpCallsIncomingFormal(declaration, name, memo.writes, untypedCalls)
    ? {
        ...match,
        '@type-binding.untyped': syntheticCapture('@type-binding.untyped', declaration, ''),
      }
    : match;
  if (result !== match) untypedCalls.add(declaration.endIndex);
  // An unconditional constructor or alias owns the name only after its RHS completes.
  const binding =
    path.levels.length === 0 && !result['@type-binding.resume']
      ? { ...result, '@type-binding.resume': nodeToCapture('@type-binding.resume', declaration) }
      : result;
  return { initial, binding };
}

interface PhpRebindingFlow {
  readonly continuation: ReturnType<typeof phpContinuationFrom>;
  readonly out: CaptureMatch[];
  readonly type: string | undefined;
  // The rebinding can still hold where the current arm ends normally.
  reaches: boolean;
  // It holds, typed, after the statement of the level below.
  typedAfter: boolean;
  // The loop or `switch` a `break` ending an arm leaves: the joins inside it
  // are skipped, and the rebinding resumes after it. A `continue` is not one:
  // the next iteration runs the rest of the body after the rebinding.
  jumpTarget: SyntaxNode | null;
}

function phpFinally(statement: SyntaxNode): SyntaxNode | undefined {
  return statement.namedChildren.find((clause) => clause.type === 'finally_clause');
}

/** Return true while a break skips this join. Handlers and finally still run. */
function phpJumpContinuation(flow: PhpRebindingFlow, level: PhpBranchLevel): boolean {
  const { out, continuation } = flow;
  const inside = (node: SyntaxNode, target: SyntaxNode): boolean =>
    node.id !== target.id &&
    target.startIndex <= node.startIndex &&
    node.endIndex <= target.endIndex;
  if (flow.jumpTarget === null && flow.reaches) {
    const target = phpTailJumpTarget(level.arm);
    if (target !== null && inside(level.statement, target)) flow.jumpTarget = target;
  }
  const target = flow.jumpTarget;
  if (target === null) return false;
  if (!inside(level.statement, target)) {
    // A target that is not a level of its own: resume right after it.
    if (level.statement.id !== target.id) out.push(continuation(target, false, level.arm));
    flow.jumpTarget = null;
    return false;
  }
  flow.typedAfter = false;
  if (level.kind === 'try') out.push(continuation(level.arm, false, level.statement));
  else if (level.kind === 'catch') {
    const cleanup = phpFinally(level.statement);
    if (cleanup !== undefined) out.push(continuation(level.join, false, cleanup));
  }
  return true;
}

function phpTryContinuation(
  flow: PhpRebindingFlow,
  level: PhpBranchLevel,
  previous: PhpBranchLevel | undefined,
  outer: SyntaxNode | undefined,
  declaration: SyntaxNode,
  name: string,
  memo: PhpBranchMemo,
): void {
  const { out, continuation } = flow;
  const handlers = phpCatchClauses(level.statement);
  const cleanup = phpFinally(level.statement);
  // A handler runs only after something in the body threw. Nothing in the
  // body runs after its last statement, so when that is the rebinding the
  // handlers see what the name held before it. `finally` also runs after
  // a completed body: it sees the rebinding untyped either way.
  const statements = level.arm.namedChildren.filter((child) => child.type !== 'comment');
  const tail = !previous && statements.at(-1)?.firstNamedChild?.id === declaration.id;
  if (!tail) out.push(continuation(level.arm, false, level.statement));
  else if (cleanup !== undefined)
    out.push(continuation(handlers.at(-1) ?? level.arm, false, level.statement));
  // A completed body leaves the rebinding, typed, when the body's last
  // write of the name is the rebinding itself or the statement of the
  // level below, which leaves it typed. A last write that assigns the
  // name outright overwrites an earlier rebinding.
  const last = phpFinalWrite(level.arm, name, memo);
  const ownsEnd = !previous
    ? last?.firstNamedChild?.id === declaration.id
    : flow.typedAfter && last?.id === previous.statement.id;
  const lastExpression = last?.firstNamedChild;
  const overwritten =
    !ownsEnd &&
    lastExpression?.type === 'assignment_expression' &&
    lastExpression.childForFieldName('left')?.text === name;
  const bodyReaches = flow.reaches && !overwritten && !phpEnds(level.arm, memo);
  const handlersReach = handlers.some((clause) => !phpEnds(clause, memo));
  // A `finally` that writes the name decides what it holds after the `try`.
  flow.reaches =
    (bodyReaches || handlersReach) && !(cleanup !== undefined && phpWritesVariable(cleanup, name));
  flow.typedAfter = ownsEnd && bodyReaches && !handlersReach;
  if (flow.reaches) out.push(continuation(level.statement, flow.typedAfter, outer));
}

function phpCatchContinuation(
  flow: PhpRebindingFlow,
  level: PhpBranchLevel,
  outer: SyntaxNode | undefined,
  memo: PhpBranchMemo,
): void {
  const { out, continuation } = flow;
  flow.reaches &&= !phpEnds(level.arm, memo);
  // A handler that returns or throws still runs `finally`.
  const extent = flow.reaches ? outer : phpFinally(level.statement);
  if (flow.reaches || extent !== undefined) out.push(continuation(level.join, false, extent));
}

function phpBranchJoin(
  flow: PhpRebindingFlow,
  level: PhpBranchLevel,
  innermost: boolean,
  outer: SyntaxNode | undefined,
  declaration: SyntaxNode,
  name: string,
  memo: PhpBranchMemo,
): boolean {
  flow.reaches &&= !phpEnds(
    level.arm.type === 'foreach_statement'
      ? (level.arm.childForFieldName('body') ?? level.arm)
      : level.arm,
    memo,
  );
  if (!flow.reaches) return true;
  const common = phpJoinedType(level, name, memo);
  const typed = common !== undefined && common === flow.type;
  // Every arm that reaches the join ends by constructing one class into the
  // name: the rebinding that ends this arm owns the name after the join.
  // Any other one in the branch, including one nested in an inner branch of
  // the arm, is overwritten by that construction before the join, so it
  // stops here.
  if (
    common !== undefined &&
    level.kind === 'if' &&
    (!innermost || !phpEndsWithWrite(level.arm, declaration, name, memo))
  )
    return false;
  flow.out.push(flow.continuation(level.join, typed, outer));
  flow.typedAfter = typed;
  return true;
}

/**
 * Keep a rebinding of a parameter inside the branch arm that holds it (#4483).
 * PHP variables are function-scoped, so a local that reuses a parameter's
 * name owns it from its declaration on. When the declaration sits in an arm
 * that may not run (see `phpBranchLevel`), that span would also cover the
 * sibling arms, which never run after it, and the code after the branch,
 * which also runs when the arm did not. So the rebinding is confined to its
 * arm (`@type-binding.extent`) and continues after the statement that joins
 * the arms (`@type-binding.resume`) untyped (`@type-binding.untyped`): there
 * the name has no type, since neither the rebinding nor the parameter holds
 * on every path.
 *
 * An arm that ends the function (`phpEnds`) never reaches the join, so the
 * rebinding does not continue past it, except into the `catch` and `finally`
 * clauses of an enclosing `try`: those can run after any part of its body,
 * so they see a rebinding there untyped (a handler does not see the body's
 * last statement, which nothing can interrupt after it ran). After the `try`
 * it keeps its type when no handler falls through and no `finally` writes
 * the name.
 *
 * One exception: when every arm of an `if` with an `else` that reaches the
 * join ends by constructing the same class into the name, the rebinding that
 * ends its arm keeps its type after the join. Returns `match` alone when it
 * is not such a rebinding.
 */
function confineBranchRebinding(
  match: CaptureMatch,
  declaration: SyntaxNode,
  name: string,
  memo: PhpBranchMemo,
): CaptureMatch[] {
  const path = phpRebindingPath(declaration, memo);
  if (!path) return [];
  const formal = phpFormalWrite(match, declaration, name, path, memo);
  if (!formal) return [match];
  const { levels } = path;
  const innermost = levels[0];
  if (!innermost) return [...formal.initial, formal.binding];
  const binding = phpContinuationBinding(formal.binding);
  const continuation = phpContinuationFrom(binding);
  const out: CaptureMatch[] = [
    ...formal.initial,
    {
      ...formal.binding,
      '@type-binding.extent': nodeToCapture('@type-binding.extent', innermost.arm),
    },
  ];
  const flow: PhpRebindingFlow = {
    continuation,
    out,
    type: binding['@type-binding.type']?.text,
    reaches: true,
    typedAfter: false,
    jumpTarget: null,
  };
  for (const [index, level] of levels.entries()) {
    if (phpJumpContinuation(flow, level)) continue;
    const outer = levels[index + 1]?.arm;
    if (level.kind === 'try') {
      phpTryContinuation(flow, level, levels[index - 1], outer, declaration, name, memo);
      continue;
    }
    flow.typedAfter = false;
    if (level.kind === 'catch') {
      phpCatchContinuation(flow, level, outer, memo);
      continue;
    }
    if (!phpBranchJoin(flow, level, index === 0, outer, declaration, name, memo)) break;
  }
  if (flow.jumpTarget !== null) out.push(continuation(flow.jumpTarget, false, undefined));
  return out;
}

/**
 * The loop or `switch` that the `break` ending `arm` (its last statement)
 * leaves, or `null` when `arm` does not end in one. `break N` leaves `N` of
 * them. A `continue` returns `null`: the loop goes on, so the rest of its body
 * can still run after the rebinding.
 */
function phpTailJumpTarget(arm: SyntaxNode): SyntaxNode | null {
  let jump: SyntaxNode | undefined = arm;
  if (arm.type === 'compound_statement' || arm.type === 'colon_block') {
    const statements = arm.namedChildren.filter((child) => child.type !== 'comment');
    jump = statements[statements.length - 1];
  }
  if (jump?.type !== 'break_statement') return null;
  const operand = jump.namedChildren.find((child) => child.type !== 'comment');
  const count = operand?.type === 'integer' ? Number.parseInt(operand.text, 10) : 1;
  let remaining = Number.isInteger(count) && count > 1 ? count : 1;
  for (let node = jump.parent; node !== null; node = node.parent) {
    if (PHP_CALLABLE_BOUNDARIES.has(node.type)) return null;
    if (PHP_JUMP_TARGETS.has(node.type) && --remaining === 0) return node;
  }
  return null;
}

function phpWriteCapture({ name, anchor, value, extent }: PhpWrite): CaptureMatch {
  const type = value?.kind === 'object' ? value.type : undefined;
  return {
    '@type-binding.alias': nodeToCapture('@type-binding.alias', anchor),
    '@type-binding.name': syntheticCapture('@type-binding.name', anchor, name),
    '@type-binding.type': syntheticCapture('@type-binding.type', anchor, type ?? name),
    '@type-binding.resume': nodeToCapture('@type-binding.resume', anchor),
    ...(type
      ? {}
      : { '@type-binding.untyped': syntheticCapture('@type-binding.untyped', anchor, '') }),
    ...(extent ? { '@type-binding.extent': nodeToCapture('@type-binding.extent', extent) } : {}),
  };
}

function phpJoinedType(
  level: PhpBranchLevel,
  name: string,
  memo: PhpBranchMemo,
): string | undefined {
  if (level.kind === 'if') return phpCommonArmConstruction(level.statement, name, memo);
  if (!level.expression) return undefined;
  const prior = memo.writes.valueAt(name, level.statement);
  return phpExpressionJoin(
    level.expression,
    name,
    prior?.kind === 'object' ? prior.type : undefined,
  );
}

/** An unmodified guard is true in the body selected by that same guard. */
function phpRepeatedGuard(statement: SyntaxNode, memo: PhpBranchMemo): boolean {
  const test = unparenthesized(statement.childForFieldName('condition'));
  if (test?.type !== 'variable_name') return false;
  for (let node = statement.parent; node; node = node.parent) {
    if (PHP_CALLABLE_BOUNDARIES.has(node.type)) return false;
    if (node.type !== 'if_statement' || !phpHolds(node.childForFieldName('body'), statement))
      continue;
    const guard = unparenthesized(node.childForFieldName('condition'));
    if (guard?.type === 'variable_name' && guard.text === test.text)
      return !memo.writes.wroteBetween(test.text, guard, test);
  }
  return false;
}

/** A branching statement around a rebinding, seen from the arm that holds it. */
interface PhpBranchLevel {
  /**
   * `if`: one of mutually exclusive arms; `loop`: a body (or `switch` case)
   * that may run zero times; `try`: a body a handler can interrupt; `catch`:
   * one handler.
   */
  readonly kind: 'if' | 'loop' | 'try' | 'catch' | 'expression';
  readonly expression?: PhpExpressionArm;
  readonly statement: SyntaxNode;
  /** The arm holding the rebinding. */
  readonly arm: SyntaxNode;
  /** The node whose end joins the arms. */
  readonly join: SyntaxNode;
}

function phpLoopLevel(
  node: SyntaxNode,
  declaration: SyntaxNode,
  holds: (arm: SyntaxNode | null | undefined) => arm is SyntaxNode,
  memo: PhpBranchMemo,
): PhpBranchLevel | null {
  const body = node.childForFieldName('body');
  if (node.type === 'do_statement') {
    if (!holds(body)) return null;
    const firstJump = memoized(memo.firstJumps, body.id, () => phpFirstLoopJump(body));
    if (firstJump >= declaration.startIndex) return null;
    return { kind: 'loop', statement: node, arm: body, join: node };
  }
  // A later case can be entered directly, so the rebinding reaches it only
  // by falling through. A case that leaves joins after the whole switch.
  const arm = body?.namedChildren.find(holds);
  if (!arm) return null;
  return { kind: 'loop', statement: node, arm, join: phpCaseLeaves(arm, memo) ? node : arm };
}

/**
 * The arm of the branching statement `node` that holds `declaration`, or
 * `null` when the declaration runs on every path through `node`.
 *
 * The arms of an `if`/`elseif`/`else` exclude each other. A `foreach` is one
 * arm, itself: its value variable and body run only when the iterable is not
 * empty (the iterable is always read). A `while` body, and a `for` body and
 * update, run only after a true condition, so zero times too; a `do` body
 * runs at least once, so it is an arm only for a rebinding after a `break`
 * or `continue` that leaves the body (not an inner loop or `switch`). A
 * `try` body is an arm a handler can interrupt; its `catch` clauses exclude
 * each other and are joined by the last of them, so a `finally` block counts
 * as after the join. A `switch` case runs only when the subject matches it
 * or an earlier case falls into it, and a later case can be entered without
 * it, so it is an arm joined at its own end.
 */
function phpBranchLevel(
  node: SyntaxNode,
  declaration: SyntaxNode,
  memo: PhpBranchMemo,
): PhpBranchLevel | null {
  const holds = (arm: SyntaxNode | null | undefined): arm is SyntaxNode =>
    arm != null && arm.startIndex <= declaration.startIndex && declaration.endIndex <= arm.endIndex;
  const level = (kind: PhpBranchLevel['kind'], arm: SyntaxNode, join = node): PhpBranchLevel => ({
    kind,
    statement: node,
    arm,
    join,
  });
  switch (node.type) {
    case 'if_statement': {
      const arm = phpIfArms(node, memo).arms.find(holds);
      return arm === undefined ? null : level('if', arm);
    }
    case 'foreach_statement':
      return holds(node.firstNamedChild) ? null : level('loop', node);
    case 'while_statement':
    case 'for_statement': {
      const arm = [node.childForFieldName('body'), node.childForFieldName('update')].find(holds);
      return arm === undefined ? null : level('loop', arm);
    }

    case 'try_statement': {
      const body = node.childForFieldName('body');
      if (holds(body)) return level('try', body);
      const handlers = phpCatchClauses(node);
      const arm = handlers.find(holds);
      return arm === undefined ? null : level('catch', arm, handlers.at(-1));
    }
    case 'do_statement':
    case 'switch_statement':
      return phpLoopLevel(node, declaration, holds, memo);
  }
  return null;
}

/** The arms of an `if` statement, in source order; see `phpIfArms`. */
interface PhpIfArms {
  readonly arms: readonly SyntaxNode[];
  /** One arm runs on every path through the statement (there is an `else`). */
  readonly exhaustive: boolean;
}

/** The bodies of an `if` and its `elseif`/`else` clauses. */
function phpIfArms(node: SyntaxNode, memo: PhpBranchMemo): PhpIfArms {
  return memoized(memo.ifArms, node.id, () => {
    const bodyOf = (clause: SyntaxNode): SyntaxNode | undefined =>
      clause.childForFieldName('body') ??
      clause.namedChildren.find(
        (child) => child.type !== 'comment' && child.type !== 'parenthesized_expression',
      );
    const arms: SyntaxNode[] = [];
    const body = bodyOf(node);
    if (body !== undefined) arms.push(body);
    let exhaustive = false;
    for (const clause of node.namedChildren) {
      if (clause.type !== 'else_if_clause' && clause.type !== 'else_clause') continue;
      exhaustive ||= clause.type === 'else_clause';
      const armBody = bodyOf(clause);
      if (armBody !== undefined) arms.push(armBody);
    }
    return { arms, exhaustive };
  });
}

function phpCatchClauses(node: SyntaxNode): SyntaxNode[] {
  return node.namedChildren.filter((clause) => clause.type === 'catch_clause');
}

/** Callables and classes nested in a body: their code runs only when called. */
const PHP_CALLABLE_BOUNDARIES: ReadonlySet<string> = new Set([
  ...FUNCTION_NODE_TYPES,
  'anonymous_class',
]);

/** Calls that end the script. */
const PHP_EXIT_CALLS: ReadonlySet<string> = new Set(['die', 'exit']);

/**
 * Control never leaves `node` (an arm, a handler) normally: every path ends
 * in `return`, `throw`, `exit` or `die`, and no `break` or `continue` leaves
 * it for an enclosing loop or `switch`.
 */
function phpEnds(node: SyntaxNode, memo: PhpBranchMemo): boolean {
  return memoized(
    memo.ends,
    node.id,
    () => phpTailEnds(node, memo) && phpFirstLoopJump(node) === Infinity,
  );
}

/**
 * A `switch` case whose last statement leaves it (`break`, `continue`,
 * `return`, `throw`, `exit`): control never falls into the next case.
 */
function phpCaseLeaves(node: SyntaxNode, memo: PhpBranchMemo): boolean {
  const statements = node.namedChildren.filter((child) => child.type !== 'comment');
  const last = statements[statements.length - 1];
  if (last === undefined || last.id === node.childForFieldName('value')?.id) return false;
  return (
    last.type === 'break_statement' || last.type === 'continue_statement' || phpTailEnds(last, memo)
  );
}

function phpIfEnds(node: SyntaxNode, memo: PhpBranchMemo): boolean {
  const { arms, exhaustive } = phpIfArms(node, memo);
  if (phpRepeatedGuard(node, memo)) return arms.length > 0 && phpTailEnds(arms[0], memo);
  return exhaustive && arms.every((arm) => phpTailEnds(arm, memo));
}

/** Every path through `node` ends in `return`, `throw`, `exit` or `die`. */
function phpTailEnds(node: SyntaxNode, memo: PhpBranchMemo): boolean {
  switch (node.type) {
    case 'return_statement':
    case 'exit_statement':
      return true;
    case 'expression_statement': {
      const expression = node.firstNamedChild;
      if (expression?.type === 'throw_expression') return true;
      const callee =
        expression?.type === 'function_call_expression'
          ? expression.childForFieldName('function')
          : null;
      return callee?.type === 'name' && PHP_EXIT_CALLS.has(callee.text.toLowerCase());
    }
    case 'compound_statement':
    case 'colon_block':
    case 'case_statement':
    case 'default_statement': {
      let valueId: number | undefined;
      if (node.type === 'case_statement') valueId = node.childForFieldName('value')?.id;
      const statements = node.namedChildren.filter(
        (child) => child.type !== 'comment' && child.id !== valueId,
      );
      const last = statements[statements.length - 1];
      return last !== undefined && phpTailEnds(last, memo);
    }
    case 'catch_clause': {
      const body = node.childForFieldName('body');
      return body !== null && phpTailEnds(body, memo);
    }
    case 'if_statement':
      return phpIfEnds(node, memo);
    case 'try_statement': {
      const cleanup = node.namedChildren
        .find((clause) => clause.type === 'finally_clause')
        ?.childForFieldName('body');
      if (cleanup != null && phpTailEnds(cleanup, memo)) return true;
      const body = node.childForFieldName('body');
      return (
        body !== null &&
        phpTailEnds(body, memo) &&
        phpCatchClauses(node).every((clause) => phpTailEnds(clause, memo))
      );
    }
  }
  return false;
}

/** The statements a `break` or `continue` leaves (`switch` counts as a loop for both). */
const PHP_JUMP_TARGETS: ReadonlySet<string> = new Set([
  'while_statement',
  'do_statement',
  'for_statement',
  'foreach_statement',
  'switch_statement',
]);

/**
 * Start of the first `break` or `continue` that leaves `node`, else
 * `Infinity`. One aimed at a loop or `switch` inside `node` stays in it:
 * `depth` counts those around the walk, and `break N` leaves `N` of them.
 * Nested callables are skipped.
 */
function phpFirstLoopJump(node: SyntaxNode, depth = 0): number {
  if (node.type === 'break_statement' || node.type === 'continue_statement') {
    const operand = node.namedChildren.find((child) => child.type !== 'comment');
    const count = operand?.type === 'integer' ? Number.parseInt(operand.text, 10) : 1;
    const levels = Number.isInteger(count) && count > 1 ? count : 1;
    return levels > depth ? node.startIndex : Infinity;
  }
  if (PHP_CALLABLE_BOUNDARIES.has(node.type)) return Infinity;
  const inner = PHP_JUMP_TARGETS.has(node.type) ? depth + 1 : depth;
  // Children are in source order: the first one holding a jump holds the first jump.
  for (const child of node.namedChildren) {
    const jump = phpFirstLoopJump(child, inner);
    if (jump !== Infinity) return jump;
  }
  return Infinity;
}

/**
 * The class every arm of an exhaustive `if` that reaches its join ends by
 * constructing into `name` (`$name = new C(...)` as the arm's last write of
 * it), or `undefined`. An arm that ends the function never reaches the join.
 * Only a construction names its type outright: two calls of one method name
 * can return different types.
 */
function phpCommonArmConstruction(
  statement: SyntaxNode,
  name: string,
  memo: PhpBranchMemo,
): string | undefined {
  const common = memoized(memo.constructions, `${statement.id}:${name}`, () => {
    const { arms, exhaustive } = phpIfArms(statement, memo);
    const prior = memo.writes.valueAt(name, statement);
    const incoming = prior?.kind === 'object' ? prior.type : null;
    if (!exhaustive && incoming === null) return null;
    let found: string | null = exhaustive ? null : incoming;
    for (const arm of arms) {
      if (phpEnds(arm, memo)) continue;
      const last = phpFinalWrite(arm, name, memo);
      const constructed = last ? phpLastConstructedType(last, name) : incoming;
      if (!constructed || (found !== null && constructed !== found)) return null;
      found = constructed;
    }
    return found;
  });
  return common ?? undefined;
}

function phpLastConstructedType(last: SyntaxNode, name: string): string | undefined {
  const assignment = last.firstNamedChild;
  if (
    assignment?.type !== 'assignment_expression' ||
    assignment.childForFieldName('left')?.text !== name
  )
    return undefined;
  const value = assignment.childForFieldName('right');
  if (value?.type !== 'object_creation_expression') return undefined;
  return value.namedChildren.find(
    (child) => child.type === 'name' || child.type === 'qualified_name',
  )?.text;
}

/** `declaration` is the last statement of `arm` that writes `name`. */
function phpEndsWithWrite(
  arm: SyntaxNode,
  declaration: SyntaxNode,
  name: string,
  memo: PhpBranchMemo,
): boolean {
  return phpFinalWrite(arm, name, memo)?.firstNamedChild?.id === declaration.id;
}

/** The last statement of `arm` that writes the variable `name`, if any. */
function phpFinalWrite(arm: SyntaxNode, name: string, memo: PhpBranchMemo): SyntaxNode | null {
  const finalWrites = memoized(memo.finalWrites, arm.id, () => {
    const byName = new Map<string, SyntaxNode>();
    const statements =
      arm.type === 'compound_statement' || arm.type === 'colon_block' ? arm.namedChildren : [arm];
    for (const statement of statements) collectPhpStatementWrites(statement, byName);
    return byName;
  });
  return finalWrites.get(name) ?? null;
}

/** Index every name written by this statement in one traversal, including nested branches. */
function collectPhpStatementWrites(statement: SyntaxNode, byName: Map<string, SyntaxNode>): void {
  const pending: SyntaxNode[] = [];
  let node: SyntaxNode | undefined = statement;
  while (node) {
    if (!PHP_CALLABLE_BOUNDARIES.has(node.type)) {
      if (node.type === 'variable_name' && phpWritesVariable(node, node.text))
        byName.set(node.text, statement);
      for (const child of node.namedChildren) pending.push(child);
    }
    node = pending.pop();
  }
}

/** Nodes between a written variable and the statement that writes it. */
const PHP_WRITE_TARGET_WRAPPERS: ReadonlySet<string> = new Set([
  'by_ref',
  'pair',
  'list_literal',
  'array_creation_expression',
  'array_element_initializer',
]);

/** Assignments, whose `left` field is the written target. */
const PHP_ASSIGNMENTS: ReadonlySet<string> = new Set([
  'assignment_expression',
  'augmented_assignment_expression',
  'reference_assignment_expression',
]);

/**
 * `node` writes the variable `name`: an assignment to it (or to a
 * destructuring target holding it), a `foreach` value, a `catch` variable, or
 * an `unset($name)` (which leaves it undefined, not `unset($name->p)`).
 * A closure, arrow function or class nested in `node` writes only its own
 * variables, and only when called.
 */
function phpWritesVariable(node: SyntaxNode, name: string): boolean {
  if (node.type !== 'variable_name' || node.text !== name)
    return (
      !PHP_CALLABLE_BOUNDARIES.has(node.type) &&
      node.namedChildren.some((child) => phpWritesVariable(child, name))
    );
  let target = node;
  while (target.parent !== null && PHP_WRITE_TARGET_WRAPPERS.has(target.parent.type))
    target = target.parent;
  const holder = target.parent;
  if (holder === null) return false;
  if (PHP_ASSIGNMENTS.has(holder.type)) return holder.childForFieldName('left')?.id === target.id;
  if (holder.type === 'foreach_statement') return holder.firstNamedChild?.id !== target.id;
  return holder.type === 'catch_clause' || holder.type === 'unset_statement';
}

/**
 * Try to find the element type for `$this->property` member access by walking
 * up from the foreach to the enclosing class and scanning the property declaration.
 */
function findClassPropertyElementType(
  memberAccessNode: SyntaxNode,
  fnNode: SyntaxNode,
): string | null {
  const propNameNode = memberAccessNode.childForFieldName('name');
  if (propNameNode === null) return null;
  const propName = propNameNode.text;

  // Walk up from fnNode to find the enclosing class declaration
  let cur: SyntaxNode | null = fnNode.parent;
  while (cur !== null) {
    if (cur.type === 'class_declaration' || cur.type === 'trait_declaration') {
      break;
    }
    cur = cur.parent;
  }
  if (cur === null) return null;

  // Find the property_declaration with matching variable_name '$propName'
  const declList = cur.childForFieldName('body');
  if (declList === null) return null;

  for (let i = 0; i < declList.namedChildCount; i++) {
    const child = declList.namedChild(i);
    if (child === null || child.type !== 'property_declaration') continue;
    for (let j = 0; j < child.namedChildCount; j++) {
      const elem = child.namedChild(j);
      if (elem === null || elem.type !== 'property_element') continue;
      const varNameNode = elem.firstNamedChild;
      if (varNameNode === null || varNameNode.text !== '$' + propName) continue;
      // Found the property — get its element type from @var PHPDoc or native type
      return extractPropertyElementType(child);
    }
  }
  return null;
}

/**
 * PHPDoc `@var`, with the optional variable name PHPStan/Psalm allow
 * (`@var Repo<User> $repo`). `\S+` for the type deliberately: a docblock type is
 * untyped text and everything past the first space is prose.
 *
 * ONE regex for both readings of the tag. The FIELD type
 * ({@link synthesizePhpDocPropertyBindings}) needs group 2 to tell `@var Repo
 * $other` from `@var Repo`; the foreach ELEMENT type
 * ({@link extractPropertyElementType}) ignores it — and since the trailing group
 * is optional it can never change what group 1 captures, so a second, narrower
 * copy bought nothing but the chance of the two readings of one annotation
 * drifting apart.
 */
const PHPDOC_VAR_RE = /@var\s+(\S+)(?:\s+\$(\w+))?/;

/**
 * Extract element type from a property_declaration node:
 * 1. PHPDoc @var annotation on a preceding comment sibling
 * 2. PHP 7.4+ native type field (non-array)
 */
function extractPropertyElementType(propDecl: SyntaxNode): string | null {
  // Strategy 1: PHPDoc @var on a preceding comment sibling. The `$name` group
  // is not consulted: an element type is asked for by the ONE foreach that
  // already named this property, so a mismatched name cannot mis-attribute it.
  const varTag = nearestPrecedingCommentMatch(propDecl, PHPDOC_VAR_RE);
  if (varTag !== null) return normalizePhpDocType(varTag[1]);
  // Strategy 2: native type field — skip generic 'array'
  const typeNode = propDecl.childForFieldName('type');
  if (typeNode === null) return null;
  const typeName = typeNode.text.trim();
  if (typeName === 'array' || typeName === '') return null;
  return normalizePhpDocType(typeName);
}

// ─── PHPDoc @var property synthesis ──────────────────────────────────────────

/**
 * Container spellings that base-name erasure would turn into a PHANTOM class.
 *
 * Erasing `list<User>` to `list` names nothing — PHP has no `list` type — so the
 * binding could only ever bind a user class that happens to be called `list`,
 * i.e. exactly the wrong-edge direction. Every OTHER PHPDoc container erases to
 * a name `normalizePhpType` already rejects as a primitive (`array<int,User>` →
 * `array`, `iterable<User>` → `iterable`) or to a real class whose methods are
 * what the field's receiver actually calls (`Collection<User>` → `Collection`,
 * `Generator<User>` → `Generator`), so this set holds one entry, not a
 * catalogue.
 *
 * Compared CASE-FOLDED, not by listing spellings: a deny-set that must be kept
 * in sync by vigilance drifts (#2833, the same lesson python/interpret.ts
 * records for its own reduction).
 */
const PHPDOC_PHANTOM_CONTAINER_BASES: ReadonlySet<string> = new Set(['list']);

/**
 * Erase type ARGUMENTS from a docblock type, leaving the base name:
 * `Repo<User>` → `Repo`, `Repo<Repo<User>>` → `Repo`, `Repo<User>|null` →
 * `Repo|null`. Bracket-counting rather than a regex so a nested or
 * multi-argument spelling reduces in one pass; an unbalanced `<` simply
 * swallows the tail, which is the declining direction.
 *
 * NOT the shared `stripTemplateArguments`, and the difference is the UNION:
 * that one truncates at the first `<`, so `Repo<User>|null` becomes `Repo` and
 * the nullability is lost with the arguments. A docblock type is the one place
 * a union survives to the binding — `interpretPhpTypeBinding` runs
 * `normalizePhpType` over what this returns, and that is what strips `|null`
 * exactly as it does for a native `Repo|null` property. So a PHP docblock needs
 * the arguments gone and the rest of the spelling intact, which is a different
 * operation and not a candidate for a seventh caller of the shared one.
 */
function erasePhpDocTypeArguments(text: string): string {
  let out = '';
  let depth = 0;
  for (const ch of text) {
    if (ch === '<') depth++;
    else if (ch === '>') {
      if (depth > 0) depth--;
    } else if (depth === 0) out += ch;
  }
  return out;
}

/**
 * The type name a property's PHPDoc `@var` should bind the FIELD to, or `null`
 * to decline.
 *
 * Two normalizations happen here and nowhere else, and each is forced:
 *
 *   1. TYPE-ARGUMENT ERASURE (`Repo<User>` → `Repo`). Every sibling language in
 *      #2833 lets the as-written spelling reach `TypeRef.rawName` and leaves the
 *      erasure to `resolveClassBindingForName`. PHP cannot: `normalizePhpType`
 *      reduces `X<Y>` to `Y` — the CONTAINER-ELEMENT convention, pinned by
 *      `test/integration/resolvers/php.test.ts` ("normalizePhpType
 *      ('Collection<User>') must yield 'User', not 'Collection'") because the
 *      foreach path depends on it. Measured: passing `Repo<User>` through binds
 *      the field to `User` and `$this->repo->save()` emits `User::save` — a
 *      WRONG edge, not a missing one. So a field's type arguments are erased
 *      HERE, before that rule can read them, and the element convention is left
 *      exactly as it was for `@param` / `@return` / foreach.
 *
 *   2. ARRAY DECLINE (`Repo[]` → nothing). A field annotated `Repo[]` holds an
 *      ARRAY; typing it `Repo` is a wrong field type, and the collision is real
 *      rather than theoretical — a repository class with a `find` / `filter` /
 *      `map` method would claim `$this->repos->find(…)`. The element type is
 *      already extracted separately for the one construct that wants it:
 *      `extractPropertyElementType` reads the same `@var` for `foreach
 *      ($this->repos as $r)`. Declining here keeps the two readings of one
 *      annotation from colliding.
 *
 * Everything else is delegated: `interpretPhpTypeBinding` applies the SAME
 * `normalizePhpType` the native typed property (`private Repo $repo;`) goes
 * through, so nullable (`?Repo`), null-union (`Repo|null`), intersection,
 * fully-qualified (`\App\Models\Repo`, kept qualified on purpose — see that
 * function) and every primitive / `mixed` / `self` / `static` rejection behave
 * identically for the two spellings by construction, not by duplication.
 */
function phpDocPropertyFieldType(rawType: string): string | null {
  const erased = erasePhpDocTypeArguments(rawType).trim();
  if (erased === '') return null;
  // Array-of: declined (see 2 above). Checked AFTER erasure so `Repo<User>[]`
  // is recognised as an array too.
  if (erased.endsWith('[]')) return null;
  if (PHPDOC_PHANTOM_CONTAINER_BASES.has(erased.toLowerCase())) return null;
  return erased;
}

/**
 * Emit the field type-binding a PHPDoc `@var` block declares on one UNTYPED
 * property declaration (`/** @var Repo *​/ private $repo;`), and record its
 * anchor id in `anchorIds`.
 *
 * PHP's own type story leans on docblocks for everything its native syntax
 * cannot spell — and generics are exactly that, since `private Repo<User>
 * $repo;` is a parse error. The native TYPED property already binds via the
 * `@type-binding.annotation` rule in `query.ts`; measured before this pass, the
 * docblock form bound NOTHING, so `$this->repo->save()` lost its edge for both
 * the generic spelling and its non-generic control (#2833).
 *
 * The emitted match is byte-identical in SHAPE to what that query rule emits —
 * `@type-binding.annotation` anchored on the `property_declaration`, with
 * `@type-binding.name` carrying the `$`-sigilled variable name. That is the
 * whole design: `interpretPhpTypeBinding` strips the sigil for source
 * `'annotation'`, `phpBindingScopeFor` places it on the same scope, and the
 * compound-receiver resolver finds it in `typeBindings` the way it always has.
 * No resolution-side code changes.
 *
 * Declines, each because the annotation cannot be ATTRIBUTED rather than
 * because the type is unusable:
 *   - a property that already has a native `type:` — the query rule owns it,
 *     and a docblock repeating it must not emit a second, competing binding;
 *   - `private $a, $b;` — one `@var` cannot say which element it types;
 *   - `@var Repo $other` naming a DIFFERENT property than the one it precedes.
 */
function emitPhpDocPropertyBinding(
  node: SyntaxNode,
  matches: CaptureMatch[],
  anchorIds: Set<number>,
): void {
  // A native type hint already produces the binding via query.ts.
  if (node.childForFieldName('type') !== null) return;

  const elements = node.namedChildren.filter(
    (c): c is SyntaxNode => c !== null && c.type === 'property_element',
  );
  if (elements.length !== 1) return;
  const varNameNode = elements[0].childForFieldName('name') ?? elements[0].firstNamedChild;
  if (varNameNode === null || varNameNode.type !== 'variable_name') return;

  const raw = findPhpDocVarTag(node);
  if (raw === null) return;
  // `@var Repo $other` on `private $repo;` types neither — decline.
  if (raw.varName !== undefined && '$' + raw.varName !== varNameNode.text) return;

  const typeName = phpDocPropertyFieldType(raw.type);
  if (typeName === null) return;

  anchorIds.add(node.id);
  matches.push({
    '@type-binding.annotation': nodeToCapture('@type-binding.annotation', node),
    '@type-binding.name': syntheticCapture('@type-binding.name', varNameNode, varNameNode.text),
    '@type-binding.type': syntheticCapture('@type-binding.type', varNameNode, typeName),
  });
  // …and the FIELD declaration, which the native rule emits as its own
  // separate match. Without it the property stays a `@declaration.variable`
  // named `$repo` — a Variable, not a class-owned member — and the type
  // binding alone is not enough: measured, `$this->repo->save()` resolved
  // while `save` was unique to one class and went UNRESOLVED as soon as a
  // second class declared a `save`, because narrowing a same-named method
  // needs the receiver's member to be owned. The native typed property
  // resolved the identical file. The `$` is stripped for the same reason it
  // is on the native path: PHP stores field names unsigilled so `$obj->repo`
  // looks up `repo`.
  matches.push({
    '@declaration.property': nodeToCapture('@declaration.property', node),
    '@declaration.name': syntheticCapture(
      '@declaration.name',
      varNameNode,
      varNameNode.text.replace(/^\$/, ''),
    ),
  });
}

/**
 * The `@var` tag on the comment siblings immediately preceding `propDecl` —
 * the same chain, the same regex and the same nearest-first order
 * `extractPropertyElementType` reads the tag through, so the two readings of
 * one annotation cannot disagree about WHICH annotation they read.
 */
function findPhpDocVarTag(
  propDecl: SyntaxNode,
): { readonly type: string; readonly varName?: string } | null {
  const m = nearestPrecedingCommentMatch(propDecl, PHPDOC_VAR_RE);
  return m === null ? null : { type: m[1], varName: m[2] };
}
