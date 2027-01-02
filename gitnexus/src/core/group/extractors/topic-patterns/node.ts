import type { SyntaxNode } from 'tree-sitter';
import {
  decodeStringLiteral,
  prototypePropertyKey,
} from '../../../ingestion/utils/ecmascript-literals.js';
import JavaScript from 'tree-sitter-javascript';
import TypeScript from 'tree-sitter-typescript';
import {
  compilePatterns,
  type LanguagePatterns,
  type PatternSpec,
} from '../tree-sitter-scanner.js';
import type { TopicMeta } from './types.js';

function staticTopic(value: SyntaxNode): string | null {
  if (value.hasError || value.namedChildren.some((part) => part.type === 'template_substitution'))
    return null;
  return decodeStringLiteral(value.text);
}

function optionKey(node: SyntaxNode): string | null {
  if (node.type !== 'computed_property_name') return prototypePropertyKey(node.text);
  const value = node.namedChildren.find((child) => !child.isExtra);
  if (value?.type !== 'string' && value?.type !== 'template_string') return null;
  return staticTopic(value);
}

function overridesTopic(node: SyntaxNode, key: string): boolean {
  const pending = [node];
  while (pending.length) {
    const option = pending.pop();
    if (!option) break;
    if (option.type === 'spread_element') {
      const source = option.namedChildren.find((child) => !child.isExtra);
      if (source?.type !== 'object') return true;
      pending.push(...source.namedChildren);
      continue;
    }
    const property =
      option.type === 'shorthand_property_identifier'
        ? option
        : (option.childForFieldName('key') ?? option.childForFieldName('name'));
    if (!property) continue;
    const name = optionKey(property);
    if (name === key || name === null) return true;
  }
  return false;
}

function effectiveKey(node: SyntaxNode, key: string) {
  if (optionKey(node) !== key) return false;
  // A later property can overwrite the pair inside its object or overwrite
  // the spread itself in the enclosing subscription options.
  for (let pair = node.parent; pair; pair = pair.parent?.parent ?? null) {
    for (let next = pair.nextNamedSibling; next; next = next.nextNamedSibling) {
      if (overridesTopic(next, key)) return false;
    }
    if (pair.parent?.parent?.type !== 'spread_element') break;
  }
  return true;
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
 * Every query MUST bind `@value` to the topic literal node.
 */
function kafkaTopic(role: TopicMeta['role'], key: 'topic' | 'topics'): PatternSpec<TopicMeta> {
  const [object, property] = role === 'provider' ? ['producer', 'send'] : ['consumer', 'subscribe'];
  const literal = '[(string) (template_string)] @value';
  const value = key === 'topics' ? `(array ${literal})` : literal;
  const pair = `(pair key: [(property_identifier) (string) (computed_property_name)] @key value: ${value})`;
  return {
    meta: {
      role,
      broker: 'kafka',
      confidence: 0.8,
      symbolName: `${object}.${property}`,
      decode: (node, captures) => (effectiveKey(captures.key, key) ? staticTopic(node) : null),
    },
    query: `
      (call_expression
        function: (member_expression
          object: (identifier) @obj (#eq? @obj "${object}")
          property: (property_identifier) @prop (#eq? @prop "${property}"))
        arguments: (arguments
          (object [${pair} (spread_element (object ${pair}))])))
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
