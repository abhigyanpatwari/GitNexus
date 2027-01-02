import type { SyntaxNode, Tree } from 'tree-sitter';
import { inSeries } from '../../../../lib/utils.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { stringLiteral } from '../../route-extractors/go-shared.js';
import {
  goBuildConstraintsMayOverlap,
  goFileBuildConstraint,
  type GoBuildConstraint,
} from './build-constraints.js';
import { goPackageDir, inferGoPackageName } from './package-clause.js';
import { getGoParser } from './query.js';
import { GoRouteBindings } from './route-bindings.js';

type KafkaClient = 'sarama' | 'confluent';
type KafkaFields = {
  named: Map<string, KafkaClient | null>;
  embedded: Set<KafkaClient>;
  alias?: KafkaClient;
};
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

type TopicVariant<T> = { build: GoBuildConstraint; value: T };

function addTopicFact<T>(facts: Map<string, T[]>, name: string, value: T) {
  const variants = facts.get(name) ?? [];
  variants.push(value);
  facts.set(name, variants);
}

function newTopicDeclarations() {
  return {
    fields: new Map<string, TopicVariant<KafkaFields>[]>(),
    methods: new Map<string, GoBuildConstraint[]>(),
    globals: new Map<string, TopicVariant<KafkaReceiver | null>[]>(),
  };
}

type TopicDeclarations = ReturnType<typeof newTopicDeclarations>;

function collectKafkaField(field: SyntaxNode, fields: KafkaFields, imports: KafkaImports) {
  const target = unwrappedType(field.childForFieldName('type'));
  if (!target) return;
  const client = imports.types.get(receiverName(target) ?? '');
  const names = field.childrenForFieldName('name');
  if (client && !names.length) {
    fields.named.set((target.childForFieldName('name') ?? target).text, client);
    fields.embedded.add(client);
  }
  for (const id of names) {
    // A named field shadows a promoted method even when the field is a function.
    if (client || id.text === 'Consume' || id.text === 'SubscribeTopics') {
      fields.named.set(id.text, client ?? null);
    }
  }
}

function collectKafkaFields(
  spec: SyntaxNode,
  imports: KafkaImports,
  facts: TopicDeclarations,
  build: GoBuildConstraint,
) {
  const name = spec.childForFieldName('name');
  const type = spec.childForFieldName('type');
  if (!name || !type || type.hasError) return;
  const fields: KafkaFields = { named: new Map(), embedded: new Set() };
  if (type.type === 'struct_type') {
    for (const field of type.firstNamedChild?.namedChildren ?? []) {
      collectKafkaField(field, fields, imports);
    }
  } else if (spec.type === 'type_alias') {
    const alias = receiverEvidence(type, imports);
    if (alias && 'client' in alias) fields.alias = alias.client;
  }
  addTopicFact(facts.fields, name.text, { build, value: fields });
}

function collectKafkaMethod(node: SyntaxNode, facts: TopicDeclarations, build: GoBuildConstraint) {
  const name = node.childForFieldName('name')?.text;
  if (name !== 'Consume' && name !== 'SubscribeTopics') return;
  const receiver = node
    .childForFieldName('receiver')
    ?.namedChildren.find((child) => child.type === 'parameter_declaration');
  const owner = unwrappedType(receiver?.childForFieldName('type') ?? null);
  if (owner) addTopicFact(facts.methods, owner.text + '.' + name, build);
}

function collectKafkaGlobals(
  spec: SyntaxNode,
  imports: KafkaImports,
  facts: TopicDeclarations,
  build: GoBuildConstraint,
) {
  const values = spec.childForFieldName('value')?.namedChildren;
  for (const [index, name] of spec.childrenForFieldName('name').entries()) {
    const node = spec.childForFieldName('type') ?? values?.[index] ?? null;
    const evidence = receiverEvidence(node, imports);
    addTopicFact(facts.globals, name.text, { build, value: evidence });
  }
}

function collectTopicDeclarations(
  root: SyntaxNode,
  facts: TopicDeclarations,
  build: GoBuildConstraint,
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
      case 'type_alias':
        collectKafkaFields(node, imports, facts, build);
        break;
      case 'method_declaration':
        collectKafkaMethod(node, facts, build);
        break;
      case 'var_spec':
        collectKafkaGlobals(node, imports, facts, build);
        break;
    }
  }
}

function goTopicContext(
  root: SyntaxNode,
  shared: TopicDeclarations | undefined,
  build: GoBuildConstraint,
) {
  const imports = kafkaImports(root);
  const local = newTopicDeclarations();
  collectTopicDeclarations(root, local, build, imports);
  // Test only referenced names, once per sibling constraint in this file.
  const eligibility = new Map<GoBuildConstraint, boolean>();
  const compatible = (other: GoBuildConstraint) => {
    const result = eligibility.get(other) ?? goBuildConstraintsMayOverlap(build, other);
    eligibility.set(other, result);
    return result;
  };
  const eligible = (variant: TopicVariant<unknown>) => compatible(variant.build);
  // A declaration in this file applies whenever this file builds. Siblings
  // can have a conflicting declaration for another platform.
  return {
    imports,
    bindings: new GoRouteBindings(root),
    hasMethod: (method: string) =>
      local.methods.has(method) || shared?.methods.get(method)?.some(compatible),
    fields: (name: string) => local.fields.get(name) ?? shared?.fields.get(name)?.filter(eligible),
    global: (name: string) =>
      local.globals.get(name) ?? shared?.globals.get(name)?.filter(eligible),
  };
}

function allAgree<T>(variants: TopicVariant<T>[] | undefined, matches: (value: T) => boolean) {
  return !!variants?.length && variants.every(({ value }) => matches(value));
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
    if (field) return allAgree(fields, (value) => value.named.get(field) === client);
    const method = client === 'sarama' ? 'Consume' : 'SubscribeTopics';
    return (
      !context.hasMethod(evidence.struct + '.' + method) &&
      allAgree(
        fields,
        (value) =>
          value.alias === client || (value.embedded.has(client) && !value.named.has(method)),
      )
    );
  };
  const binding = bindings.lookup(owner);
  if (!binding) return allAgree(context.global(owner.text), matches);
  if (binding.type) return matches(receiverEvidence(binding.type, imports, bindings));
  return (
    binding.values.length > 0 &&
    binding.values.every((value) => matches(receiverEvidence(value, imports, bindings)))
  );
}

function isKafkaReader(receiver: SyntaxNode, context: ReturnType<typeof goTopicContext>) {
  const qualifier = receiver.type === 'type_identifier' ? '.' : receiver.text;
  return context.imports.readers.has(qualifier) && !context.bindings.lookup(receiver);
}

function bindGoTopics(shared?: TopicDeclarations, build: GoBuildConstraint = null) {
  const contexts = new WeakMap<Tree, ReturnType<typeof goTopicContext>>();
  return (value: SyntaxNode, captures: TopicCaptures) => {
    const receiver = captures.group ?? captures.subscriber ?? captures.readerPackage;
    if (receiver) {
      const tree = receiver.tree;
      let context = contexts.get(tree);
      if (!context) {
        context = goTopicContext(tree.rootNode, shared, build);
        contexts.set(tree, context);
      }
      if (captures.readerPackage) {
        if (!isKafkaReader(receiver, context)) return null;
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
  const packages = new Map<string, TopicDeclarations>();
  return async (file: string, source: string) => {
    if (!/\b(?:Consume|SubscribeTopics)\b/.test(source)) return;
    const dir = goPackageDir(file);
    const siblings = directories.get(dir);
    const name = inferGoPackageName(source);
    if (!name || !siblings || siblings.length < 2) return;
    const key = JSON.stringify([dir, name]);
    const build = goFileBuildConstraint(file, source);
    const cached = packages.get(key);
    if (cached) return bindGoTopics(cached, build);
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
        collectTopicDeclarations(tree.rootNode, facts, goFileBuildConstraint(sibling, text));
      } catch {
        // A malformed sibling supplies no type evidence.
      }
    });
    const declarations = structuredClone(facts);
    packages.set(key, declarations);
    return bindGoTopics(declarations, build);
  };
}
