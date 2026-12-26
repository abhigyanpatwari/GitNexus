import { declarationParameterTypes } from '../../method-extractors/declaration-facts.js';
import { cppMethodConfig } from '../../method-extractors/configs/c-cpp.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { CPP_NAMESPACE_SCOPE_WRAPPERS } from './captures.js';
import { findCppFunctionDeclarator } from './detached-member-owner.js';

type Qualifier = (node: SyntaxNode, name: string) => string;
const byTree = new WeakMap<object, ReadonlyMap<number, string>>();

// Only visit namespace declarations. A class, function or lambda body
// cannot contribute a competing namespace-scope definition.
function namespaceFunctions(root: SyntaxNode) {
  const pending = [root];
  const functions = new Map<string, SyntaxNode[]>();
  for (const container of pending) {
    for (const node of container.namedChildren) {
      if (node.type === 'function_definition') {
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
  return types.length ? arity + '~' + types.join(',') : arity;
}

function sharedSignatures(entries: readonly { ns: string; suffix: string }[]) {
  const first = new Map<string, string>();
  const shared = new Set<string>();
  for (const { ns, suffix } of entries) {
    const owner = first.get(suffix);
    if (owner === undefined) first.set(suffix, ns);
    else if (owner !== ns) shared.add(suffix);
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
      ns: qualify(node, ''),
      suffix: signature(node),
    }));
    const shared = sharedSignatures(entries);
    for (const { ns, suffix, id } of entries) {
      if (ns && shared.has(suffix)) suffixes.set(id, suffix + '~namespace:' + ns);
    }
  }
  return suffixes;
}

/** Keep the ordinary overload ID unless it would merge two different
 * namespaces. The cached result contains no AST nodes. */
export function cppNamespaceFunctionSuffix(node: SyntaxNode, qualify?: Qualifier) {
  if (!qualify || node.type !== 'function_definition') return;
  const cached = byTree.get(node.tree);
  if (cached) return cached.get(node.id);
  let parent = node.parent;
  while (parent && CPP_NAMESPACE_SCOPE_WRAPPERS.has(parent.type)) parent = parent.parent;
  if (parent?.type !== 'declaration_list') return;
  const suffixes = namespaceSuffixes(node.tree.rootNode, qualify);
  byTree.set(node.tree, suffixes);
  return suffixes.get(node.id);
}
