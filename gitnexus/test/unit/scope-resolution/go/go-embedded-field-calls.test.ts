import { describe, expect, it } from 'vitest';
import { createKnowledgeGraph } from '../../../../src/core/graph/graph.js';
import { goScopeResolver } from '../../../../src/core/ingestion/languages/go/scope-resolver.js';
import { createSemanticModel } from '../../../../src/core/ingestion/model/semantic-model.js';
import { runScopeResolution } from '../../../../src/core/ingestion/scope-resolution/pipeline/run.js';

const FILES = {
  'store/store.go': `package store

type Conn struct{}

func (c *Conn) Close() {}

type Pool[T any] struct{}

func (p *Pool[T]) Drain() {}

type Pinger interface {
	Ping()
}
`,
  'app/app.go': `package app

import (
	"database/sql"

	"example.com/shop/store"
)

type Logger struct{}

func (l Logger) Flush() {}

func (l Logger) Close() {}

type Inner struct {
	Logger
}

type DB struct{}

func (d *DB) Stats() {}

type Service struct {
	Logger
	*sql.DB
	*store.Conn
	store.Pool[int]
	store.Pinger
	inner Inner
}

func (s *Service) Close() {
	s.Logger.Close()
	s.Conn.Close()
}

func (s *Service) Stop() {
	s.Pool.Drain()
	s.Pinger.Ping()
	s.inner.Logger.Flush()
	s.DB.Stats()
}

func use(s Service) {
	s.Logger.Flush()
	conn := s.Conn
	conn.Close()
}
`,
};

/** Every `receiver.Method()` call in app.go with the method it resolves to. */
function memberCalls(): Record<string, string | undefined> {
  const calls: Record<string, string | undefined> = {};
  runScopeResolution(
    {
      graph: createKnowledgeGraph(),
      model: createSemanticModel(),
      files: Object.entries(FILES).map(([path, content]) => ({ path, content })),
      resolutionConfig: { modules: [{ modulePath: 'example.com/shop', dir: '' }], workFiles: [] },
      onResolved: ({ parsedFiles, referenceBindings }) => {
        const methods = new Map(
          parsedFiles
            .flatMap((file) => file.localDefs)
            .map((def) => [def.nodeId, def.qualifiedName]),
        );
        for (const site of parsedFiles.flatMap((file) => file.referenceSites)) {
          if (site.kind !== 'call' || !site.explicitReceiver) continue;
          const targets = referenceBindings.get(site)?.targetDefIds ?? [];
          calls[`${site.explicitReceiver.name}.${site.name}`] = targets
            .map((id) => methods.get(id))
            .join();
        }
      },
    },
    goScopeResolver,
  );
  return calls;
}

describe('calls through an embedded struct field', () => {
  it('resolves to the method of the embedded type', () => {
    expect(memberCalls()).toEqual({
      's.Logger.Close': 'Logger.Close',
      's.Conn.Close': 'Conn.Close',
      's.Pool.Drain': 'Pool.Drain',
      's.Pinger.Ping': 'Pinger.Ping',
      's.inner.Logger.Flush': 'Logger.Flush',
      's.Logger.Flush': 'Logger.Flush',
      'conn.Close': 'Conn.Close',
      // sql.DB is outside the repository; the local DB is another type.
      's.DB.Stats': '',
    });
  });
});
