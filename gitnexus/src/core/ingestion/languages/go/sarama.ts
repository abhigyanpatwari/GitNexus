import type { SyntaxNode, Tree } from 'tree-sitter';
import { inSeries } from '../../../../lib/utils.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { stringLiteral } from '../../route-extractors/go-shared.js';
import { goPackageDir, inferGoPackageName } from './package-clause.js';
import { getGoParser } from './query.js';
import { GoRouteBindings } from './route-bindings.js';

type KafkaClient = 'sarama' | 'confluent';
type KafkaFields = { named: Map<string, KafkaClient>; embedded: Set<KafkaClient> };
type KafkaReceiver = { client: KafkaClient } | { struct: string };
type TopicCaptures = Readonly<Record<string, SyntaxNode>>;

const CONFLUENT_IMPORTS = new Set([
  'github.com/confluentinc/confluent-kafka-go/kafka',
  'github.com/confluentinc/confluent-kafka-go/v2/kafka',
  'gopkg.in/confluentinc/confluent-kafka-go.v1/kafka',
]);

function kafkaImportPrefix(alias: string | undefined, name: string) {
  return alias === '.' ? '' : (alias ?? name) + '.';
}

// Imports belong to the declaring file. Resolve the exported names before
// sharing a variable or a field with another file in the same package.
function kafkaImports(root: SyntaxNode) {
  const types = new Map<string, KafkaClient>();
  const factories = new Map<string, KafkaClient>();
  const specs = root.descendantsOfType('import_spec');
  // Import-free snippets historically use kafka.ReaderConfig.
  const readers = new Set<string>(specs.length ? [] : ['kafka']);
  for (const spec of specs) {
    const path = stringLiteral(spec.childForFieldName('path'));
    const alias = spec.childForFieldName('name')?.text;
    if (alias === '_') continue;
    if (path === 'github.com/segmentio/kafka-go') readers.add(alias ?? 'kafka');
    if (path === 'github.com/IBM/sarama' || path === 'github.com/Shopify/sarama') {
      const prefix = kafkaImportPrefix(alias, 'sarama');
      types.set(prefix + 'ConsumerGroup', 'sarama');
      factories.set(prefix + 'NewConsumerGroup', 'sarama');
      factories.set(prefix + 'NewConsumerGroupFromClient', 'sarama');
    } else if (path && CONFLUENT_IMPORTS.has(path)) {
      const prefix = kafkaImportPrefix(alias, 'kafka');
      types.set(prefix + 'Consumer', 'confluent');
      factories.set(prefix + 'NewConsumer', 'confluent');
    }
  }
  return { types, factories, readers };
}

type KafkaImports = ReturnType<typeof kafkaImports>;

function unwrappedType(node: SyntaxNode | null) {
  if (node?.type === 'unary_expression' && node.childForFieldName('operator')?.text === '&')
    node = node.childForFieldName('operand');
  if (node?.type === 'composite_literal') node = node.childForFieldName('type');
  if (node?.type === 'pointer_type') node = node.firstNamedChild;
  if (node?.type === 'generic_type') node = node.childForFieldName('type');
  return node;
}

function receiverName(target: SyntaxNode, bindings?: GoRouteBindings) {
  const qualifier = target.childForFieldName('package') ?? target.childForFieldName('operand');
  // For a dot import the identifier itself can be shadowed.
  if (bindings?.lookup(qualifier ?? target)) return;
  if (!qualifier) return target.text;
  const member = target.childForFieldName('name') ?? target.childForFieldName('field');
  return member && qualifier.text + '.' + member.text;
}

function receiverEvidence(
  node: SyntaxNode | null,
  imports: KafkaImports,
  bindings?: GoRouteBindings,
): KafkaReceiver | null {
  node = unwrappedType(node);
  if (!node) return null;
  const call = node.type === 'call_expression';
  if (!call && node.type !== 'type_identifier' && node.type !== 'qualified_type') return null;
  const target = call ? node.childForFieldName('function') : node;
  if (!target) return null;
  const name = receiverName(target, bindings);
  if (!name) return null;
  const client = (call ? imports.factories : imports.types).get(name);
  if (client) return { client };
  return target.type === 'type_identifier' ? { struct: name } : null;
}

function newTopicDeclarations() {
  return {
    fields: new Map<string, KafkaFields | null>(),
    methods: new Set<string>(),
    globals: new Map<string, KafkaReceiver | null>(),
  };
}

type TopicDeclarations = ReturnType<typeof newTopicDeclarations>;

function collectKafkaFields(spec: SyntaxNode, imports: KafkaImports, facts: TopicDeclarations) {
  const name = spec.childForFieldName('name');
  const type = spec.childForFieldName('type');
  if (!name || type?.type !== 'struct_type' || type.hasError) return;
  const fields: KafkaFields = { named: new Map(), embedded: new Set() };
  for (const field of type.firstNamedChild?.namedChildren ?? []) {
    const target = unwrappedType(field.childForFieldName('type'));
    if (!target) continue;
    const client = imports.types.get(receiverName(target) ?? '');
    if (!client) continue;
    const names = field.childrenForFieldName('name');
    if (!names.length) {
      fields.named.set((target.childForFieldName('name') ?? target).text, client);
      fields.embedded.add(client);
    }
    for (const id of names) fields.named.set(id.text, client);
  }
  facts.fields.set(name.text, facts.fields.has(name.text) ? null : fields);
}

function collectKafkaMethod(node: SyntaxNode, facts: TopicDeclarations) {
  const name = node.childForFieldName('name')?.text;
  if (name !== 'Consume' && name !== 'SubscribeTopics') return;
  const receiver = node
    .childForFieldName('receiver')
    ?.namedChildren.find((child) => child.type === 'parameter_declaration');
  const owner = unwrappedType(receiver?.childForFieldName('type') ?? null);
  if (owner) facts.methods.add(owner.text + '.' + name);
}

function collectKafkaGlobals(spec: SyntaxNode, imports: KafkaImports, facts: TopicDeclarations) {
  const values = spec.childForFieldName('value')?.namedChildren;
  for (const [index, name] of spec.childrenForFieldName('name').entries()) {
    const node = spec.childForFieldName('type') ?? values?.[index] ?? null;
    const evidence = receiverEvidence(node, imports);
    facts.globals.set(name.text, facts.globals.has(name.text) ? null : evidence);
  }
}

function collectTopicDeclarations(
  root: SyntaxNode,
  facts: TopicDeclarations,
  imports = kafkaImports(root),
) {
  const pending = [...root.namedChildren];
  for (const node of pending) {
    switch (node.type) {
      case 'type_declaration':
      case 'var_declaration':
      case 'var_spec_list':
        pending.push(...node.namedChildren);
        break;
      case 'type_spec':
        collectKafkaFields(node, imports, facts);
        break;
      case 'method_declaration':
        collectKafkaMethod(node, facts);
        break;
      case 'var_spec':
        collectKafkaGlobals(node, imports, facts);
        break;
    }
  }
}

function goTopicContext(root: SyntaxNode, shared?: TopicDeclarations) {
  const imports = kafkaImports(root);
  const local = newTopicDeclarations();
  collectTopicDeclarations(root, local, imports);
  // A declaration in this file applies whenever this file builds. Siblings
  // can have a conflicting declaration for another platform.
  return {
    imports,
    bindings: new GoRouteBindings(root),
    hasMethod: (method: string) => local.methods.has(method) || shared?.methods.has(method),
    fields: (name: string) =>
      local.fields.has(name) ? local.fields.get(name) : shared?.fields.get(name),
    global: (name: string) =>
      local.globals.has(name) ? local.globals.get(name) : shared?.globals.get(name),
  };
}

function isKafkaReceiver(
  receiver: SyntaxNode,
  client: KafkaClient,
  context: ReturnType<typeof goTopicContext>,
) {
  const owner = receiver.childForFieldName('operand') ?? receiver;
  if (owner.type !== 'identifier') return false;
  const field = receiver.childForFieldName('field')?.text;
  const { bindings, imports } = context;
  const matches = (evidence: KafkaReceiver | null) => {
    if (!evidence) return false;
    if ('client' in evidence) return !field && evidence.client === client;
    const fields = context.fields(evidence.struct);
    if (field) return fields?.named.get(field) === client;
    const method = client === 'sarama' ? 'Consume' : 'SubscribeTopics';
    return !!fields?.embedded.has(client) && !context.hasMethod(evidence.struct + '.' + method);
  };
  const binding = bindings.lookup(owner);
  if (!binding) return matches(context.global(owner.text) ?? null);
  if (binding.type) return matches(receiverEvidence(binding.type, imports, bindings));
  return (
    binding.values.length > 0 &&
    binding.values.every((value) => matches(receiverEvidence(value, imports, bindings)))
  );
}

function bindGoTopics(shared?: TopicDeclarations) {
  const contexts = new WeakMap<Tree, ReturnType<typeof goTopicContext>>();
  return (value: SyntaxNode, captures: TopicCaptures) => {
    const receiver = captures.group ?? captures.subscriber ?? captures.readerPackage;
    if (receiver) {
      const tree = receiver.tree;
      let context = contexts.get(tree);
      if (!context) {
        context = goTopicContext(tree.rootNode, shared);
        contexts.set(tree, context);
      }
      if (captures.readerPackage) {
        const imported = context.imports.readers.has(receiver.text);
        if (!imported || context.bindings.lookup(receiver)) return null;
      } else {
        const client = captures.group ? 'sarama' : 'confluent';
        if (!isKafkaReceiver(receiver, client, context)) return null;
      }
    }
    return stringLiteral(value);
  };
}

export const decodeGoTopic = bindGoTopics();

/** Only packages with receiver calls need sibling facts. Keep names, never syntax nodes. */
export function prepareGoTopics(
  files: readonly string[],
  readFile: (file: string) => string | null,
  releaseTrees: () => Promise<void>,
) {
  const directories = new Map<string, string[]>();
  for (const file of files) {
    const dir = goPackageDir(file);
    const siblings = directories.get(dir) ?? [];
    siblings.push(file);
    directories.set(dir, siblings);
  }
  const decoders = new Map<string, typeof decodeGoTopic>();
  return async (file: string, source: string) => {
    if (!/\b(?:Consume|SubscribeTopics)\b/.test(source)) return;
    const dir = goPackageDir(file);
    const siblings = directories.get(dir);
    const name = inferGoPackageName(source);
    if (!name || !siblings || siblings.length < 2) return;
    const key = JSON.stringify([dir, name]);
    const cached = decoders.get(key);
    if (cached) return cached;
    const facts = newTopicDeclarations();
    await inSeries(siblings, async (sibling) => {
      const text = file === sibling ? source : readFile(sibling);
      if (
        !text ||
        !/\b(?:type|var|Consume|SubscribeTopics)\b/.test(text) ||
        inferGoPackageName(text) !== name
      ) {
        return;
      }
      await releaseTrees();
      try {
        const tree = parseSourceSafe(getGoParser(), text, undefined, undefined, sibling);
        collectTopicDeclarations(tree.rootNode, facts);
      } catch {
        // A malformed sibling supplies no type evidence.
      }
    });
    const decode = bindGoTopics(structuredClone(facts));
    decoders.set(key, decode);
    return decode;
  };
}
