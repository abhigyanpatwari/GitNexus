import Go from 'tree-sitter-go';
import { compilePatterns, type LanguagePatterns } from '../tree-sitter-scanner.js';
import type { TopicMeta } from './types.js';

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
const GO_TOPIC_SPEC: LanguagePatterns<TopicMeta> = {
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
            field: (field_identifier) @method (#eq? @method "Consume"))
          arguments: (argument_list
            . (comment)* . (_) @first (#not-match? @first "^/[/*]") . (comment)* .
            (composite_literal
              type: (slice_type element: (type_identifier) @ty (#eq? @ty "string"))
              body: (literal_value
                (literal_element (interpreted_string_literal) @value)))))
      `,
    },
    {
      meta: {
        role: 'consumer',
        broker: 'kafka',
        confidence: 0.75,
        symbolName: 'SubscribeTopics',
      },
      query: `
        (call_expression
          function: (selector_expression
            field: (field_identifier) @method (#eq? @method "SubscribeTopics"))
          arguments: (argument_list . (comment)* .
            (composite_literal
              body: (literal_value
                (literal_element (interpreted_string_literal) @value)))))
      `,
    },
    {
      meta: {
        role: 'provider',
        broker: 'kafka',
        confidence: 0.75,
        symbolName: 'sarama.ProducerMessage',
      },
      query: `
        (composite_literal
          type: (qualified_type
            package: (package_identifier) @pkg (#eq? @pkg "sarama")
            name: (type_identifier) @ty (#eq? @ty "ProducerMessage"))
          body: (literal_value
            (keyed_element
              (literal_element (identifier) @field (#eq? @field "Topic"))
              (literal_element (interpreted_string_literal) @value))))
      `,
    },
    {
      meta: {
        role: 'provider',
        broker: 'kafka',
        confidence: 0.75,
        symbolName: 'kafka.Writer',
      },
      query: `
        (composite_literal
          type: (qualified_type
            package: (package_identifier) @pkg (#eq? @pkg "kafka")
            name: (type_identifier) @ty (#match? @ty "^(Writer|WriterConfig)$"))
          body: (literal_value
            (keyed_element
              (literal_element (identifier) @field (#eq? @field "Topic"))
              (literal_element (interpreted_string_literal) @value))))
      `,
    },
    {
      meta: {
        role: 'consumer',
        broker: 'kafka',
        confidence: 0.75,
        symbolName: 'kafka.Reader',
      },
      query: `
        (composite_literal
          type: (qualified_type
            package: (package_identifier) @pkg (#eq? @pkg "kafka")
            name: (type_identifier) @ty (#match? @ty "^(Reader|ReaderConfig)$"))
          body: (literal_value
            (keyed_element
              (literal_element (identifier) @field (#eq? @field "Topic"))
              (literal_element (interpreted_string_literal) @value))))
      `,
    },
    {
      meta: {
        role: 'consumer',
        broker: 'kafka',
        confidence: 0.75,
        symbolName: 'kafka.Reader',
      },
      query: `
        (composite_literal
          type: (qualified_type
            package: (package_identifier) @pkg (#eq? @pkg "kafka")
            name: (type_identifier) @ty (#eq? @ty "ReaderConfig"))
          body: (literal_value
            (keyed_element
              (literal_element (identifier) @field (#eq? @field "GroupTopics"))
              (literal_element
                (composite_literal
                  body: (literal_value
                    (literal_element (interpreted_string_literal) @value)))))))
      `,
    },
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
