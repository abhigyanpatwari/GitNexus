import { declarationParameterTypes } from '../../method-extractors/declaration-facts.js';
import { cppMethodConfig } from '../../method-extractors/configs/c-cpp.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { parameterShapeIdTag } from '../../utils/method-props.js';
import { CPP_NAMESPACE_SCOPE_WRAPPERS } from './captures.js';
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

function sharedSignatures(entries: readonly { ns: string; key: string }[]) {
  const first = new Map<string, string>();
  const shared = new Set<string>();
  for (const { ns, key } of entries) {
    const owner = first.get(key);
    if (owner === undefined) first.set(key, ns);
    else if (owner !== ns) shared.add(key);
  }
  return shared;
}

function namespaceSuffixes(root: SyntaxNode, qualify: Qualifier) {
  const suffixes = new Map<number, string>();
  for (const group of namespaceFunctions(root).values()) {
    if (group.length < 2) continue;
    // Ordinary overloads in one scope already have distinct signature IDs.
    const parent = group[0].parent?.id;
    if (group.every((node) => node.parent?.id === parent)) continue;
    const entries = group.map((node) => ({
      id: node.id,
      // The class extractor numbers anonymous blocks separately. For free
      // functions, each reopening in this file names the same namespace.
      ns: qualify(node, '').replace(/@anon\d+/g, '@anon1'),
      ...signature(node),
    }));
    const shared = sharedSignatures(entries);
    for (const { ns, key, suffix, id } of entries) {
      if (ns && shared.has(key)) suffixes.set(id, suffix + '~namespace:' + ns);
    }
  }
  return suffixes;
}

/** Keep the ordinary overload ID unless it would merge two different
 * namespaces. The cached result contains no AST nodes. */
export function cppNamespaceFunctionSuffix(node: SyntaxNode, qualify?: Qualifier) {
  if (!qualify || (node.type !== 'function_definition' && node.type !== 'declaration')) return;
  const cached = byTree.get(node.tree);
  if (cached) return cached.get(node.id);
  let parent = node.parent;
  while (parent && CPP_NAMESPACE_SCOPE_WRAPPERS.has(parent.type)) parent = parent.parent;
  if (parent?.type !== 'declaration_list') return;
  const suffixes = namespaceSuffixes(node.tree.rootNode, qualify);
  byTree.set(node.tree, suffixes);
  return suffixes.get(node.id);
}
