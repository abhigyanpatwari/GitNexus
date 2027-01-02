import type { SyntaxNode } from 'tree-sitter';
import { prototypePropertyKey } from '../../../ingestion/utils/ecmascript-literals.js';
import { staticString } from '../ecmascript-bindings.js';
import JavaScript from 'tree-sitter-javascript';
import TypeScript from 'tree-sitter-typescript';
import {
  compilePatterns,
  type LanguagePatterns,
  type PatternSpec,
} from '../tree-sitter-scanner.js';
import type { TopicMeta } from './types.js';

function staticTopic(value: SyntaxNode): string | null {
  return value.hasError ? null : staticString(value);
}

function optionKey(node: SyntaxNode): string | null {
  if (node.type !== 'computed_property_name') return prototypePropertyKey(node.text);
  const value = node.namedChildren.find((child) => !child.isExtra);
  if (value?.type !== 'string' && value?.type !== 'template_string') return null;
  return staticTopic(value);
}

function spreadSource(option: SyntaxNode) {
  let source = option.namedChildren.find((child) => !child.isExtra);
  while (source?.type === 'parenthesized_expression')
    source = source.namedChildren.find((child) => !child.isExtra);
  return source?.type === 'object' ? source : null;
}

// Walk in reverse evaluation order. An unknown spread or computed key can
// replace any earlier value, including one in an enclosing options object.
function* topicProperties(options: SyntaxNode) {
  const pending = options.namedChildren.slice();
  for (let option = pending.pop(); option; option = pending.pop()) {
    if (option.type === 'spread_element') {
      const source = spreadSource(option);
      if (!source) return;
      for (const child of source.namedChildren) pending.push(child);
      continue;
    }
    yield option;
  }
}

function effectiveTopicValue(options: SyntaxNode, key: string): SyntaxNode | null {
  for (const option of topicProperties(options)) {
    const property =
      option.type === 'shorthand_property_identifier'
        ? option
        : (option.childForFieldName('key') ?? option.childForFieldName('name'));
    if (!property) continue;
    const name = optionKey(property);
    if (name === null) return null;
    if (name === key) return option.childForFieldName('value');
  }
  return null;
}

function kafkaOptions(options: SyntaxNode, key: 'topic' | 'topics') {
  const value = effectiveTopicValue(options, key);
  if (!value) return null;
  if (key === 'topic') return staticTopic(value);
  if (value.type !== 'array') return null;
  return value.namedChildren.map(staticTopic).filter((name) => name !== null);
}

/**
 * Node.js / TypeScript topic extraction patterns.
 *
 * Detects kafkajs, amqplib (RabbitMQ), and nats.js producer/consumer APIs:
 *   - `producer.send({ topic: 'xxx', ... })` (kafkajs)
 *   - `consumer.subscribe({ topic: 'xxx', ... })` (kafkajs)
 *   - `consumer.subscribe({ topics: ['xxx', 'yyy'], ... })` (kafkajs 2)
 *   - `channel.consume("queue", ...)` / `channel.publish(...)` / `channel.sendToQueue(...)`
 *   - `nc.subscribe("topic")` / `js.subscribe("topic")`
 *   - `nc.publish("topic", ...)` / `js.publish("topic", ...)`
 *
 * The JavaScript and TypeScript tree-sitter grammars share node type
 * names for every construct we query here, so the pattern sources are
 * defined once and compiled against each grammar variant. We export three
 * providers because Parser.Query objects are NOT portable across grammar
 * instances — `.js` files use the JavaScript grammar, `.ts` uses
 * TypeScript.typescript, and `.tsx` uses TypeScript.tsx.
 *
 * Bind `@value` to the topic literal or Kafka options object.
 */
function kafkaTopic(role: TopicMeta['role'], key: 'topic' | 'topics'): PatternSpec<TopicMeta> {
  const [object, property] = role === 'provider' ? ['producer', 'send'] : ['consumer', 'subscribe'];
  return {
    meta: {
      role,
      broker: 'kafka',
      confidence: 0.8,
      symbolName: `${object}.${property}`,
      decode: (node) => kafkaOptions(node, key),
    },
    query: `
      (call_expression
        function: (member_expression
          object: (identifier) @obj (#eq? @obj "${object}")
          property: (property_identifier) @prop (#eq? @prop "${property}"))
        arguments: (arguments . (comment)* . (object) @value))
    `,
  };
}

const NODE_TOPIC_PATTERNS: PatternSpec<TopicMeta>[] = [
  kafkaTopic('provider', 'topic'),
  kafkaTopic('consumer', 'topic'),
  kafkaTopic('consumer', 'topics'),
  {
    meta: {
      decode: staticTopic,
      role: 'consumer',
      broker: 'rabbitmq',
      confidence: 0.8,
      symbolName: 'channel.consume',
    },
    query: `
      (call_expression
        function: (member_expression
          object: (identifier) @obj (#eq? @obj "channel")
          property: (property_identifier) @prop (#eq? @prop "consume"))
        arguments: (arguments . [(string) (template_string)] @value))
    `,
  },
  {
    meta: {
      decode: staticTopic,
      role: 'provider',
      broker: 'rabbitmq',
      confidence: 0.8,
      symbolName: 'channel.publish',
    },
    query: `
      (call_expression
        function: (member_expression
          object: (identifier) @obj (#eq? @obj "channel")
          property: (property_identifier) @prop (#eq? @prop "publish"))
        arguments: (arguments . [(string) (template_string)] @value))
    `,
  },
  {
    meta: {
      decode: staticTopic,
      role: 'provider',
      broker: 'rabbitmq',
      confidence: 0.8,
      symbolName: 'channel.sendToQueue',
    },
    query: `
      (call_expression
        function: (member_expression
          object: (identifier) @obj (#eq? @obj "channel")
          property: (property_identifier) @prop (#eq? @prop "sendToQueue"))
        arguments: (arguments . [(string) (template_string)] @value))
    `,
  },
  {
    meta: {
      decode: staticTopic,
      role: 'consumer',
      broker: 'nats',
      confidence: 0.8,
      symbolName: 'nc.subscribe',
    },
    query: `
      (call_expression
        function: (member_expression
          object: (identifier) @obj (#match? @obj "^(nc|js)$")
          property: (property_identifier) @prop (#match? @prop "^[Ss]ubscribe$"))
        arguments: (arguments . [(string) (template_string)] @value))
    `,
  },
  {
    meta: {
      decode: staticTopic,
      role: 'provider',
      broker: 'nats',
      confidence: 0.8,
      symbolName: 'nc.publish',
    },
    query: `
      (call_expression
        function: (member_expression
          object: (identifier) @obj (#match? @obj "^(nc|js)$")
          property: (property_identifier) @prop (#match? @prop "^[Pp]ublish$"))
        arguments: (arguments . [(string) (template_string)] @value))
    `,
  },
];

const JAVASCRIPT_TOPIC_SPEC: LanguagePatterns<TopicMeta> = {
  name: 'javascript-topic',
  language: JavaScript,
  patterns: NODE_TOPIC_PATTERNS,
};

const TYPESCRIPT_TOPIC_SPEC: LanguagePatterns<TopicMeta> = {
  name: 'typescript-topic',
  language: TypeScript.typescript,
  patterns: NODE_TOPIC_PATTERNS,
};

const TSX_TOPIC_SPEC: LanguagePatterns<TopicMeta> = {
  name: 'tsx-topic',
  language: TypeScript.tsx,
  patterns: NODE_TOPIC_PATTERNS,
};

export const JAVASCRIPT_TOPIC_PROVIDER = compilePatterns(JAVASCRIPT_TOPIC_SPEC);
export const TYPESCRIPT_TOPIC_PROVIDER = compilePatterns(TYPESCRIPT_TOPIC_SPEC);
export const TSX_TOPIC_PROVIDER = compilePatterns(TSX_TOPIC_SPEC);
