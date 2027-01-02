import Python from 'tree-sitter-python';
import type { SyntaxNode } from 'tree-sitter';
import { compilePatterns, type LanguagePatterns } from '../tree-sitter-scanner.js';
import type { TopicMeta } from './types.js';

// The registered Python decoder rejects dynamic fields in any string segment.
const STATIC_STRING = '[(string) (concatenated_string)]';

function subscriptionBinding(statement: SyntaxNode, local: string) {
  if (statement.type === 'expression_statement') {
    const target = statement.firstNamedChild?.childForFieldName('left');
    return target?.text === local ? null : undefined;
  }
  if (statement.type !== 'import_from_statement' && statement.type !== 'import_statement') {
    return statement.childForFieldName('name')?.text === local ? null : undefined;
  }
  const module = statement.childForFieldName('module_name')?.text;
  for (const entry of statement.childrenForFieldName('name')) {
    const name = (entry.childForFieldName('name') ?? entry).text;
    if ((entry.childForFieldName('alias')?.text ?? name) === local)
      return module ? `${module}.${name}` : name;
  }
  return undefined;
}

function shadowsFactory(fn: SyntaxNode, local: string) {
  return fn.childForFieldName('parameters')?.namedChildren.some((param) => {
    const name =
      param.childForFieldName('name') ??
      (param.type === 'identifier' ? param : param.firstNamedChild);
    return name?.text === local;
  });
}

// Resolve only preceding bindings on the path from this use to the module.
// A local import, parameter or reassignment can hide an outer constructor.
function subscriptionTarget(name: SyntaxNode) {
  const local = name.text;
  for (let cur: SyntaxNode | null = name; cur; cur = cur.parent) {
    if (cur.type === 'function_definition' && shadowsFactory(cur, local)) return null;
    if (cur.parent?.type !== 'module' && cur.parent?.type !== 'block') continue;
    for (let prev = cur.previousNamedSibling; prev; prev = prev.previousNamedSibling) {
      const binding = subscriptionBinding(prev, local);
      if (binding !== undefined) return binding;
    }
  }
  return local;
}

function subscriptionFactory(value: SyntaxNode | null) {
  if (value?.type !== 'call') return false;
  const fn = value.childForFieldName('function');
  const name = fn?.childForFieldName('object') ?? fn;
  if (name?.type !== 'identifier') return false;
  const target = subscriptionTarget(name);
  if (!target) return false;
  const member = fn?.childForFieldName('attribute')?.text;
  const qualified = member ? `${target}.${member}` : target;
  return ['Consumer', 'KafkaConsumer', 'confluent_kafka.Consumer', 'kafka.KafkaConsumer'].includes(
    qualified,
  );
}

function subscriptionAssignment(statement: SyntaxNode, name: string) {
  for (let prev = statement.previousNamedSibling; prev; prev = prev.previousNamedSibling) {
    if (prev.type !== 'expression_statement') continue;
    const assignment = prev.firstNamedChild;
    if (assignment?.type !== 'assignment' || assignment.childForFieldName('left')?.text !== name)
      continue;
    return subscriptionFactory(assignment.childForFieldName('right'));
  }
  return undefined;
}

function kafkaReceiver(receiver: SyntaxNode) {
  if (receiver.type === 'call') return subscriptionFactory(receiver);
  // Looking only in the enclosing body avoids borrowing a consumer from
  // an unrelated function, a sibling branch, or a later assignment.
  for (let cursor: SyntaxNode | null = receiver; cursor; cursor = cursor.parent) {
    if (cursor.type === 'function_definition' || cursor.type === 'class_definition') break;
    if (cursor.parent?.type !== 'module' && cursor.parent?.type !== 'block') continue;
    const assigned = subscriptionAssignment(cursor, receiver.text);
    if (assigned !== undefined) return assigned;
  }
  // Preserve the conventional receiver when the constructor lives elsewhere.
  return (
    receiver.text === 'consumer' || receiver.childForFieldName('attribute')?.text === 'consumer'
  );
}

export function decodePythonTopic(decode: TopicMeta['decode']): TopicMeta['decode'] {
  return (value, captures) => {
    if (captures.subscriber && !kafkaReceiver(captures.subscriber)) return;
    return decode(value, captures);
  };
}

/**
 * Python topic extraction patterns.
 *
 * Detects kafka-python, confluent-kafka, pika (RabbitMQ), and nats-py
 * producer/consumer APIs:
 *   - `KafkaConsumer('topic', 'topic2', ...)`
 *   - `consumer.subscribe(['topic', 'topic2'], ...)`
 *   - `producer.send('topic', ...)` / `producer.produce('topic', ...)`
 *   - `channel.basic_consume(queue='xxx', ...)`
 *   - `channel.basic_publish(exchange='xxx', ...)`
 *   - `await nc.subscribe('topic')`
 *   - `await nc.publish('topic', ...)`
 *
 * Every query MUST bind `@value` to the topic literal node.
 */
const PYTHON_TOPIC_SPEC: LanguagePatterns<Omit<TopicMeta, 'decode'>> = {
  name: 'python-topic',
  language: Python,
  patterns: [
    {
      meta: {
        role: 'consumer',
        broker: 'kafka',
        confidence: 0.7,
        symbolName: 'KafkaConsumer',
      },
      query: `
        (call
          function: (identifier) @func (#eq? @func "KafkaConsumer")
          arguments: (argument_list ${STATIC_STRING} @value))
      `,
    },
    {
      meta: {
        role: 'consumer',
        broker: 'kafka',
        confidence: 0.7,
        allowsRegex: true,
        symbolName: 'consumer.subscribe',
      },
      query: `
        (call
          function: (attribute
            object: [(identifier) (attribute) (call)] @subscriber
            attribute: (identifier) @method (#eq? @method "subscribe"))
          arguments: [
            (argument_list . (comment)* . (list ${STATIC_STRING} @value))
            (argument_list (keyword_argument
              name: (identifier) @key (#eq? @key "topics")
              value: (list ${STATIC_STRING} @value)))
          ])
      `,
    },
    {
      meta: {
        role: 'provider',
        broker: 'kafka',
        confidence: 0.7,
        symbolName: 'producer.send',
      },
      query: `
        (call
          function: (attribute
            object: (identifier) @obj (#eq? @obj "producer")
            attribute: (identifier) @method (#match? @method "^(send|produce)$"))
          arguments: (argument_list . (string) @value))
      `,
    },
    {
      meta: {
        role: 'consumer',
        broker: 'rabbitmq',
        confidence: 0.7,
        symbolName: 'basic_consume',
      },
      query: `
        (call
          function: (attribute
            object: (identifier) @obj (#eq? @obj "channel")
            attribute: (identifier) @method (#eq? @method "basic_consume"))
          arguments: (argument_list
            (keyword_argument
              name: (identifier) @kw (#eq? @kw "queue")
              value: (string) @value)))
      `,
    },
    {
      meta: {
        role: 'provider',
        broker: 'rabbitmq',
        confidence: 0.7,
        symbolName: 'basic_publish',
      },
      query: `
        (call
          function: (attribute
            object: (identifier) @obj (#eq? @obj "channel")
            attribute: (identifier) @method (#eq? @method "basic_publish"))
          arguments: (argument_list
            (keyword_argument
              name: (identifier) @kw (#eq? @kw "exchange")
              value: (string) @value)))
      `,
    },
    {
      meta: {
        role: 'consumer',
        broker: 'nats',
        confidence: 0.75,
        symbolName: 'nc.subscribe',
      },
      query: `
        (call
          function: (attribute
            object: (identifier) @obj (#eq? @obj "nc")
            attribute: (identifier) @method (#eq? @method "subscribe"))
          arguments: (argument_list . (string) @value))
      `,
    },
    {
      meta: {
        role: 'provider',
        broker: 'nats',
        confidence: 0.75,
        symbolName: 'nc.publish',
      },
      query: `
        (call
          function: (attribute
            object: (identifier) @obj (#eq? @obj "nc")
            attribute: (identifier) @method (#eq? @method "publish"))
          arguments: (argument_list . (string) @value))
      `,
    },
  ],
};

export const PYTHON_TOPIC_PROVIDER = compilePatterns(PYTHON_TOPIC_SPEC);
