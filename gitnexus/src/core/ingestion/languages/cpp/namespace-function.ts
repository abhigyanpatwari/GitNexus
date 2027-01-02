import { declarationParameterTypes } from '../../method-extractors/declaration-facts.js';
import { cppMethodConfig } from '../../method-extractors/configs/c-cpp.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { parameterShapeIdTag } from '../../utils/method-props.js';
import { normalizeCppTemplateArgType } from './arity-metadata.js';
import {
  CPP_NAMESPACE_SCOPE_WRAPPERS,
  extractCppDeclarationReturnType,
  isInlineNamespace,
} from './captures.js';
import { extractCppTemplateConstraints } from './constraint-extractor.js';
import { cppDeclarationOf, findCppFunctionDeclarator } from './detached-member-owner.js';
import { cppNodePosition } from './member-lookup.js';
import {
  CppNamespaceTypes,
  cppFileReturnIdentity,
  cppTemplateParameters,
  cppTypeParameters,
  type CppTemplateReturn,
} from './return-type-identity.js';
import { comparableReturnTypes } from './return-type-terms.js';
import {
  cppDependentReturnType,
  cppPathWithoutArguments,
  cppTemplateParameterName,
} from './template-parameters.js';
import { cppTemplateSignature } from './template-signature.js';

type Qualifier = (node: SyntaxNode, name: string) => string;
const byTree = new WeakMap<object, ReadonlyMap<number, string>>();

// The query captures multi-pointer prototypes and every later declarator by
// their own node. Keep that node as the signature and cache key.
function* namespaceDeclarators(node: SyntaxNode) {
  if (node.type === 'function_definition') yield node;
  if (node.type !== 'declaration') return;
  for (const [i, decl] of node.childrenForFieldName('declarator').entries()) {
    const layered =
      decl.type === 'pointer_declarator' &&
      decl.childForFieldName('declarator')?.type === 'pointer_declarator';
    yield i > 0 || layered ? decl : node;
  }
}

interface NamespaceFunction {
  readonly node: SyntaxNode;
  /** Path of the namespace. An @ marks an unnamed or inline one. */
  readonly scope: string;
}

function indexNamespaceFunctions(
  node: SyntaxNode,
  scope: string,
  functions: Map<string, NamespaceFunction[]>,
) {
  for (const entry of namespaceDeclarators(node)) {
    const name = findCppFunctionDeclarator(entry)?.childForFieldName('declarator');
    if (name?.type !== 'identifier' && name?.type !== 'operator_name') continue;
    const spelling = name.text;
    const bucket = functions.get(spelling) ?? [];
    bucket.push({ node: entry, scope });
    functions.set(spelling, bucket);
  }
}

// Only visit namespace declarations. A class, function or lambda body
// cannot contribute a competing namespace-scope function. Prototypes
// can be the only declaration a caller sees in a header.
function namespaceFunctions(root: SyntaxNode) {
  const pending = [{ container: root, scope: '' }];
  const functions = new Map<string, NamespaceFunction[]>();
  const types = new CppNamespaceTypes();
  for (const { container, scope } of pending) {
    for (const node of container.namedChildren) {
      types.add(node, scope);
      indexNamespaceFunctions(node, scope, functions);
      if (node.type === 'namespace_definition')
        pending.push({ container: node, scope: namespaceScope(node, scope) });
      else if (node.type === 'declaration_list' || CPP_NAMESPACE_SCOPE_WRAPPERS.has(node.type))
        pending.push({ container: node, scope });
    }
  }
  return { functions, types };
}

// Lookup from an enclosing namespace also finds the members of a marked one.
// Every unnamed block in a scope reopens the same namespace.
function namespaceScope(node: SyntaxNode, scope: string) {
  const name = node.childForFieldName('name')?.text.replaceAll(/\s/g, '') ?? '';
  const segment = !name || isInlineNamespace(node) ? '@' + name : name;
  return scope ? scope + '::' + segment : segment;
}

function signature(node: SyntaxNode) {
  const parameters = cppMethodConfig.extractParameters(node);
  const types = declarationParameterTypes(parameters);
  const arity = parameters.some((p) => p.isVariadic) ? '' : '#' + parameters.length;
  const suffix = types.length ? arity + '~' + types.join(',') : arity;
  // The worker appends the shape after any namespace suffix. Compare
  // the complete ordinary ID here without emitting that tag twice.
  const shapes = parameters.map((p) => p.typeClass).filter((shape) => shape !== undefined);
  const complete = shapes.length === parameters.length;
  const tag = complete ? parameterShapeIdTag(types, shapes, true) : '';
  return { suffix, key: suffix + tag, arity, types, shapes: complete ? shapes : undefined };
}

function sharedSignatures<T>(
  entries: readonly T[],
  select: (entry: T) => { key: string; value: string } | undefined,
) {
  const first = new Map<string, string>();
  const shared = new Set<string>();
  for (const entry of entries) {
    const selected = select(entry);
    if (!selected) continue;
    const { key, value } = selected;
    const previous = first.get(key);
    if (previous === undefined) first.set(key, value);
    else if (previous !== value) shared.add(key);
  }
  return shared;
}

interface TemplateOverload extends CppTemplateReturn {
  readonly id: number;
  readonly key: string;
}

function templateOverloadSignature(
  { node, scope }: NamespaceFunction,
  ns: string,
  { arity, types, shapes }: ReturnType<typeof signature>,
): TemplateOverload | undefined {
  const declaration = cppDeclarationOf(node);
  const template = declaration.parent;
  if (template?.type !== 'template_declaration') return;
  const declarator = findCppFunctionDeclarator(node);
  const params = cppTemplateParameters(template);
  const result = extractCppDeclarationReturnType(declaration, declarator);
  if (!result) return;
  // A prototype and its body can name their template parameters differently.
  const parameters = {
    parameterTypeClasses: shapes,
    templateConstraints: extractCppTemplateConstraints(template, declarator),
    typeParameters: cppTypeParameters(params),
  };
  return {
    id: node.id,
    key: JSON.stringify([ns, arity, cppTemplateSignature(parameters, types)]),
    value: normalizeCppTemplateArgType(result),
    dependent: !!cppDependentReturnType(result, params.map(cppTemplateParameterName)),
    params,
    scope,
    at: cppNodePosition(declaration),
  };
}

// A return-only overload can be viable through its own template defaults.
// Separate the templates whose return types certainly differ. Declarations
// of one function can still spell its type differently (using R = S).
function returnSuffixes(templates: readonly TemplateOverload[], types: CppNamespaceTypes) {
  const suffixes = new Map<number, string>();
  const spelled = sharedSignatures(templates, (template) => template);
  const groups = new Map<string, TemplateOverload[]>();
  for (const template of templates) {
    if (!spelled.has(template.key)) continue;
    const group = groups.get(template.key);
    if (group) group.push(template);
    else groups.set(template.key, [template]);
  }
  const results = [...groups.values()].flatMap((group) =>
    comparableReturnTypes(group.map((template) => cppFileReturnIdentity(template, types))).map(
      ({ type, open }, i) => ({ ...group[i], key: JSON.stringify([group[i].key, open]), type }),
    ),
  );
  const returns = sharedSignatures(results, ({ key, type }) => ({ key, value: type }));
  const concrete = sharedSignatures(results, ({ dependent, key, type }) =>
    dependent ? undefined : { key, value: type },
  );
  const first = new Map<string, string>();
  for (const { id, key, type, value, dependent } of results) {
    if (!returns.has(key) || !(dependent || concrete.has(key))) continue;
    const identity = JSON.stringify([key, type]);
    const spelling = first.get(identity) ?? value;
    first.set(identity, spelling);
    suffixes.set(id, returnSuffix('', spelling));
  }
  return suffixes;
}

function graphOverloads(
  group: readonly NamespaceFunction[],
  qualify: Qualifier,
  suffixes: Map<number, string>,
  types: CppNamespaceTypes,
) {
  const entries = group.map((entry) => {
    const { node } = entry;
    // The class extractor numbers anonymous blocks separately. For free
    // functions, each reopening in this file names the same namespace.
    const ns = qualify(node, '').replace(/@anon\d+/g, '@anon1');
    const written = signature(node);
    const template = templateOverloadSignature(entry, ns, written);
    return { id: node.id, ns, suffix: written.suffix, key: written.key, template };
  });
  const shared = sharedSignatures(entries, ({ key, ns }) => ({ key, value: ns }));
  const returns = returnSuffixes(
    entries.flatMap(({ template }) => template ?? []),
    types,
  );
  for (const { ns, key, suffix, id } of entries) {
    const owner = ns && shared.has(key) ? '~namespace:' + ns : '';
    const result = returns.get(id) ?? '';
    if (owner || result) suffixes.set(id, suffix + owner + result);
  }
}

/** Two member templates can differ only in the guard of their return type, such as
 * enable_if_t<P> f(T) and enable_if_t<!P> f(T). A body outside of the class has the
 * same owner and the same suffix. */
function guardedMemberSuffixes(root: SyntaxNode, qualify: Qualifier) {
  const members = root.descendantsOfType('template_declaration').flatMap((template) => {
    const node = template.lastNamedChild;
    const declarator = node && findCppFunctionDeclarator(node);
    const name = declarator?.childForFieldName('declarator');
    const isBody = name?.type === 'qualified_identifier';
    if (!isBody && template.parent?.type !== 'field_declaration_list') return [];
    const result = extractCppDeclarationReturnType(node, declarator);
    if (!result?.includes('enable_if')) return [];
    const scope = isBody ? cppPathWithoutArguments(name.text) : name?.text;
    const path = qualify(node, scope ?? '').replaceAll('::', '.');
    const { key, suffix } = signature(node);
    const value = normalizeCppTemplateArgType(result);
    return { id: node.id, key: JSON.stringify([path, key]), suffix, value };
  });
  const shared = sharedSignatures(members, (member) => member);
  return members
    .filter(({ key }) => shared.has(key))
    .map(({ id, suffix, value }) => [id, returnSuffix(suffix, value)] as const);
}

const returnSuffix = (suffix: string, type: string) =>
  `${suffix}~return:${encodeURIComponent(type)}`;

function namespaceSuffixes(root: SyntaxNode, qualify: Qualifier) {
  const suffixes = new Map(guardedMemberSuffixes(root, qualify));
  const { functions, types } = namespaceFunctions(root);
  for (const group of functions.values()) {
    if (group.length < 2) continue;
    // Ordinary overloads in one scope already have distinct signature IDs.
    const parent = group[0].node.parent?.id;
    if (group.every(({ node }) => node.parent?.id === parent)) continue;
    graphOverloads(group, qualify, suffixes, types);
  }
  return suffixes;
}

/** Keep the ordinary overload ID unless it would merge two different
 * namespaces or template returns. The cached result contains no AST nodes. */
export function cppNamespaceFunctionSuffix(node: SyntaxNode, qualify?: Qualifier) {
  const declaration = cppDeclarationOf(node);
  if (
    !qualify ||
    (declaration.type !== 'function_definition' && declaration.type !== 'declaration')
  )
    return;
  const cached = byTree.get(node.tree);
  if (cached) return cached.get(node.id);
  let parent = declaration.parent;
  while (parent && CPP_NAMESPACE_SCOPE_WRAPPERS.has(parent.type)) parent = parent.parent;
  if (parent?.type !== 'declaration_list' && declaration.parent?.type !== 'template_declaration')
    return;
  const suffixes = namespaceSuffixes(node.tree.rootNode, qualify);
  byTree.set(node.tree, suffixes);
  return suffixes.get(node.id);
}
