import type { SyntaxNode } from 'tree-sitter';
import Java from 'tree-sitter-java';
import { compilePatterns, type LanguagePatterns } from '../tree-sitter-scanner.js';
import type { TopicMeta } from './types.js';

// Java removes incidental indentation before processing escapes. A closing
// delimiter on its own line also limits how much indentation can be removed.
function textBlockBody(source: string): string | null {
  const opening = /^"""[ \t\f]*(?:\r\n?|\n)/.exec(source);
  if (!opening || !source.endsWith('"""')) return null;
  const lines = source.slice(opening[0].length, -3).split(/\r\n?|\n/);
  let indent = Infinity;
  for (const [i, line] of lines.entries()) {
    const width = line.length - line.trimStart().length;
    if (width < line.length || i === lines.length - 1) indent = Math.min(indent, width);
  }
  return lines.map((line) => line.slice(indent).trimEnd()).join('\n');
}

function quoteTextBlock(body: string) {
  // Preserve escape pairs so only an unpaired backslash continues a line.
  const escaped = body.replaceAll(/\\[\s\S]|["\n]/g, (token) => {
    if (token === '\\\n') return '';
    if (token === '\n') return String.raw`\n`;
    if (token === '"') return String.raw`\"`;
    return token;
  });
  return '"' + escaped + '"';
}

// Java translates Unicode escapes before tokenising ordinary string escapes.
// Consume escaped backslashes in pairs so a literal \\u stays literal.
function decodeTopic(literal: SyntaxNode): string | null {
  const translated = literal.text.replace(/\\\\|\\u+([\da-fA-F]{4})/g, (raw, digits?: string) => {
    if (!digits) return raw;
    return String.fromCodePoint(Number.parseInt(digits, 16));
  });
  const block = translated.startsWith('"""');
  const content = block ? textBlockBody(translated) : translated;
  if (content === null) return null;
  // Three-digit octal escapes must start with a digit below four.
  const source = content.replace(
    /\\(\\|'|s|[0-3][0-7]{2}|[0-7]{1,2})/g,
    (match, escape: string) => {
      if (escape === '\\') return match;
      if (escape === "'") return "'";
      if (escape === 's') return ' ';
      return String.raw`\u${Number.parseInt(escape, 8).toString(16).padStart(4, '0')}`;
    },
  );
  try {
    const quoted = block ? quoteTextBlock(source) : source;
    const name: unknown = JSON.parse(escapeLiteralControls(quoted));
    return typeof name === 'string' ? name : null;
  } catch {
    return null;
  }
}

// Java allows raw controls other than CR and LF in a string literal, while
// the JSON reader requires their escaped spelling.
function escapeLiteralControls(source: string) {
  let result = '';
  for (const char of source) {
    const unit = char.codePointAt(0) ?? 0;
    result +=
      unit < 32 && unit !== 10 && unit !== 13
        ? String.raw`\u${unit.toString(16).padStart(4, '0')}`
        : char;
  }
  return result;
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
