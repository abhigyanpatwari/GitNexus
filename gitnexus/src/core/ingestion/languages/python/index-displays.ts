import type { SyntaxNode } from '../../utils/ast-helpers.js';

type Display = SyntaxNode;
interface Fields {
  readonly names: Map<string, Display>;
  readonly readers: Map<string, string>;
}
const displayTypes = new Set(['list', 'tuple', 'dictionary', 'dictionary_comprehension']);
const bodyOf = (node: SyntaxNode) =>
  node.childForFieldName('body')?.namedChildren.filter((n) => !n.isExtra) ?? [];

function ordinaryField(node: SyntaxNode | null, self: string): string | undefined {
  if (node?.type === 'attribute' && node.childForFieldName('object')?.text === self)
    return node.childForFieldName('attribute')?.text;
}

function instanceParameter(fn: SyntaxNode): string | undefined {
  const name = fn.childForFieldName('parameters')?.firstNamedChild;
  return name?.type === 'identifier' ? name.text : undefined;
}

function initializedFields(fn: SyntaxNode): Map<string, Display> | undefined {
  const fields = new Map<string, Display>(),
    self = instanceParameter(fn);
  if (!self) return;
  for (const statement of bodyOf(fn)) {
    const assign = statement.firstNamedChild;
    if (statement.type !== 'expression_statement' || assign?.type !== 'assignment') return;
    const field = ordinaryField(assign.childForFieldName('left'), self),
      value = assign.childForFieldName('right');
    if (!field || !value || !displayTypes.has(value.type)) return;
    fields.set(field, value);
  }
  return fields;
}

function fieldReader(fn: SyntaxNode): string | undefined {
  const body = bodyOf(fn),
    self = instanceParameter(fn);
  if (body.length !== 1 || body[0].type !== 'return_statement' || !self) return;
  return ordinaryField(body[0].firstNamedChild, self);
}

function addReader(fn: SyntaxNode, name: string, readers: Map<string, string>): boolean {
  const field = fieldReader(fn);
  if (!field || name.startsWith('__') || readers.has(name)) return false;
  readers.set(name, field);
  return true;
}

function displayClass(decl: SyntaxNode): Fields | undefined {
  if (decl.childForFieldName('superclasses')) return;
  const readers = new Map<string, string>();
  let names: Map<string, Display> | undefined;
  for (const statement of bodyOf(decl)) {
    if (
      statement.type === 'expression_statement' &&
      !statement.firstNamedChild?.childForFieldName('right')
    )
      continue;
    const name = statement.childForFieldName('name')?.text;
    if (statement.type !== 'function_definition' || !name) return;
    if (name === '__init__') names = initializedFields(statement);
    else if (!addReader(statement, name, readers)) return;
  }
  if (names?.size) return { names, readers };
}

const declarationKinds = new Set([
  'class_definition',
  'function_definition',
  'decorated_definition',
]);
function definedName(node: SyntaxNode): string | undefined {
  const decl = node.type === 'decorated_definition' ? node.childForFieldName('definition') : node;
  return decl?.childForFieldName('name')?.text;
}

function declaredClasses(root: SyntaxNode): Map<string, Fields | undefined> {
  const classes = new Map<string, Fields | undefined>();
  for (const statement of root.namedChildren) {
    if (declarationKinds.has(statement.type)) {
      const name = definedName(statement);
      if (name)
        classes.set(
          name,
          statement.type === 'class_definition' && !classes.has(name)
            ? displayClass(statement)
            : undefined,
        );
    } else invalidateClassBindings(statement, classes);
  }
  return classes;
}

function invalidateClassBindings(
  statement: SyntaxNode,
  classes: Map<string, Fields | undefined>,
): void {
  if (
    statement.type === 'import_from_statement' &&
    statement.namedChildren.some((n) => n.type === 'wildcard_import')
  ) {
    classes.clear();
    return;
  }
  for (const id of statement.descendantsOfType('identifier')) classes.delete(id.text);
}

function safeConstructorName(assignment: SyntaxNode, name: string): boolean {
  const block = assignment.parent?.parent,
    fn = block?.parent;
  if (fn?.type !== 'function_definition' || fn.parent?.type !== 'module') return false;
  const parameters = fn.childForFieldName('parameters')?.descendantsOfType('identifier');
  if (parameters?.some((id) => id.text === name)) return false;
  return block.namedChildren.every((statement) => {
    const assigned = statement.firstNamedChild?.childForFieldName('left');
    if (statement.type === 'return_statement' || statement.isExtra) return true;
    return (
      statement.type === 'expression_statement' &&
      assigned?.type === 'identifier' &&
      assigned.text !== name
    );
  });
}

export function pythonMemberDisplays(root: SyntaxNode) {
  let classes: Map<string, Fields | undefined> | undefined;
  return (receiver: SyntaxNode, assignment: SyntaxNode): Display | undefined => {
    const called = receiver.type === 'call';
    const member = called ? receiver.childForFieldName('function') : receiver;
    if (
      member?.type !== 'attribute' ||
      (called && receiver.childForFieldName('arguments')?.namedChildCount)
    )
      return;
    const owner = member.childForFieldName('object'),
      name = member.childForFieldName('attribute')?.text;
    if (
      owner?.type !== 'identifier' ||
      !name ||
      assignment.childForFieldName('left')?.text !== owner.text
    )
      return;
    const init = assignment.childForFieldName('right');
    const constructor = init?.childForFieldName('function');
    if (
      init?.type !== 'call' ||
      constructor?.type !== 'identifier' ||
      !safeConstructorName(assignment, constructor.text)
    )
      return;
    classes ??= declaredClasses(root);
    const facts = classes.get(constructor.text);
    const field = called ? facts?.readers.get(name) : name;
    if (field) return facts?.names.get(field);
  };
}
