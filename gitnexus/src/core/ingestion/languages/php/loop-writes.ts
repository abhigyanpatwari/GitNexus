import type { SyntaxNode } from '../../utils/ast-helpers.js';
import {
  phpBooleanValue,
  phpConstructedType,
  phpValueOf,
  type PhpValueLookup,
} from './expression-flow.js';
import type { PhpWrite } from './variable-writes.js';

const COMPARISON = new Set(['<', '<=', '>', '>=', '===', '!==', '==', '!=']);
const MEMBERS = [
  'member_call_expression',
  'member_access_expression',
  'nullsafe_member_call_expression',
  'nullsafe_member_access_expression',
];

/** A counter-only header cannot replace the receiver between the last assignment and the next iteration. */
function initialGuard(
  loop: SyntaxNode,
  condition: SyntaxNode,
  receiver: string,
): boolean | undefined {
  const init = loop.childForFieldName('initialize');
  const counter = init?.childForFieldName('left');
  if (
    init?.type !== 'assignment_expression' ||
    counter?.type !== 'variable_name' ||
    counter.text === receiver
  )
    return undefined;
  const test = loop.childForFieldName('condition');
  const update = loop.childForFieldName('update');
  if (
    test?.type !== 'binary_expression' ||
    !COMPARISON.has(test.childForFieldName('operator')?.text ?? '')
  )
    return undefined;
  if (
    test.childForFieldName('left')?.text !== counter.text ||
    test.childForFieldName('right')?.type !== 'integer'
  )
    return undefined;
  if (
    update?.type !== 'update_expression' ||
    update.childForFieldName('argument')?.text !== counter.text
  )
    return undefined;
  const value = phpValueOf(init.childForFieldName('right'), () => undefined);
  return phpBooleanValue(condition, (name) => (name === counter.text ? value : undefined));
}

interface GuardedExit {
  readonly condition: SyntaxNode;
  readonly returned: SyntaxNode;
  readonly name: string;
  readonly type: string;
}

function guardedExit(loop: SyntaxNode): GuardedExit | undefined {
  const body = loop.childForFieldName('body');
  if (body?.type !== 'compound_statement') return undefined;
  const statements = body.namedChildren.filter((child) => child.type !== 'comment');
  if (statements.length !== 2) return undefined;
  const [guard, tail] = statements;
  if (guard.type !== 'if_statement' || guard.childForFieldName('alternative')) return undefined;
  const condition = guard.childForFieldName('condition');
  const returned = guardedReturn(guard.childForFieldName('body'));
  const assignment = tail.firstNamedChild;
  if (!returned || !condition || assignment?.type !== 'assignment_expression') return undefined;
  const target = assignment.childForFieldName('left');
  const type = phpConstructedType(assignment.childForFieldName('right'));
  return target?.type === 'variable_name' && type
    ? { condition, returned, name: target.text, type }
    : undefined;
}

function guardedReturn(arm: SyntaxNode | null): SyntaxNode | undefined {
  const statements =
    arm?.type === 'compound_statement'
      ? arm.namedChildren.filter((child) => child.type !== 'comment')
      : [arm];
  return statements.length === 1 && statements[0]?.type === 'return_statement'
    ? statements[0]
    : undefined;
}

const DEFERRED = new Set([
  'arrow_function',
  'anonymous_function',
  'anonymous_class',
  'function_definition',
]);
const MEMBER_KINDS = new Set(MEMBERS);

function receiverSites(returned: SyntaxNode, name: string): SyntaxNode[] {
  const sites: SyntaxNode[] = [];
  const pending: SyntaxNode[] = [];
  let node: SyntaxNode | undefined = returned;
  while (node) {
    if (!DEFERRED.has(node.type)) {
      if (MEMBER_KINDS.has(node.type) && node.childForFieldName('object')?.text === name)
        sites.push(node);
      for (const child of node.namedChildren) pending.push(child);
    }
    node = pending.pop();
  }
  return sites;
}

/** A straight-line backedge writes a new object. A guarded return at its head can read
 * the incoming parameter on the first visit and this object on a later visit. */
export function phpGuardedLoopReads(
  loop: SyntaxNode,
  params: ReadonlyMap<string, unknown>,
  valueAt: PhpValueLookup,
  wroteBetween: (name: string, before: SyntaxNode, after: SyntaxNode) => boolean,
): PhpWrite[] {
  const exit = guardedExit(loop);
  if (!exit || !params.has(exit.name)) return [];
  const { name, type, condition, returned } = exit;
  const incoming = valueAt(name, loop);
  if (incoming?.kind !== 'object' || incoming.type === type) return [];
  const first = initialGuard(loop, condition, name);
  if (first) return [];
  return receiverSites(returned, name).map((extent) => {
    const known = first === false && !wroteBetween(name, condition, extent);
    return { anchor: condition, name, value: known ? { kind: 'object', type } : undefined, extent };
  });
}
