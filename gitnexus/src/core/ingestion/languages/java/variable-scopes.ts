import Parser from 'tree-sitter';
import Java from 'tree-sitter-java';

type Node = Parser.SyntaxNode;

/** A half-open range of source positions. */
export interface SourceSpan {
  readonly start: number;
  readonly end: number;
}

interface JavaVariable {
  readonly name: string;
  /** Absent where the declaration states no single type. */
  readonly type?: Node;
  readonly declaration: Node;
  /** Where the name is in scope. */
  readonly spans: readonly SourceSpan[];
}

export const TYPE_BODIES = ['class_body', 'enum_body', 'interface_body', 'annotation_type_body'];
const LOCAL_SCOPES = new Set(['block', 'constructor_body', 'for_statement', 'switch_block']);
const PATTERN_OWNERS = new Set([
  'instanceof_expression',
  'switch_rule',
  'switch_block_statement_group',
]);
const LOOPS = new Set([
  'while_statement',
  'do_statement',
  'for_statement',
  'enhanced_for_statement',
]);
const BREAK_TARGETS = new Set([...LOOPS, 'switch_expression']);
/** Where a statement has following statements; a lone branch or loop body has none. */
const STATEMENT_LISTS = new Set(['block', 'constructor_body', 'switch_block_statement_group']);
const JUMPS = new Set([
  'return_statement',
  'throw_statement',
  'break_statement',
  'continue_statement',
  'yield_statement',
]);

const VARIABLES = `
  [
    (field_declaration
      type: (_) @type
      declarator: (variable_declarator name: (identifier) @name))
    (local_variable_declaration
      type: (_) @type
      declarator: (variable_declarator name: (identifier) @name))
    (formal_parameter type: (_) @type name: (identifier) @name)
    (spread_parameter (variable_declarator name: (identifier) @name))
    (enhanced_for_statement type: (_) @type name: (identifier) @name)
    (try_with_resources_statement
      resources: (resource_specification
        (resource type: (_) @type name: (identifier) @name)))
    (catch_clause (catch_formal_parameter name: (identifier) @name))
    (lambda_expression parameters: [
      (identifier) @name
      (inferred_parameters (identifier) @name)
    ])
    (instanceof_expression right: (_) @type name: (identifier) @name)
    (type_pattern (_) @type (identifier) @name)
    (record_pattern_component (_) @type (identifier) @name)
  ] @declaration
`;
let query: Parser.Query | undefined;

/** Every named variable under `root` with the source ranges in which it is visible. */
export function* javaVariables(root: Node): Generator<JavaVariable> {
  query ??= new Parser.Query(Java, VARIABLES);
  for (const { captures } of query.matches(root)) {
    const nodes = new Map(captures.map(({ name, node }) => [name, node]));
    const declaration = nodes.get('declaration');
    const name = nodes.get('name');
    if (!declaration || !name) continue;
    const spans = visibleSpans(declaration, name.endIndex);
    yield { name: name.text, type: nodes.get('type'), declaration, spans };
  }
}

/** The type bodies under `root`; a field's span is the whole body that declares it. */
export function javaTypeBodies(root: Node): SourceSpan[] {
  return root.descendantsOfType(TYPE_BODIES).map(span);
}

/**
 * Finds the innermost of properly nested `spans` around a position. Parent walks
 * are avoided on purpose: each `.parent` step descends from the root again.
 */
export function innermostSpan<T extends SourceSpan>(
  spans: readonly T[],
): (position: number) => T | undefined {
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
  const outer: number[] = [];
  for (const [index, { start }] of sorted.entries()) {
    let enclosing = index - 1;
    while (enclosing >= 0 && sorted[enclosing].end <= start) enclosing = outer[enclosing];
    outer.push(enclosing);
  }
  return (position) => {
    let low = 0;
    let high = sorted.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (sorted[middle].start <= position) low = middle + 1;
      else high = middle;
    }
    let index = low - 1;
    while (index >= 0 && sorted[index].end <= position) index = outer[index];
    return sorted[index];
  };
}

function span(node: Node): SourceSpan {
  return { start: node.startIndex, end: node.endIndex };
}

function nearestAncestor(node: Node, types: ReadonlySet<string>): Node | null {
  let current: Node | null = node;
  while (current && !types.has(current.type)) current = current.parent;
  return current;
}

/** The source ranges in which the variable of a `VARIABLES` declaration is in scope. */
export function visibleSpans(declaration: Node, nameEnd: number): SourceSpan[] {
  switch (declaration.type) {
    case 'field_declaration': {
      const body = nearestAncestor(declaration, new Set(TYPE_BODIES));
      return body ? [span(body)] : [];
    }
    case 'local_variable_declaration': {
      const scope = nearestAncestor(declaration, LOCAL_SCOPES);
      return scope ? [{ start: nameEnd, end: scope.endIndex }] : [];
    }
    case 'instanceof_expression':
    case 'type_pattern':
    case 'record_pattern_component': {
      const owner = nearestAncestor(declaration, PATTERN_OWNERS);
      if (owner?.type === 'instanceof_expression') return patternSpans(owner);
      return owner ? [span(owner)] : [];
    }
    default: {
      const { parent } = declaration;
      const owner = parent?.type === 'formal_parameters' ? parent.parent : declaration;
      const body = owner?.childForFieldName('body');
      if (!body) return [];
      // A resource is also visible in later resources, but not in catch or finally.
      const start = declaration.type === 'try_with_resources_statement' ? nameEnd : body.startIndex;
      return [{ start, end: body.endIndex }];
    }
  }
}

/** Where `o instanceof T name` binds the name: code reached only when it matched (JLS 6.3). */
function patternSpans(pattern: Node): SourceSpan[] {
  let matched = true; // the value of `node` when the pattern matched
  let node = pattern;
  for (let { parent } = node; parent; { parent } = node) {
    const operator = parent.childForFieldName('operator')?.text;
    if (operator === '!') matched = !matched;
    else if (operator !== (matched ? '&&' : '||') && parent.type !== 'parenthesized_expression')
      return [
        { start: pattern.endIndex, end: node.endIndex },
        ...conditionSpans(parent, node, matched),
      ];
    node = parent;
  }
  return [];
}

/** The code that runs only when the condition of a statement or `?:` is `matched`. */
function conditionSpans(owner: Node, condition: Node, matched: boolean): SourceSpan[] {
  if (owner.childForFieldName('condition')?.id !== condition.id) return [];
  const spans: SourceSpan[] = [];
  // The body of `do` runs before its condition.
  const fields = matched ? ['consequence', 'body', 'update'] : ['alternative'];
  for (const field of owner.type === 'do_statement' ? [] : fields) {
    const child = owner.childForFieldName(field);
    if (child) spans.push(span(child));
  }
  // A label passes on what its statement binds (JLS 6.3.2.5).
  let statement = owner;
  while (statement.parent?.type === 'labeled_statement') statement = statement.parent;
  const list = statement.parent;
  if (list && STATEMENT_LISTS.has(list.type) && bindsAfter(owner, matched))
    spans.push({ start: statement.endIndex, end: list.endIndex });
  return spans;
}

/** Whether the code after `statement` is reached only when its condition was `matched`. */
function bindsAfter(statement: Node, matched: boolean): boolean {
  switch (statement.type) {
    case 'if_statement': {
      const taken = statement.childForFieldName(matched ? 'consequence' : 'alternative');
      const other = statement.childForFieldName(matched ? 'alternative' : 'consequence');
      return (
        !!other &&
        !(taken && endsInJump(taken)) &&
        endsInJump(other) &&
        // `done: if (!(o instanceof T t)) break done;` reaches the code after it.
        !mayBreak(statement)
      );
    }
    case 'while_statement':
    case 'do_statement':
    case 'for_statement': {
      return !matched && !mayBreak(statement);
    }
    default:
      return false;
  }
}

/** Whether a `break` in `statement` leaves it. */
function mayBreak(statement: Node): boolean {
  return statement
    .descendantsOfType('break_statement')
    .some((jump) => jumpTarget(jump, BREAK_TARGETS)?.id === statement.id);
}

/** The statement a `break` or `continue` applies to: the one its label names, or
 * the nearest of `targets`. */
function jumpTarget(jump: Node, targets: ReadonlySet<string>): Node | null {
  const label = jump.namedChildren.find((child) => !child.isExtra)?.text;
  if (label === undefined) return nearestAncestor(jump, targets);
  let current: Node | null = jump;
  while (current && !(current.type === 'labeled_statement' && labelOf(current)?.text === label))
    current = current.parent;
  while (current?.type === 'labeled_statement') current = labelledStatement(current);
  return current;
}

/** Whether a `do` always jumps out before it reaches its condition. */
function runsOnce(loop: Node): boolean {
  const body = loop.type === 'do_statement' ? loop.childForFieldName('body') : null;
  if (!body || !endsInJump(body)) return false;
  return !body
    .descendantsOfType('continue_statement')
    .some((jump) => jumpTarget(jump, LOOPS)?.id === loop.id);
}

function labelOf(labelled: Node): Node | undefined {
  return labelled.namedChildren.find((child) => !child.isExtra);
}

function labelledStatement(labelled: Node): Node | null {
  return labelled.namedChildren.filter((child) => !child.isExtra)[1] ?? null;
}

function isTrue(condition: Node | null): boolean {
  let value = condition;
  while (value?.type === 'parenthesized_expression')
    value = value.namedChildren.find((child) => !child.isExtra) ?? null;
  return value?.type === 'true';
}

/** Whether every path through a `switch` statement jumps out of the code around it. */
function switchEndsInJump(statement: Node): boolean {
  const cases = statement.childForFieldName('body')?.namedChildren.filter((c) => !c.isExtra) ?? [];
  const hasDefault = cases.some((entry) =>
    entry.namedChildren.some(
      (label) =>
        label.type === 'switch_label' && label.children.some(({ type }) => type === 'default'),
    ),
  );
  const last = (entry: Node) => entry.namedChildren.filter((child) => !child.isExtra).at(-1);
  // A group falls through to the next one, a rule does not.
  const ends = cases[0]?.type === 'switch_rule' ? cases : cases.slice(-1);
  return (
    hasDefault && ends.every((entry) => endsInJump(last(entry) ?? entry)) && !mayBreak(statement)
  );
}

/** Whether control never passes the end of `statement` (JLS 14.22; the only
 * constant condition it knows is `true`). */
function endsInJump(statement: Node): boolean {
  const bodyEnds = (owner: Node): boolean => {
    const body = owner.childForFieldName('body');
    return !!body && endsInJump(body);
  };
  switch (statement.type) {
    case 'block': {
      const last = [...statement.namedChildren].reverse().find((child) => !child.isExtra);
      return !!last && endsInJump(last);
    }
    case 'if_statement': {
      const branches = ['consequence', 'alternative'].map((f) => statement.childForFieldName(f));
      return branches.every((branch) => !!branch && endsInJump(branch));
    }
    case 'synchronized_statement':
      return bodyEnds(statement);
    case 'labeled_statement': {
      const inner = labelledStatement(statement);
      return !!inner && endsInJump(inner) && !mayBreak(inner);
    }
    case 'for_statement':
    case 'while_statement':
    case 'do_statement': {
      const condition = statement.childForFieldName('condition');
      const endless = isTrue(condition) || (statement.type === 'for_statement' && !condition);
      return (endless || runsOnce(statement)) && !mayBreak(statement);
    }
    case 'switch_expression':
      return switchEndsInJump(statement);
    case 'try_statement':
    case 'try_with_resources_statement': {
      const clauses = statement.namedChildren;
      const finalizer = clauses.find(({ type }) => type === 'finally_clause');
      if (finalizer?.namedChildren.some(endsInJump)) return true;
      return (
        bodyEnds(statement) && clauses.filter((c) => c.type === 'catch_clause').every(bodyEnds)
      );
    }
    default:
      return JUMPS.has(statement.type);
  }
}
