/**
 * initialize must carry the tool-usage policy on every transport createMCPServer serves.
 */

import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { CompatibleStdioServerTransport } from '../../src/mcp/compatible-stdio-transport.js';
import { createStreamableHttpHandler } from '../../src/mcp/http-transport.js';
import { createMCPServer } from '../../src/mcp/server.js';
import { mcpServerInstructions } from '../../src/instructions/tool-usage-policy.js';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';

function initializeMessage(id = 1): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'instructions-test', version: '1.0.0' },
    },
  };
}

function instructionsFromRpc(message: { result?: { instructions?: string } }): string {
  const instructions = message.result?.instructions;
  if (typeof instructions !== 'string') {
    throw new Error(`initialize result has no instructions: ${JSON.stringify(message)}`);
  }
  return instructions;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe.each([false, true])('MCP initialize instructions (readOnly=%s)', (readOnly) => {
  beforeEach(() => {
    vi.stubEnv('GITNEXUS_MCP_READ_ONLY', readOnly ? '1' : '0');
  });

  it('returns the shared policy over in-memory MCP', async () => {
    const server = createMCPServer(new LocalBackend());
    const client = new Client({ name: 'instructions-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const instructions = client.getInstructions();
      expect(instructions).toBe(mcpServerInstructions(readOnly));
      expect(instructions).toContain("determine the selected repository's target branch");
      expect(instructions).not.toContain('fetch target branch "main"');
      if (readOnly) {
        expect(instructions).toContain('Rename is preview-only in read-only mode.');
        expect(instructions).not.toContain('dry_run: false');
      } else {
        expect(instructions).toContain('apply with `dry_run: false` and its `plan_token`');
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('includes the policy in the stdio initialize response', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const server = createMCPServer(new LocalBackend());
    const transport = new CompatibleStdioServerTransport(stdin, stdout);
    let raw = '';
    const response = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`stdio initialize timed out: ${raw}`)), 2000);
      stdout.on('data', (chunk: Buffer) => {
        raw += chunk.toString('utf8');
        const line = raw.split('\n').find((entry) => entry.includes('"id":1'));
        if (!line) return;
        clearTimeout(timer);
        resolve(line);
      });
    });

    await server.connect(transport);
    stdin.write(`${JSON.stringify(initializeMessage())}\n`);

    try {
      const message = JSON.parse(await response) as { result?: { instructions?: string } };
      expect(instructionsFromRpc(message)).toBe(mcpServerInstructions(readOnly));
    } finally {
      stdin.end();
      await server.close();
    }
  });

  it('includes the policy in the streamable HTTP initialize response', async () => {
    const { handler, cleanup } = createStreamableHttpHandler(new LocalBackend());
    const app = express();
    app.use(express.json());
    app.all('/mcp', (req, res) => {
      void handler(req, res).catch((err: unknown) => {
        if (!res.headersSent) res.status(500).json({ error: String(err) });
      });
    });
    const httpServer = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => httpServer.once('listening', () => resolve()));
    const port = (httpServer.address() as AddressInfo).port;

    const client = new Client({ name: 'instructions-test', version: '1.0.0' });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)),
      );
      expect(client.getInstructions()).toBe(mcpServerInstructions(readOnly));
    } finally {
      await client.close();
      await cleanup();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});
