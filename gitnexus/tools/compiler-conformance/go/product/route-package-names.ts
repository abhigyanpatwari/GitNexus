import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { writeFixtureRepo } from '../../../../test/helpers/resolution-graph.js';
import os from 'node:os';
import path from 'node:path';
import type { PipelineResult } from '../../../../dist/types/pipeline.js';
import { runPipelineFromRepo } from '../../../../dist/core/ingestion/pipeline.js';

describe('Go imported package identities', () => {
  let repo: string;
  let result: PipelineResult;

  before(
    async () => {
      repo = await mkdtemp(path.join(os.tmpdir(), 'gitnexus-go-package-names-'));
      const files: Record<string, string> = {
        'go.mod': 'module example.com/app\n\ngo 1.24\n',
        'api/v2/handlers.go':
          'package v2\nimport "github.com/gin-gonic/gin"\nfunc Handle(*gin.Context) {}\n',
        'storage/handlers.go':
          'package endpoints\nimport "github.com/gin-gonic/gin"\nfunc Handle(*gin.Context) {}\n',
        'endpoints/handlers.go':
          'package competing\nimport "github.com/gin-gonic/gin"\nfunc Handle(*gin.Context) {}\n',
        'aliased/handlers.go':
          'package original\nimport "github.com/gin-gonic/gin"\nfunc Handle(*gin.Context) {}\n',
        'routes.go': `package app
import (
  "github.com/gin-gonic/gin"
  "example.com/app/api/v2"
  "example.com/app/storage"
  "example.com/app/endpoints"
  renamed "example.com/app/aliased"
)
func Register(r *gin.Engine) {
  r.GET("/version", v2.Handle)
  r.GET("/declared", endpoints.Handle)
  r.GET("/competing", competing.Handle)
  r.GET("/alias", renamed.Handle)
}
func CallVersion() { v2.Handle(nil) }
func CallDeclared() { endpoints.Handle(nil) }
func CallCompeting() { competing.Handle(nil) }
func CallAlias() { renamed.Handle(nil) }
`,
      };
      writeFixtureRepo(repo, files);
      result = await runPipelineFromRepo(repo, () => {}, {});
    },
    { timeout: 300_000 },
  );

  after(async () => {
    if (repo) await rm(repo, { recursive: true, force: true });
  });

  for (const [url, target, caller] of [
    ['/version', 'api/v2/handlers.go', 'CallVersion'],
    ['/declared', 'storage/handlers.go', 'CallDeclared'],
    ['/competing', 'endpoints/handlers.go', 'CallCompeting'],
    ['/alias', 'aliased/handlers.go', 'CallAlias'],
  ]) {
    it(`binds ${url} using the declared package name or explicit alias`, () => {
      const route = result.graph.getNode(`Route:GET ${url}`);
      const handler = result.graph.getNode(String(route?.properties.handlerSymbolId));
      assert.equal(handler?.properties.filePath, target);
      const callTargets: string[] = [];
      result.graph.forEachRelationship((edge) => {
        if (edge.type !== 'CALLS') return;
        if (result.graph.getNode(edge.sourceId)?.properties.name !== caller) return;
        callTargets.push(String(result.graph.getNode(edge.targetId)?.properties.filePath));
      });
      assert.deepEqual(callTargets, [target]);
    });
  }
});
