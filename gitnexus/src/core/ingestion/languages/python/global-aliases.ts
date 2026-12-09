import type { SyntaxNode } from 'tree-sitter';

interface Store {
  readonly name: string;
  readonly node: SyntaxNode;
  readonly env: { node: SyntaxNode; directives: ReadonlyMap<string, string> };
  readonly annotationOnly?: boolean;
}

// A redirected binding can become visible after a direct module-level call to its
// installer. Conditional, decorated, deferred and multiply bound installers do
// not establish the order or identity of the write.
function aliasStatement(node: SyntaxNode): SyntaxNode | undefined {
  const assignment = node.type === 'identifier' ? node.parent : node;
  if (!assignment || (assignment.type !== 'assignment' && assignment.type !== 'named_expression'))
    return undefined;
  const left = assignment.childForFieldName('left') ?? assignment.childForFieldName('name');
  if (left?.type !== 'identifier') return undefined;
  const rhs = assignment.childForFieldName('right') ?? assignment.childForFieldName('value');
  if (rhs?.type !== 'identifier') return undefined;
  let expression = assignment;
  while (expression.parent?.type === 'parenthesized_expression') expression = expression.parent;
  const statement = expression.parent;
  if (statement?.type === 'expression_statement' || statement?.type === 'return_statement') {
    return statement;
  }
  if (
    statement?.type === 'if_statement' &&
    statement.childForFieldName('condition')?.id === expression.id
  ) {
    return statement;
  }
  return undefined;
}

const beforeStore = new Set([
  'global_statement',
  'expression_statement',
  'comment',
  'pass_statement',
]);

function globalInstaller(store: Store): SyntaxNode | undefined {
  const fn = store.env.node;
  if (
    fn.type !== 'function_definition' ||
    fn.parent?.type !== 'module' ||
    fn.firstChild?.type === 'async'
  )
    return undefined;
  const body = fn.childForFieldName('body');
  const statement = aliasStatement(store.node);
  if (!statement || statement.parent?.id !== body?.id || !body) return undefined;
  if (body.descendantsOfType('yield').length) return undefined;
  for (const preceding of body.namedChildren) {
    if (preceding.id === statement.id) return fn;
    if (!beforeStore.has(preceding.type)) break;
  }
  return undefined;
}

function directCalls(root: SyntaxNode): Map<string, SyntaxNode[]> {
  const calls = new Map<string, SyntaxNode[]>();
  for (const statement of root.namedChildren) {
    const call = statement.type === 'expression_statement' && statement.firstNamedChild;
    if (!call || call.type !== 'call') continue;
    const target = call.childForFieldName('function');
    if (target?.type !== 'identifier') continue;
    const prior = calls.get(target.text) ?? [];
    prior.push(call);
    calls.set(target.text, prior);
  }
  return calls;
}

export function globalAliasActivations<T extends Store>(
  root: SyntaxNode,
  events: readonly T[],
  writesModule: (store: T) => boolean,
): Map<string, SyntaxNode> {
  const result = new Map<string, SyntaxNode>();
  if (!events.some((event) => event.env.directives.get(event.name) === 'module')) return result;
  const unique = new Map<string, T | undefined>();
  for (const event of events) {
    if (!event.annotationOnly && writesModule(event)) {
      unique.set(event.name, unique.has(event.name) ? undefined : event);
    }
  }
  const calls = directCalls(root);
  for (const store of unique.values()) {
    if (!store || store.env.directives.get(store.name) !== 'module') continue;
    const fn = globalInstaller(store);
    const name = fn?.childForFieldName('name')?.text;
    if (!fn || !name || unique.get(name)?.node.id !== fn.id) continue;
    const call = calls.get(name)?.find((site) => site.startIndex > fn.endIndex);
    if (call) result.set(store.name, call);
  }
  return result;
}
