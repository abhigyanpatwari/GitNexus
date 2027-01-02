import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { TopicExtractor } from '../../../src/core/group/extractors/topic-extractor.js';
import type { RepoHandle } from '../../../src/core/group/types.js';

describe('TopicExtractor', () => {
  let tmpDir: string;
  let extractor: TopicExtractor;

  beforeEach(() => {
    tmpDir = path.join(os.tmpdir(), `gitnexus-topic-${Date.now()}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    extractor = new TopicExtractor();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeFile(relPath: string, content: string): void {
    const full = path.join(tmpDir, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }

  const makeRepo = (repoPath: string): RepoHandle => ({
    id: 'test-repo',
    path: 'test/app',
    repoPath,
    storagePath: path.join(repoPath, '.gitnexus'),
  });

  // #4851: glob does not walk `**` into a link, so a repository registered
  // through a Windows junction (or a symlinked root) must still be scanned.
  it('finds the same contracts through a linked repository root', async () => {
    writeFile(
      'src/consumer.ts',
      "await consumer.subscribe({ topic: 'order.placed', fromBeginning: true });",
    );
    const linked = `${tmpDir}-link`;
    fs.symlinkSync(tmpDir, linked, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      const direct = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      const viaLink = await extractor.extract(null, linked, makeRepo(linked));
      expect(direct.length).toBeGreaterThan(0);
      expect(viaLink.map((c) => c.contractId).sort()).toEqual(
        direct.map((c) => c.contractId).sort(),
      );
    } finally {
      fs.rmSync(linked, { force: true });
    }
  });

  describe('Kafka — Node', () => {
    it('test_extract_kafkajs_subscribe_returns_consumer', async () => {
      writeFile(
        'src/consumer.ts',
        `await consumer.subscribe({ topic: 'order.placed', fromBeginning: true });`,
      );

      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      const consumers = contracts.filter((c) => c.role === 'consumer');

      expect(consumers).toHaveLength(1);
      expect(consumers[0].contractId).toBe('topic::order.placed');
      expect(consumers[0].meta.broker).toBe('kafka');
    });

    it('test_extract_kafkajs_producer_send_returns_producer', async () => {
      writeFile(
        'src/producer.ts',
        `await producer.send({ topic: 'order.placed', messages: [{ value: JSON.stringify(order) }] });`,
      );

      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      const producers = contracts.filter((c) => c.role === 'provider');

      expect(producers).toHaveLength(1);
      expect(producers[0].contractId).toBe('topic::order.placed');
    });
  });

  describe('KafkaJS consumer run', () => {
    it('test_extract_kafkajs_consumer_run_eachmessage_returns_consumer', async () => {
      writeFile(
        'src/consumer.ts',
        `await consumer.subscribe({ topic: 'user.logged-in' });
await consumer.run({ eachMessage: async () => {} });`,
      );

      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      const consumers = contracts.filter((c) => c.role === 'consumer');

      expect(consumers).toHaveLength(1);
      expect(consumers[0].contractId).toBe('topic::user.logged-in');
      expect(consumers[0].meta.broker).toBe('kafka');
    });
  });

  describe('RabbitMQ — Node', () => {
    it('test_extract_amqplib_consume_returns_consumer', async () => {
      writeFile(
        'src/worker.ts',
        `channel.consume("task-queue", (msg) => {
  console.log(msg.content.toString());
});`,
      );

      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      const consumers = contracts.filter((c) => c.role === 'consumer');

      expect(consumers).toHaveLength(1);
      expect(consumers[0].contractId).toBe('topic::task-queue');
      expect(consumers[0].meta.broker).toBe('rabbitmq');
    });

    it('test_extract_amqplib_publish_returns_producer', async () => {
      writeFile(
        'src/publisher.ts',
        `channel.publish("events", "user.signup", Buffer.from(JSON.stringify(data)));`,
      );

      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      const producers = contracts.filter((c) => c.role === 'provider');

      expect(producers).toHaveLength(1);
      expect(producers[0].contractId).toBe('topic::events');
      expect(producers[0].meta.broker).toBe('rabbitmq');
    });

    it('test_extract_amqplib_sendToQueue_returns_producer', async () => {
      writeFile('src/sender.ts', `channel.sendToQueue("job-queue", Buffer.from(msg));`);

      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      const producers = contracts.filter((c) => c.role === 'provider');

      expect(producers).toHaveLength(1);
      expect(producers[0].contractId).toBe('topic::job-queue');
    });
  });

  describe('JetStream', () => {
    it('test_extract_jetstream_publish_returns_provider', async () => {
      writeFile('src/stream.go', `js.Publish("orders.created", payload)`);

      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      const producers = contracts.filter((c) => c.role === 'provider');

      expect(producers).toHaveLength(1);
      expect(producers[0].contractId).toBe('topic::orders.created');
      expect(producers[0].meta.broker).toBe('nats');
    });

    it('test_extract_jetstream_subscribe_returns_consumer', async () => {
      writeFile('src/stream.go', `js.Subscribe("orders.created", handler)`);

      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      const consumers = contracts.filter((c) => c.role === 'consumer');

      expect(consumers).toHaveLength(1);
      expect(consumers[0].contractId).toBe('topic::orders.created');
      expect(consumers[0].meta.broker).toBe('nats');
    });
  });

  describe('Python NATS', () => {
    it('test_extract_python_nats_subscribe_returns_consumer', async () => {
      writeFile(
        'src/subscriber.py',
        `nc = await nats.connect()
await nc.subscribe("orders.created", cb=handler)`,
      );

      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      const consumers = contracts.filter((c) => c.role === 'consumer');

      expect(consumers).toHaveLength(1);
      expect(consumers[0].contractId).toBe('topic::orders.created');
      expect(consumers[0].meta.broker).toBe('nats');
    });

    it('test_extract_python_nats_publish_returns_provider', async () => {
      writeFile(
        'src/publisher.py',
        `nc = await nats.connect()
await nc.publish("orders.created", payload)`,
      );

      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      const producers = contracts.filter((c) => c.role === 'provider');

      expect(producers).toHaveLength(1);
      expect(producers[0].contractId).toBe('topic::orders.created');
      expect(producers[0].meta.broker).toBe('nats');
    });
  });

  describe('NATS', () => {
    it('test_extract_nats_subscribe_go_returns_consumer', async () => {
      writeFile(
        'cmd/sub.go',
        `package main
nc, _ := nats.Connect(nats.DefaultURL)
nc.Subscribe("updates.weather", func(m *nats.Msg) {
    fmt.Println(string(m.Data))
})`,
      );

      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      const consumers = contracts.filter((c) => c.role === 'consumer');

      expect(consumers).toHaveLength(1);
      expect(consumers[0].contractId).toBe('topic::updates.weather');
      expect(consumers[0].meta.broker).toBe('nats');
    });

    it('test_extract_nats_publish_go_returns_producer', async () => {
      writeFile(
        'cmd/pub.go',
        `package main
nc, _ := nats.Connect(nats.DefaultURL)
nc.Publish("updates.weather", []byte("sunny"))`,
      );

      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      const producers = contracts.filter((c) => c.role === 'provider');

      expect(producers).toHaveLength(1);
      expect(producers[0].contractId).toBe('topic::updates.weather');
    });

    it('test_extract_nats_subscribe_node_returns_consumer', async () => {
      writeFile(
        'src/sub.ts',
        `const sub = nc.subscribe("events.order");
for await (const msg of sub) { process(msg); }`,
      );

      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      const consumers = contracts.filter((c) => c.role === 'consumer');

      expect(consumers).toHaveLength(1);
      expect(consumers[0].contractId).toBe('topic::events.order');
    });

    it('test_extract_nats_publish_node_returns_producer', async () => {
      writeFile('src/pub.ts', `nc.publish("events.order", sc.encode(JSON.stringify(order)));`);

      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      const producers = contracts.filter((c) => c.role === 'provider');

      expect(producers).toHaveLength(1);
      expect(producers[0].contractId).toBe('topic::events.order');
    });
  });

  describe('Kafka — Go', () => {
    it('test_extract_sarama_consume_returns_consumer', async () => {
      writeFile(
        'internal/consumer.go',
        `package consumer
partConsumer, _ := consumer.ConsumePartition("inventory.update", 0, sarama.OffsetNewest)`,
      );

      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      const consumers = contracts.filter((c) => c.role === 'consumer');

      expect(consumers).toHaveLength(1);
      expect(consumers[0].contractId).toBe('topic::inventory.update');
      expect(consumers[0].meta.broker).toBe('kafka');
    });

    it('test_extract_sarama_sync_producer_returns_provider', async () => {
      writeFile(
        'internal/publisher.go',
        `package publisher
producer, _ := sarama.NewSyncProducer(brokers, cfg)
producer.SendMessage(&sarama.ProducerMessage{Topic: "inventory.update"})`,
      );

      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      const producers = contracts.filter((c) => c.role === 'provider');

      expect(producers).toHaveLength(1);
      expect(producers[0].contractId).toBe('topic::inventory.update');
      expect(producers[0].meta.broker).toBe('kafka');
    });

    it('test_extract_sarama_async_producer_returns_provider', async () => {
      writeFile(
        'internal/publisher.go',
        `package publisher
producer, _ := sarama.NewAsyncProducer(brokers, cfg)
producer.Input() <- &sarama.ProducerMessage{Topic: "inventory.update"}`,
      );

      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      const producers = contracts.filter((c) => c.role === 'provider');

      expect(producers).toHaveLength(1);
      expect(producers[0].contractId).toBe('topic::inventory.update');
      expect(producers[0].meta.broker).toBe('kafka');
    });

    it('test_extract_sarama_producer_in_loop_captures_all_topics', async () => {
      // Regression: a for loop that constructs multiple ProducerMessage
      // literals inside a single NewSyncProducer scope. The previous
      // regex anchored on NewSyncProducer and captured only the first
      // Topic within 300 chars, silently dropping the rest.
      writeFile(
        'internal/multi-publisher.go',
        `package publisher

func publishAll(producer sarama.SyncProducer, items []Item) error {
  _, _ = sarama.NewSyncProducer(brokers, cfg)
  for _, item := range items {
    msg1 := &sarama.ProducerMessage{Topic: "order.created"}
    msg2 := &sarama.ProducerMessage{Topic: "order.shipped"}
    _ = msg1
    _ = msg2
  }
  return nil
}`,
      );

      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      const producers = contracts.filter((c) => c.role === 'provider');
      const topics = producers.map((c) => c.contractId).sort();
      // Both topics must appear (exact set match to catch any duplicates).
      expect(topics).toEqual(['topic::order.created', 'topic::order.shipped']);
    });

    it('test_extract_kafka_go_writer_returns_provider', async () => {
      writeFile(
        'internal/writer.go',
        `package publisher
writer := &kafka.Writer{Topic: "inventory.update"}`,
      );

      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      const producers = contracts.filter((c) => c.role === 'provider');

      expect(producers).toHaveLength(1);
      expect(producers[0].contractId).toBe('topic::inventory.update');
      expect(producers[0].meta.broker).toBe('kafka');
    });

    it('test_extract_kafka_go_reader_returns_consumer', async () => {
      writeFile(
        'internal/reader.go',
        `package consumer
reader := kafka.NewReader(kafka.ReaderConfig{Topic: "inventory.update"})`,
      );

      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      const consumers = contracts.filter((c) => c.role === 'consumer');

      expect(consumers).toHaveLength(1);
      expect(consumers[0].contractId).toBe('topic::inventory.update');
      expect(consumers[0].meta.broker).toBe('kafka');
    });
  });

  describe('Kafka — Python', () => {
    it('test_extract_kafka_python_subscribe_returns_consumer', async () => {
      writeFile(
        'app/consumer.py',
        `from kafka import KafkaConsumer
consumer = KafkaConsumer('payment.processed', bootstrap_servers=['localhost:9092'])`,
      );

      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      const consumers = contracts.filter((c) => c.role === 'consumer');

      expect(consumers).toHaveLength(1);
      expect(consumers[0].contractId).toBe('topic::payment.processed');
    });

    it('test_extract_kafka_python_producer_send_returns_producer', async () => {
      writeFile(
        'app/producer.py',
        `from kafka import KafkaProducer
producer = KafkaProducer(bootstrap_servers=['localhost:9092'])
producer.send('payment.processed', value=msg)`,
      );

      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      const producers = contracts.filter((c) => c.role === 'provider');

      expect(producers).toHaveLength(1);
      expect(producers[0].contractId).toBe('topic::payment.processed');
    });
  });

  describe('consumers that list several topics', () => {
    const cases: [string, string, string, string][] = [
      [
        'Go consumer group with escaped names',
        'app/main.go',
        String.raw`package app
import "github.com/IBM/sarama"
func run(group sarama.ConsumerGroup){ group.Consume(ctx, []string{"order\u002eplaced", "order\056paid"}, handler) }`,
        'kafka',
      ],
      [
        'Go GroupTopics with escaped names',
        'app/main.go',
        String.raw`package app
var cfg = kafka.ReaderConfig{GroupTopics: []string{"order\x2eplaced", "order\U0000002epaid"}}`,
        'kafka',
      ],
      [
        'Python adjacent string literals in lists',
        'app/consumer.py',
        "consumer.subscribe(['order.' 'placed', 'order.' f'paid', 'order.' f'{env}'])",
        'kafka',
      ],
      [
        'Python adjacent string literals in a constructor',
        'app/consumer.py',
        "consumer = KafkaConsumer('order.' 'placed', 'order.' 'paid', f'{region}' '.deleted')",
        'kafka',
      ],
      [
        'Python subscription with escaped names',
        'app/consumer.py',
        String.raw`consumer.subscribe(topics=['order\x2eplaced', 'order\u002epaid'])`,
        'kafka',
      ],
      [
        'KafkaConsumer with escaped names',
        'app/consumer.py',
        String.raw`consumer = KafkaConsumer('order\056placed', f'order\u002epaid')`,
        'kafka',
      ],
      [
        'quoted JavaScript keys and escaped literals',
        'src/consumer.js',
        "consumer.subscribe({'topics': ['order\\u002eplaced', `order\\u002epaid`]});",
        'kafka',
      ],
      [
        'Python keyword argument',
        'app/consumer.py',
        "consumer.subscribe(listener=['unrelated'], topics=['order.placed', 'order.paid'])",
        'kafka',
      ],
      [
        'mixed raw and interpreted Go literals',
        'app/main.go',
        'package app\nimport "github.com/Shopify/sarama"\nfunc run(group sarama.ConsumerGroup){ group.Consume(ctx, []string{`order.placed`, "order.paid"}, handler) }',
        'kafka',
      ],
      [
        'kafkajs subscribe',
        'src/consumer.ts',
        `await consumer.subscribe({ topics: ['order.placed', \`order.paid\`], fromBeginning: true });`,
        'kafka',
      ],
      [
        'KafkaConsumer arguments',
        'app/consumer.py',
        `consumer = KafkaConsumer('order.placed', 'order.paid', group_id='billing')`,
        'kafka',
      ],
      [
        'Python subscribe',
        'app/consumer.py',
        `consumer = Consumer({'group.id': 'billing'})
consumer.subscribe(['order.placed', 'order.paid'])`,
        'kafka',
      ],
      [
        'sarama consumer group',
        'internal/consumer.go',
        `package consumer
import "github.com/IBM/sarama"
func run(group sarama.ConsumerGroup) { _ = group.Consume(ctx, []string{"order.placed", "order.paid"}, handler) }`,
        'kafka',
      ],
      [
        'confluent-kafka-go SubscribeTopics',
        'internal/consumer.go',
        `package consumer
import "github.com/confluentinc/confluent-kafka-go/v2/kafka"
func run(c *kafka.Consumer) { _ = c.SubscribeTopics([]string{"order.placed", "order.paid"}, nil) }`,
        'kafka',
      ],
      [
        'kafka-go GroupTopics',
        'internal/consumer.go',
        `package consumer
var r = kafka.NewReader(kafka.ReaderConfig{GroupID: "billing", GroupTopics: []string{"order.placed", "order.paid"}})`,
        'kafka',
      ],
    ];

    it.each(cases)('returns one consumer per topic for %s', async (_api, file, source, broker) => {
      writeFile(file, source);

      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));

      expect(contracts.map((c) => [c.role, c.contractId, c.meta.broker])).toEqual([
        ['consumer', 'topic::order.placed', broker],
        ['consumer', 'topic::order.paid', broker],
      ]);
    });

    it.each(['js', 'ts', 'tsx'])('compares the whole decoded KafkaJS key in %s', async (ext) => {
      writeFile(
        `src/consumer.${ext}`,
        String.raw`consumer.subscribe({'topics\u0049d': ['billing'], 'top\u0069cs': ['orders']});
consumer.subscribe({"top\x69c": "payments", "topic\x49d": "ignored"});
producer.send({"\u0074opic": "placed", "prefix\u002etopic": "skipped"});`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId).sort()).toEqual([
        'topic::orders',
        'topic::payments',
        'topic::placed',
      ]);
    });

    it('uses the final value for duplicate decoded KafkaJS keys', async () => {
      writeFile(
        'src/consumer.ts',
        String.raw`
consumer.subscribe({topics: ['stale'], 'top\u0069cs': ['live']});
consumer.subscribe({topic: 'stale-single', topic: chosen});
producer.send({topic: 'old', 'topic': 'new'});`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId).sort()).toEqual(['topic::live', 'topic::new']);
    });

    it.each(['js', 'ts', 'tsx'])(
      'uses effective Kafka options after spreads and computed keys in %s',
      async (ext) => {
        writeFile(
          `src/subscriber.${ext}`,
          String.raw`const t\u006fpics = ['dynamic'];
consumer.subscribe({topics: ['stale'], ...{topics: ['from-spread']}});
consumer.subscribe({topics: ['stale-computed'], ['top\u0069cs']: ['computed']});
consumer.subscribe({topics: ['stale-shorthand'], t\u006fpics});
consumer.subscribe({topics: ['uncertain'], ...options});
consumer.subscribe({topics: ['uncertain-key'], [key]: ['other']});
consumer.subscribe({...options, topics: ['later']});
consumer.subscribe({topics: ['kept'], ...{fromBeginning: true}});
producer.send({topic: 'old', ['topic']: 'sent'});`,
        );
        const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
        expect(rows.map((row) => row.contractId).sort()).toEqual([
          'topic::computed',
          'topic::from-spread',
          'topic::kept',
          'topic::later',
          'topic::sent',
        ]);
      },
    );

    it('uses Python bindings in the block containing each closure call', async () => {
      writeFile(
        'app/reader.py',
        `from kafka import KafkaConsumer
stale = KafkaConsumer()
def run():
    reader.subscribe(['guarded'])
    stale.subscribe(['outdated'])
    Factory().subscribe(['factory'])
if __name__ == '__main__':
    reader = KafkaConsumer()
    stale = Events()
    from kafka import KafkaConsumer as Factory
    if enabled:
        result = run()
`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId).sort()).toEqual([
        'topic::factory',
        'topic::guarded',
      ]);
    });

    it('keeps the Python bindings of sibling invocation blocks separate', async () => {
      writeFile(
        'app/reader.py',
        `from kafka import KafkaConsumer
inherited = KafkaConsumer()
def run():
    reader.subscribe(['second'])
    inherited.subscribe(['outer'])
    unrelated.subscribe(['sibling'])
if condition:
    inherited = Events()
    reader = Events()
    run()
elif fallback:
    reader = KafkaConsumer()
    run()
else:
    unrelated = KafkaConsumer()
`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId).sort()).toEqual(['topic::outer', 'topic::second']);
    });

    it('resolves Python function defaults before parameters and later assignments', async () => {
      writeFile(
        'app/reader.py',
        `from kafka import KafkaConsumer
reader = KafkaConsumer()
late = Events()
def run(
    reader=reader.subscribe(['default']),
    KafkaConsumer=KafkaConsumer().subscribe(['factory']),
    other=late.subscribe(['late']),
):
    reader.subscribe(['shadowed'])
    KafkaConsumer().subscribe(['mock'])
reader = Events()
late = KafkaConsumer()
KafkaConsumer = Events
run()
`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId).sort()).toEqual([
        'topic::default',
        'topic::factory',
      ]);
    });

    it('stops following a Python Kafka receiver when an import replaces it', async () => {
      writeFile(
        'app/reader.py',
        `from kafka import KafkaConsumer
reader = KafkaConsumer()
from events import reader as other
reader.subscribe(['kept'])
from events import reader
reader.subscribe(['replaced'])
reader = KafkaConsumer()
import events as reader
reader.subscribe(['alias'])
reader = KafkaConsumer()
import reader.events
reader.subscribe(['module'])
reader = KafkaConsumer()
reader.subscribe(['restored'])
`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId).sort()).toEqual(['topic::kept', 'topic::restored']);
    });

    it('skips the Python class namespace for method bodies but keeps it for defaults', async () => {
      writeFile(
        'app/reader.py',
        `from kafka import KafkaConsumer
reader = KafkaConsumer()
other = Events()
class Handler:
    reader = Events()
    other = KafkaConsumer()
    def run(self, default=other.subscribe(['default'])):
        reader.subscribe(['orders'])
        other.subscribe(['class-only'])
`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId).sort()).toEqual(['topic::default', 'topic::orders']);
    });

    it('uses Python bindings when an assigned lambda is invoked', async () => {
      writeFile(
        'app/reader.py',
        `from kafka import KafkaConsumer
reader = KafkaConsumer()
late = Events()
run = lambda value=reader.subscribe(['default']): reader.subscribe(['stale'])
listen = lambda: late.subscribe(['orders'])
reader = Events()
late = KafkaConsumer()
run()
listen()
late = Events()
`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId).sort()).toEqual(['topic::default', 'topic::orders']);
    });

    it('respects Python lambda parameters that shadow Kafka receivers and factories', async () => {
      writeFile(
        'app/reader.py',
        `from kafka import KafkaConsumer
reader = KafkaConsumer()
handler = lambda reader: reader.subscribe(['shadowed'])
factory = lambda KafkaConsumer: KafkaConsumer().subscribe(['mock'])
outer = lambda event: reader.subscribe(['captured'])
default = lambda reader=reader.subscribe(['default']): reader
handler(Events())
factory(Events)
`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId).sort()).toEqual([
        'topic::captured',
        'topic::default',
      ]);
    });

    it('ignores Python calls inside an uninvoked function or lambda', async () => {
      writeFile(
        'app/reader.py',
        `from kafka import KafkaConsumer
reader = KafkaConsumer()
def run():
    reader.subscribe(['unused'])
def deferred():
    run()
later = lambda: run()
reader = Events()
run()
`,
      );
      expect(await extractor.extract(null, tmpDir, makeRepo(tmpDir))).toEqual([]);
    });

    it('checks the receiver at each direct invocation of a Python closure', async () => {
      writeFile(
        'app/reader.py',
        `from kafka import KafkaConsumer
def run():
    first.subscribe(['first'])
    second.subscribe(['second'])
    other.subscribe(['never'])
    Factory().subscribe(['factory'])
from unrelated import Consumer as Factory
first = KafkaConsumer()
second = Events()
other = Events()
run()
from kafka import KafkaConsumer as Factory
first = Events()
second = KafkaConsumer()
other = Events()
run()
other = KafkaConsumer()
`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId).sort()).toEqual([
        'topic::factory',
        'topic::first',
        'topic::second',
      ]);
    });

    it('resolves Python subscriptions at calls in assignments, await and nested expressions', async () => {
      writeFile(
        'app/reader.py',
        `from kafka import KafkaConsumer
def run():
    reader.subscribe(['assigned'])
def nested():
    reader.subscribe(['nested'])
async def outer():
    async def consume():
        client.subscribe(['awaited'])
    client = KafkaConsumer()
    await consume()
    client = Events()
reader = KafkaConsumer()
result = run()
print(nested())
reader = Events()
`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId).sort()).toEqual([
        'topic::assigned',
        'topic::awaited',
        'topic::nested',
      ]);
    });

    it('stops resolving Python Kafka factories after destructuring and loop bindings', async () => {
      writeFile(
        'app/reader.py',
        `from confluent_kafka import Consumer
from kafka import KafkaConsumer as Client
Consumer, other = EventConsumer, value
c = Consumer(config)
c.subscribe(['destructured'])
for item, Client in factories:
    Client().subscribe(['inside'])
Client().subscribe(['after'])
from kafka import KafkaConsumer as Client
Client().subscribe(['restored'])
`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId)).toEqual(['topic::restored']);
    });

    it('finds Kafka clients assigned after a function definition in deferred scopes', async () => {
      writeFile(
        'app/reader.py',
        `from kafka import KafkaConsumer
stale = KafkaConsumer()
def run():
    reader.subscribe(['orders'])
def unrelated():
    stale.subscribe(['outdated'])
def outer():
    def inner():
        client.subscribe(['nested'])
    client = KafkaConsumer()
    inner()
reader = KafkaConsumer()
stale = Events()
run()
reader = Events()
unrelated()
outer()
`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId).sort()).toEqual(['topic::nested', 'topic::orders']);
    });

    it('uses the effective KafkaJS topics inside nested spreads', async () => {
      writeFile(
        'src/broker.ts',
        `consumer.subscribe({topics: ['old'], ...{...{topics: ['live', 'known']}}});
producer.send({...{...{['topic']: 'posted'}}});
consumer.subscribe({...{...{topics: ['stale']}}, ...unknown});`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId).sort()).toEqual([
        'topic::known',
        'topic::live',
        'topic::posted',
      ]);
    });

    it('follows Python Kafka clients into closures but stops at parameters and loop targets', async () => {
      writeFile(
        'app/reader.py',
        `from kafka import KafkaConsumer
reader = KafkaConsumer()
def run():
    reader.subscribe(['global'])
def other(reader):
    reader.subscribe(['parameter'])
def outer():
    c = KafkaConsumer()
    def inner():
        c.subscribe(['captured'])
    for item, c in items:
        c.subscribe(['unrelated'])
    c.subscribe(['after-loop'])
for reader in others:
    reader.subscribe(['loop'])
`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId).sort()).toEqual([
        'topic::captured',
        'topic::global',
      ]);
    });

    it('follows Python Kafka aliases at assignment time, including instance attributes', async () => {
      writeFile(
        'app/reader.py',
        `from kafka import KafkaConsumer
reader = KafkaConsumer()
client = reader
saved = client
reader = Events()
client.subscribe(['orders'])
client = Events()
client.subscribe(['rebound'])
saved.subscribe(['saved'])
first, second = saved
first.subscribe(['unpacked'])
unknown = consumer
unknown.subscribe(['unproven'])
class Handler:
    def listen(self):
        reader = KafkaConsumer()
        self.consumer = reader
        self.consumer.subscribe(['instance'])
        self.consumer = Events()
        self.consumer.subscribe(['other'])
`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId).sort()).toEqual([
        'topic::instance',
        'topic::orders',
        'topic::saved',
      ]);
    });

    it('requires Kafka type evidence for Python subscriber parameters', async () => {
      writeFile(
        'app/reader.py',
        `from __future__ import annotations
from kafka import KafkaConsumer
from confluent_kafka import Consumer as Client
import kafka as k
def listen(reader: KafkaConsumer):
    reader.subscribe(['orders'])
    reader = Events()
    reader.subscribe(['rebound'])
def handle(reader: Client = None):
    copy = reader
    copy.subscribe(['alias'])
def qualified(reader: k.KafkaConsumer):
    reader.subscribe(['qualified'])
def other(consumer: Events):
    consumer.subscribe(['other'])
def untyped(consumer):
    consumer.subscribe(['untyped'])
def unknown(reader: Consumer):
    reader.subscribe(['unknown'])
listen(KafkaConsumer())
from events import KafkaConsumer
def unrelated(reader: KafkaConsumer):
    reader.subscribe(['unrelated'])
`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId).sort()).toEqual([
        'topic::alias',
        'topic::orders',
        'topic::qualified',
      ]);
    });

    it('tracks named Python Kafka consumers and rejects unrelated subscribers', async () => {
      writeFile(
        'app/reader.py',
        `from confluent_kafka import Consumer
from kafka import KafkaConsumer
c = Consumer(config)
c.subscribe(['orders'])
reader = KafkaConsumer()
reader.subscribe(topics=['stock'])
unknown.subscribe(['unrelated'])
c = Events()
c.subscribe(['stale'])
def run(reader):
    reader.subscribe(['shadowed'])
class Job:
    def listen(self):
        self.consumer.subscribe(['events'])
`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId).sort()).toEqual([
        'topic::events',
        'topic::orders',
        'topic::stock',
      ]);
    });

    it('follows Python Kafka import aliases only in their own scopes', async () => {
      writeFile(
        'app/subscribers.py',
        `from confluent_kafka import Consumer as Client
import kafka as k
consumer = Client(config)
consumer.subscribe(['orders'])
def read():
    records = k.KafkaConsumer()
    records.subscribe(['records'])
def other():
    from unrelated import Consumer as Client
    c = Client()
    c.subscribe(['unrelated'])
def shadow(Client):
    Client().subscribe(['parameter'])
def reassigned():
    Client = Other
    Client().subscribe(['assigned'])
def nested():
    from kafka import KafkaConsumer as Listener
    Listener().subscribe(['events'])
Listener().subscribe(['out-of-scope'])
`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId).sort()).toEqual([
        'topic::events',
        'topic::orders',
        'topic::records',
      ]);
    });

    it('requires an unshadowed kafka-go dot import for unqualified GroupTopics', async () => {
      writeFile(
        'orders.go',
        `package app
import . "github.com/segmentio/kafka-go"
var cfg = ReaderConfig{GroupTopics: []string{"orders", "returns"}}
func run() {
  type ReaderConfig struct{ GroupTopics []string }
  _ = ReaderConfig{GroupTopics: []string{"shadowed"}}
}`,
      );
      writeFile(
        'other.go',
        `package app
import . "example.org/kafka"
var notes = ReaderConfig{GroupTopics: []string{"notes"}}`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId)).toEqual(['topic::orders', 'topic::returns']);
    });

    it('resolves GroupTopics through the file’s kafka-go import alias', async () => {
      writeFile(
        'orders.go',
        `package app
import kg "github.com/segmentio/kafka-go"
var cfg = kg.ReaderConfig{GroupTopics: []string{"orders", "returns"}}`,
      );
      writeFile(
        'other.go',
        `package app
import kg "example.org/kafka"
import "example.com/kafka"
var alerts = kg.ReaderConfig{GroupTopics: []string{"alerts"}}
var notes = kafka.ReaderConfig{GroupTopics: []string{"notes"}}`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId)).toEqual(['topic::orders', 'topic::returns']);
    });

    it('requires the string slice and callback arguments of SubscribeTopics', async () => {
      writeFile(
        'src/consumer.go',
        `package consumer
import stream "github.com/confluentinc/confluent-kafka-go/kafka"
type Options struct { Name string }
func run(c *stream.Consumer) {
  c.SubscribeTopics(Options{"billing"}, nil)
  c.SubscribeTopics([]string{"absent"})
  c.SubscribeTopics([]string{"live"}, nil)
}`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId)).toEqual(['topic::live']);
    });

    it('keeps subscriptions to the same name on different brokers', async () => {
      writeFile(
        'src/listeners.ts',
        "channel.consume('orders', cb); consumer.subscribe({topics: ['orders', 'orders']});",
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.meta.broker).sort()).toEqual(['kafka', 'rabbitmq']);
    });

    it('does not emit Confluent subscription patterns as exact topic names', async () => {
      writeFile(
        'orders.py',
        String.raw`consumer.subscribe(['^orders.*', '\x5eorders.*', 'orders\u002epaid', r'raw\x2epaid'])`,
      );
      writeFile(
        'workers.go',
        'package app\nimport "github.com/confluentinc/confluent-kafka-go/v2/kafka"\nfunc run(c *kafka.Consumer){ c.SubscribeTopics([]string{"^orders.*","\\x5eorders.*","orders\\x2eshipped",`raw\\x2eshipped`},nil) }',
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId).sort()).toEqual([
        'topic::orders.paid',
        'topic::orders.shipped',
        'topic::raw\\x2epaid',
        'topic::raw\\x2eshipped',
      ]);
    });

    it('requires a Confluent consumer for SubscribeTopics, even with a matching method', async () => {
      writeFile(
        'src/main.go',
        `package app
import stream "github.com/confluentinc/confluent-kafka-go/v2/kafka"
type Notifications struct{}
func (*Notifications) SubscribeTopics(names []string, callback any) {}
func run(alerts *Notifications) {
  alerts.SubscribeTopics([]string{"alerts"}, nil)
  c, _ := stream.NewConsumer(config)
  c.SubscribeTopics([]string{"live"}, nil)
  {
    c := &Notifications{}
    c.SubscribeTopics([]string{"local"}, nil)
  }
  {
    stream := factory
    other, _ := stream.NewConsumer(config)
    other.SubscribeTopics([]string{"shadow"}, nil)
  }
}`,
      );
      writeFile(
        'src/other.go',
        `package app
import "example.com/kafka"
func runOther(c *kafka.Consumer) { c.SubscribeTopics([]string{"other"}, nil) }`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId)).toEqual(['topic::live']);
    });

    it('recognizes the versioned Confluent v1 import', async () => {
      writeFile(
        'consumer.go',
        `package app
import "gopkg.in/confluentinc/confluent-kafka-go.v1/kafka"
func run(c *kafka.Consumer) { c.SubscribeTopics([]string{"orders"}, nil) }`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId)).toEqual(['topic::orders']);
    });

    it('resolves Sarama dot imports without admitting shadowed types or constructors', async () => {
      writeFile(
        'src/main.go',
        `package app
import . "github.com/IBM/sarama"
type Worker struct{ group ConsumerGroup }
func run(q ConsumerGroup, w Worker) {
  q.Consume(ctx, []string{"parameter"}, handler)
  w.group.Consume(ctx, []string{"field"}, handler)
  queue, _ := NewConsumerGroup(peers, id, cfg)
  queue.Consume(ctx, []string{"factory"}, handler)
  other, _ := NewConsumerGroupFromClient(id, client)
  other.Consume(ctx, []string{"from-client"}, handler)
  {
    type ConsumerGroup = Local
    var local ConsumerGroup
    local.Consume(ctx, []string{"shadowed-type"}, handler)
  }
  {
    NewConsumerGroup := localFactory
    queue, _ := NewConsumerGroup(peers, id, cfg)
    queue.Consume(ctx, []string{"shadowed-factory"}, handler)
  }
}`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId).sort()).toEqual([
        'topic::factory',
        'topic::field',
        'topic::from-client',
        'topic::parameter',
      ]);
    });

    it('recognizes Go Kafka client aliases in the declaring file and its siblings', async () => {
      writeFile(
        'src/types.go',
        `package app
import queue "github.com/IBM/sarama"
import stream "github.com/confluentinc/confluent-kafka-go/v2/kafka"
type Group = queue.ConsumerGroup
type Events = *stream.Consumer
type Other = Local
type Local struct{}
func (Local) Consume(ctx any, names []string, h any) {}
func same(g Group, events Events) {
  g.Consume(ctx, []string{"orders"}, handler)
  events.SubscribeTopics([]string{"notifications"}, nil)
}`,
      );
      writeFile(
        'src/run.go',
        `package app
func run(g Group, events Events, other Other) {
  g.Consume(ctx, []string{"retry"}, handler)
  events.SubscribeTopics([]string{"audit"}, nil)
  other.Consume(ctx, []string{"other"}, handler)
  {
    type Group = Local
    var local Group
    local.Consume(ctx, []string{"shadowed"}, handler)
  }
}`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId).sort()).toEqual([
        'topic::audit',
        'topic::notifications',
        'topic::orders',
        'topic::retry',
      ]);
    });

    it('shares Kafka fields and globals only within the declaring Go package', async () => {
      writeFile(
        'src/worker.go',
        `package app
import broker "github.com/Shopify/sarama"
import stream "github.com/confluentinc/confluent-kafka-go/v2/kafka"
type Worker struct{ group broker. /* queue */ ConsumerGroup; events *stream.Consumer }
var client broker.ConsumerGroup
var subscriber, _ = stream.NewConsumer(config)`,
      );
      writeFile(
        'src/run.go',
        `package app
func (w *Worker) Run() {
  w.group.Consume(ctx, []string{"field"}, handler)
  client.Consume(ctx, []string{"global"}, handler)
  w.events.SubscribeTopics([]string{"subscription"}, nil)
  subscriber.SubscribeTopics([]string{"constructor"}, nil)
  {
    client := Local{}
    client.Consume(ctx, []string{"shadowed"}, handler)
  }
}`,
      );
      writeFile(
        'adjacent/run.go',
        `package app
func (w *Worker) Run() {
  w.group.Consume(ctx, []string{"adjacent-field"}, handler)
  client.Consume(ctx, []string{"adjacent-global"}, handler)
}`,
      );
      writeFile(
        'src/other.go',
        `package other
func run() { client.Consume(ctx, []string{"other-package"}, handler) }`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId).sort()).toEqual([
        'topic::constructor',
        'topic::field',
        'topic::global',
        'topic::subscription',
      ]);
    });

    it('resolves promoted Kafka methods unless the wrapper declares its own', async () => {
      writeFile(
        'types.go',
        `package app
import "github.com/IBM/sarama"
import "github.com/confluentinc/confluent-kafka-go/v2/kafka"
type Worker struct { sarama.ConsumerGroup; *kafka.Consumer }
type Named struct { ConsumerGroup sarama.ConsumerGroup; Consumer *kafka.Consumer }
type Local struct { sarama.ConsumerGroup; *kafka.Consumer }`,
      );
      writeFile(
        'methods.go',
        `package app
func (*Local) Consume(ctx any, names []string, handler any) {}
func (Local) SubscribeTopics(names []string, callback any) {}`,
      );
      writeFile(
        'run.go',
        `package app
func run(w *Worker, n Named, own *Local) {
  w.Consume(ctx, []string{"orders"}, handler)
  w.SubscribeTopics([]string{"events"}, nil)
  n.Consume(ctx, []string{"named"}, handler)
  n.SubscribeTopics([]string{"notifications"}, nil)
  own.Consume(ctx, []string{"override"}, handler)
  own.SubscribeTopics([]string{"local"}, nil)
  own.ConsumerGroup.Consume(ctx, []string{"explicit"}, handler)
}`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId).sort()).toEqual([
        'topic::events',
        'topic::explicit',
        'topic::orders',
      ]);
    });

    it('lets function fields shadow promoted Kafka methods without hiding explicit calls', async () => {
      writeFile(
        'worker.go',
        `package app
import "github.com/IBM/sarama"
import "github.com/confluentinc/confluent-kafka-go/v2/kafka"
type Worker struct {
  sarama.ConsumerGroup
  *kafka.Consumer
  Consume func(ctx any, names []string, handler any) error
  SubscribeTopics func(names []string, callback any) error
}
func run(w *Worker) {
  w.Consume(ctx, []string{"shadowed"}, handler)
  w.SubscribeTopics([]string{"local"}, nil)
  w.ConsumerGroup.Consume(ctx, []string{"orders"}, handler)
  w.Consumer.SubscribeTopics([]string{"events"}, nil)
}`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId).sort()).toEqual(['topic::events', 'topic::orders']);
    });

    it('checks Kafka fields on instantiated Go receiver types against the declaring struct', async () => {
      writeFile(
        'worker.go',
        `package app
import "github.com/IBM/sarama"
import "github.com/confluentinc/confluent-kafka-go/v2/kafka"
type Worker[T any] struct{ Group sarama.ConsumerGroup; events *kafka.Consumer }
type Other[T any] struct{ Group Local; events Local }`,
      );
      writeFile(
        'run.go',
        `package app
import "example.com/other"
func (w *Worker[T]) Run(unrelated Other[T]) {
  w.Group.Consume(ctx, []string{"orders"}, handler)
  w.events.SubscribeTopics([]string{"events"}, nil)
  unrelated.Group.Consume(ctx, []string{"local"}, handler)
  unrelated.events.SubscribeTopics([]string{"notifications"}, nil)
}
func start(worker Worker[int], remote other.Worker[int]) {
  worker.Group.Consume(ctx, []string{"retry"}, handler)
  remote.Group.Consume(ctx, []string{"remote"}, handler)
}`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId).sort()).toEqual([
        'topic::events',
        'topic::orders',
        'topic::retry',
      ]);
    });

    it('preserves declarations local to a Go build variant when siblings use the same names', async () => {
      for (const platform of ['linux', 'darwin']) {
        writeFile(
          `worker_${platform}.go`,
          `package app
import "github.com/IBM/sarama"
type Worker struct{ group sarama.ConsumerGroup }
var client sarama.ConsumerGroup
func (w *Worker) Run() {
  w.group.Consume(ctx, []string{"field.${platform}"}, handler)
  client.Consume(ctx, []string{"global.${platform}"}, handler)
}`,
        );
      }
      writeFile(
        'worker_windows.go',
        `package app
type Worker struct{ group Local }
var client Local
func (w *Worker) Run() {
  w.group.Consume(ctx, []string{"other"}, handler)
  client.Consume(ctx, []string{"unrelated"}, handler)
}`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId).sort()).toEqual([
        'topic::field.darwin',
        'topic::field.linux',
        'topic::global.darwin',
        'topic::global.linux',
      ]);
    });

    it('applies Kafka method overrides only to compatible Go builds', async () => {
      for (const platform of ['linux', 'windows']) {
        writeFile(
          `worker_${platform}.go`,
          `package app
import "github.com/IBM/sarama"
type Worker struct{ sarama.ConsumerGroup }
func (w *Worker) Run() { w.Consume(ctx, []string{"${platform}"}, handler) }`,
        );
      }
      writeFile(
        'override_windows.go',
        'package app\nfunc (*Worker) Consume(ctx any, topics []string, handler any) {}',
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId)).toEqual(['topic::linux']);
    });

    it('uses Go fields and globals agreed on by the applicable build variants', async () => {
      for (const platform of ['linux', 'windows']) {
        const other = platform === 'linux' ? 'queue.ConsumerGroup' : 'Local';
        writeFile(
          `types_${platform}.go`,
          `package app
import queue "github.com/IBM/sarama"
type Worker struct{ group queue.ConsumerGroup; optional ${other} }
var client queue.ConsumerGroup
var alternate ${other}`,
        );
      }
      writeFile(
        'run.go',
        `package app
func run(w *Worker) {
  w.group.Consume(ctx, []string{"field"}, handler)
  client.Consume(ctx, []string{"global"}, handler)
  w.optional.Consume(ctx, []string{"conflicting-field"}, handler)
  alternate.Consume(ctx, []string{"conflicting-global"}, handler)
}`,
      );
      writeFile(
        'premium.go',
        `//go:build linux

package app
func retry(w *Worker) {
  w.optional.Consume(ctx, []string{"linux-field"}, handler)
  alternate.Consume(ctx, []string{"linux-global"}, handler)
}`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId).sort()).toEqual([
        'topic::field',
        'topic::global',
        'topic::linux-field',
        'topic::linux-global',
      ]);
    });

    it('rebuilds Go receiver declarations from the selected files on each extraction', async () => {
      writeFile('.gitnexusignore', 'src/ignored.go\n');
      writeFile(
        'src/run.go',
        `package app
func run() {
  client.Consume(ctx, []string{"live"}, handler)
  ignored.Consume(ctx, []string{"ignored"}, handler)
  testClient.Consume(ctx, []string{"test"}, handler)
}`,
      );
      const header = 'package app\nimport broker "github.com/IBM/sarama"\n';
      writeFile('src/client.go', header + 'var client broker. /* type */ ConsumerGroup');
      writeFile('src/ignored.go', header + 'var ignored broker.ConsumerGroup');
      writeFile('src/client_test.go', header + 'var testClient broker.ConsumerGroup');
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId)).toEqual(['topic::live']);

      writeFile('src/client.go', 'package app\nvar client Local');
      expect(await extractor.extract(null, tmpDir, makeRepo(tmpDir))).toEqual([]);
    });

    it('requires Sarama evidence for receivers of three-argument Consume calls', async () => {
      writeFile(
        'src/main.go',
        `package app
import broker "github.com/IBM/sarama"
var client broker.ConsumerGroup
func run(q broker.ConsumerGroup, worker Worker) {
  stream, err := broker.NewConsumerGroup(peers, id, config)
  stream.Consume(ctx, []string{"factory"}, handler)
  worker.Consume(ctx, []string{"unrelated"}, handler)
  q.Consume(ctx, []string{"parameter"}, handler)
  client.Consume(ctx, []string{"package"}, handler)
  if err == nil {
    q := Worker{}
    q.Consume(ctx, []string{"shadowed"}, handler)
  }
}`,
      );
      writeFile(
        'src/other.go',
        `package app
import "example.org/sarama"
func other(group sarama.ConsumerGroup) { group.Consume(ctx, []string{"other"}, handler) }`,
      );
      writeFile(
        'src/worker.go',
        `package app
func consume(){ worker.Consume(ctx, []string{"billing"}, handler) }`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId).sort()).toEqual([
        'topic::factory',
        'topic::package',
        'topic::parameter',
      ]);
    });

    it('checks a consumer group field against the receiver’s own struct', async () => {
      writeFile(
        'src/worker.go',
        `package app
import queue "github.com/IBM/sarama"
type Worker struct{ group, retry queue.ConsumerGroup }
type Other struct{ group Local }
func (w *Worker) Run(other Other) {
  w.group.Consume(ctx, []string{"orders", "returns"}, handler)
  w.retry.Consume(ctx, []string{"retry"}, handler)
  copy := &Worker{}
  copy.group.Consume(ctx, []string{"copy"}, handler)
  other.group.Consume(ctx, []string{"unrelated"}, handler)
  {
    w := Other{}
    w.group.Consume(ctx, []string{"shadowed"}, handler)
  }
}`,
      );
      const rows = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(rows.map((row) => row.contractId).sort()).toEqual([
        'topic::copy',
        'topic::orders',
        'topic::retry',
        'topic::returns',
      ]);
    });

    it('requires a Sarama handler argument', async () => {
      writeFile(
        'src/main.go',
        'package app\nimport "github.com/IBM/sarama"\nfunc run(q sarama.ConsumerGroup){ q.Consume(ctx, []string{"billing"}) }',
      );
      expect(await extractor.extract(null, tmpDir, makeRepo(tmpDir))).toEqual([]);
    });

    it('does not read string options as topics', async () => {
      writeFile(
        'app/consumer.py',
        `consumer = KafkaConsumer('order.placed', group_id='billing', client_id='worker')`,
      );
      writeFile(
        'src/consumer.ts',
        `await consumer.subscribe({ topics: ['order.shipped'], tags: ['billing'] });`,
      );

      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));

      expect(contracts.map((c) => c.contractId).sort()).toEqual([
        'topic::order.placed',
        'topic::order.shipped',
      ]);
    });

    it.each([
      [
        'JavaScript',
        'src/consumer.js',
        "await consumer.subscribe({ topics: ['order.placed', `orders-${region}`, `${region}-orders`, `order.paid`] });",
      ],
      [
        'TypeScript',
        'src/consumer.ts',
        "await consumer.subscribe({ topics: ['order.placed', `orders-${region}`, `${region}-orders`, `order.paid`] });",
      ],
      [
        'Python subscribe',
        'app/consumer.py',
        "consumer.subscribe(['order.placed', f'orders-{region}', f'{region}-orders', f'order.paid'])",
      ],
      [
        'KafkaConsumer',
        'app/consumer.py',
        "consumer = KafkaConsumer('order.placed', f'orders-{region}', f'{region}-orders', f'order.paid')",
      ],
    ])('skips interpolated entries of a %s topic list', async (_api, file, source) => {
      writeFile(file, source);

      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));

      expect(contracts.map((c) => c.contractId)).toEqual([
        'topic::order.placed',
        'topic::order.paid',
      ]);
    });

    it.each([
      [
        'sarama consumer group',
        'internal/consumer.go',
        `package consumer
import "github.com/IBM/sarama"
func run(group sarama.ConsumerGroup) { _ = group.Consume(/* run */ ctx, /* topics */ []string{"order.placed", "order.paid"}, handler) }`,
      ],
      [
        'confluent-kafka-go SubscribeTopics',
        'internal/consumer.go',
        `package consumer
import "github.com/confluentinc/confluent-kafka-go/v2/kafka"
func run(c *kafka.Consumer) {
	_ = c.SubscribeTopics(
		// every order topic
		[]string{"order.placed", "order.paid"}, nil)
}`,
      ],
      [
        'Python subscribe',
        'app/consumer.py',
        `consumer.subscribe(
    # every order topic
    ['order.placed', 'order.paid'])`,
      ],
    ])('finds a topic list behind a comment for %s', async (_api, file, source) => {
      writeFile(file, source);

      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));

      expect(contracts.map((c) => c.contractId)).toEqual([
        'topic::order.placed',
        'topic::order.paid',
      ]);
    });

    it('does not take a comment for the first argument of Consume', async () => {
      writeFile(
        'internal/consumer.go',
        `package consumer
import "github.com/IBM/sarama"
func run(queue sarama.ConsumerGroup) { _ = queue.Consume(/* labels */ []string{"billing"}, handler) }`,
      );

      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));

      expect(contracts).toEqual([]);
    });
  });

  describe('edge cases', () => {
    it('test_extract_empty_repo_returns_empty', async () => {
      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(contracts).toHaveLength(0);
    });

    it('test_extract_repo_without_queues_returns_empty', async () => {
      writeFile('src/index.ts', 'console.log("hello")');
      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(contracts).toHaveLength(0);
    });

    it('test_extract_multiple_topics_in_one_file', async () => {
      writeFile(
        'src/events.ts',
        `await producer.send({ topic: 'user.created', messages: [] });
await producer.send({ topic: 'user.deleted', messages: [] });
await consumer.subscribe({ topic: 'order.placed' });`,
      );

      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));

      expect(contracts).toHaveLength(3);
      const producers = contracts.filter((c) => c.role === 'provider');
      const consumers = contracts.filter((c) => c.role === 'consumer');
      expect(producers).toHaveLength(2);
      expect(consumers).toHaveLength(1);
    });

    it('test_extract_ignores_go_test_files', async () => {
      writeFile(
        'src/orders_test.go',
        `consumer.ConsumePartition("fake-topic", 0, sarama.OffsetNewest)`,
      );

      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));

      expect(contracts).toEqual([]);
    });
  });

  // ─── #1185: topic extractor must honour .gitnexusignore ─────────────
  //
  // The source-scan glob used to use a hardcoded ignore array; it now
  // consumes the shared `IgnoreService` (mirrors `filesystem-walker.ts`)
  // so any `.gitnexusignore` pattern excludes those files from contract
  // extraction. Special case for this extractor: the Go-specific
  // `_test.go` filter is preserved via a small wrapper around the base
  // filter (so glob-level pruning still applies); the second test below
  // pins that behaviour against accidental regressions.
  describe('respects .gitnexusignore (#1185)', () => {
    it('still prunes `*_test.go` even when .gitnexusignore is empty (wrapper preserves glob-level filter)', async () => {
      // Regression guard: replacing the hardcoded `**/*_test.go` glob
      // entry with a wrapper around `createIgnoreFilter` must keep this
      // file out of the scan. Without the wrapper, the previous test
      // ('skips Go test files (`*_test.go`)') would still pass because
      // the test scenario set up no detections, but here we WRITE a
      // valid Sarama consumer call inside `_test.go` and assert the
      // extractor never sees it.
      writeFile(
        'src/orders_test.go',
        `package orders
import "github.com/IBM/sarama"
func TestSomething() {
    consumer.ConsumePartition("real-topic-from-test", 0, sarama.OffsetNewest)
}`,
      );

      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(contracts.find((c) => c.contractId === 'topic::real-topic-from-test')).toBeUndefined();
      expect(contracts).toEqual([]);
    });
  });
});
