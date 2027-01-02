import type { SyntaxNode } from 'tree-sitter';
import Java from 'tree-sitter-java';
import { compilePatterns, type LanguagePatterns } from '../tree-sitter-scanner.js';
import type { TopicMeta } from './types.js';

// Java translates Unicode escapes before tokenising ordinary string escapes.
// Consume escaped backslashes in pairs so a literal \\u stays literal.
function decodeTopic(literal: SyntaxNode): string | null {
  const translated = literal.text.replace(/\\\\|\\u+([\da-fA-F]{4})/g, (raw, digits?: string) => {
    if (!digits) return raw;
    const unit = Number.parseInt(digits, 16);
    // Keep controls escaped for the JSON reader. A line break would make
    // the Java source invalid, so leave it for the reader to reject.
    if (unit < 32 && unit !== 10 && unit !== 13) return '\\u' + digits;
    return String.fromCodePoint(unit);
  });
  // Three-digit octal escapes must start with a digit below four.
  const source = translated.replace(
    /\\(\\|'|s|[0-3][0-7]{2}|[0-7]{1,2})/g,
    (match, escape: string) => {
      if (escape === '\\') return match;
      if (escape === "'") return "'";
      if (escape === 's') return ' ';
      return String.raw`\u${Number.parseInt(escape, 8).toString(16).padStart(4, '0')}`;
    },
  );
  try {
    const name: unknown = JSON.parse(source);
    return typeof name === 'string' ? name : null;
  } catch {
    return null;
  }
}

// Spring resolves expressions in listener annotations. Producer arguments are literal values.
function listenerTopic(literal: SyntaxNode): string | null {
  const name = decodeTopic(literal);
  return name && /[$#]\{/.test(name) ? null : name;
}

/**
 * Java topic extraction patterns.
 *
 * Detects Kafka and RabbitMQ (Spring conventions) producer/consumer APIs:
 *   - `@KafkaListener(topics = "xxx")` / `@KafkaListener(topics = {"xxx", "yyy"})`
 *   - `@RabbitListener(queues = "xxx")` / `@RabbitListener(queues = {"xxx", "yyy"})`
 *   - `kafkaTemplate.send("xxx", ...)`
 *   - `rabbitTemplate.convertAndSend("xxx", ...)`
 *
 * Every query MUST bind `@value` to the topic literal node.
 */
const JAVA_TOPIC_SPEC: LanguagePatterns<TopicMeta> = {
  name: 'java-topic',
  language: Java,
  patterns: [
    {
      meta: {
        decode: listenerTopic,
        role: 'consumer',
        broker: 'kafka',
        confidence: 0.8,
        symbolName: 'kafkaListener',
      },
      query: `
        (annotation
          name: (identifier) @name (#eq? @name "KafkaListener")
          arguments: (annotation_argument_list
            (element_value_pair
              key: (identifier) @key (#eq? @key "topics")
              value: [
                (string_literal) @value
                (element_value_array_initializer (string_literal) @value)
              ])))
      `,
    },
    {
      meta: {
        decode: listenerTopic,
        role: 'consumer',
        broker: 'rabbitmq',
        confidence: 0.8,
        symbolName: 'rabbitListener',
      },
      query: `
        (annotation
          name: (identifier) @name (#eq? @name "RabbitListener")
          arguments: (annotation_argument_list
            (element_value_pair
              key: (identifier) @key (#eq? @key "queues")
              value: [
                (string_literal) @value
                (element_value_array_initializer (string_literal) @value)
              ])))
      `,
    },
    {
      meta: {
        decode: decodeTopic,
        role: 'provider',
        broker: 'kafka',
        confidence: 0.8,
        symbolName: 'kafkaTemplate.send',
      },
      query: `
        (method_invocation
          object: (identifier) @obj (#eq? @obj "kafkaTemplate")
          name: (identifier) @method (#eq? @method "send")
          arguments: (argument_list . (string_literal) @value))
      `,
    },
    {
      meta: {
        decode: decodeTopic,
        role: 'provider',
        broker: 'rabbitmq',
        confidence: 0.8,
        symbolName: 'rabbitTemplate.convertAndSend',
      },
      query: `
        (method_invocation
          object: (identifier) @obj (#eq? @obj "rabbitTemplate")
          name: (identifier) @method (#eq? @method "convertAndSend")
          arguments: (argument_list . (string_literal) @value))
      `,
    },
  ],
};

export const JAVA_TOPIC_PROVIDER = compilePatterns(JAVA_TOPIC_SPEC);
