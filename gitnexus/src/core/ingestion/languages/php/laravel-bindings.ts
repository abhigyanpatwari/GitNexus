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

function importsFromTree(tree: { rootNode: SyntaxNode }): ParsedImport[] {
  const imports: ParsedImport[] = [];
  for (const decl of tree.rootNode.descendantsOfType(['namespace_use_declaration'])) {
    for (const match of splitNamespaceUseDeclaration(decl)) {
      const parsed = interpretPhpImport(match);
      if (parsed) imports.push(parsed);
    }
  }
  return imports;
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

function extendsBaseFqn(decl: SyntaxNode, imports: readonly ParsedImport[]): string | null {
  const baseClause = decl.namedChildren.find((child) => child.type === 'base_clause');
  if (!baseClause) return null;
  const nameNode = baseClause.firstNamedChild;
  if (nameNode?.type !== 'name' && nameNode?.type !== 'qualified_name') return null;
  return resolveType(nameNode.text, nameContextAt(decl, imports));
}

/** Lexical `extends` target for one registered provider class (imports only; no vendor file). */
export function providerExtendsIlluminateSupportServiceProvider(
  source: string,
  providerFqn: string,
  parse: (source: string) => { rootNode: SyntaxNode },
): boolean {
  const tree = parse(source);
  const imports = importsFromTree(tree);
  const target = asciiLowerCase(normalizeQualifiedName(providerFqn.replace(/^\\+/, '')));
  const want = asciiLowerCase(ILLUMINATE_SUPPORT_SERVICE_PROVIDER_FQN);
  for (const decl of tree.rootNode.descendantsOfType(['class_declaration'])) {
    const fqn = classDeclarationFqn(decl, imports);
    if (fqn === null || asciiLowerCase(fqn) !== target) continue;
    const base = extendsBaseFqn(decl, imports);
    return base !== null && asciiLowerCase(base) === want;
  }
  return false;
}

function abstractBindingKeyFromFqn(fqn: string): string {
  return asciiLowerCase(fqn);
}

function withoutCompetingAbstracts(
  bindings: LaravelStaticBinding[],
  uncertainAbstracts: ReadonlySet<string> = new Set(),
): LaravelStaticBinding[] {
  const byAbstract = new Map<string, LaravelStaticBinding[]>();
  for (const binding of bindings) {
    const key = abstractBindingKeyFromFqn(binding.abstractFqn);
    const list = byAbstract.get(key) ?? [];
    list.push(binding);
    byAbstract.set(key, list);
  }
  return bindings.filter((binding) => {
    const key = abstractBindingKeyFromFqn(binding.abstractFqn);
    if (uncertainAbstracts.has(key)) return false;
    return byAbstract.get(key)!.length === 1;
  });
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
  return receiver?.type === 'name' || receiver?.type === 'qualified_name' ? receiver.text : null;
}

function classFromCreation(node: SyntaxNode): string | null {
  if (node.type !== 'object_creation_expression') return null;
  const classNode = node.namedChildren.find(
    (child) => child.type === 'name' || child.type === 'qualified_name',
  );
  return classNode?.text ?? null;
}

function resolveType(raw: string, context: PhpNameContext): string | null {
  if (raw.startsWith('\\')) {
    return normalizeSymfonyInjectionType(raw, { namespace: '', imports: [] });
  }
  return normalizeSymfonyInjectionType(raw, context);
}

function nameContextAt(node: SyntaxNode, imports: readonly ParsedImport[]): PhpNameContext {
  return { namespace: phpNamespaceOf(node), imports };
}

function classDeclarationFqn(decl: SyntaxNode, imports: readonly ParsedImport[]): string | null {
  const nameNode = decl.childForFieldName('name');
  if (!nameNode) return null;
  return resolveType(nameNode.text, nameContextAt(decl, imports));
}

const CONDITIONAL_ANCESTORS = new Set([
  'if_statement',
  'elseif_clause',
  'else_clause',
  'switch_statement',
  'case_statement',
  'match_expression',
  'match_conditional_expression',
]);

function isInRegisterMethod(call: SyntaxNode): boolean {
  let current: SyntaxNode | null = call.parent;
  while (current !== null) {
    if (current.type === 'method_declaration') {
      return current.childForFieldName('name')?.text.toLowerCase() === 'register';
    }
    current = current.parent;
  }
  return false;
}

function isUnderConditional(call: SyntaxNode): boolean {
  let current: SyntaxNode | null = call.parent;
  while (current !== null) {
    if (CONDITIONAL_ANCESTORS.has(current.type)) return true;
    if (current.type === 'method_declaration') return false;
    current = current.parent;
  }
  return false;
}

function isDirectRegisterStatement(call: SyntaxNode): boolean {
  return isInRegisterMethod(call) && !isUnderConditional(call);
}

function isThisVariable(node: SyntaxNode | null | undefined): boolean {
  return node?.type === 'variable_name' && node.text === '$this';
}

/** `$this->app` member access used as the container receiver. */
function isThisApp(node: SyntaxNode | null | undefined): boolean {
  if (node?.type !== 'member_access_expression') return false;
  return (
    isThisVariable(node.childForFieldName('object')) &&
    node.childForFieldName('name')?.text === 'app'
  );
}

function containerCall(
  method: string,
  receiver: SyntaxNode | null | undefined,
): LaravelContainerMethod | null {
  if (!CONTAINER_METHODS.has(method as LaravelContainerMethod)) return null;
  if (isThisVariable(receiver) || isThisApp(receiver)) return method as LaravelContainerMethod;
  return null;
}

function firstArgExpression(args: SyntaxNode | null | undefined): SyntaxNode | null {
  if (!args) return null;
  for (const child of args.namedChildren) {
    if (child.type !== 'argument') continue;
    const value = child.namedChildren.find((n) => n.type !== 'comment');
    if (value) return value;
  }
  return null;
}

function secondArgExpression(args: SyntaxNode | null | undefined): SyntaxNode | null {
  if (!args) return null;
  let seen = 0;
  for (const child of args.namedChildren) {
    if (child.type !== 'argument') continue;
    const value = child.namedChildren.find((n) => n.type !== 'comment');
    if (!value) continue;
    if (seen === 1) return value;
    seen++;
  }
  return null;
}

function abstractFqnFromContainerCall(call: SyntaxNode, context: PhpNameContext): string | null {
  const nameNode = call.childForFieldName('name');
  const method = nameNode?.text;
  if (!method) return null;
  const receiver = call.childForFieldName('object');
  if (containerCall(method, receiver) === null) return null;
  const args = call.childForFieldName('arguments');
  const abstractNode = firstArgExpression(args);
  if (!abstractNode || abstractNode.type !== 'class_constant_access_expression') return null;
  const abstractRaw = classConstantReferenceText(abstractNode);
  if (abstractRaw === null) return null;
  return resolveType(abstractRaw, context);
}

function isOpaqueConcrete(concreteNode: SyntaxNode, kind: LaravelContainerMethod): boolean {
  if (kind === 'instance') return classFromCreation(concreteNode) === null;
  if (concreteNode.type === 'class_constant_access_expression') return false;
  return true;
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

  const args = call.childForFieldName('arguments');
  const abstractFqn = abstractFqnFromContainerCall(call, context);
  if (abstractFqn === null) return null;

  const concreteNode = secondArgExpression(args);
  if (!concreteNode || isOpaqueConcrete(concreteNode, kind)) return null;

  let implementationRaw: string | null = null;
  if (kind === 'instance') {
    implementationRaw = classFromCreation(concreteNode);
  } else {
    implementationRaw = classConstantReferenceText(concreteNode);
  }
  if (implementationRaw === null) return null;
  const implementationFqn = resolveType(implementationRaw, context);
  if (implementationFqn === null) return null;

  return { abstractFqn, implementationFqn, method: kind, filePath };
}

function collectRegisterBindings(
  root: SyntaxNode,
  filePath: string,
  imports: readonly ParsedImport[],
): LaravelProviderBindingExtraction {
  const bindings: LaravelStaticBinding[] = [];
  const uncertainAbstracts = new Set<string>();
  const stack: SyntaxNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === 'member_call_expression' && isInRegisterMethod(node)) {
      const context = nameContextAt(node, imports);
      const nameNode = node.childForFieldName('name');
      const method = nameNode?.text;
      const receiver = node.childForFieldName('object');
      const kind = method ? containerCall(method, receiver) : null;
      const abstractFqn = kind !== null ? abstractFqnFromContainerCall(node, context) : null;
      if (abstractFqn !== null) {
        const abstractKey = abstractBindingKeyFromFqn(abstractFqn);
        const args = node.childForFieldName('arguments');
        const concreteNode = secondArgExpression(args);
        const opaque =
          kind !== null &&
          (concreteNode === null ||
            isOpaqueConcrete(concreteNode, kind) ||
            isUnderConditional(node));
        if (opaque) uncertainAbstracts.add(abstractKey);
        else if (isDirectRegisterStatement(node)) {
          const binding = bindingFromCall(node, context, filePath);
          if (binding) bindings.push(binding);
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

/** Extract `Foo::class` provider entries from a PHP array literal. */
export function extractClassConstantFqns(arrayNode: SyntaxNode, context: PhpNameContext): string[] {
  const fqns: string[] = [];
  const stack: SyntaxNode[] = [arrayNode];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === 'class_constant_access_expression') {
      const raw = classConstantReferenceText(node);
      if (raw !== null) {
        const resolved = resolveType(raw, nameContextAt(node, context.imports));
        if (resolved !== null) fqns.push(resolved);
      }
      continue;
    }
    for (const child of node.namedChildren) stack.push(child);
  }
  return fqns;
}

function arrayKeyText(keyNode: SyntaxNode): string | null {
  if (keyNode.type !== 'string' && keyNode.type !== 'encapsed_string') return null;
  return keyNode.text.replace(/['"]/g, '');
}

function providersArrayFromConfigApp(tree: { rootNode: SyntaxNode }): SyntaxNode | null {
  for (const ret of tree.rootNode.descendantsOfType(['return_statement'])) {
    const value = ret.namedChildren.find((child) => child.type !== 'comment');
    if (value?.type !== 'array_creation_expression') continue;
    for (const elem of value.namedChildren) {
      if (elem.type !== 'array_element_initializer') continue;
      const parts = elem.namedChildren.filter((child) => child.type !== 'comment');
      if (parts.length !== 2) continue;
      const keyText = arrayKeyText(parts[0]!);
      if (keyText !== 'providers') continue;
      if (parts[1]!.type === 'array_creation_expression') return parts[1]!;
    }
    break;
  }
  return null;
}

export function parseRegisteredProvidersFromTree(
  tree: { rootNode: SyntaxNode },
  filePath: string,
): string[] {
  const rel = filePath.replaceAll('\\', '/');
  const context: PhpNameContext = {
    namespace: phpNamespaceOf(tree.rootNode),
    imports: importsFromTree(tree),
  };

  if (rel.endsWith('config/app.php')) {
    const providers = providersArrayFromConfigApp(tree);
    return providers === null ? [] : extractClassConstantFqns(providers, context);
  }

  if (rel.endsWith('bootstrap/providers.php')) {
    for (const node of tree.rootNode.descendantsOfType(['return_statement'])) {
      const value = node.namedChildren.find((child) => child.type !== 'comment');
      if (value?.type === 'array_creation_expression') {
        return extractClassConstantFqns(value, context);
      }
    }
  }

  return [];
}

export function extractLaravelBindingsFromRegisteredProvider(
  source: string,
  filePath: string,
  providerFqn: string,
  parse: (source: string) => { rootNode: SyntaxNode },
): LaravelProviderBindingExtraction {
  const empty: LaravelProviderBindingExtraction = { bindings: [], uncertainAbstracts: new Set() };
  if (!providerExtendsIlluminateSupportServiceProvider(source, providerFqn, parse)) return empty;
  const tree = parse(source);
  const imports = importsFromTree(tree);
  const target = asciiLowerCase(normalizeQualifiedName(providerFqn.replace(/^\\+/, '')));
  const bindings: LaravelStaticBinding[] = [];
  const uncertainAbstracts = new Set<string>();
  for (const decl of tree.rootNode.descendantsOfType(['class_declaration'])) {
    const fqn = classDeclarationFqn(decl, imports);
    if (fqn === null || asciiLowerCase(fqn) !== target) continue;
    for (const method of decl.descendantsOfType(['method_declaration'])) {
      const name = method.childForFieldName('name')?.text.toLowerCase();
      if (name !== 'register') continue;
      const body = method.childForFieldName('body');
      if (!body) continue;
      const collected = collectRegisterBindings(body, filePath, imports);
      bindings.push(...collected.bindings);
      for (const key of collected.uncertainAbstracts) uncertainAbstracts.add(key);
    }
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
  const imports = importsFromTree(tree);
  const bindings: LaravelStaticBinding[] = [];
  const uncertainAbstracts = new Set<string>();
  for (const method of tree.rootNode.descendantsOfType(['method_declaration'])) {
    const name = method.childForFieldName('name')?.text.toLowerCase();
    if (name !== 'register') continue;
    const body = method.childForFieldName('body');
    if (!body) continue;
    const collected = collectRegisterBindings(body, filePath, imports);
    bindings.push(...collected.bindings);
    for (const key of collected.uncertainAbstracts) uncertainAbstracts.add(key);
  }
  return {
    bindings: withoutCompetingAbstracts(bindings, uncertainAbstracts),
    uncertainAbstracts,
  };
}
