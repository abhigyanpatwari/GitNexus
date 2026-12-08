import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { phpConstructedType, type PhpValue } from './expression-flow.js';

type ScopeOf = (node: SyntaxNode) => SyntaxNode;
export interface PhpClosureReference {
  readonly binding: SyntaxNode;
  readonly calls: SyntaxNode[];
  readonly captures: readonly SyntaxNode[];
  readonly writes: Map<string, PhpValue | undefined>;
  escapes: boolean;
}

function localsFor<T>(table: Map<number, Map<string, T>>, scope: SyntaxNode): Map<string, T> {
  const existing = table.get(scope.id);
  if (existing) return existing;
  const locals = new Map<string, T>();
  table.set(scope.id, locals);
  return locals;
}

export function phpClosureResult(node: SyntaxNode | null): string | undefined {
  if (node?.type !== 'anonymous_function' && node?.type !== 'arrow_function') return undefined;
  const declared = node.childForFieldName('return_type');
  if (declared?.type === 'named_type') return declared.text;
  const body = node.childForFieldName('body');
  if (node.type === 'arrow_function') return phpConstructedType(body);
  const statements = body?.namedChildren.filter((child) => child.type !== 'comment');
  if (statements?.length !== 1 || statements[0].type !== 'return_statement') return undefined;
  return phpConstructedType(statements[0].firstNamedChild);
}

function referencedCaptures(closure: SyntaxNode): SyntaxNode[] {
  const use = closure.namedChildren.find((child) => child.type === 'anonymous_function_use_clause');
  return (
    use?.namedChildren.flatMap((child) =>
      child.type === 'by_ref' && child.firstNamedChild ? [child.firstNamedChild] : [],
    ) ?? []
  );
}

const CLOSURE_STORES = new Set([
  'assignment_expression',
  'augmented_assignment_expression',
  'reference_assignment_expression',
  'unset_statement',
]);

/** A sole unconditional constructor assignment determines the captured variable on return. */
function definiteClosureStore(body: SyntaxNode): { name: string; type: string } | undefined {
  const statements = body.namedChildren.filter((child) => child.type !== 'comment');
  if (statements.length !== 1) return undefined;
  const assignment = statements[0].firstNamedChild;
  if (assignment?.type !== 'assignment_expression') return undefined;
  const name = assignment.childForFieldName('left')?.text;
  const type = phpConstructedType(assignment.childForFieldName('right'));
  return name && type ? { name, type } : undefined;
}

function closureWrites(
  closure: SyntaxNode,
  names: Set<string>,
  stores: readonly SyntaxNode[],
): Map<string, PhpValue | undefined> {
  const writes = new Map<string, PhpValue | undefined>();
  const body = closure.childForFieldName('body');
  if (!body) return writes;
  const detached = new Set<string>();
  for (const store of stores) {
    if (store.type === 'unset_statement') {
      if (store.parent?.id === body.id)
        store.namedChildren.forEach((variable) => detached.add(variable.text));
      continue;
    }
    let target = store.childForFieldName('left');
    if (store.type === 'reference_assignment_expression') target = store.childForFieldName('right');
    if (target?.type === 'variable_name' && names.has(target.text) && !detached.has(target.text))
      writes.set(target.text, undefined);
  }
  const direct = definiteClosureStore(body);
  if (direct && writes.has(direct.name))
    writes.set(direct.name, { kind: 'object', type: direct.type });
  return writes;
}

/** Local closures that share a variable with their enclosing callable. */
export class PhpClosureWrites {
  readonly references: PhpClosureReference[] = [];
  private readonly byClosure = new Map<number, PhpClosureReference>();
  private readonly locals = new Map<number, Map<string, PhpClosureReference[]>>();
  readonly escapes = new Map<number, PhpClosureReference[]>();

  constructor(root: SyntaxNode, nodes: readonly SyntaxNode[], scopeOf: ScopeOf) {
    const captured = nodes
      .filter((node) => node.type === 'anonymous_function')
      .map((closure) => ({
        closure,
        names: referencedCaptures(closure),
        stores: [] as SyntaxNode[],
      }))
      .filter(({ names }) => names.length > 0);
    if (!captured.length) return;
    const stores = new Map(captured.map((entry) => [entry.closure.id, entry.stores]));
    for (const node of nodes)
      if (CLOSURE_STORES.has(node.type)) stores.get(scopeOf(node).id)?.push(node);
    for (const entry of captured)
      this.addReference(entry.closure, entry.names, entry.stores, scopeOf);
    for (const variable of root.descendantsOfType('variable_name'))
      this.checkUse(variable, scopeOf);
  }

  invoked(
    node: SyntaxNode,
    scope: SyntaxNode,
    value: PhpValue | undefined,
  ): readonly PhpClosureReference[] {
    if (value?.kind === 'closure') {
      const closure = this.byClosure.get(value.node.id);
      if (!closure) return [];
      closure.calls.push(node);
      return [closure];
    }
    const callee = node.childForFieldName('function');
    if (callee?.type !== 'variable_name') return [];
    const candidates = this.locals.get(scope.id)?.get(callee.text) ?? [];
    for (const candidate of candidates) candidate.escapes = true;
    return candidates;
  }

  private addReference(
    closure: SyntaxNode,
    captures: SyntaxNode[],
    stores: SyntaxNode[],
    scopeOf: ScopeOf,
  ): void {
    const writes = closureWrites(closure, new Set(captures.map((entry) => entry.text)), stores);
    const assignment = closure.parent;
    const variable = assignment?.childForFieldName('left');
    const reference: PhpClosureReference = {
      binding: closure,
      captures,
      writes,
      calls: [],
      escapes: false,
    };
    this.references.push(reference);
    this.byClosure.set(closure.id, reference);
    if (assignment?.type !== 'assignment_expression' || variable?.type !== 'variable_name') {
      reference.escapes = true;
      return;
    }
    const locals = localsFor(this.locals, scopeOf(assignment));
    const previous = locals.get(variable.text) ?? [];
    previous.push(reference);
    locals.set(variable.text, previous);
  }

  private checkUse(variable: SyntaxNode, scopeOf: ScopeOf): void {
    const scope = scopeOf(variable);
    const closures = this.locals.get(scope.id)?.get(variable.text);
    const parent = variable.parent;
    if (!parent) return;
    if (!closures) {
      const use = parent.type === 'by_ref' ? parent.parent : parent;
      if (
        scope.parent &&
        (use?.type === 'anonymous_function_use_clause' || scope.type === 'arrow_function')
      ) {
        const captured = this.locals.get(scopeOf(scope.parent).id)?.get(variable.text) ?? [];
        for (const closure of captured) closure.escapes = true;
      }
      return;
    }
    if (parent.childForFieldName('left')?.id === variable.id) return;
    if (
      parent.type === 'function_call_expression' &&
      parent.childForFieldName('function')?.id === variable.id
    )
      return;
    for (const closure of closures) closure.escapes = true;
    this.escapes.set(variable.id, closures);
  }
}
