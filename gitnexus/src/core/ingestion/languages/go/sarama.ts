import type { SyntaxNode, Tree } from 'tree-sitter';
import { stringLiteral } from '../../route-extractors/go-shared.js';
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
  return { aliases: saramaImports(root), globals, bindings: new GoRouteBindings(root) };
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

function isSaramaReceiver(receiver: SyntaxNode) {
  const tree = receiver.tree;
  let context = saramaBindings.get(tree);
  if (!context) {
    context = saramaPackage(tree.rootNode);
    saramaBindings.set(tree, context);
  }
  const binding = context.bindings.lookup(receiver);
  if (!binding) return saramaGroup(context.globals.get(receiver.text) ?? null, context);
  if (binding.type) return saramaGroup(binding.type, context);
  return binding.values.length > 0 && binding.values.every((node) => saramaGroup(node, context));
}

export function decodeGoTopic(value: SyntaxNode, captures: Readonly<Record<string, SyntaxNode>>) {
  if (captures.group && !isSaramaReceiver(captures.group)) return null;
  return stringLiteral(value);
}
