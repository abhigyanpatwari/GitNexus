import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'path';
import {
  FIXTURES,
  getNodesByLabelFull,
  getRelationships,
  runPipelineFromRepo,
  writeFixtureRepo,
  type PipelineResult,
} from './helpers.js';

// The file that sends the request is the only one a FETCHES edge can name. The
// files that call its request function never mention the URL, so `api_impact`
// reaches them through the function the edge's reason records (#3644).
describe('FETCHES consumer attribution through the pipeline (#3644)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(
      path.join(FIXTURES, 'api-impact-indirect-consumers'),
      () => {},
    );
  }, 60000);

  it('names the function holding the fetch site on the file-level edge', () => {
    expect(
      getNodesByLabelFull(result, 'Function').some(
        (node) => node.name === 'fetchRepos' && node.properties.filePath === 'src/client.ts',
      ),
    ).toBe(true);

    const edges = getRelationships(result, 'FETCHES').filter((e) => e.target === '/api/repos');
    expect(edges.map((e) => [e.sourceFilePath, e.rel.reason])).toEqual([
      ['src/client.ts', 'fetch-url-match|fetches:2|via:Function:src/client.ts:fetchRepos'],
    ]);
  });

  it('attributes a request to the function that makes it, not to a helper on the same line', () => {
    // `const decode = (res) => res.json(); return fetch(...).then(decode);` on one
    // line: by span alone the helper would win, and the callers of fetchFile
    // would vanish from the report.
    const edges = getRelationships(result, 'FETCHES').filter((e) => e.target === '/api/file');
    expect(edges.map((e) => [e.sourceFilePath, e.rel.reason])).toEqual([
      ['src/client.ts', 'fetch-url-match|fetches:2|via:Function:src/client.ts:fetchFile'],
    ]);
  });

  it('attributes a request made through a wrapper to the function that calls the wrapper', () => {
    // apiFetch('/api/stats') inside fetchStats, with a helper on the same line:
    // the site comes from the wrapper-call capture, not from a bare fetch().
    const edges = getRelationships(result, 'FETCHES').filter((e) => e.target === '/api/stats');
    expect(edges.map((e) => [e.sourceFilePath, e.rel.reason])).toEqual([
      ['src/stats.ts', 'fetch-url-match|fetches:2|via:Function:src/stats.ts:fetchStats'],
    ]);
  });

  it('reaches the callers one level up through CALLS edges into that function', () => {
    const callers = getRelationships(result, 'CALLS')
      .filter((e) => e.target === 'fetchRepos' && e.targetFilePath === 'src/client.ts')
      .map((e) => `${e.sourceFilePath}:${e.source}`)
      .sort();
    expect(callers).toEqual(['src/app.ts:loadApp', 'src/header.ts:refreshHeader']);
  });

  it('links ordinary GET and POST fetch calls only to the matching HTTP verb route (#4569)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-fetch-method-match-'));
    try {
      writeFixtureRepo(dir, {
        'server.js': `const express = require('express');
const app = express();
function listCats(req, res) { res.json([]); }
function addCat(req, res) { res.json({}); }
app.get('/api/cats', listCats);
app.post('/api/cats', addCat);
module.exports = app;
`,
        'client-get.js': `export function plainLiteral() {
  return fetch('/api/cats');
}
`,
        'client-post.js': `export function postLiteral() {
  return fetch('/api/cats', { method: 'POST' });
}
`,
        'client-dynamic.js': `export function dynamicMethod(m) {
  return fetch('/api/cats', { method: m });
}
export function spreadOptions(opts) {
  return fetch('/api/cats', { ...opts });
}
`,
      });
      const methodResult = await runPipelineFromRepo(dir, () => {}, { skipGraphPhases: true });
      const targetsFor = (file: string) =>
        getRelationships(methodResult, 'FETCHES')
          .filter((e) => e.sourceFilePath === file)
          .map((e) => e.rel.targetId)
          .sort();

      expect(targetsFor('client-get.js')).toEqual(['Route:GET /api/cats']);
      expect(targetsFor('client-post.js')).toEqual(['Route:POST /api/cats']);
      expect(targetsFor('client-dynamic.js')).toEqual([
        'Route:GET /api/cats',
        'Route:POST /api/cats',
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back HEAD to Express GET without overriding explicit HEAD and ranks compatible verbs first (#4576)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-fetch-head-rank-'));
    try {
      writeFixtureRepo(dir, {
        'server.js': `const express = require('express');
const app = express();
function headableGet(req, res) { res.end(); }
function explicitGet(req, res) { res.end(); }
function explicitHead(req, res) { res.end(); }
function oldItem(req, res) { res.json({}); }
function newItem(req, res) { res.json({}); }
app.get('/headable', headableGet);
app.get('/explicit', explicitGet);
app.head('/explicit', explicitHead);
app.get('/items/old', oldItem);
app.post('/items/new', newItem);
module.exports = app;
`,
        'client-head-fallback.js': `export function checkHeadable() {
  return fetch('/headable', { method: 'HEAD' });
}
`,
        'client-head-explicit.js': `export function checkExplicit() {
  return fetch('/explicit', { method: 'HEAD' });
}
`,
        'client-template-get.js': `export function getItem(id) {
  return fetch(\`/items/\${id}\`);
}
`,
        'client-template-unknown.js': `export function dynamicItem(id, opts) {
  return fetch(\`/items/\${id}\`, opts);
}
`,
      });
      const result = await runPipelineFromRepo(dir, () => {}, { skipGraphPhases: true });
      const targetsFor = (file: string) =>
        getRelationships(result, 'FETCHES')
          .filter((e) => e.sourceFilePath === file)
          .map((e) => e.rel.targetId)
          .sort();

      expect(targetsFor('client-head-fallback.js')).toEqual(['Route:GET /headable']);
      expect(targetsFor('client-head-explicit.js')).toEqual(['Route:HEAD /explicit']);
      expect(targetsFor('client-template-get.js')).toEqual(['Route:GET /items/old']);
      expect(targetsFor('client-template-unknown.js')).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
