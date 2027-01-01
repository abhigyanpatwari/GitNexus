import { declarationParameterTypes } from '../../method-extractors/declaration-facts.js';
import { cppMethodConfig } from '../../method-extractors/configs/c-cpp.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { parameterShapeIdTag } from '../../utils/method-props.js';
import { normalizeCppTemplateArgType } from './arity-metadata.js';
import { CPP_NAMESPACE_SCOPE_WRAPPERS, extractCppDeclarationReturnType } from './captures.js';
import { extractCppTemplateConstraints } from './constraint-extractor.js';
import { cppDeclarationOf, findCppFunctionDeclarator } from './detached-member-owner.js';
import { CPP_FUNDAMENTAL_POINTEE, normalizeCppTypeName } from './interpret.js';
import { cppDependentReturnType, cppTemplateParameterName } from './template-parameters.js';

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

function indexNamespaceFunctions(node: SyntaxNode, functions: Map<string, SyntaxNode[]>) {
  for (const entry of namespaceDeclarators(node)) {
    const name = findCppFunctionDeclarator(entry)?.childForFieldName('declarator');
    if (name?.type !== 'identifier' && name?.type !== 'operator_name') continue;
    const spelling = name.text;
    const bucket = functions.get(spelling) ?? [];
    bucket.push(entry);
    functions.set(spelling, bucket);
  }
}

// Only visit namespace declarations. A class, function or lambda body
// cannot contribute a competing namespace-scope function. Prototypes
// can be the only declaration a caller sees in a header.
function namespaceFunctions(root: SyntaxNode) {
  const pending = [root];
  const functions = new Map<string, SyntaxNode[]>();
  const tags = new Set<string>();
  for (const container of pending) {
    for (const node of container.namedChildren) {
      if (/^(?:class|struct|union|enum)_specifier$/.test(node.type)) {
        const name = node.childForFieldName('name');
        if (name) tags.add(name.text);
      }
      indexNamespaceFunctions(node, functions);
      if (
        node.type === 'namespace_definition' ||
        node.type === 'declaration_list' ||
        CPP_NAMESPACE_SCOPE_WRAPPERS.has(node.type)
      )
        pending.push(node);
    }
  }
  return { functions, tags };
}

function signature(node: SyntaxNode) {
  const parameters = cppMethodConfig.extractParameters(node);
  const types = declarationParameterTypes(parameters);
  const arity = parameters.some((p) => p.isVariadic) ? '' : '#' + parameters.length;
  const suffix = types.length ? arity + '~' + types.join(',') : arity;
  // The worker appends the shape after any namespace suffix. Compare
  // the complete ordinary ID here without emitting that tag twice.
  const shapes = parameters.map((p) => p.typeClass).filter((shape) => shape !== undefined);
  const tag = shapes.length === parameters.length ? parameterShapeIdTag(types, shapes, true) : '';
  return { suffix, key: suffix + tag };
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

// A return-only overload can be viable through its own template defaults.
// Preserve different concrete types as well as dependent expressions.
function templateOverloadSignature(
  node: SyntaxNode,
  ns: string,
  key: string,
  tags: ReadonlySet<string>,
) {
  const declaration = cppDeclarationOf(node);
  const template = declaration.parent;
  if (template?.type !== 'template_declaration') return;
  const declarator = findCppFunctionDeclarator(node);
  const parameters = template.childForFieldName('parameters')?.namedChildren ?? [];
  const result = extractCppDeclarationReturnType(declaration, declarator);
  if (!result) return;
  const dependent = cppDependentReturnType(result, parameters.map(cppTemplateParameterName));
  const value = normalizeCppTemplateArgType(result);
  const base = normalizeCppTypeName(value);
  const constraints = extractCppTemplateConstraints(template, declarator);
  return {
    key: JSON.stringify([ns, key, constraints]),
    value,
    dependent,
    // An unindexed name can be a typedef from a header. Only lookup after
    // linking the include graph can establish that alias's concrete type.
    concrete: CPP_FUNDAMENTAL_POINTEE.test(base) || tags.has(base.split('::').at(-1) ?? base),
    defaulted: parameters.some((p) => p.type.startsWith('optional_')),
  };
}

function graphOverloads(
  group: readonly SyntaxNode[],
  qualify: Qualifier,
  suffixes: Map<number, string>,
  tags: ReadonlySet<string>,
) {
  const entries = group.map((node) => {
    // The class extractor numbers anonymous blocks separately. For free
    // functions, each reopening in this file names the same namespace.
    const ns = qualify(node, '').replace(/@anon\d+/g, '@anon1');
    const { suffix, key } = signature(node);
    const template = templateOverloadSignature(node, ns, key, tags);
    return { id: node.id, ns, suffix, key, template };
  });
  const shared = sharedSignatures(entries, ({ key, ns }) => ({ key, value: ns }));
  const returns = sharedSignatures(entries, ({ template }) => template);
  const concrete = sharedSignatures(entries, ({ template }) =>
    template?.concrete ? template : undefined,
  );
  for (const { template } of entries) {
    if (template?.defaulted) concrete.add(template.key);
  }
  for (const { ns, key, suffix, id, template } of entries) {
    const owner = ns && shared.has(key) ? '~namespace:' + ns : '';
    const result =
      template && returns.has(template.key) && (template.dependent || concrete.has(template.key))
        ? '~return:' + encodeURIComponent(template.value)
        : '';
    if (owner || result) suffixes.set(id, suffix + owner + result);
  }
}

function namespaceSuffixes(root: SyntaxNode, qualify: Qualifier) {
  const suffixes = new Map<number, string>();
  const { functions, tags } = namespaceFunctions(root);
  for (const group of functions.values()) {
    if (group.length < 2) continue;
    // Ordinary overloads in one scope already have distinct signature IDs.
    const parent = group[0].parent?.id;
    if (group.every((node) => node.parent?.id === parent)) continue;
    graphOverloads(group, qualify, suffixes, tags);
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
