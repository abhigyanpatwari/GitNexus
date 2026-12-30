import { declarationParameterTypes } from '../../method-extractors/declaration-facts.js';
import { cppMethodConfig } from '../../method-extractors/configs/c-cpp.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { parameterShapeIdTag } from '../../utils/method-props.js';
import { CPP_NAMESPACE_SCOPE_WRAPPERS, extractCppDeclarationReturnType } from './captures.js';
import { extractCppTemplateConstraints } from './constraint-extractor.js';
import { findCppFunctionDeclarator } from './detached-member-owner.js';

type Qualifier = (node: SyntaxNode, name: string) => string;
const byTree = new WeakMap<object, ReadonlyMap<number, string>>();

// Only visit namespace declarations. A class, function or lambda body
// cannot contribute a competing namespace-scope function. Prototypes
// can be the only declaration a caller sees in a header.
function namespaceFunctions(root: SyntaxNode) {
  const pending = [root];
  const functions = new Map<string, SyntaxNode[]>();
  for (const container of pending) {
    for (const node of container.namedChildren) {
      if (node.type === 'function_definition' || node.type === 'declaration') {
        const name = findCppFunctionDeclarator(node)?.childForFieldName('declarator');
        if (name?.type !== 'identifier' && name?.type !== 'operator_name') continue;
        const spelling = name.text;
        const bucket = functions.get(spelling) ?? [];
        bucket.push(node);
        functions.set(spelling, bucket);
      } else if (
        node.type === 'namespace_definition' ||
        node.type === 'declaration_list' ||
        CPP_NAMESPACE_SCOPE_WRAPPERS.has(node.type)
      )
        pending.push(node);
    }
  }
  return functions;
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

// Two function templates can differ solely in their return types. Only
// disambiguate templates whose namespace, parameters and constraint
// payload would otherwise produce a single graph node.
function templateOverloadSignature(node: SyntaxNode, ns: string, key: string) {
  if (node.parent?.type !== 'template_declaration') return;
  const declarator = findCppFunctionDeclarator(node);
  const result = extractCppDeclarationReturnType(node, declarator);
  if (!result) return;
  const constraints = extractCppTemplateConstraints(node.parent, declarator);
  return { key: JSON.stringify([ns, key, constraints]), value: result };
}

function graphOverloads(
  group: readonly SyntaxNode[],
  qualify: Qualifier,
  suffixes: Map<number, string>,
) {
  const entries = group.map((node) => {
    // The class extractor numbers anonymous blocks separately. For free
    // functions, each reopening in this file names the same namespace.
    const ns = qualify(node, '').replace(/@anon\d+/g, '@anon1');
    const { suffix, key } = signature(node);
    return { id: node.id, ns, suffix, key, template: templateOverloadSignature(node, ns, key) };
  });
  const shared = sharedSignatures(entries, ({ key, ns }) => ({ key, value: ns }));
  const returns = sharedSignatures(entries, ({ template }) => template);
  for (const { ns, key, suffix, id, template } of entries) {
    const owner = ns && shared.has(key) ? '~namespace:' + ns : '';
    const result =
      template && returns.has(template.key) ? '~return:' + encodeURIComponent(template.value) : '';
    if (owner || result) suffixes.set(id, suffix + owner + result);
  }
}

function namespaceSuffixes(root: SyntaxNode, qualify: Qualifier) {
  const suffixes = new Map<number, string>();
  for (const group of namespaceFunctions(root).values()) {
    if (group.length < 2) continue;
    // Ordinary overloads in one scope already have distinct signature IDs.
    const parent = group[0].parent?.id;
    if (group.every((node) => node.parent?.id === parent)) continue;
    graphOverloads(group, qualify, suffixes);
  }
  return suffixes;
}

/** Keep the ordinary overload ID unless it would merge two different
 * namespaces or template returns. The cached result contains no AST nodes. */
export function cppNamespaceFunctionSuffix(node: SyntaxNode, qualify?: Qualifier) {
  if (!qualify || (node.type !== 'function_definition' && node.type !== 'declaration')) return;
  const cached = byTree.get(node.tree);
  if (cached) return cached.get(node.id);
  let parent = node.parent;
  while (parent && CPP_NAMESPACE_SCOPE_WRAPPERS.has(parent.type)) parent = parent.parent;
  if (parent?.type !== 'declaration_list' && node.parent?.type !== 'template_declaration') return;
  const suffixes = namespaceSuffixes(node.tree.rootNode, qualify);
  byTree.set(node.tree, suffixes);
  return suffixes.get(node.id);
}
