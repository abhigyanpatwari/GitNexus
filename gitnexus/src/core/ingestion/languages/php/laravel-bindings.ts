/**
 * Static Laravel container registrations from service-provider `register()` bodies.
 */
import type { ParsedImport } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { phpNamespaceOf } from './captures.js';
import { splitNamespaceUseDeclaration } from './import-decomposer.js';
import { interpretPhpImport } from './interpret.js';
import { asciiLowerCase, type PhpNameContext } from './qualified-function.js';
import { normalizeQualifiedName } from '../../utils/qualified-name.js';
import { normalizeSymfonyInjectionType } from './symfony.js';
import { staticPhpString } from './laravel-view-calls.js';

type ScopedPhpImports = ReadonlyMap<number, readonly ParsedImport[]>;

function owningNamespaceId(node: SyntaxNode): number {
  let root = node;
  if (root.type === 'namespace_definition') return root.id;
  while (root.parent && root.parent.type !== 'program') {
    root = root.parent;
    if (root.type === 'namespace_definition') return root.id;
  }
  for (let prev = root.previousNamedSibling; prev; prev = prev.previousNamedSibling) {
    if (prev.type === 'namespace_definition') return prev.id;
  }
  return -1;
}

function scopedImportsFromTree(tree: { rootNode: SyntaxNode }): ScopedPhpImports {
  const byScope = new Map<number, ParsedImport[]>();
  for (const decl of tree.rootNode.descendantsOfType(['namespace_use_declaration'])) {
    const scopeId = owningNamespaceId(decl);
    let list = byScope.get(scopeId);
    if (!list) {
      list = [];
      byScope.set(scopeId, list);
    }
    for (const match of splitNamespaceUseDeclaration(decl)) {
      const parsed = interpretPhpImport(match);
      if (parsed) list.push(parsed);
    }
  }
  return byScope;
}

function importsForNode(
  node: SyntaxNode,
  scopedImports: ScopedPhpImports,
): readonly ParsedImport[] {
  return scopedImports.get(owningNamespaceId(node)) ?? [];
}

export type LaravelContainerMethod = 'bind' | 'singleton' | 'instance';

export interface LaravelStaticBinding {
  readonly abstractFqn: string;
  readonly implementationFqn: string;
  readonly method: LaravelContainerMethod;
  readonly filePath: string;
}

const CONTAINER_METHODS = new Set<LaravelContainerMethod>(['bind', 'singleton', 'instance']);

export const ILLUMINATE_SUPPORT_SERVICE_PROVIDER_FQN = 'Illuminate.Support.ServiceProvider';

function isPhpTypeNameNode(node: SyntaxNode | null | undefined): boolean {
  return node?.type === 'name' || node?.type === 'qualified_name' || node?.type === 'relative_name';
}

function extendsBaseFqn(decl: SyntaxNode, scopedImports: ScopedPhpImports): string | null {
  const baseClause = decl.namedChildren.find((child) => child.type === 'base_clause');
  if (!baseClause) return null;
  const nameNode = baseClause.namedChildren.find(isPhpTypeNameNode);
  if (!nameNode) return null;
  return resolveType(nameNode.text, nameContextAt(decl, scopedImports));
}

function findClassDeclaration(
  tree: { rootNode: SyntaxNode },
  classFqn: string,
  scopedImports: ScopedPhpImports,
): SyntaxNode | null {
  const target = asciiLowerCase(normalizeQualifiedName(classFqn.replace(/^\\+/, '')));
  for (const decl of tree.rootNode.descendantsOfType(['class_declaration'])) {
    const fqn = classDeclarationFqn(decl, scopedImports);
    if (fqn !== null && asciiLowerCase(fqn) === target) return decl;
  }
  return null;
}

function directRegisterMethods(decl: SyntaxNode): SyntaxNode[] {
  const classBody = decl.childForFieldName('body');
  if (!classBody) return [];
  const methods: SyntaxNode[] = [];
  for (const method of classBody.namedChildren) {
    if (method.type !== 'method_declaration') continue;
    const name = method.childForFieldName('name')?.text ?? '';
    if (asciiLowerCase(name) === 'register') methods.push(method);
  }
  return methods;
}

export type ParentRegisterCallKind = 'none' | 'unconditional' | 'conditional';

/** Whether `classFqn`'s direct `register()` calls `parent::register()`. */
export function classRegisterCallsParent(
  source: string,
  classFqn: string,
  parse: (source: string) => { rootNode: SyntaxNode },
): ParentRegisterCallKind {
  const tree = parse(source);
  const scopedImports = scopedImportsFromTree(tree);
  const decl = findClassDeclaration(tree, classFqn, scopedImports);
  if (!decl) return 'none';
  let result: ParentRegisterCallKind = 'none';
  for (const method of directRegisterMethods(decl)) {
    const body = method.childForFieldName('body');
    if (!body) continue;
    const stack: SyntaxNode[] = [body];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (NESTED_SCOPE_BOUNDARIES.has(node.type) && !isImmediatelyInvokedClosure(node)) continue;
      if (node.type === 'scoped_call_expression') {
        const scope = node.childForFieldName('scope');
        const name = node.childForFieldName('name');
        const args = node.childForFieldName('arguments');
        const isFirstClassCallable = args?.namedChildren.some(
          (child) => child.type === 'variadic_placeholder',
        );
        if (
          !isFirstClassCallable &&
          scope &&
          asciiLowerCase(scope.text) === 'parent' &&
          name &&
          asciiLowerCase(name.text) === 'register'
        ) {
          if (isDirectRegisterStatement(node)) return 'unconditional';
          result = 'conditional';
        }
      }
      for (const child of node.namedChildren) stack.push(child);
    }
  }
  return result;
}

/** Whether `classFqn` in `source` declares its own direct `register()` method. */
export function classHasDirectRegisterMethod(
  source: string,
  classFqn: string,
  parse: (source: string) => { rootNode: SyntaxNode },
): boolean {
  const tree = parse(source);
  const scopedImports = scopedImportsFromTree(tree);
  const decl = findClassDeclaration(tree, classFqn, scopedImports);
  return decl !== null && directRegisterMethods(decl).length > 0;
}

/** Lexical `extends` FQN for one class in `source` (imports only; no vendor file). */
export function providerDirectBaseFqn(
  source: string,
  providerFqn: string,
  parse: (source: string) => { rootNode: SyntaxNode },
): string | null {
  const tree = parse(source);
  const scopedImports = scopedImportsFromTree(tree);
  const decl = findClassDeclaration(tree, providerFqn, scopedImports);
  return decl ? extendsBaseFqn(decl, scopedImports) : null;
}

/** Lexical `extends` target for one registered provider class (imports only; no vendor file). */
export function providerExtendsIlluminateSupportServiceProvider(
  source: string,
  providerFqn: string,
  parse: (source: string) => { rootNode: SyntaxNode },
): boolean {
  const base = providerDirectBaseFqn(source, providerFqn, parse);
  return (
    base !== null &&
    asciiLowerCase(base) === asciiLowerCase(ILLUMINATE_SUPPORT_SERVICE_PROVIDER_FQN)
  );
}

function abstractBindingKeyFromFqn(fqn: string): string {
  return asciiLowerCase(fqn);
}

function withoutCompetingAbstracts(
  bindings: LaravelStaticBinding[],
  uncertainAbstracts: Set<string> = new Set(),
): LaravelStaticBinding[] {
  const byAbstract = new Map<string, LaravelStaticBinding[]>();
  for (const binding of bindings) {
    const key = abstractBindingKeyFromFqn(binding.abstractFqn);
    const list = byAbstract.get(key) ?? [];
    list.push(binding);
    byAbstract.set(key, list);
  }
  for (const [key, list] of byAbstract) {
    if (list.length > 1) uncertainAbstracts.add(key);
  }
  return bindings.filter(
    (binding) => !uncertainAbstracts.has(abstractBindingKeyFromFqn(binding.abstractFqn)),
  );
}

export interface LaravelProviderBindingExtraction {
  readonly bindings: LaravelStaticBinding[];
  readonly uncertainAbstracts: ReadonlySet<string>;
}

export function finalizeLaravelBindingsAcrossProviders(
  extractions: ReadonlyArray<LaravelProviderBindingExtraction>,
): LaravelStaticBinding[] {
  const uncertainAbstracts = new Set<string>();
  const bindings: LaravelStaticBinding[] = [];
  for (const extraction of extractions) {
    bindings.push(...extraction.bindings);
    for (const key of extraction.uncertainAbstracts) uncertainAbstracts.add(key);
  }
  return withoutCompetingAbstracts(bindings, uncertainAbstracts);
}

function classConstantReferenceText(node: SyntaxNode): string | null {
  const [receiver, constant] = node.namedChildren.filter((child) => child.type !== 'comment');
  if (constant?.text.toLowerCase() !== 'class') return null;
  return isPhpTypeNameNode(receiver) ? receiver!.text : null;
}

function classFromCreation(node: SyntaxNode): string | null {
  if (node.type !== 'object_creation_expression') return null;
  const classNode = node.namedChildren.find((child) => isPhpTypeNameNode(child));
  return classNode?.text ?? null;
}

function resolveType(raw: string, context: PhpNameContext): string | null {
  if (raw.startsWith('\\')) {
    return normalizeSymfonyInjectionType(raw, { namespace: '', imports: [] });
  }
  return normalizeSymfonyInjectionType(raw, context);
}

function nameContextAt(node: SyntaxNode, scopedImports: ScopedPhpImports): PhpNameContext {
  return { namespace: phpNamespaceOf(node), imports: importsForNode(node, scopedImports) };
}

function classDeclarationFqn(decl: SyntaxNode, scopedImports: ScopedPhpImports): string | null {
  const nameNode = decl.childForFieldName('name');
  if (!nameNode) return null;
  return resolveType(nameNode.text, nameContextAt(decl, scopedImports));
}

const CONDITIONAL_ANCESTORS = new Set([
  'if_statement',
  'else_if_clause',
  'else_clause',
  'switch_statement',
  'case_statement',
  'default_statement',
  'match_expression',
  'match_conditional_expression',
  'match_default_expression',
  'for_statement',
  'foreach_statement',
  'while_statement',
  'do_statement',
  'try_statement',
  'catch_clause',
  'finally_clause',
  'conditional_expression',
]);

const SHORT_CIRCUIT_OPERATORS = new Set(['&&', '||', 'and', 'or', '??']);

const NESTED_SCOPE_BOUNDARIES = new Set([
  'anonymous_function',
  'anonymous_function_creation_expression',
  'arrow_function',
  'function_definition',
  'method_declaration',
  'anonymous_class',
  'class_declaration',
  'trait_declaration',
  'interface_declaration',
  'enum_declaration',
]);

function isImmediatelyInvokedClosure(node: SyntaxNode): boolean {
  if (
    node.type !== 'anonymous_function' &&
    node.type !== 'anonymous_function_creation_expression' &&
    node.type !== 'arrow_function'
  ) {
    return false;
  }
  let current: SyntaxNode | null = node.parent;
  while (current?.type === 'parenthesized_expression') {
    current = current.parent;
  }
  if (current?.type !== 'function_call_expression') return false;
  const callee = current.childForFieldName('function');
  return callee !== null && unwrapParentheses(callee).id === node.id;
}

function isInRegisterMethod(call: SyntaxNode): boolean {
  let current: SyntaxNode | null = call.parent;
  while (current !== null) {
    if (current.type === 'method_declaration') {
      return current.childForFieldName('name')?.text.toLowerCase() === 'register';
    }
    if (NESTED_SCOPE_BOUNDARIES.has(current.type) && !isImmediatelyInvokedClosure(current)) {
      return false;
    }
    current = current.parent;
  }
  return false;
}

function receiverChainHasNullsafe(receiver: SyntaxNode | null | undefined): boolean {
  let current = receiver ? unwrapParentheses(receiver) : undefined;
  while (current !== undefined) {
    if (
      current.type === 'nullsafe_member_call_expression' ||
      current.type === 'nullsafe_member_access_expression'
    ) {
      return true;
    }
    if (current.type === 'member_call_expression' || current.type === 'member_access_expression') {
      const obj = current.childForFieldName('object');
      current = obj ? unwrapParentheses(obj) : undefined;
      continue;
    }
    return false;
  }
  return false;
}

function isUnderConditional(call: SyntaxNode): boolean {
  let child: SyntaxNode = call;
  let current: SyntaxNode | null = call.parent;
  while (current !== null) {
    if (CONDITIONAL_ANCESTORS.has(current.type)) return true;
    if (
      (current.type === 'nullsafe_member_call_expression' ||
        current.type === 'member_call_expression') &&
      child.id === current.childForFieldName('arguments')?.id &&
      (current.type === 'nullsafe_member_call_expression' ||
        receiverChainHasNullsafe(current.childForFieldName('object')))
    ) {
      return true;
    }
    if (
      current.type === 'binary_expression' ||
      current.type === 'augmented_assignment_expression'
    ) {
      const op = current.childForFieldName('operator')?.text.toLowerCase();
      const right = current.childForFieldName('right');
      const shortCircuits =
        current.type === 'binary_expression'
          ? op !== undefined && SHORT_CIRCUIT_OPERATORS.has(op)
          : op === '??=';
      if (shortCircuits && right && child.id === right.id) {
        return true;
      }
    }
    if (NESTED_SCOPE_BOUNDARIES.has(current.type)) {
      return isImmediatelyInvokedClosure(current);
    }
    child = current;
    current = current.parent;
  }
  return false;
}

const EARLY_EXIT_STATEMENTS = new Set([
  'return_statement',
  'throw_statement',
  'throw_expression',
  'exit_statement',
  'goto_statement',
]);

const ABORTING_IIFE_STATEMENTS = new Set(['throw_statement', 'throw_expression', 'exit_statement']);

function containsEarlyExitInCurrentScope(node: SyntaxNode): boolean {
  const stack: Array<{ readonly node: SyntaxNode; readonly inIife: boolean }> = [
    { node, inIife: false },
  ];
  while (stack.length > 0) {
    const { node: current, inIife } = stack.pop()!;
    if (NESTED_SCOPE_BOUNDARIES.has(current.type)) {
      if (isImmediatelyInvokedClosure(current)) {
        for (const child of current.namedChildren) stack.push({ node: child, inIife: true });
      }
      continue;
    }
    if (
      inIife ? ABORTING_IIFE_STATEMENTS.has(current.type) : EARLY_EXIT_STATEMENTS.has(current.type)
    ) {
      return true;
    }
    for (const child of current.namedChildren) stack.push({ node: child, inIife });
  }
  return false;
}

function hasPrecedingEarlyExit(call: SyntaxNode): boolean {
  let child: SyntaxNode = call;
  let current: SyntaxNode | null = call.parent;
  while (current !== null) {
    if (current.type === 'compound_statement') {
      for (let prev = child.previousNamedSibling; prev; prev = prev.previousNamedSibling) {
        if (prev.type === 'comment') continue;
        if (containsEarlyExitInCurrentScope(prev)) return true;
      }
    }
    if (NESTED_SCOPE_BOUNDARIES.has(current.type)) return false;
    child = current;
    current = current.parent;
  }
  return false;
}

function isDirectRegisterStatement(call: SyntaxNode): boolean {
  return isInRegisterMethod(call) && !isUnderConditional(call) && !hasPrecedingEarlyExit(call);
}

function isThisVariable(node: SyntaxNode | null | undefined): boolean {
  return node?.type === 'variable_name' && node.text === '$this';
}

/** `$this->app` member access used as the container receiver. */
function isThisApp(node: SyntaxNode | null | undefined): boolean {
  const unwrapped = node ? unwrapParentheses(node) : undefined;
  if (unwrapped?.type !== 'member_access_expression') return false;
  const obj = unwrapped.childForFieldName('object');
  return (
    isThisVariable(obj ? unwrapParentheses(obj) : undefined) &&
    unwrapped.childForFieldName('name')?.text === 'app'
  );
}

function containerCall(
  method: string,
  receiver: SyntaxNode | null | undefined,
): LaravelContainerMethod | null {
  const normalized = asciiLowerCase(method) as LaravelContainerMethod;
  if (!CONTAINER_METHODS.has(normalized)) return null;
  if (isThisApp(receiver)) return normalized;
  return null;
}

interface ContainerCallArgs {
  readonly abstractNode: SyntaxNode | null;
  readonly concreteNode: SyntaxNode | null;
  readonly invalid: boolean;
}

function containerCallArguments(
  args: SyntaxNode | null | undefined,
  kind: LaravelContainerMethod,
): ContainerCallArgs {
  if (!args) return { abstractNode: null, concreteNode: null, invalid: false };
  const secondParamName = kind === 'instance' ? 'instance' : 'concrete';
  const seenNames = new Set<string>();
  let positionalIndex = 0;
  let seenNamed = false;
  let abstractNode: SyntaxNode | null = null;
  let concreteNode: SyntaxNode | null = null;
  let invalid = false;

  for (const child of args.namedChildren) {
    if (child.type === 'comment') continue;
    if (child.type === 'variadic_placeholder') {
      return { abstractNode: null, concreteNode: null, invalid: true };
    }
    if (child.type !== 'argument') continue;

    const nameNode = child.childForFieldName('name');
    const rawValue = child.namedChildren.find((n) => n.type !== 'comment' && n.id !== nameNode?.id);
    const value = rawValue ? unwrapParentheses(rawValue) : undefined;
    if (!value || value.type === 'variadic_unpacking') {
      invalid = true;
      continue;
    }

    if (nameNode) {
      seenNamed = true;
      const paramName = nameNode.text;
      if (seenNames.has(paramName)) {
        if (paramName === 'abstract') abstractNode = null;
        invalid = true;
        continue;
      }
      seenNames.add(paramName);
      if (paramName === 'abstract') {
        abstractNode = value;
      } else if (paramName === secondParamName) {
        concreteNode = value;
      } else if (paramName === 'shared' && kind === 'bind') {
        // `bind($abstract, $concrete = null, $shared = false)` accepts `$shared`.
      } else {
        invalid = true;
      }
    } else {
      if (seenNamed) {
        invalid = true;
        continue;
      }
      if (positionalIndex === 0) {
        abstractNode = value;
        seenNames.add('abstract');
      } else if (positionalIndex === 1) {
        concreteNode = value;
        seenNames.add(secondParamName);
      } else if (positionalIndex === 2 && kind === 'bind') {
        seenNames.add('shared');
      }
      positionalIndex++;
    }
  }

  return { abstractNode, concreteNode: invalid ? null : concreteNode, invalid };
}

function opaqueStringAbstractKey(abstractNode: SyntaxNode | null): string | null {
  if (!abstractNode) return null;
  const raw = staticPhpString(abstractNode);
  if (raw === null) return null;
  const normalized = normalizeQualifiedName(raw.replace(/^\\+/, ''));
  return normalized.length > 0 ? abstractBindingKeyFromFqn(normalized) : null;
}
function abstractFqnFromNode(
  abstractNode: SyntaxNode | null,
  context: PhpNameContext,
): string | null {
  if (!abstractNode || abstractNode.type !== 'class_constant_access_expression') return null;
  const abstractRaw = classConstantReferenceText(abstractNode);
  if (abstractRaw === null) return null;
  return resolveType(abstractRaw, context);
}

function concreteImplementationRaw(
  concreteNode: SyntaxNode,
  kind: LaravelContainerMethod,
): string | null {
  if (kind === 'instance') return classFromCreation(concreteNode);
  if (concreteNode.type === 'class_constant_access_expression') {
    return classConstantReferenceText(concreteNode);
  }
  return null;
}

function isOpaqueConcrete(concreteNode: SyntaxNode, kind: LaravelContainerMethod): boolean {
  return concreteImplementationRaw(concreteNode, kind) === null;
}

function bindingFromCall(
  call: SyntaxNode,
  context: PhpNameContext,
  filePath: string,
): LaravelStaticBinding | null {
  const nameNode = call.childForFieldName('name');
  const method = nameNode?.text;
  if (!method) return null;
  const receiver = call.childForFieldName('object');
  const kind = containerCall(method, receiver);
  if (kind === null) return null;

  const parsedArgs = containerCallArguments(call.childForFieldName('arguments'), kind);
  if (parsedArgs.invalid) return null;
  const abstractFqn = abstractFqnFromNode(parsedArgs.abstractNode, context);
  if (abstractFqn === null) return null;

  const concreteNode = parsedArgs.concreteNode;
  if (!concreteNode) return null;

  const implementationRaw = concreteImplementationRaw(concreteNode, kind);
  if (implementationRaw === null) return null;
  const implementationFqn = resolveType(implementationRaw, context);
  if (implementationFqn === null) return null;

  return { abstractFqn, implementationFqn, method: kind, filePath };
}

const UNCERTAIN_CONTAINER_METHODS = new Set(['scoped', 'scopedif', 'bindif', 'singletonif']);

function uncertainContainerCall(method: string, receiver: SyntaxNode | null | undefined): boolean {
  return UNCERTAIN_CONTAINER_METHODS.has(asciiLowerCase(method)) && isThisApp(receiver);
}

function collectRegisterBindings(
  body: SyntaxNode,
  filePath: string,
  scopedImports: ScopedPhpImports,
): LaravelProviderBindingExtraction {
  const bindings: LaravelStaticBinding[] = [];
  const uncertainAbstracts = new Set<string>();
  const stack: SyntaxNode[] = [body];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (NESTED_SCOPE_BOUNDARIES.has(node.type) && !isImmediatelyInvokedClosure(node)) continue;
    if (
      (node.type === 'member_call_expression' || node.type === 'nullsafe_member_call_expression') &&
      isInRegisterMethod(node)
    ) {
      const context = nameContextAt(node, scopedImports);
      const nameNode = node.childForFieldName('name');
      const method = nameNode?.text;
      const receiver = node.childForFieldName('object');
      const kind = method ? containerCall(method, receiver) : null;
      if (kind !== null) {
        const parsedArgs = containerCallArguments(node.childForFieldName('arguments'), kind);
        const abstractFqn = abstractFqnFromNode(parsedArgs.abstractNode, context);
        if (abstractFqn !== null) {
          const abstractKey = abstractBindingKeyFromFqn(abstractFqn);
          const concreteNode = parsedArgs.concreteNode;
          const opaque =
            node.type === 'nullsafe_member_call_expression' ||
            parsedArgs.invalid ||
            concreteNode === null ||
            isOpaqueConcrete(concreteNode, kind) ||
            isUnderConditional(node) ||
            hasPrecedingEarlyExit(node);
          const binding =
            !opaque && isDirectRegisterStatement(node)
              ? bindingFromCall(node, context, filePath)
              : null;
          if (opaque || binding === null) uncertainAbstracts.add(abstractKey);
          else bindings.push(binding);
        } else {
          const stringKey = opaqueStringAbstractKey(parsedArgs.abstractNode);
          if (stringKey !== null) uncertainAbstracts.add(stringKey);
        }
      } else if (method && uncertainContainerCall(method, receiver)) {
        const parsedArgs = containerCallArguments(node.childForFieldName('arguments'), 'singleton');
        const abstractFqn = abstractFqnFromNode(parsedArgs.abstractNode, context);
        if (abstractFqn !== null) {
          uncertainAbstracts.add(abstractBindingKeyFromFqn(abstractFqn));
        } else {
          const stringKey = opaqueStringAbstractKey(parsedArgs.abstractNode);
          if (stringKey !== null) uncertainAbstracts.add(stringKey);
        }
      }
    }
    for (const child of node.namedChildren) stack.push(child);
  }
  return {
    bindings: withoutCompetingAbstracts(bindings, uncertainAbstracts),
    uncertainAbstracts,
  };
}

function unwrapParentheses(node: SyntaxNode): SyntaxNode {
  let current = node;
  while (current.type === 'parenthesized_expression') {
    const inner = current.namedChildren.find((child) => child.type !== 'comment');
    if (!inner) break;
    current = inner;
  }
  return current;
}

function parsePhpIntegerLiteral(raw: string): number | null {
  const clean = raw.replaceAll('_', '');
  let n: number;
  if (/^0x[0-9a-f]+$/i.test(clean)) {
    n = Number.parseInt(clean.slice(2), 16);
  } else if (/^0b[01]+$/i.test(clean)) {
    n = Number.parseInt(clean.slice(2), 2);
  } else if (/^0o[0-7]+$/i.test(clean)) {
    n = Number.parseInt(clean.slice(2), 8);
  } else if (/^0[0-7]+$/.test(clean)) {
    n = Number.parseInt(clean.slice(1), 8);
  } else if (/^(?:0|[1-9]\d*)$/.test(clean)) {
    n = Number.parseInt(clean, 10);
  } else {
    return null;
  }
  return Number.isSafeInteger(n) ? n : null;
}

function phpArrayEntryKey(
  keyNode: SyntaxNode,
): { readonly key: string; readonly intValue: number | null } | null {
  const unwrapped = unwrapParentheses(keyNode);
  if (unwrapped.type === 'integer') {
    const n = parsePhpIntegerLiteral(unwrapped.text);
    if (n === null) return null;
    return { key: `i:${n}`, intValue: n };
  }
  const strKey = staticPhpString(unwrapped);
  if (strKey !== null) {
    if (/^(?:0|-?[1-9]\d*)$/.test(strKey)) {
      const n = Number(strKey);
      if (Number.isSafeInteger(n)) return { key: `i:${n}`, intValue: n };
    }
    return { key: `s:${strKey}`, intValue: null };
  }
  return null;
}

/** Extract unconditional `Foo::class` provider entries from a PHP array literal. */
export function extractClassConstantFqns(arrayNode: SyntaxNode, context: PhpNameContext): string[] {
  if (arrayNode.type !== 'array_creation_expression') return [];
  const byKey = new Map<string, string | null>();
  let nextIntKey = 0;
  let hasUnknownIntOffset = false;
  for (const elem of arrayNode.namedChildren) {
    if (elem.type !== 'array_element_initializer') continue;
    const parts = elem.namedChildren.filter((child) => child.type !== 'comment');
    if (parts.length === 0 || parts.length > 2) continue;
    if (parts.length === 1 && parts[0]!.type === 'variadic_unpacking') {
      byKey.clear();
      hasUnknownIntOffset = true;
      continue;
    }
    let key: string;
    if (parts.length === 1) {
      if (hasUnknownIntOffset) continue;
      key = `i:${nextIntKey}`;
      nextIntKey++;
    } else {
      const parsedKey = phpArrayEntryKey(parts[0]!);
      if (parsedKey === null) {
        byKey.clear();
        hasUnknownIntOffset = true;
        continue;
      }
      key = parsedKey.key;
      if (parsedKey.intValue !== null && parsedKey.intValue >= nextIntKey) {
        nextIntKey = parsedKey.intValue + 1;
      }
    }
    const rawValue = parts[parts.length - 1];
    const value = rawValue ? unwrapParentheses(rawValue) : undefined;
    let resolved: string | null = null;
    if (value?.type === 'class_constant_access_expression') {
      const raw = classConstantReferenceText(value);
      if (raw !== null) {
        resolved = resolveType(raw, {
          namespace: phpNamespaceOf(value),
          imports: context.imports,
        });
      }
    }
    byKey.set(key, resolved);
  }
  const fqns: string[] = [];
  for (const fqn of byKey.values()) {
    if (fqn !== null) fqns.push(fqn);
  }
  return fqns;
}

function arrayKeyText(keyNode: SyntaxNode): string | null {
  return staticPhpString(keyNode);
}

function topLevelReturnStatements(rootNode: SyntaxNode): SyntaxNode[] {
  const returns: SyntaxNode[] = [];
  const stack: SyntaxNode[] = [rootNode];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (NESTED_SCOPE_BOUNDARIES.has(node.type)) continue;
    if (CONDITIONAL_ANCESTORS.has(node.type)) {
      if (containsEarlyExitInCurrentScope(node)) return [];
      continue;
    }
    if (node.type === 'return_statement') {
      returns.push(node);
      continue;
    }
    const children = node.namedChildren;
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push(children[i]!);
    }
  }
  return returns;
}

function hasZeroArgs(args: SyntaxNode | null | undefined): boolean {
  if (!args) return true;
  return args.namedChildren.every((child) => child.type === 'comment');
}

function singleMergeProvidersArrayArg(args: SyntaxNode | null | undefined): SyntaxNode | null {
  if (!args) return null;
  const argNodes = args.namedChildren.filter((child) => child.type === 'argument');
  if (argNodes.length !== 1) return null;
  const arg = argNodes[0]!;
  const nameNode = arg.childForFieldName('name');
  if (nameNode && nameNode.text !== 'providers') return null;
  const rawValue = arg.namedChildren.find((n) => n.type !== 'comment' && n.id !== nameNode?.id);
  const value = rawValue ? unwrapParentheses(rawValue) : undefined;
  return value?.type === 'array_creation_expression' ? value : null;
}

function mergedProvidersArrayFromDefaultProviders(
  node: SyntaxNode,
  scopedImports: ScopedPhpImports,
): SyntaxNode | null {
  let current = unwrapParentheses(node);
  if (
    current.type === 'member_call_expression' &&
    asciiLowerCase(current.childForFieldName('name')?.text ?? '') === 'toarray' &&
    hasZeroArgs(current.childForFieldName('arguments'))
  ) {
    const obj = current.childForFieldName('object');
    if (!obj) return null;
    current = unwrapParentheses(obj);
  }
  if (
    current.type !== 'member_call_expression' ||
    asciiLowerCase(current.childForFieldName('name')?.text ?? '') !== 'merge'
  ) {
    return null;
  }
  const mergeArray = singleMergeProvidersArrayArg(current.childForFieldName('arguments'));
  if (!mergeArray) return null;
  const targetObj = current.childForFieldName('object');
  if (!targetObj) return null;
  const defaultCall = unwrapParentheses(targetObj);
  if (
    defaultCall.type !== 'scoped_call_expression' ||
    asciiLowerCase(defaultCall.childForFieldName('name')?.text ?? '') !== 'defaultproviders' ||
    !hasZeroArgs(defaultCall.childForFieldName('arguments'))
  ) {
    return null;
  }
  const scope = defaultCall.childForFieldName('scope');
  if (!isPhpTypeNameNode(scope)) return null;
  const resolved = resolveType(scope!.text, nameContextAt(scope!, scopedImports));
  if (
    resolved === null ||
    asciiLowerCase(resolved) !== asciiLowerCase(ILLUMINATE_SUPPORT_SERVICE_PROVIDER_FQN)
  ) {
    return null;
  }
  return mergeArray;
}

function providersArrayFromConfigApp(
  tree: { rootNode: SyntaxNode },
  scopedImports: ScopedPhpImports,
): SyntaxNode | null {
  const firstReturn = topLevelReturnStatements(tree.rootNode)[0];
  if (!firstReturn) return null;
  const rawValue = firstReturn.namedChildren.find((child) => child.type !== 'comment');
  const value = rawValue ? unwrapParentheses(rawValue) : undefined;
  if (value?.type !== 'array_creation_expression') return null;
  let lastProvidersValue: SyntaxNode | null = null;
  for (const elem of value.namedChildren) {
    if (elem.type !== 'array_element_initializer') continue;
    const parts = elem.namedChildren.filter((child) => child.type !== 'comment');
    if (parts.length === 1 && parts[0]!.type === 'variadic_unpacking') {
      lastProvidersValue = null;
      continue;
    }
    if (parts.length !== 2) continue;
    const keyNode = unwrapParentheses(parts[0]!);
    const keyText = arrayKeyText(keyNode);
    if (keyText === null) {
      if (keyNode.type !== 'integer') lastProvidersValue = null;
      continue;
    }
    if (keyText !== 'providers') continue;
    lastProvidersValue = unwrapParentheses(parts[1]!);
  }
  if (lastProvidersValue === null) return null;
  if (lastProvidersValue.type === 'array_creation_expression') return lastProvidersValue;
  return mergedProvidersArrayFromDefaultProviders(lastProvidersValue, scopedImports);
}

export function parseRegisteredProvidersFromTree(
  tree: { rootNode: SyntaxNode },
  filePath: string,
): string[] {
  const rel = filePath.replaceAll('\\', '/');
  const scopedImports = scopedImportsFromTree(tree);

  if (rel.endsWith('config/app.php')) {
    const providers = providersArrayFromConfigApp(tree, scopedImports);
    return providers === null
      ? []
      : extractClassConstantFqns(providers, nameContextAt(providers, scopedImports));
  }

  if (rel.endsWith('bootstrap/providers.php')) {
    const firstReturn = topLevelReturnStatements(tree.rootNode)[0];
    if (!firstReturn) return [];
    const rawValue = firstReturn.namedChildren.find((child) => child.type !== 'comment');
    const value = rawValue ? unwrapParentheses(rawValue) : undefined;
    if (value?.type === 'array_creation_expression') {
      return extractClassConstantFqns(value, nameContextAt(value, scopedImports));
    }
  }

  return [];
}

function collectProviderPropertyUncertainAbstracts(
  decl: SyntaxNode,
  scopedImports: ScopedPhpImports,
  uncertainAbstracts: Set<string>,
): void {
  const classBody = decl.childForFieldName('body');
  if (!classBody) return;
  for (const member of classBody.namedChildren) {
    if (member.type !== 'property_declaration') continue;
    for (const elem of member.namedChildren) {
      if (elem.type !== 'property_element') continue;
      const propName = elem.childForFieldName('name')?.text;
      if (propName !== '$bindings' && propName !== '$singletons') continue;
      const rawDefault = elem.childForFieldName('default_value');
      const defaultValue = rawDefault ? unwrapParentheses(rawDefault) : undefined;
      if (defaultValue?.type !== 'array_creation_expression') continue;
      for (const item of defaultValue.namedChildren) {
        if (item.type !== 'array_element_initializer') continue;
        const parts = item.namedChildren.filter((child) => child.type !== 'comment');
        if (parts.length !== 2) continue;
        const keyNode = unwrapParentheses(parts[0]!);
        const fqn = abstractFqnFromNode(keyNode, nameContextAt(keyNode, scopedImports));
        if (fqn !== null) {
          uncertainAbstracts.add(abstractBindingKeyFromFqn(fqn));
        } else {
          const stringKey = opaqueStringAbstractKey(keyNode);
          if (stringKey !== null) uncertainAbstracts.add(stringKey);
        }
      }
    }
  }
}

export function extractLaravelPropertyUncertainAbstracts(
  source: string,
  providerFqn: string,
  parse: (source: string) => { rootNode: SyntaxNode },
): ReadonlySet<string> {
  const tree = parse(source);
  const scopedImports = scopedImportsFromTree(tree);
  const decl = findClassDeclaration(tree, providerFqn, scopedImports);
  const uncertainAbstracts = new Set<string>();
  if (decl) collectProviderPropertyUncertainAbstracts(decl, scopedImports, uncertainAbstracts);
  return uncertainAbstracts;
}

function collectClassRegisterBindings(
  decl: SyntaxNode,
  filePath: string,
  scopedImports: ScopedPhpImports,
  bindings: LaravelStaticBinding[],
  uncertainAbstracts: Set<string>,
): void {
  collectProviderPropertyUncertainAbstracts(decl, scopedImports, uncertainAbstracts);
  for (const method of directRegisterMethods(decl)) {
    const body = method.childForFieldName('body');
    if (!body) continue;
    const collected = collectRegisterBindings(body, filePath, scopedImports);
    bindings.push(...collected.bindings);
    for (const key of collected.uncertainAbstracts) uncertainAbstracts.add(key);
  }
}

export function extractLaravelBindingsFromRegisteredProvider(
  source: string,
  filePath: string,
  providerFqn: string,
  parse: (source: string) => { rootNode: SyntaxNode },
  options?: { readonly verifiedServiceProvider?: boolean },
): LaravelProviderBindingExtraction {
  const empty: LaravelProviderBindingExtraction = { bindings: [], uncertainAbstracts: new Set() };
  if (
    options?.verifiedServiceProvider !== true &&
    !providerExtendsIlluminateSupportServiceProvider(source, providerFqn, parse)
  ) {
    return empty;
  }
  const tree = parse(source);
  const scopedImports = scopedImportsFromTree(tree);
  const target = asciiLowerCase(normalizeQualifiedName(providerFqn.replace(/^\\+/, '')));
  const bindings: LaravelStaticBinding[] = [];
  const uncertainAbstracts = new Set<string>();
  for (const decl of tree.rootNode.descendantsOfType(['class_declaration'])) {
    const fqn = classDeclarationFqn(decl, scopedImports);
    if (fqn === null || asciiLowerCase(fqn) !== target) continue;
    collectClassRegisterBindings(decl, filePath, scopedImports, bindings, uncertainAbstracts);
  }
  return {
    bindings: withoutCompetingAbstracts(bindings, uncertainAbstracts),
    uncertainAbstracts,
  };
}

export function extractLaravelBindingsFromSource(
  source: string,
  filePath: string,
  parse: (source: string) => { rootNode: SyntaxNode },
  providerFqn?: string,
): LaravelProviderBindingExtraction {
  if (providerFqn !== undefined) {
    return extractLaravelBindingsFromRegisteredProvider(source, filePath, providerFqn, parse);
  }
  const tree = parse(source);
  const scopedImports = scopedImportsFromTree(tree);
  const bindings: LaravelStaticBinding[] = [];
  const uncertainAbstracts = new Set<string>();
  for (const decl of tree.rootNode.descendantsOfType(['class_declaration'])) {
    collectClassRegisterBindings(decl, filePath, scopedImports, bindings, uncertainAbstracts);
  }
  return {
    bindings: withoutCompetingAbstracts(bindings, uncertainAbstracts),
    uncertainAbstracts,
  };
}
