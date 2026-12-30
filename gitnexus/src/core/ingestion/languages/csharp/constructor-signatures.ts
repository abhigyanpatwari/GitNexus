import type { MethodExtractor, MethodExtractorContext, MethodInfo } from '../../method-types.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { methodInfoKey } from '../../utils/method-props.js';

type ConstructorIds = Map<string, string>;

function constructorGroups(ownerName: string, methods: readonly MethodInfo[]) {
  const groups = new Map<string, MethodInfo[]>();
  for (const method of methods) {
    const variadic = method.parameters.some((p) => p.isVariadic);
    if (method.name !== ownerName && !variadic) continue;
    // Ordinary IDs omit the arity for params declarations. Fixed same-arity
    // overloads use the raw parameter types, including in/out/ref modes.
    const key = variadic
      ? 'params:' + method.name
      : JSON.stringify(method.parameters.map((p) => p.rawType ?? p.type));
    const group = groups.get(key);
    if (group) group.push(method);
    else groups.set(key, [method]);
  }
  return groups;
}

function collidingSuffix(method: MethodInfo, variadic: boolean): string | undefined {
  if (method.isStatic && !variadic) return '#0~static';
  const byRef = method.parameters.some((p) => /^(?:in|out|ref)\s/u.test(p.type ?? ''));
  if (!variadic && !byRef) return undefined;
  // Both spellings already carry the passing mode.
  const types = method.parameters.map((p) => p.rawType ?? p.type ?? '');
  return '#' + types.length + '~' + types.join(',');
}

function collidingConstructorIds(
  ownerName: string,
  methods: readonly MethodInfo[],
): ConstructorIds {
  const ids: ConstructorIds = new Map();
  for (const [key, group] of constructorGroups(ownerName, methods)) {
    // Each partial declaration is extracted separately. Its static constructor
    // must stay distinct from an instance constructor in another part.
    const variadic = key.startsWith('params:');
    if (group.length === 1 && (variadic || !group[0].isStatic)) continue;
    for (const method of group) {
      const suffix = collidingSuffix(method, variadic);
      if (suffix) ids.set(methodInfoKey(method.name, method.line, method.column), suffix);
    }
  }
  return ids;
}

/** Keep colliding constructors and variadic overloads distinct. The enclosing
 * callable and its declaration use the same id on both extraction paths. */
export function withCsharpConstructorIds(extractor: MethodExtractor): MethodExtractor {
  const byTree = new WeakMap<SyntaxNode['tree'], Map<number, ConstructorIds>>();
  function idsFor(
    owner: SyntaxNode,
    context: MethodExtractorContext,
    extracted?: ReturnType<MethodExtractor['extract']>,
  ): ConstructorIds {
    let byOwner = byTree.get(owner.tree);
    if (!byOwner) {
      byOwner = new Map();
      byTree.set(owner.tree, byOwner);
    }
    let ids = byOwner.get(owner.id);
    if (!ids) {
      const result = extracted ?? extractor.extract(owner, context);
      ids = result ? collidingConstructorIds(result.ownerName, result.methods) : new Map();
      byOwner.set(owner.id, ids);
    }
    return ids;
  }
  function applyId(method: MethodInfo, ids: ConstructorIds): void {
    const suffix = ids.get(methodInfoKey(method.name, method.line, method.column));
    if (suffix) method.graphIdSuffix = suffix;
  }
  return {
    ...extractor,
    extract(node, context) {
      const result = extractor.extract(node, context);
      if (result) {
        const ids = idsFor(node, context, result);
        if (ids.size) for (const method of result.methods) applyId(method, ids);
      }
      return result;
    },
    extractFromNode(node, context) {
      const method = extractor.extractFromNode?.(node, context) ?? null;
      const owner = node.parent?.parent;
      if (
        method &&
        owner &&
        (node.type === 'constructor_declaration' || method.parameters.some((p) => p.isVariadic))
      )
        applyId(method, idsFor(owner, context));
      return method;
    },
  };
}
