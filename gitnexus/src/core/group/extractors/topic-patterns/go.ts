import Go from 'tree-sitter-go';
import {
  compilePatterns,
  type LanguagePatterns,
  type PatternSpec,
} from '../tree-sitter-scanner.js';
import type { TopicMeta } from './types.js';

const TOPIC_ELEMENT =
  '(literal_element [(interpreted_string_literal) (raw_string_literal)] @value)';

// Both Kafka libraries carry the topic in a keyed struct literal.
function kafkaStruct(
  pkg: string,
  type: string,
  role: TopicMeta['role'],
  group = false,
): PatternSpec<Omit<TopicMeta, 'decode'>> {
  const names = type === 'ProducerMessage' || group ? type : `(${type}|${type}Config)`;
  const qualifier = group ? '@readerPackage' : `@pkg (#eq? @pkg "${pkg}")`;
  const qualified = `(qualified_type
    package: (package_identifier) ${qualifier}
    name: (type_identifier) @ty)`;
  const target = group ? `[${qualified} (type_identifier) @ty @readerPackage]` : qualified;
  const field = group ? 'GroupTopics' : 'Topic';
  const value = group
    ? `(literal_element (composite_literal body: (literal_value ${TOPIC_ELEMENT})))`
    : TOPIC_ELEMENT;
  return {
    meta: {
      role,
      broker: 'kafka',
      confidence: 0.75,
      symbolName: `${pkg}.${group ? 'Reader' : type}`,
    },
    query: `
      (composite_literal
        type: ${target} (#match? @ty "^${names}$")
        body: (literal_value
          (keyed_element
            (literal_element (identifier) @field (#eq? @field "${field}"))
            ${value})))
    `,
  };
}

/**
 * Go topic extraction patterns.
 *
 * Detects Sarama, segmentio/kafka-go, confluent-kafka-go and nats.go
 * producer/consumer APIs:
 *   - `X.ConsumePartition("topic", ...)`
 *   - `X.Consume(ctx, []string{"topic"}, handler)` (Sarama consumer group)
 *   - `X.SubscribeTopics([]string{"topic"}, ...)`
 *   - `sarama.ProducerMessage{Topic: "xxx"}`
 *   - `kafka.Writer{Topic: "xxx"}` / `kafka.WriterConfig{Topic: ...}`
 *   - `kafka.Reader{Topic: "xxx"}` / `kafka.ReaderConfig{Topic: ...}`
 *   - `kafka.ReaderConfig{GroupTopics: []string{"xxx"}}`
 *   - `nc.Subscribe("topic", ...)` / `js.Subscribe("topic", ...)`
 *   - `nc.Publish("topic", ...)` / `js.Publish("topic", ...)`
 *
 * Every query MUST bind `@value` to the topic literal node.
 * A comment is a node in the argument list too, so the list queries skip it.
 */
const GO_TOPIC_SPEC: LanguagePatterns<Omit<TopicMeta, 'decode'>> = {
  name: 'go-topic',
  language: Go,
  patterns: [
    {
      meta: {
        role: 'consumer',
        broker: 'kafka',
        confidence: 0.7,
        symbolName: 'ConsumePartition',
      },
      query: `
        (call_expression
          function: (selector_expression
            field: (field_identifier) @method (#eq? @method "ConsumePartition"))
          arguments: (argument_list . (interpreted_string_literal) @value))
      `,
    },
    {
      meta: {
        role: 'consumer',
        broker: 'kafka',
        confidence: 0.7,
        symbolName: 'ConsumerGroup.Consume',
      },
      query: `
        (call_expression
          function: (selector_expression
            operand: [(identifier) (selector_expression)] @group
            field: (field_identifier) @method (#eq? @method "Consume"))
          arguments: (argument_list
            . (comment)* . (_) @first (#not-match? @first "^/[/*]") . (comment)* .
            (composite_literal
              type: (slice_type element: (type_identifier) @ty (#eq? @ty "string"))
              body: (literal_value
                ${TOPIC_ELEMENT}))
            . (comment)* . (_) @handler (#not-match? @handler "^/[/*]")))
      `,
    },
    {
      meta: {
        role: 'consumer',
        broker: 'kafka',
        confidence: 0.75,
        allowsRegex: true,
        symbolName: 'SubscribeTopics',
      },
      query: `
        (call_expression
          function: (selector_expression
            operand: [(identifier) (selector_expression)] @subscriber
            field: (field_identifier) @method (#eq? @method "SubscribeTopics"))
          arguments: (argument_list . (comment)* .
            (composite_literal
              type: (slice_type element: (type_identifier) @ty (#eq? @ty "string"))
              body: (literal_value
                ${TOPIC_ELEMENT}))
            . (comment)* . (_) @callback (#not-match? @callback "^/[/*]")))
      `,
    },
    kafkaStruct('sarama', 'ProducerMessage', 'provider'),
    kafkaStruct('kafka', 'Writer', 'provider'),
    kafkaStruct('kafka', 'Reader', 'consumer'),
    kafkaStruct('kafka', 'ReaderConfig', 'consumer', true),
    {
      meta: {
        role: 'consumer',
        broker: 'nats',
        confidence: 0.8,
        symbolName: 'nc.Subscribe',
      },
      query: `
        (call_expression
          function: (selector_expression
            operand: (identifier) @obj (#match? @obj "^(nc|js)$")
            field: (field_identifier) @method (#match? @method "^[Ss]ubscribe$"))
          arguments: (argument_list . (interpreted_string_literal) @value))
      `,
    },
    {
      meta: {
        role: 'provider',
        broker: 'nats',
        confidence: 0.8,
        symbolName: 'nc.Publish',
      },
      query: `
        (call_expression
          function: (selector_expression
            operand: (identifier) @obj (#match? @obj "^(nc|js)$")
            field: (field_identifier) @method (#match? @method "^[Pp]ublish$"))
          arguments: (argument_list . (interpreted_string_literal) @value))
      `,
    },
  ],
};

export const GO_TOPIC_PROVIDER = compilePatterns(GO_TOPIC_SPEC);
