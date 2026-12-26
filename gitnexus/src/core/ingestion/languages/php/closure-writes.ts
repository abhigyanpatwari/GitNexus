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

interface ClosureScope {
  readonly binding: SyntaxNode;
  readonly copies: readonly SyntaxNode[];
  readonly references: readonly SyntaxNode[];
  readonly names: ReadonlySet<string>;
  readonly shared: ReadonlySet<string>;
  readonly tailCall?: { id: number; reachable: boolean };
}

/** A local closure declaration has no user code to execute before its following call. */
function isClosureDeclaration(statement: SyntaxNode): boolean {
  const assignment = statement.firstNamedChild;
  const value = assignment?.childForFieldName('right');
  return (
    statement.type === 'expression_statement' &&
    assignment?.type === 'assignment_expression' &&
    assignment.childForFieldName('left')?.type === 'variable_name' &&
    (value?.type === 'arrow_function' || value?.type === 'anonymous_function')
  );
}

function definiteTailCall(closure: SyntaxNode): ClosureScope['tailCall'] {
  const body = closure.childForFieldName('body');
  const statements = body?.namedChildren.filter((child) => child.type !== 'comment');
  if (!statements?.length) return undefined;
  const tail = statements.at(-1)?.firstNamedChild;
  if (tail?.type !== 'function_call_expression') return undefined;
  for (const statement of statements.slice(0, -1)) {
    if (statement.type === 'return_statement') return { id: tail.id, reachable: false };
    if (!isClosureDeclaration(statement)) return undefined;
  }
  return { id: tail.id, reachable: true };
}

function referencedCaptures(closure: SyntaxNode): ClosureScope | undefined {
  const use = closure.namedChildren.find((child) => child.type === 'anonymous_function_use_clause');
  if (!use) return undefined;
  const copies: SyntaxNode[] = [];
  const references: SyntaxNode[] = [];
  for (const entry of use.namedChildren) {
    if (entry.type === 'variable_name') copies.push(entry);
    if (entry.type === 'by_ref' && entry.firstNamedChild) references.push(entry.firstNamedChild);
  }
  const shared = new Set(references.map((node) => node.text));
  return {
    binding: closure,
    copies,
    references,
    names: new Set([...shared, ...copies.map((node) => node.text)]),
    shared,
    tailCall: definiteTailCall(closure),
  };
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
  readonly scopes = new Map<number, ClosureScope>();
  readonly byClosure = new Map<number, PhpClosureReference>();
  private readonly locals = new Map<number, Map<string, PhpClosureReference[]>>();
  readonly escapes = new Map<number, PhpClosureReference[]>();

  constructor(root: SyntaxNode, nodes: readonly SyntaxNode[], scopeOf: ScopeOf) {
    const captured: ClosureScope[] = [];
    for (const node of nodes) {
      if (node.type !== 'anonymous_function') continue;
      const uses = referencedCaptures(node);
      if (!uses) continue;
      this.scopes.set(node.id, uses);
      if (uses.references.length) captured.push(uses);
    }
    if (!captured.length) {
      this.scopes.clear();
      return;
    }
    const stores = new Map(captured.map((entry) => [entry.binding.id, [] as SyntaxNode[]]));
    for (const node of nodes)
      if (CLOSURE_STORES.has(node.type)) stores.get(scopeOf(node).id)?.push(node);
    for (const entry of captured)
      this.addReference(
        entry.binding,
        entry.references,
        stores.get(entry.binding.id) ?? [],
        scopeOf,
      );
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
    captures: readonly SyntaxNode[],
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
