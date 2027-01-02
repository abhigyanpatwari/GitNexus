import type { SyntaxNode, Tree } from 'tree-sitter';
import { stringLiteral } from '../../route-extractors/go-shared.js';
import { goStructFields } from './index-struct-fields.js';
import { GoRouteBindings } from './route-bindings.js';

function saramaImports(root: SyntaxNode) {
  const aliases = new Set<string>();
  for (const spec of root.descendantsOfType('import_spec')) {
    const path = stringLiteral(spec.childForFieldName('path'));
    if (path === 'github.com/IBM/sarama' || path === 'github.com/Shopify/sarama')
      aliases.add(spec.childForFieldName('name')?.text ?? 'sarama');
  }
  return aliases;
}

function saramaFields(root: SyntaxNode, aliases: ReadonlySet<string>) {
  const groups = new Set(Array.from(aliases, (alias) => alias + '.ConsumerGroup'));
  const fields = new Set<string>();
  for (const declaration of root.namedChildren) {
    if (declaration.type !== 'type_declaration') continue;
    for (const spec of declaration.namedChildren) {
      const name = spec.childForFieldName('name');
      const type = spec.childForFieldName('type');
      if (!name || type?.type !== 'struct_type') continue;
      for (const field of goStructFields(type) ?? []) {
        if (groups.has(field.type)) fields.add(name.text + '.' + field.name);
      }
    }
  }
  return fields;
}

function saramaPackage(root: SyntaxNode) {
  const globals = new Map<string, SyntaxNode | null>();
  for (const declaration of root.namedChildren) {
    if (declaration.type !== 'var_declaration') continue;
    for (const spec of declaration.descendantsOfType('var_spec')) {
      const values = spec.childForFieldName('value')?.namedChildren;
      for (const [index, name] of spec.childrenForFieldName('name').entries()) {
        globals.set(name.text, spec.childForFieldName('type') ?? values?.[index] ?? null);
      }
    }
  }
  const aliases = saramaImports(root);
  return {
    aliases,
    globals,
    fields: saramaFields(root, aliases),
    bindings: new GoRouteBindings(root),
  };
}

type SaramaContext = ReturnType<typeof saramaPackage>;
const saramaBindings = new WeakMap<Tree, SaramaContext>();

function saramaGroup(node: SyntaxNode | null, context: SaramaContext) {
  const target = node?.type === 'call_expression' ? node.childForFieldName('function') : node;
  if (!target) return false;
  const pkg = target.childForFieldName('package') ?? target.childForFieldName('operand');
  if (!pkg || !context.aliases.has(pkg.text) || context.bindings.lookup(pkg)) return false;
  if (target.type === 'qualified_type')
    return target.childForFieldName('name')?.text === 'ConsumerGroup';
  if (node?.type !== 'call_expression') return false;
  const method = target.childForFieldName('field')?.text;
  return method === 'NewConsumerGroup' || method === 'NewConsumerGroupFromClient';
}

function saramaField(node: SyntaxNode | null, field: string, context: SaramaContext) {
  if (node?.type === 'unary_expression' && node.childForFieldName('operator')?.text === '&')
    node = node.childForFieldName('operand');
  if (node?.type === 'composite_literal') node = node.childForFieldName('type');
  if (node?.type === 'pointer_type') node = node.firstNamedChild;
  if (node?.type !== 'type_identifier' || context.bindings.lookup(node)) return false;
  return context.fields.has(node.text + '.' + field);
}

function isSaramaReceiver(receiver: SyntaxNode) {
  const tree = receiver.tree;
  let context = saramaBindings.get(tree);
  if (!context) {
    context = saramaPackage(tree.rootNode);
    saramaBindings.set(tree, context);
  }
  const owner = receiver.childForFieldName('operand') ?? receiver;
  if (owner.type !== 'identifier') return false;
  const field = receiver.childForFieldName('field')?.text;
  const matches = (node: SyntaxNode | null) =>
    field ? saramaField(node, field, context) : saramaGroup(node, context);
  const binding = context.bindings.lookup(owner);
  if (!binding) return matches(context.globals.get(owner.text) ?? null);
  if (binding.type) return matches(binding.type);
  return binding.values.length > 0 && binding.values.every(matches);
}

export function decodeGoTopic(value: SyntaxNode, captures: Readonly<Record<string, SyntaxNode>>) {
  if (captures.group && !isSaramaReceiver(captures.group)) return null;
  return stringLiteral(value);
}
