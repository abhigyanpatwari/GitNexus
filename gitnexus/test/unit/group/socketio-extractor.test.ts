import { expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SocketIOExtractor } from '../../../src/core/group/extractors/socketio-extractor.js';

it.each([
  'client.ts',
  'client.mts',
  'client.cts',
  'client.js',
  'client.jsx',
  'client.mjs',
  'client.cjs',
])('recognizes a named Socket.IO listener in %s', async (filePath) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-socketio-'));
  try {
    fs.writeFileSync(
      path.join(dir, filePath),
      `
      import { io } from 'socket.io-client';
      const socket = io();
      socket.on('question.progress', () => {});
    `,
    );

    fs.writeFileSync(
      path.join(dir, 'local-events.ts'),
      `
      import { EventEmitter } from 'node:events';
      const socket = new EventEmitter();
      socket.on('question.progress', () => {});
    `,
    );

    const repo = {
      id: 'test-client',
      path: 'test/client',
      repoPath: dir,
      storagePath: path.join(dir, '.gitnexus'),
    };
    const contracts = await new SocketIOExtractor().extract(null, dir, repo);

    expect(contracts).toHaveLength(1);
    expect(contracts[0]).toMatchObject({
      meta: { eventName: 'question.progress' },
      role: 'consumer',
      symbolRef: { filePath },
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// #4851: glob does not walk `**` into a link.
it('finds the same contracts through a linked repository root', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-socketio-'));
  const linked = `${dir}-link`;
  try {
    fs.writeFileSync(
      path.join(dir, 'client.ts'),
      "import { io } from 'socket.io-client';\nconst socket = io();\nsocket.on('progress', () => {});\n",
    );
    fs.symlinkSync(dir, linked, process.platform === 'win32' ? 'junction' : 'dir');
    const ids = async (root: string) => {
      const repo = {
        id: 'test-client',
        path: 'test/client',
        repoPath: root,
        storagePath: path.join(root, '.gitnexus'),
      };
      return (await new SocketIOExtractor().extract(null, root, repo)).map((c) => c.contractId);
    };
    const direct = await ids(dir);
    expect(direct).toHaveLength(1);
    expect(await ids(linked)).toEqual(direct);
  } finally {
    fs.rmSync(linked, { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('recognizes a Python Socket.IO client emitting a named event', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-socketio-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'sender.py'),
      [
        'import socketio',
        'sio = socketio.AsyncClient()',
        '',
        'async def send_progress():',
        '    await sio.emit("question.progress", {"percent": 50})',
        '',
        'async def log_debug():',
        '    sio = LocalEmitter()',
        '    await sio.emit("local.only", {})',
        '',
        'async def log_locally(sio):',
        '    await sio.emit("local.debug", {})',
      ].join('\n'),
    );

    const repo = {
      id: 'test-sender',
      path: 'test/backend',
      repoPath: dir,
      storagePath: path.join(dir, '.gitnexus'),
    };
    const contracts = await new SocketIOExtractor().extract(null, dir, repo);

    expect(contracts).toHaveLength(1);
    expect(contracts[0]).toMatchObject({
      meta: { eventName: 'question.progress' },
      type: 'socketio',
      role: 'provider',
      symbolRef: { filePath: 'sender.py' },
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('resolves nested listeners to their client binding across callbacks and blocks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-socketio-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'client.ts'),
      `
      import { io as connect } from 'socket.io-client';
      const socket = connect();
      function setup() {
        const nested = connect();
        useEffect(() => {
          socket.on('outer', handler);
          nested.on('inner', handler);
        }, []);
        {
          const socket = new EventEmitter();
          socket.on('block-shadow', handler);
        }
      }
      function unrelated(socket: EventEmitter) { socket.on('param-shadow', handler); }
      function other(connect: Function) {
        const local = connect();
        local.on('factory-shadow', handler);
      }
    `,
    );
    const contracts = await new SocketIOExtractor().extract(null, dir, {
      id: 'client',
      path: 'client',
      repoPath: dir,
      storagePath: path.join(dir, '.gitnexus'),
    });
    expect(contracts.map((contract) => contract.meta.eventName).sort()).toEqual(['inner', 'outer']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it.each([
  ['import socketio', 'socketio.AsyncClient()'],
  ['from socketio import AsyncClient', 'AsyncClient()'],
])('recognizes a function-local Python client using %s', async (importLine, constructor) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-socketio-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'sender.py'),
      [
        importLine,
        '',
        'async def send():',
        `    client = ${constructor}`,
        '    await client.emit("upload.finished", {})',
        '    await client.emit(data={}, event="upload.audited")',
        '    await client.emit(data={})',
      ].join('\n'),
    );

    const contracts = await new SocketIOExtractor().extract(null, dir, {
      id: 'backend',
      path: 'backend',
      repoPath: dir,
      storagePath: path.join(dir, '.gitnexus'),
    });

    expect(contracts.map((contract) => [contract.role, contract.meta.eventName])).toEqual([
      ['provider', 'upload.finished'],
      ['provider', 'upload.audited'],
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('decodes an escaped TypeScript event name', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-socketio-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'client.ts'),
      String.raw`
      import { io } from 'socket.io-client';
      const socket = io();
      socket.on('task\u002ecomplete', () => {});
    `,
    );

    const contracts = await new SocketIOExtractor().extract(null, dir, {
      id: 'frontend',
      path: 'frontend',
      repoPath: dir,
      storagePath: path.join(dir, '.gitnexus'),
    });

    expect(contracts.map((contract) => contract.meta.eventName)).toEqual(['task.complete']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('decodes an escaped Python event name', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-socketio-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'sender.py'),
      String.raw`
import socketio
client = socketio.AsyncClient()

async def send():
    await client.emit("task\u002ecomplete", {})
`,
    );

    const contracts = await new SocketIOExtractor().extract(null, dir, {
      id: 'backend',
      path: 'backend',
      repoPath: dir,
      storagePath: path.join(dir, '.gitnexus'),
    });

    expect(contracts.map((contract) => contract.meta.eventName)).toEqual(['task.complete']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('tracks unchanged let and var clients and excludes reassigned bindings', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-socketio-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'client.ts'),
      `
      import { io } from 'socket.io-client';
      let first = io();
      var second = io();
      let replaced = io();
      replaced = other();
      first.on('one', handler);
      second.on('two', handler);
      replaced.on('wrong', handler);
    `,
    );
    const contracts = await new SocketIOExtractor().extract(null, dir, {
      id: 'client',
      path: 'client',
      repoPath: dir,
      storagePath: dir,
    });
    expect(contracts.map((c) => c.meta.eventName).sort()).toEqual(['one', 'two']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it.each([
  ['["/jobs"]', ['jobs']],
  ['"/jobs"', ['jobs']],
  ['("/", "/jobs")', ['default', 'jobs']],
  ['[]', []],
])('limits Python sends to the literal connect namespaces %s', async (namespaces, expected) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-socketio-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'sender.py'),
      [
        'import socketio',
        'client = socketio.AsyncClient()',
        'async def send():',
        `    await client.connect("https://events.example", namespaces=${namespaces})`,
        '    await client.emit("default", {})',
        '    await client.emit("jobs", {}, namespace="/jobs")',
        '    await client.emit("other", {}, namespace="/other")',
      ].join('\n'),
    );
    const contracts = await new SocketIOExtractor().extract(null, dir, {
      id: 'backend',
      path: 'backend',
      repoPath: dir,
      storagePath: dir,
    });
    expect(contracts.map((c) => c.meta.eventName).sort()).toEqual(expected);
    for (const contract of contracts) expect(contract.meta.origin).toBe('https://events.example');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('distinguishes a TypeScript client emit from a server socket reply', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-socketio-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'client.ts'),
      `
      import { io } from 'socket.io-client';
      const socket = io('https://events.example/jobs');
      socket.emit('job.requested', {});
    `,
    );
    fs.writeFileSync(
      path.join(dir, 'server.ts'),
      `
      import { Server } from 'socket.io';
      const server = new Server(3000);
      server.of(/* background */ '/jobs').on('connection', socket => {
        socket.emit('job.ready', {});
      });
    `,
    );

    const extractor = new SocketIOExtractor({
      'app/server.ts': 'https://events.example',
    });
    const contracts = await extractor.extract(null, dir, {
      id: 'app',
      path: 'app',
      repoPath: dir,
      storagePath: path.join(dir, '.gitnexus'),
    });

    expect(contracts).toHaveLength(2);
    for (const [eventName, operation] of [
      ['job.requested', 'client.emit'],
      ['job.ready', 'server.emit'],
    ]) {
      expect(contracts).toContainEqual(
        expect.objectContaining({
          role: 'provider',
          meta: expect.objectContaining({
            eventName,
            operation,
            origin: 'https://events.example',
            namespace: '/jobs',
          }),
        }),
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it.each([
  ['"https://events.example", namespaces=["/chat"]'],
  ['url="https://events.example", namespaces=["/chat"]'],
  ['namespaces=["/chat"], url="https://events.example"'],
])('recognizes a Python emit with a positional namespace after connect(%s)', async (connect) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-socketio-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'sender.py'),
      [
        'import socketio',
        'client = socketio.Client()',
        `client.connect(${connect})`,
        'client.emit("message.sent", {}, "/chat")',
      ].join('\n'),
    );

    const contracts = await new SocketIOExtractor().extract(null, dir, {
      id: 'app',
      path: 'app',
      repoPath: dir,
      storagePath: path.join(dir, '.gitnexus'),
    });

    expect(contracts).toHaveLength(1);
    expect(contracts[0]).toMatchObject({
      role: 'provider',
      meta: {
        operation: 'client.emit',
        eventName: 'message.sent',
        origin: 'https://events.example',
        namespace: '/chat',
      },
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('continues scanning after one Socket.IO file times out', async () => {
  const { vi } = await import('vitest');
  const parsing = await import('../../../src/core/tree-sitter/safe-parse.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-timeout-'));

  try {
    for (const name of ['first', 'second']) {
      fs.writeFileSync(
        path.join(dir, `${name}.ts`),
        `
        import { io } from 'socket.io-client';
        const socket = io();
        socket.on('${name}', () => {});
      `,
      );
    }

    const attempted: string[] = [];
    const realParse = parsing.parseSourceSafe;
    const spy = vi.spyOn(parsing, 'parseSourceSafe');
    try {
      spy.mockImplementation((...args) => {
        const file = args[4]!;
        attempted.push(file);
        if (attempted.length === 1) throw new parsing.ParseTimeoutError(15, file);
        return realParse(...args);
      });
      const contracts = await new SocketIOExtractor().extract(null, dir, {
        id: 'app',
        path: 'app',
        repoPath: dir,
        storagePath: path.join(dir, '.gitnexus'),
      });

      expect(attempted.slice().sort()).toEqual(['first.ts', 'second.ts']);
      expect(contracts.map((c) => c.symbolRef.filePath)).toEqual([attempted[1]]);
    } finally {
      spy.mockRestore();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it.each([
  ["import { createServer } from 'node:http'", 'createServer()'],
  ["import http from 'http'", 'http.createServer()'],
  ["import * as http from 'node:http'", 'http.createServer()'],
])('tracks server sends and client acknowledgements with %s', async (imports, initializer) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-socketio-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'server.js'),
      `
      ${imports};
      import { Server } from 'socket.io';
      const httpServer = ${initializer};
      const io = new Server(httpServer);
      io.of('/jobs').to('room').emit('ready');
      io.of('/jobs').on('connection', socket => {
        socket.broadcast.emit('update');
        socket.on('disconnect', () => {});
      });
    `,
    );
    fs.writeFileSync(
      path.join(dir, 'client.jsx'),
      `
      import io from 'socket.io-client';
      const client = io('https://events.example/jobs');
      client.emitWithAck('request');
      client.on('connect', () => {});
      client.onAny((event) => {});
      client.to('room').emit('invalid');
    `,
    );
    const contracts = await new SocketIOExtractor({
      'app/server.js': 'https://events.example',
    }).extract(null, dir, {
      id: 'app',
      path: 'app',
      repoPath: dir,
      storagePath: path.join(dir, '.gitnexus'),
    });
    expect(contracts).toHaveLength(3);
    for (const [eventName, operation] of [
      ['ready', 'server.emit'],
      ['update', 'server.emit'],
      ['request', 'client.emit'],
    ]) {
      expect(contracts.map((c) => c.meta)).toContainEqual(
        expect.objectContaining({
          eventName,
          operation,
          namespace: '/jobs',
          origin: 'https://events.example',
        }),
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it.each([
  ["import * as sio from 'socket.io'", 'new sio.Server(3000)', 'server.emit'],
  ["import sio from 'socket.io'", 'new sio.Server(3000)', 'server.emit'],
  ["import * as sio from 'socket.io-client'", "sio.io('https://events.example')", 'client.emit'],
  ["import * as io from 'socket.io-client'", "io('https://events.example')", 'client.emit'],
  ["const io = require('socket.io-client')", "io('https://events.example')", 'client.emit'],
  ["import * as sio from 'socket.io'", 'new sio.Namespace(3000)', undefined],
  ["import * as sio from './socket.io-client'", "sio.io('https://events.example')", undefined],
])('reads the package module bound by %s used as %s', async (imports, initializer, operation) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-socketio-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'app.ts'),
      `${imports};\nconst peer = ${initializer};\npeer.emit('ready');\n`,
    );
    const contracts = await new SocketIOExtractor({
      'app/app.ts': 'https://events.example',
    }).extract(null, dir, {
      id: 'app',
      path: 'app',
      repoPath: dir,
      storagePath: path.join(dir, '.gitnexus'),
    });
    expect(contracts.map((c) => c.meta.operation)).toEqual([operation].filter(Boolean));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
