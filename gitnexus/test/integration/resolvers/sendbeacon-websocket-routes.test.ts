import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getRelationships, runPipelineFromRepo, writeFixtureRepo } from './helpers.js';

const temporary: string[] = [];
const tempRepo = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-beacon-ws-'));
  temporary.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of temporary.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('navigator.sendBeacon and WebSocket route mapping persistence', () => {
  it('persists FETCHES edges for navigator.sendBeacon and WebSocket in .ts and .js and rejects decoys', async () => {
    const repo = tempRepo();
    writeFixtureRepo(repo, {
      'app/api/site/fail/route.ts': 'export function POST() { return new Response(); }',
      'app/api/page/live/route.ts': 'export function POST() { return new Response(); }',
      'app/api/voice/listen/route.ts': 'export function GET() { return new Response(); }',
      'app/api/room/seen/route.ts': 'export function POST() { return new Response(); }',
      'app/api/events/stream/route.ts': 'export function GET() { return new Response(); }',
      'app/api/decoy/route.ts': 'export function POST() { return new Response(); }',
      'app/api/proto/route.ts': 'export function GET() { return new Response(); }',
      'client.ts': `
        export function reportFailTs(payload: string) {
          navigator.sendBeacon('/api/site/fail', payload);
        }
        export function reportLiveTs(payload: string) {
          window.navigator.sendBeacon('/api/page/live', payload);
        }
        export function connectVoiceTs() {
          return new WebSocket('wss://example.com/api/voice/listen');
        }
        export function shadowedTs(navigator: Navigator, WebSocket: any, window: any) {
          navigator.sendBeacon('/api/decoy', 'ignore');
          window.navigator.sendBeacon('/api/decoy', 'ignore');
          return new WebSocket('/api/proto');
        }
        export function openStreamTs(proto: string) {
          navigator.sendBeacon?.('/api/room/seen', 'active');
          return new WebSocket(\`\${proto}://\${location.host}/api/events/stream?debug=1\`);
        }
        export function ignoreDecoysTs(logger: { sendBeacon: (a: string, b: string) => void }, url: string) {
          logger.sendBeacon('/api/decoy', 'ok');
          navigator.sendBeacon(url, '/api/decoy');
          return new WebSocket(url, '/api/proto');
        }
      `,
      'client.js': `
        export function reportFailJs(payload) {
          globalThis.navigator.sendBeacon('\\x2fapi/site\\u002ffail', payload);
        }
        export function connectVoiceJs() {
          return new WebSocket('wss://example.com\\u002fapi/voice/listen');
        }
        export function liveJs(host, port) {
          return new WebSocket(\`wss://\${host}:\${port}/api/events/stream\`);
        }
        export function shadowedJs(globalThis, WebSocket) {
          globalThis.navigator.sendBeacon('/api/decoy', 'ignore');
          return new WebSocket('/api/proto');
        }
        export function ignoreDecoysJs(tracker, url) {
          tracker.sendBeacon('/api/decoy', 'ok');
          navigator.sendBeacon(url, '/api/decoy');
          return new WebSocket(url, '/api/proto');
        }
      `,
    });

    const result = await runPipelineFromRepo(repo, () => {});
    const fetches = getRelationships(result, 'FETCHES')
      .map((edge) => `${edge.sourceFilePath} -> ${edge.target} (${edge.rel.reason})`)
      .sort();

    expect(fetches).toEqual([
      'client.js -> /api/events/stream (fetch-url-match|fetches:3|via:Function:client.js:liveJs)',
      'client.js -> /api/site/fail (fetch-url-match|fetches:3|via:Function:client.js:reportFailJs)',
      'client.js -> /api/voice/listen (fetch-url-match|fetches:3|via:Function:client.js:connectVoiceJs)',
      'client.ts -> /api/events/stream (fetch-url-match|fetches:5|via:Function:client.ts:openStreamTs)',
      'client.ts -> /api/page/live (fetch-url-match|fetches:5|via:Function:client.ts:reportLiveTs)',
      'client.ts -> /api/room/seen (fetch-url-match|fetches:5|via:Function:client.ts:openStreamTs)',
      'client.ts -> /api/site/fail (fetch-url-match|fetches:5|via:Function:client.ts:reportFailTs)',
      'client.ts -> /api/voice/listen (fetch-url-match|fetches:5|via:Function:client.ts:connectVoiceTs)',
    ]);
  }, 180000);
});
