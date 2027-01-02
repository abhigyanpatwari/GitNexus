import Python from 'tree-sitter-python';
import type { SyntaxNode } from 'tree-sitter';
import { compilePatterns, type LanguagePatterns } from '../tree-sitter-scanner.js';
import type { TopicMeta } from './types.js';

// The registered Python decoder rejects dynamic fields in any string segment.
const STATIC_STRING = '[(string) (concatenated_string)]';

function subscriptionBinding(statement: SyntaxNode, local: string) {
  if (statement.type === 'expression_statement' || statement.type === 'for_statement') {
    const assignment = statement.type === 'for_statement' ? statement : statement.firstNamedChild;
    return targetBinds(assignment?.childForFieldName('left') ?? null, local) ? null : undefined;
  }
  if (statement.type !== 'import_from_statement' && statement.type !== 'import_statement') {
    return statement.childForFieldName('name')?.text === local ? null : undefined;
  }
  return importBinding(statement, local);
}

function importBinding(statement: SyntaxNode, local: string) {
  const module = statement.childForFieldName('module_name')?.text;
  for (const entry of statement.childrenForFieldName('name')) {
    const name = (entry.childForFieldName('name') ?? entry).text;
    const alias = entry.childForFieldName('alias')?.text;
    // An unaliased "import a.b" binds a, while "from a import b" binds b.
    const imported = !module && !alias ? name.split('.')[0] : name;
    if ((alias ?? imported) === local) return module ? `${module}.${name}` : imported;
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

function invokesSubscription(call: SyntaxNode, name: string, statement: SyntaxNode) {
  if (call.childForFieldName('function')?.text !== name) return false;
  const owner = call.closest(['function_definition', 'lambda']);
  return !owner || owner.startIndex < statement.startIndex;
}

function* priorStatements(start: SyntaxNode | null) {
  for (let prev = start; prev; prev = prev.previousNamedSibling) yield prev;
}

function* invocationPath(call: SyntaxNode, statement: SyntaxNode) {
  for (let node: SyntaxNode | null = call; node; node = node.parent) {
    if (node.id === statement.id || node.parent?.type === 'block') {
      yield* priorStatements(node.previousNamedSibling);
    }
    if (node.id === statement.id) return;
  }
}

// Defaults run in the enclosing scope when the function is defined.
function inFunctionBody(scope: SyntaxNode, use: SyntaxNode) {
  if (scope.type !== 'function_definition' && scope.type !== 'lambda') return false;
  const body = scope.childForFieldName('body');
  return body !== null && body.startIndex <= use.startIndex;
}

// A closure observes its outer bindings at each invocation. When no direct
// call is visible, use the enclosing block's final bindings.
function* subscriptionScope(statement: SyntaxNode, use: SyntaxNode) {
  const definition =
    statement.type === 'decorated_definition'
      ? statement.childForFieldName('definition')
      : statement;
  if (!definition || !inFunctionBody(definition, use)) {
    yield priorStatements(statement.previousNamedSibling);
    return;
  }
  const name = definition.childForFieldName('name')?.text;
  if (!name) return;
  let called = false;
  for (let next = statement.nextNamedSibling; next; next = next.nextNamedSibling) {
    for (const call of next.descendantsOfType('call')) {
      if (!invokesSubscription(call, name, next)) continue;
      called = true;
      yield invocationPath(call, next);
    }
    if (subscriptionBinding(next, name) !== undefined) break;
  }
  if (!called) yield priorStatements(statement.parent?.lastNamedChild ?? null);
}

function* subscriptionBindings<T>(
  statement: SyntaxNode,
  use: SyntaxNode,
  resolve: (node: SyntaxNode) => T | undefined,
) {
  const seen = new Set<number>();
  for (const path of subscriptionScope(statement, use)) {
    for (const prev of path) {
      if (seen.has(prev.id)) break;
      seen.add(prev.id);
      const binding = resolve(prev);
      if (binding === undefined) continue;
      yield binding;
      break;
    }
  }
}

function subscriptionShadowed(scope: SyntaxNode, name: SyntaxNode) {
  return (
    subscriptionLoop(scope, name) ||
    (inFunctionBody(scope, name) && shadowsFactory(scope, name.text))
  );
}

function* subscriptionTarget(name: SyntaxNode) {
  const local = name.text;
  for (let cur: SyntaxNode | null = name; cur; cur = cur.parent) {
    if (subscriptionShadowed(cur, name)) return;
    if (cur.parent?.type !== 'module' && cur.parent?.type !== 'block') continue;
    let found = false;
    for (const binding of subscriptionBindings(cur, name, (prev) =>
      subscriptionBinding(prev, local),
    )) {
      found = true;
      if (binding) yield binding;
    }
    if (found) return;
  }
  yield local;
}

function subscriptionFactory(value: SyntaxNode | null) {
  if (value?.type !== 'call') return false;
  const fn = value.childForFieldName('function');
  const name = fn?.childForFieldName('object') ?? fn;
  if (name?.type !== 'identifier') return false;
  const member = fn?.childForFieldName('attribute')?.text;
  for (const target of subscriptionTarget(name)) {
    const qualified = member ? `${target}.${member}` : target;
    if (
      ['Consumer', 'KafkaConsumer', 'confluent_kafka.Consumer', 'kafka.KafkaConsumer'].includes(
        qualified,
      )
    )
      return true;
  }
  return false;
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
  const assignments = subscriptionBindings(statement, receiver, (prev) => {
    if (subscriptionLoop(prev, receiver)) return false;
    if (prev.type === 'import_statement' || prev.type === 'import_from_statement')
      return importBinding(prev, receiver.text) === undefined ? undefined : false;
    if (prev.type !== 'expression_statement') return;
    const assignment = prev.firstNamedChild;
    if (
      assignment?.type !== 'assignment' ||
      !targetBinds(assignment.childForFieldName('left'), receiver.text)
    )
      return;
    return subscriptionFactory(assignment.childForFieldName('right'));
  });
  let assigned: boolean | undefined;
  for (const kafka of assignments) {
    if (kafka) return true;
    assigned = false;
  }
  return assigned;
}

function kafkaReceiver(receiver: SyntaxNode) {
  if (receiver.type === 'call') return subscriptionFactory(receiver);
  // Follow enclosing functions and the module, but never borrow a consumer
  // through a local parameter, loop variable, or sibling branch.
  for (let cursor: SyntaxNode | null = receiver; cursor; cursor = cursor.parent) {
    if (subscriptionShadowed(cursor, receiver)) return false;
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
