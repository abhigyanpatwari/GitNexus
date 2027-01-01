/**
 * Synthesize implicit receiver and constructor-assigned field type bindings
 * for methods.
 *
 * Tree-sitter can't easily express "the first parameter of a function
 * defined in a class suite, including conditional suite branches" via a
 * single static query.
 * Doing this in code keeps the embedded scope query declarative and
 * lets us encode the `@classmethod` / `@staticmethod` decorator
 * awareness that Python's runtime depends on.
 */

import type { CaptureMatch } from 'gitnexus-shared';
import type { MethodResultOrigin } from '../../scope-resolution/passes/inferred-method-results.js';
import { nodeToCapture, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import {
  decoratorNames,
  isBuiltinDescriptor,
  pythonValueBindingsInScope,
} from './builtin-descriptors.js';
import { isPythonGlobalDeclaration, isPythonNonlocalDeclaration } from './simple-hooks.js';
import { pythonReceiverField } from './field-helpers.js';
import { pythonResultType } from './interpret.js';

/** Walk up to the enclosing `class_definition`, ignoring the immediate
 *  `decorated_definition` wrapper. Returns `null` when the function is
 *  free, lambda-bodied, or nested inside another function. */
function findEnclosingClassDefinition(node: SyntaxNode): SyntaxNode | null {
  const name = node.childForFieldName('name')?.text;
  if (
    name !== undefined &&
    (isPythonGlobalDeclaration(node, name) || isPythonNonlocalDeclaration(node, name))
  )
    return null;
  let cur: SyntaxNode | null = node.parent;
  while (cur !== null) {
    if (cur.type === 'class_definition') return cur;
    if (cur.type === 'function_definition') return null;
    cur = cur.parent;
  }
  return null;
}

function classDefinitionName(classNode: SyntaxNode): string | null {
  return classNode.childForFieldName('name')?.text ?? null;
}

/** Accept a local `@property` accessor chain, skipping only plain unrelated
 * methods. Other intervening class-suite statements may rebind the descriptor,
 * including tuple assignment or control flow. */
export function isLocalPropertyAccessor(fnNode: SyntaxNode, expression: string): boolean {
  const methodName = fnNode.childForFieldName('name')?.text.normalize('NFKC');
  const namesAccessor = (decorator: string) => {
    const normalized = decorator.normalize('NFKC');
    return ['getter', 'setter', 'deleter'].some((kind) => normalized === `${methodName}.${kind}`);
  };
  if (methodName === undefined || !namesAccessor(expression)) return false;
  const wrapper = fnNode.parent;
  const classBody = findEnclosingClassDefinition(fnNode)?.childForFieldName('body');
  if (wrapper?.type !== 'decorated_definition' || classBody === null || classBody === undefined) {
    return false;
  }
  let wrapperIndex = -1;
  for (let i = 0; i < classBody.namedChildCount; i++) {
    const sibling = classBody.namedChild(i);
    if (sibling?.id === wrapper.id) {
      wrapperIndex = i;
      break;
    }
  }
  for (let i = wrapperIndex - 1; i >= 0; i--) {
    const sibling = classBody.namedChild(i);
    if (
      sibling?.type === 'function_definition' &&
      sibling.childForFieldName('name')?.text.normalize('NFKC') !== methodName
    ) {
      // A plain function definition binds only its own name in the class suite.
      continue;
    }
    if (sibling?.type !== 'decorated_definition') return false;
    let candidate: SyntaxNode | null = null;
    for (let j = 0; j < sibling.namedChildCount; j++) {
      const child = sibling.namedChild(j);
      if (child?.type === 'function_definition') candidate = child;
    }
    if (candidate?.childForFieldName('name')?.text.normalize('NFKC') !== methodName) return false;
    const [decorator, ...rest] = decoratorNames(candidate);
    if (decorator === undefined || rest.length > 0) return false;
    if (isBuiltinDescriptor(candidate, decorator, 'property')) return true;
    if (!namesAccessor(decorator)) {
      return false;
    }
  }
  return false;
}

/** CPython normalizes identifiers with NFKC, so a method's name is its normalized form. */
function methodName(fnNode: SyntaxNode): string | undefined {
  return fnNode.childForFieldName('name')?.text.normalize('NFKC');
}

/** Static-like descriptors do not inject an instance on attribute access. */
export function isPythonStaticLikeMethod(fnNode: SyntaxNode): boolean {
  return (
    methodName(fnNode) === '__new__' ||
    decoratorNames(fnNode).some((name) => isBuiltinDescriptor(fnNode, name, 'staticmethod'))
  );
}

/**
 * Can the method's parameter list prove its call shape? Only a plain function
 * or one builtin `staticmethod` / `classmethod` wrapper qualifies. Any other
 * decorator may replace the callable, and a descriptor stack can make it
 * uncallable: `staticmethod(classmethod(f))` yields a classmethod object.
 */
export function hasPythonProvenCallShape(fnNode: SyntaxNode): boolean {
  const [decorator, ...rest] = decoratorNames(fnNode);
  if (decorator === undefined) return true;
  return (
    rest.length === 0 &&
    (isBuiltinDescriptor(fnNode, decorator, 'staticmethod') ||
      isBuiltinDescriptor(fnNode, decorator, 'classmethod'))
  );
}

function isKnownReceiverDecorator(fnNode: SyntaxNode, expression: string): boolean {
  return isBuiltinDescriptor(fnNode, expression) || isLocalPropertyAccessor(fnNode, expression);
}

function firstBoundReceiverParameter(parameters: SyntaxNode): SyntaxNode | null {
  for (let i = 0; i < parameters.namedChildCount; i++) {
    const child = parameters.namedChild(i);
    if (child === null) continue;
    if (child.type === 'comment') continue;

    // A positional-only separator follows at least one real positional
    // parameter, so encountering it before a candidate is malformed input.
    // A keyword-only separator, *args, or **kwargs means there is no variable
    // that directly receives Python's descriptor-injected instance.
    if (
      child.type === 'positional_separator' ||
      child.type === 'keyword_separator' ||
      child.type === 'list_splat_pattern' ||
      child.type === 'dictionary_splat_pattern'
    ) {
      return null;
    }

    return firstParameterName(child) === null ? null : child;
  }
  return null;
}

function firstParameterName(param: SyntaxNode): string | null {
  if (param.type === 'identifier') return param.text;
  // typed_parameter / default_parameter / typed_default_parameter must name a
  // real positional variable. In particular, do not look through a typed
  // list_splat_pattern or dictionary_splat_pattern for its nested identifier.
  const named = param.childForFieldName('name') ?? param.firstNamedChild;
  return named?.type === 'identifier' ? named.text : null;
}

export interface PythonBoundReceiver {
  readonly kind: 'instance' | 'class';
  readonly parameter: SyntaxNode;
  readonly name: string;
  readonly className: string;
}

/** Once a method is known to bind a receiver, Python determines its kind
 * from the descriptor, even when the signature has no slot to receive it. */
export function nonStaticReceiverKind(fn: SyntaxNode, classmethod: boolean): 'class' | 'instance' {
  const name = methodName(fn);
  return classmethod || name === '__init_subclass__' || name === '__class_getitem__'
    ? 'class'
    : 'instance';
}

/**
 * Classify the parameter that Python's descriptor protocol binds implicitly.
 * Class-suite control flow does not change descriptor ownership, while an
 * intervening function does. Splat and keyword-only parameters cannot name
 * the injected receiver directly and therefore fail closed.
 */
export function classifyPythonBoundReceiver(fnNode: SyntaxNode): PythonBoundReceiver | null {
  const enclosingClass = findEnclosingClassDefinition(fnNode);
  if (enclosingClass === null) return null;
  const decorators = decoratorNames(fnNode);
  if (
    isPythonStaticLikeMethod(fnNode) ||
    decorators.some((name) => !isKnownReceiverDecorator(fnNode, name))
  ) {
    // Python evaluates decorators as expressions. An unrecognized one may
    // replace the function with a class/static descriptor, so its first
    // parameter is not proven to receive an instance.
    return null;
  }

  const params = fnNode.childForFieldName('parameters');
  if (params === null) return null;
  const parameter = firstBoundReceiverParameter(params);
  if (parameter === null) return null;

  const name = firstParameterName(parameter);
  const className = classDefinitionName(enclosingClass);
  if (name === null || className === null) return null;

  return {
    kind: nonStaticReceiverKind(fnNode, decorators.includes('classmethod')),
    parameter,
    name,
    className,
  };
}

/**
 * `__new__` is static-like for method dispatch, but Python supplies its class
 * argument during construction rather than through descriptor binding. Keep
 * that explicit parameter in arity metadata while still typing its local name.
 */
function classifyPythonExplicitNewReceiver(fnNode: SyntaxNode): PythonBoundReceiver | null {
  if (methodName(fnNode) !== '__new__') return null;
  const enclosingClass = findEnclosingClassDefinition(fnNode);
  const params = fnNode.childForFieldName('parameters');
  if (enclosingClass === null || params === null) return null;
  const parameter = firstBoundReceiverParameter(params);
  if (parameter === null) return null;
  const name = firstParameterName(parameter);
  const className = classDefinitionName(enclosingClass);
  if (name === null || className === null) return null;
  return { kind: 'class', parameter, name, className };
}

/** A Python identifier (PEP 3131). */
const PYTHON_IDENTIFIER = /^[\p{XID_Start}_]\p{XID_Continue}*$/u;

/**
 * The dotted names of an annotation as written, quotes removed: `typing.Self`,
 * `"typing.Self"` and `typing . Self` all give `['typing', 'Self']`, since
 * Python allows white space around the dot.
 */
export function pythonAnnotationNames(written: string): string[] {
  const text = written.trim();
  const unquoted = /^(["'])(.*)\1$/s.exec(text)?.[2] ?? text;
  return unquoted.split('.').map((name) => name.trim());
}

/**
 * The enclosing class name when `fnNode` is a method whose return annotation
 * has the shape of PEP 673 `Self` — a bare name (`Self`, or `S` after
 * `from typing import Self as S`) or `<module>.Self` (`typing.Self`, or
 * `t.Self` after `import typing as t`) — or `null` otherwise. The shape is
 * not proof: the caller confirms the name is bound to typing's `Self`.
 * `Self` is the class the method is defined in, so callers type the result
 * exactly as they type `self`.
 */
export function pythonSelfReturnClassName(fnNode: SyntaxNode): string | null {
  const written = fnNode.childForFieldName('return_type')?.text;
  if (written === undefined) return null;
  const [head = '', member, ...rest] = pythonAnnotationNames(written);
  if (!PYTHON_IDENTIFIER.test(head) || rest.length > 0 || (member ?? 'Self') !== 'Self')
    return null;
  const enclosingClass = findEnclosingClassDefinition(fnNode);
  return enclosingClass === null ? null : classDefinitionName(enclosingClass);
}

/** Nodes whose `return` statements belong to a different callable or scope. */
const NESTED_RETURN_SCOPES = new Set(['function_definition', 'lambda', 'class_definition']);

/** Pattern and sequence nodes that can hold several assignment targets. */
const TARGET_CONTAINERS = new Set([
  'pattern_list',
  'expression_list',
  'tuple_pattern',
  'list_pattern',
  'list_splat_pattern',
  'tuple',
  'list',
  'parenthesized_expression',
  'as_pattern_target',
]);

/** Statements and patterns that bind or unbind a name anywhere inside them. */
const NAME_BINDING_NODES = new Set([
  'import_statement',
  'import_from_statement',
  'case_pattern',
  'type_alias_statement',
  'global_statement',
  'nonlocal_statement',
]);

/** Whether `target`, used as a binding target, binds the identifier `name`. */
function targetBinds(target: SyntaxNode | null, name: string): boolean {
  if (target === null) return false;
  if (target.type === 'identifier') return target.text.normalize('NFKC') === name;
  if (target.type === 'attribute') {
    const object = target.childForFieldName('object');
    return (
      object?.type === 'identifier' &&
      object.text.normalize('NFKC') === name &&
      target.childForFieldName('attribute')?.text.normalize('NFKC') === '__class__'
    );
  }
  return (
    TARGET_CONTAINERS.has(target.type) &&
    target.namedChildren.some((child) => targetBinds(child, name))
  );
}

/**
 * Whether `node` itself rebinds, deletes or redeclares `name` in the
 * enclosing function: assignment, loop and walrus targets, `with` / `except`
 * aliases, `del`, `import`, `match` capture patterns, `global` / `nonlocal`,
 * and a nested `def` or `class` of that name or one that declares it `nonlocal`.
 */
function rebindsName(node: SyntaxNode, name: string): boolean {
  switch (node.type) {
    case 'assignment':
    case 'augmented_assignment':
    case 'for_statement':
      return targetBinds(node.childForFieldName('left'), name);
    case 'named_expression':
      return targetBinds(node.childForFieldName('name'), name);
    case 'as_pattern_target':
      return targetBinds(node, name);
    case 'delete_statement':
      return node.namedChildren.some((child) => targetBinds(child, name));
    case 'function_definition':
    case 'class_definition':
      // The nested scope's own `return`s are skipped, but its name binds here
      // and a `nonlocal` declaration lets it rebind the receiver from inside.
      return (
        node.childForFieldName('name')?.text.normalize('NFKC') === name ||
        node
          .descendantsOfType('nonlocal_statement')
          .some((decl) => decl.namedChildren.some((id) => id.text.normalize('NFKC') === name))
      );
    default:
      return (
        NAME_BINDING_NODES.has(node.type) &&
        node.descendantsOfType('identifier').some((id) => id.text.normalize('NFKC') === name)
      );
  }
}

/** A final conditional has no fallthrough only when every arm returns. */
function endsWithReturn(body: SyntaxNode | null): boolean {
  let last = body?.lastNamedChild;
  while (last?.type === 'comment') last = last.previousNamedSibling;
  if (last?.type !== 'if_statement') return last?.type === 'return_statement';
  const alternatives = last.childrenForFieldName('alternative');
  return (
    alternatives.at(-1)?.type === 'else_clause' &&
    endsWithReturn(last.childForFieldName('consequence')) &&
    alternatives.every((arm) =>
      endsWithReturn(arm.childForFieldName(arm.type === 'elif_clause' ? 'consequence' : 'body')),
    )
  );
}

/** A nested definition's signature executes in this frame, its body does not. */
function methodBodyNodes(body: SyntaxNode): SyntaxNode[] {
  const nodes: SyntaxNode[] = [];
  const pending = [...body.namedChildren];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    nodes.push(node);
    const nestedBody = NESTED_RETURN_SCOPES.has(node.type) ? node.childForFieldName('body') : null;
    for (const child of node.namedChildren) {
      if (child.id !== nestedBody?.id) pending.push(child);
    }
  }
  return nodes;
}

function ungroup(node: SyntaxNode | null): SyntaxNode | null {
  let value = node;
  while (value?.type === 'parenthesized_expression' && value.namedChildCount === 1) {
    value = value.firstNamedChild;
  }
  return value;
}

/** A local that already captured the receiver survives a subsequent direct reassignment.
 * More complicated writes can also change the object itself or run in a different order. */
function receiverValidUntil(
  body: SyntaxNode,
  nodes: readonly SyntaxNode[],
  name: string,
): number | undefined {
  const writes = nodes.filter((node) => rebindsName(node, name));
  const [write] = writes;
  if (!write) return Number.POSITIVE_INFINITY;
  if (
    writes.length !== 1 ||
    write.type !== 'assignment' ||
    write.childForFieldName('left')?.type !== 'identifier' ||
    write.parent?.parent?.id !== body.id
  )
    return undefined;
  return write.startIndex;
}

function localAliasAssignment(statement: SyntaxNode) {
  const assignment = statement.firstNamedChild;
  if (statement.type !== 'expression_statement' || assignment?.type !== 'assignment')
    return undefined;
  const target = assignment.childForFieldName('left');
  const value = ungroup(assignment.childForFieldName('right'));
  if (target?.type !== 'identifier' || value?.type !== 'identifier') return undefined;
  return {
    assignment,
    target: target.text.normalize('NFKC'),
    source: value.text.normalize('NFKC'),
  };
}

/** Only an unconditional, single assignment can give another local the receiver's identity. */
function receiverAliases(
  body: SyntaxNode,
  nodes: readonly SyntaxNode[],
  receiver: string,
  validUntil: number,
): Map<string, number> {
  const aliases = new Map([[receiver, -1]]);
  for (const statement of body.namedChildren) {
    const alias = localAliasAssignment(statement);
    if (!alias || alias.target === receiver || !aliases.has(alias.source)) continue;
    if (alias.source === receiver && alias.assignment.startIndex >= validUntil) continue;
    if (nodes.some((node) => node.id !== alias.assignment.id && rebindsName(node, alias.target)))
      continue;
    aliases.set(alias.target, alias.assignment.endIndex);
  }
  if (Number.isFinite(validUntil)) aliases.delete(receiver);
  return aliases;
}

/** A unique global class declaration. A local parameter, later rebinding or nested class
 * can give its spelling a different meaning inside the method. */
function moduleClass(module: SyntaxNode, name: string): SyntaxNode | undefined {
  const bindings = pythonValueBindingsInScope(module, name);
  const declaration = bindings.length === 1 ? bindings[0]?.parent : undefined;
  return declaration?.type === 'class_definition' && declaration.parent?.id === module.id
    ? declaration
    : undefined;
}

type InitializerCheck = (initializer: SyntaxNode) => boolean;

/** An initializer may override an inherited signature. An opaque binding or
 * a generator/coroutine cannot prove an ordinary successful construction. */
function acceptsEmptyInitialization(owner: SyntaxNode, acceptsCall: InitializerCheck) {
  const [binding, ...others] = pythonValueBindingsInScope(owner, '__init__');
  if (!binding) return undefined;
  const fn = binding.parent;
  const body = fn?.childForFieldName('body');
  if (
    others.length ||
    fn?.type !== 'function_definition' ||
    fn.parent?.id !== owner.childForFieldName('body')?.id ||
    fn.children.some((child) => child.type === 'async') ||
    !body ||
    !acceptsCall(fn)
  )
    return false;
  return methodBodyNodes(body).every((node) => {
    if (node.type !== 'return_statement') return node.type !== 'yield';
    return node.namedChildren.every((value) => value.type === 'none' || value.type === 'comment');
  });
}

function ordinaryConstructor(owner: SyntaxNode, acceptsCall: InitializerCheck): boolean {
  const active = new Set<number>();
  // The same ancestor can be reached through a base that overrides __init__
  // and through another that still inherits it. Both paths must reject __new__.
  const withInitializer = new Set<number>();
  const withoutInitializer = new Set<number>();
  const module = owner.tree.rootNode;

  function visit(current: SyntaxNode, needsInitializer: boolean): boolean {
    if (active.has(current.id)) return false;
    const checked = needsInitializer ? withInitializer : withoutInitializer;
    if (checked.has(current.id)) return true;
    if (pythonValueBindingsInScope(current, '__new__').length) return false;
    const ownInitializer = needsInitializer
      ? acceptsEmptyInitialization(current, acceptsCall)
      : undefined;
    if (ownInitializer === false) return false;
    active.add(current.id);
    const bases = current.childForFieldName('superclasses')?.namedChildren ?? [];
    const accepted = bases.every((base) => {
      if (base.type !== 'identifier') return false;
      const parent = moduleClass(module, base.text);
      if (parent) return visit(parent, needsInitializer && !ownInitializer);
      return base.text === 'object' && pythonValueBindingsInScope(module, 'object').length === 0;
    });
    active.delete(current.id);
    if (accepted) checked.add(current.id);
    return accepted;
  }

  return visit(owner, true);
}

function namesDeclaringClass(
  fn: SyntaxNode,
  receiver: PythonBoundReceiver,
  name: SyntaxNode | null,
): boolean {
  if (name?.type !== 'identifier' || name.text !== receiver.className) return false;
  if (pythonValueBindingsInScope(fn, name.text).length > 0) return false;
  const owner = moduleClass(fn.tree.rootNode, name.text);
  return owner !== undefined && owner.id === findEnclosingClassDefinition(fn)?.id;
}

function delegatesToParent(
  fn: SyntaxNode,
  receiver: PythonBoundReceiver,
  callee: SyntaxNode | null,
): boolean {
  if (
    callee?.type !== 'attribute' ||
    callee.childForFieldName('attribute')?.text !== fn.childForFieldName('name')?.text
  )
    return false;
  const target = callee.childForFieldName('object');
  if (target?.type !== 'call' || target.childForFieldName('function')?.text !== 'super')
    return false;
  if (
    pythonValueBindingsInScope(fn, 'super').length ||
    pythonValueBindingsInScope(fn.tree.rootNode, 'super').length
  )
    return false;
  const args = target.childForFieldName('arguments')?.namedChildren ?? [];
  if (!args.length) return !pythonValueBindingsInScope(fn, '__class__').length;
  return (
    args.length === 2 &&
    namesDeclaringClass(fn, receiver, args[0] ?? null) &&
    args[1]?.type === 'identifier' &&
    args[1].text.normalize('NFKC') === receiver.name.normalize('NFKC')
  );
}

/** The unannotated override directly invokes the parent implementation of this method. */
export function isPythonDelegatedCall(call: SyntaxNode): boolean {
  const fn = call.closest('function_definition');
  if (!fn || fn.childForFieldName('return_type')) return false;
  const receiver = classifyPythonBoundReceiver(fn);
  return (
    receiver?.kind === 'instance' &&
    delegatesToParent(fn, receiver, call.childForFieldName('function'))
  );
}

function returnOrigin(
  statement: SyntaxNode,
  fn: SyntaxNode,
  receiver: PythonBoundReceiver,
  aliases: ReadonlyMap<string, number>,
): MethodResultOrigin | undefined {
  const values = statement.namedChildren.filter((child) => child.type !== 'comment');
  const value = values.length === 1 ? ungroup(values[0] ?? null) : null;
  if (value?.type === 'identifier') {
    const initialized = aliases.get(value.text.normalize('NFKC'));
    return initialized !== undefined && initialized < value.startIndex ? 'receiver' : undefined;
  }
  if (value?.type !== 'call' || value.childForFieldName('arguments')?.namedChildCount !== 0)
    return undefined;
  const callee = value.childForFieldName('function');
  if (namesDeclaringClass(fn, receiver, callee)) return 'declaring-type';
  return aliases.has(receiver.name.normalize('NFKC')) && delegatesToParent(fn, receiver, callee)
    ? 'super'
    : undefined;
}

/** A coroutine function's call gives an awaitable instead of its returned value. */
export function pythonImplicitMethodResult(
  fnNode: SyntaxNode,
  acceptsEmptyCall: InitializerCheck,
): MethodResultOrigin | undefined {
  return isPythonCoroutineFunction(fnNode)
    ? undefined
    : pythonImplicitReturnedValue(fnNode, acceptsEmptyCall);
}

export function isPythonCoroutineFunction(fnNode: SyntaxNode): boolean {
  return fnNode.children.some((child) => child.type === 'async');
}

/** Does every normal exit of the unannotated method, plain or `async`, return
 * the instance it is called on? */
export function returnsPythonInstanceReceiver(fnNode: SyntaxNode): boolean {
  const provesNoConstruction: InitializerCheck = () => false;
  return pythonImplicitReturnedValue(fnNode, provesNoConstruction) === 'receiver';
}

/** Every normal exit must return the same proven result. The caller separately
 * proves that the access binds this method and that its arguments fit. */
function pythonImplicitReturnedValue(
  fnNode: SyntaxNode,
  acceptsEmptyCall: InitializerCheck,
): MethodResultOrigin | undefined {
  if (fnNode.childForFieldName('return_type') || fnNode.parent?.type === 'decorated_definition')
    return undefined;
  const receiver = classifyPythonBoundReceiver(fnNode);
  const body = fnNode.childForFieldName('body');
  if (receiver?.kind !== 'instance' || !body || !endsWithReturn(body)) return undefined;
  const name = receiver.name.normalize('NFKC');
  const nodes = methodBodyNodes(body);
  if (nodes.some((node) => node.type === 'yield')) return undefined;
  const validUntil = receiverValidUntil(body, nodes, name);
  if (validUntil === undefined) return undefined;
  const aliases = receiverAliases(body, nodes, name, validUntil);
  const origins = new Set(
    nodes
      .filter((node) => node.type === 'return_statement')
      .map((node) => returnOrigin(node, fnNode, receiver, aliases)),
  );
  const origin = origins.size === 1 ? origins.values().next().value : undefined;
  if (origin !== 'declaring-type') return origin;
  const owner = findEnclosingClassDefinition(fnNode);
  return owner && ordinaryConstructor(owner, acceptsEmptyCall) ? origin : undefined;
}

/**
 * Build a `@type-binding.self` (instance method) or `@type-binding.cls`
 * (`@classmethod`) match for `fnNode`, or `null` if `fnNode` is not a
 * method, is `@staticmethod`, or has no parameters.
 *
 * The caller is responsible for guaranteeing `fnNode.type ===
 * 'function_definition'`.
 */
/**
 * The first parameter of a class method under an unrecognized decorator.
 * Python may still bind it implicitly, but its receiver kind is unproven.
 */
export function classifyPythonUncertainReceiver(fnNode: SyntaxNode): PythonBoundReceiver | null {
  const decorators = decoratorNames(fnNode);
  // Python applies decorators bottom-up. An outer built-in staticmethod
  // guarantees no implicit receiver even when an inner decorator is opaque.
  // The first parameter remains explicit and can keep its annotation.
  const outermost = decorators[0];
  if (outermost !== undefined && isBuiltinDescriptor(fnNode, outermost, 'staticmethod')) {
    return null;
  }
  if (decorators.every((name) => isKnownReceiverDecorator(fnNode, name))) return null;
  const enclosingClass = findEnclosingClassDefinition(fnNode);
  const parameters = fnNode.childForFieldName('parameters');
  const parameter = parameters === null ? null : firstBoundReceiverParameter(parameters);
  const name = parameter === null ? null : firstParameterName(parameter);
  const className = enclosingClass === null ? null : classDefinitionName(enclosingClass);
  if (parameter === null || name === null || className === null) return null;
  return { kind: 'instance', parameter, name, className };
}

export function synthesizeReceiverTypeBinding(fnNode: SyntaxNode): CaptureMatch | null {
  const receiver = classifyPythonBoundReceiver(fnNode) ?? classifyPythonExplicitNewReceiver(fnNode);
  if (receiver === null) {
    // Keep an uncertain receiver anchored to its enclosing class so the
    // resolver can report the missing member without treating it as `self`.
    const uncertain = classifyPythonUncertainReceiver(fnNode);
    if (uncertain === null) return null;
    const { parameter: first, name, className } = uncertain;
    return {
      '@type-binding.uncertain-receiver': nodeToCapture('@type-binding.uncertain-receiver', first),
      '@type-binding.name': syntheticCapture('@type-binding.name', first, name),
      '@type-binding.type': syntheticCapture('@type-binding.type', first, className),
    };
  }

  // Receiver convention: instance methods get `self`, classmethods get `cls`.
  // The capture tag records the descriptor kind; the variable may use any
  // spelling.
  if (receiver.kind === 'class') {
    return {
      '@type-binding.cls': nodeToCapture('@type-binding.cls', receiver.parameter),
      '@type-binding.name': syntheticCapture(
        '@type-binding.name',
        receiver.parameter,
        receiver.name,
      ),
      '@type-binding.type': syntheticCapture(
        '@type-binding.type',
        receiver.parameter,
        receiver.className,
      ),
    };
  }
  return {
    '@type-binding.self': nodeToCapture('@type-binding.self', receiver.parameter),
    '@type-binding.name': syntheticCapture('@type-binding.name', receiver.parameter, receiver.name),
    '@type-binding.type': syntheticCapture(
      '@type-binding.type',
      receiver.parameter,
      receiver.className,
    ),
  };
}

/**
 * The class name of a direct constructor call — `Outer()` — or `undefined` for
 * anything else. Python has no `new`, so a call is the only syntactic
 * construction form, and a call to a plain name is the shape every other
 * language spells `= new X()`.
 *
 * BARE NAMES ONLY. A dotted callee (`models.User()`, `f.Alpha()`) is refused.
 * The first cut of #2807 returned the callee's full dotted text, on the theory
 * that a dotted name resolves through `QualifiedNameIndex` the way the
 * module-level `u = models.User()` capture in `query.ts` does. Measured on a
 * fixture carrying both shapes, that arm produced no correct edge and did
 * produce wrong ones:
 *
 *   - `self.svc = f.Alpha()`, where `Alpha` is a METHOD on an unrelated object
 *     and `Alpha` is also a class elsewhere: the dotted lookup matches the
 *     TRAILING segment against a same-named class, so `self.svc.ping()` emitted
 *     a FABRICATED edge to `Alpha.ping`. The root does not have to be a
 *     parameter — a module-level `shared_factory.Alpha()` fabricates the same
 *     way — so no test on the root's binding form contains this.
 *   - `self.u = models.User()`, the shape the arm was written FOR, emitted no
 *     edge with the arm or without it. An instance field's binding lands in
 *     CLASS scope, which never reaches the namespace split that makes the
 *     module-level local form resolve.
 *
 * Accepted cost, stated plainly: `self.u = models.User()` still does not type
 * its field. It did not before this narrowing either, so nothing that worked is
 * given up — and declining to bind is the doctrine `compound-receiver.ts`
 * states, that a confidently WRONG owner is strictly worse than a missing edge.
 * Re-enabling dotted callees is a RESOLUTION-side change (teach the field path
 * the namespace split that #2826/#2828 is reworking); redoing it here could
 * only re-open the trailing-segment fabrication.
 *
 * This is also why the walk below can stay last-write-wins: the
 * displacement it used to suffer — `self.conn = Outer()` then
 * `self.conn = Registry.get()`, where the second, dotted, non-type candidate
 * overwrote the real constructor binding and left the field untyped — cannot
 * arise once a dotted callee yields no candidate at all. The walk now compares
 * only typed parameters and REAL constructions, where the last write in
 * `__init__` genuinely is the live one.
 */
function constructorCallTypeName(
  right: SyntaxNode | null,
  receiverName: string,
): string | undefined {
  if (right === null || right.type !== 'call') return undefined;
  const callee = right.childForFieldName('function');
  if (callee === null) return undefined;
  // An `attribute` callee is the dotted path refused above; `self.p =
  // self.build()` is one instance of it, and a method call is not a
  // construction.
  if (callee.type !== 'identifier') return undefined;
  const text = callee.text.trim();
  if (text.length === 0) return undefined;
  // `self.p = self()` invokes the instance's own `__call__`. It is a call to a
  // bare name, but that name is the receiver, not a type.
  if (text === receiverName) return undefined;
  return text;
}

/** Bodies and branches an unconditional statement cannot be inside. */
const MAY_NOT_RUN = new Set([
  'function_definition',
  'lambda',
  'class_definition',
  'if_statement',
  'for_statement',
  'while_statement',
  'try_statement',
  'match_statement',
]);

interface FieldCandidate {
  readonly match: CaptureMatch;
  readonly source: 'annotation' | 'parameter' | 'constructor';
  readonly node: SyntaxNode;
  readonly typeName: string;
}

/** Whether a later unconditional write decides the field's type instead of an earlier one. */
function supersedes(
  next: Pick<FieldCandidate, 'source' | 'typeName'>,
  previous: FieldCandidate | undefined,
): boolean {
  if (next.source === 'annotation' || !previous) return true;
  if (previous.source === 'annotation') return false;
  // By convention a lowercase callee is a function: `self.x = deepcopy(a)` is no
  // evidence of another class, so the parameter keeps the field (#2810).
  const callsFunction = next.source === 'constructor' && /^_*[a-z]/.test(next.typeName);
  return !(callsFunction && previous.source === 'parameter');
}

/**
 * Synthesize class-scope field bindings for the common Python constructor
 * injection patterns:
 *
 *   def __init__(self, service: Service):
 *       self.service = service        # from the PARAMETER's annotation
 *       self.cache: Cache = build()   # from the FIELD's own annotation
 *       self.outer = Outer()          # from the CONSTRUCTOR called (#2807)
 *
 * An explicit field annotation beats the other two. Between a parameter and a
 * construction, the last write is the live one. Anything else is still refused:
 * the receiver resolver needs positive evidence, not a name-only guess from an
 * arbitrary RHS.
 */
export function synthesizeConstructorFieldTypeBindings(fnNode: SyntaxNode): CaptureMatch[] {
  if (fnNode.childForFieldName('name')?.text !== '__init__') return [];
  const classNode = findEnclosingClassDefinition(fnNode);
  if (classNode === null) return [];

  const receiver = synthesizeReceiverTypeBinding(fnNode);
  const receiverName = receiver?.['@type-binding.self']?.text;
  if (receiverName === undefined) return [];

  const body = fnNode.childForFieldName('body');
  if (body === null) return [];

  const parameterTypes = annotatedParameters(fnNode);

  // This walk visits only unconditional writes, so the last one is live. An
  // explicit annotation is the exception: `self.x: Outer = make()` keeps its
  // type even if a later write does `self.x = Other()`.
  //
  // Last-write-wins is only sound because `constructorCallTypeName` admits
  // nothing but real constructions — see the note there on the
  // `self.conn = Registry.get()` displacement it used to allow.
  const candidates = new Map<string, FieldCandidate>();

  const stack: SyntaxNode[] = [body];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node !== body && MAY_NOT_RUN.has(node.type)) {
      continue;
    }

    if (node.type === 'assignment') {
      const left = node.childForFieldName('left');
      const right = node.childForFieldName('right');
      if (left?.type === 'attribute') {
        const field = pythonReceiverField(left, receiverName);
        if (field !== null) {
          const explicitType = node.childForFieldName('type');
          const parameterType =
            right?.type === 'identifier' ? parameterTypes.get(right.text) : undefined;
          // `self.x = Outer()` — the type comes from the CONSTRUCTOR being
          // called (#2807). This is not the "arbitrary unannotated RHS" the
          // header warns against: a call to a name that resolves to a class is
          // the same positive evidence every other language reads from
          // `= new X()`, and without it an unannotated instance field could
          // never act as a call receiver at all.
          const constructedType =
            explicitType === null && parameterType === undefined
              ? constructorCallTypeName(right, receiverName)
              : undefined;
          const typeName = explicitType?.text ?? parameterType ?? constructedType;
          if (typeName !== undefined) {
            const explicit = explicitType !== null;
            const inferredFromConstructor = constructedType !== undefined;
            const inferred = inferredFromConstructor ? 'constructor' : 'parameter';
            const source = explicit ? 'annotation' : inferred;
            if (supersedes({ source, typeName }, candidates.get(field.text))) {
              candidates.set(field.text, {
                source,
                node,
                typeName,
                match: {
                  '@type-binding.name': syntheticCapture('@type-binding.name', field, field.text),
                  '@type-binding.type': syntheticCapture(
                    '@type-binding.type',
                    explicitType ?? right ?? field,
                    typeName,
                  ),
                  // The marker that tells `interpretPythonTypeBinding` which
                  // evidence this is; an explicit annotation carries neither and
                  // reads as `annotation`.
                  ...(explicit
                    ? {}
                    : inferredFromConstructor
                      ? {
                          '@type-binding.constructor': syntheticCapture(
                            '@type-binding.constructor',
                            right ?? field,
                            '1',
                          ),
                        }
                      : {
                          '@type-binding.parameter': syntheticCapture(
                            '@type-binding.parameter',
                            right ?? field,
                            '1',
                          ),
                        }),
                  '@type-binding.instance-field': syntheticCapture(
                    '@type-binding.instance-field',
                    node,
                    '1',
                  ),
                },
              });
            }
          }
        }
      }
    }

    // Push in reverse so the LIFO walk visits source order. That keeps Map
    // insertion order (and therefore emitted capture order) deterministic.
    for (let i = node.namedChildCount - 1; i >= 0; i--) {
      const child = node.namedChild(i);
      if (child !== null) stack.push(child);
    }
  }

  if (candidates.size === 0) return [];
  const writes = instanceFieldWrites(classNode, fnNode);
  // A setter can assign many parameters. Read each signature once per class
  // scan, keyed by the nearest function so nested definitions stay separate.
  const parametersByFunction: ParametersByFunction = new Map([[fnNode.id, parameterTypes]]);
  return [...candidates.entries()]
    .filter(
      ([field, candidate]) =>
        candidate.source === 'annotation' ||
        !fieldRebindsToAnotherValue(writes.get(field) ?? [], candidate, parametersByFunction),
    )
    .map(([, { match }]) => match);
}

type ParametersByFunction = Map<number, ReadonlyMap<string, string>>;

/**
 * Whether the instance field may hold another object after `__init__` binds
 * it from a parameter or a construction. Python keeps no declared type for an
 * unannotated field, so `self.x = B()` in another method, or in a later
 * branch of `__init__`, changes what `self.x.go()` calls. Publishing
 * only the constructor's class there drops the other target, so the binding
 * declines instead. An explicit field annotation is a declaration and keeps
 * its type. `None`, a construction of the same bare class and a parameter with
 * the same annotation leave the set of possible classes unchanged.
 */
function fieldRebindsToAnotherValue(
  writes: readonly FieldWrite[],
  candidate: { readonly node: SyntaxNode; readonly typeName: string },
  parametersByFunction: ParametersByFunction,
): boolean {
  return writes.some((write) => {
    // In `__init__`, a write before the bound one is overwritten by it. The
    // walk above ranks later unconditional writes, and one without a type of
    // its own keeps the typed binding (#2810). Only a later write in a branch
    // or loop, or one in a closure, can leave either value.
    const overwritten = !write.inClosure && write.node.startIndex <= candidate.node.startIndex;
    if (write.inInit && (write.unconditional || overwritten)) return false;
    return !keepsFieldType(write, candidate.typeName, parametersByFunction);
  });
}

interface FieldWrite {
  readonly node: SyntaxNode;
  /** What this field receives, when the source spells it out. */
  readonly value: SyntaxNode | undefined;
  readonly inInit: boolean;
  /** An `__init__` write that always runs. */
  readonly unconditional: boolean;
  /** In a nested function, which can run after any later statement. */
  readonly inClosure: boolean;
}

const ASSIGNMENTS_AND_FUNCTIONS = ['assignment', 'augmented_assignment', 'function_definition'];

function hasParameter(fnNode: SyntaxNode, name: string): boolean {
  const parameters = fnNode.childForFieldName('parameters')?.namedChildren ?? [];
  return parameters.some((parameter) => firstParameterName(parameter) === name);
}

/** The assignments in a method body, except where a nested function has its own `self`. */
function* receiverAssignments(body: SyntaxNode, receiverName: string) {
  let closureEnd = 0;
  let shadowedUntil = 0;
  for (const node of body.descendantsOfType(ASSIGNMENTS_AND_FUNCTIONS)) {
    if (node.startIndex < shadowedUntil) continue;
    if (node.type !== 'function_definition') {
      yield { node, inClosure: node.startIndex < closureEnd };
      continue;
    }
    closureEnd = Math.max(closureEnd, node.endIndex);
    if (hasParameter(node, receiverName)) shadowedUntil = node.endIndex;
  }
}

/** Every write to an instance field in the class's methods, grouped by field in one pass. */
function instanceFieldWrites(
  classNode: SyntaxNode,
  initNode: SyntaxNode,
): Map<string, FieldWrite[]> {
  const writes = new Map<string, FieldWrite[]>();
  for (const { method, body, receiverName } of instanceMethods(classNode)) {
    const inInit = method.id === initNode.id;
    for (const { node, inClosure } of receiverAssignments(body, receiverName)) {
      const target = node.childForFieldName('left');
      if (target === null) continue;
      const unconditional = inInit && alwaysRuns(node, body);
      for (const [field, value] of fieldValues(node, target, receiverName)) {
        const write = { node, value, inInit, unconditional, inClosure };
        const existing = writes.get(field);
        if (existing) existing.push(write);
        else writes.set(field, [write]);
      }
    }
  }
  return writes;
}

function alwaysRuns(node: SyntaxNode, body: SyntaxNode): boolean {
  let at = node.parent;
  while (at && at.id !== body.id && !MAY_NOT_RUN.has(at.type)) at = at.parent;
  return at?.id === body.id;
}

/**
 * Each field an assignment writes, with the value it receives. `self.x = self.y = None`
 * gives both the last value, and `self.x, self.y = a, None` pairs by position.
 */
function fieldValues(
  node: SyntaxNode,
  target: SyntaxNode,
  receiverName: string,
): Map<string, SyntaxNode | undefined> {
  let value = node.childForFieldName('right');
  while (value?.type === 'assignment') value = value.childForFieldName('right');
  const fields = new Map<string, SyntaxNode | undefined>();
  const single = target.type === 'attribute' ? (value ?? undefined) : undefined;
  for (const field of writtenFields(target, receiverName)) fields.set(field, single);
  if (target.type === 'attribute' || !value || !LITERAL_SEQUENCES.has(value.type)) return fields;
  const targets = target.namedChildren.filter((child) => child.type !== 'comment');
  const values = value.namedChildren.filter((child) => child.type !== 'comment');
  const starred = [...targets, ...values].some((child) => child.type.startsWith('list_splat'));
  if (starred || targets.length !== values.length) return fields;
  for (const [index, element] of targets.entries()) {
    const field = element.type === 'attribute' && pythonReceiverField(element, receiverName);
    if (field) fields.set(field.text, values[index]);
  }
  return fields;
}

const LITERAL_SEQUENCES = new Set(['expression_list', 'tuple', 'list']);

function* instanceMethods(classNode: SyntaxNode) {
  for (const statement of classNode.childForFieldName('body')?.namedChildren ?? []) {
    const method =
      statement.type === 'decorated_definition'
        ? statement.childForFieldName('definition')
        : statement;
    if (method?.type !== 'function_definition') continue;
    const receiver = classifyPythonBoundReceiver(method);
    const body = method.childForFieldName('body');
    if (receiver?.kind === 'instance' && body) yield { method, body, receiverName: receiver.name };
  }
}

/** Whether a field write can only store `None` or a value of the same declared or constructed type. */
function keepsFieldType(
  { node, value }: FieldWrite,
  typeName: string,
  parametersByFunction: ParametersByFunction,
): boolean {
  if (node.type === 'augmented_assignment') return false;
  if (value?.type === 'none' && !node.childForFieldName('type')) return true;
  const called = value?.type === 'call' ? value.childForFieldName('function')?.text : undefined;
  const read =
    value?.type === 'identifier'
      ? assignedParameterType(node, value.text, parametersByFunction)
      : called;
  const written = node.childForFieldName('type')?.text ?? read;
  return written !== undefined && comparableType(written) === comparableType(typeName);
}

/** `Optional["A"]`, `"A | None"` and `A` all let a field hold an `A`. */
function comparableType(spelling: string): string {
  return pythonResultType(pythonResultType(spelling));
}

/** The annotation of `name` when it is a parameter of the function that contains `write`. */
function assignedParameterType(
  write: SyntaxNode,
  name: string,
  parametersByFunction: ParametersByFunction,
): string | undefined {
  let owner = write.parent;
  while (owner && owner.type !== 'function_definition') owner = owner.parent;
  if (!owner) return undefined;
  let types = parametersByFunction.get(owner.id);
  if (!types) {
    types = annotatedParameters(owner);
    parametersByFunction.set(owner.id, types);
  }
  return types.get(name);
}

function annotatedParameters(fnNode: SyntaxNode): Map<string, string> {
  const types = new Map<string, string>();
  for (const parameter of fnNode.childForFieldName('parameters')?.namedChildren ?? []) {
    const name = firstParameterName(parameter);
    const annotation = parameter.childForFieldName('type');
    if (name !== null && annotation !== null) types.set(name, annotation.text);
  }
  return types;
}

/** The `receiver.field` names an assignment target, or an element of a target list, writes. */
function* writtenFields(target: SyntaxNode, receiverName: string): Generator<string> {
  if (target.type === 'subscript') return;
  if (target.type === 'attribute') {
    const field = pythonReceiverField(target, receiverName);
    if (field !== null) yield field.text;
    return;
  }
  for (const child of target.namedChildren) yield* writtenFields(child, receiverName);
}
