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

// A closure observes its outer bindings at invocation. When no direct call
// is visible, use the enclosing block's final bindings.
function subscriptionScope(statement: SyntaxNode) {
  const definition =
    statement.type === 'decorated_definition'
      ? statement.childForFieldName('definition')
      : statement;
  if (definition?.type !== 'function_definition') return statement.previousNamedSibling;
  const name = definition.childForFieldName('name')?.text;
  for (let next = statement.nextNamedSibling; next; next = next.nextNamedSibling) {
    const call = next.firstNamedChild;
    if (call?.type === 'call' && call.childForFieldName('function')?.text === name)
      return next.previousNamedSibling;
  }
  return statement.parent?.lastNamedChild ?? null;
}

function subscriptionTarget(name: SyntaxNode) {
  const local = name.text;
  for (let cur: SyntaxNode | null = name; cur; cur = cur.parent) {
    if (cur.type === 'function_definition' && shadowsFactory(cur, local)) return null;
    if (cur.parent?.type !== 'module' && cur.parent?.type !== 'block') continue;
    for (let prev = subscriptionScope(cur); prev; prev = prev.previousNamedSibling) {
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

function targetBinds(target: SyntaxNode | null, name: string): boolean {
  if (!target) return false;
  if (target.text === name) return true;
  return (
    target.type.includes('pattern') && target.namedChildren.some((part) => targetBinds(part, name))
  );
}

function subscriptionLoop(loop: SyntaxNode, receiver: SyntaxNode) {
  if (loop.type !== 'for_statement') return false;
  const body = loop.childForFieldName('body');
  // The iterable is evaluated before the loop assigns its target.
  return (
    body &&
    body.startIndex <= receiver.startIndex &&
    targetBinds(loop.childForFieldName('left'), receiver.text)
  );
}

function subscriptionAssignment(statement: SyntaxNode, receiver: SyntaxNode) {
  for (let prev = subscriptionScope(statement); prev; prev = prev.previousNamedSibling) {
    if (subscriptionLoop(prev, receiver)) return false;
    if (prev.type !== 'expression_statement') continue;
    const assignment = prev.firstNamedChild;
    if (
      assignment?.type !== 'assignment' ||
      !targetBinds(assignment.childForFieldName('left'), receiver.text)
    )
      continue;
    return subscriptionFactory(assignment.childForFieldName('right'));
  }
  return undefined;
}

function kafkaReceiver(receiver: SyntaxNode) {
  if (receiver.type === 'call') return subscriptionFactory(receiver);
  // Follow enclosing functions and the module, but never borrow a consumer
  // through a local parameter, loop variable, or sibling branch.
  for (let cursor: SyntaxNode | null = receiver; cursor; cursor = cursor.parent) {
    if (subscriptionLoop(cursor, receiver)) return false;
    if (cursor.type === 'function_definition' && shadowsFactory(cursor, receiver.text))
      return false;
    if (cursor.parent?.type !== 'module' && cursor.parent?.type !== 'block') continue;
    const assigned = subscriptionAssignment(cursor, receiver);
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
