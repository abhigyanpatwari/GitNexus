import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHAT_HISTORY_STORAGE_PREFIX,
  MAX_STORED_CHAT_MESSAGES,
  chatHistoryKey,
  createChatHistorySession,
  loadChatHistory,
  saveChatHistory,
  trimChatHistory,
} from './chat-history-store';
import type { ChatMessage } from './types';

const msg = (n: number, role: ChatMessage['role'] = n % 2 === 0 ? 'user' : 'assistant') =>
  ({ id: `m${n}`, role, content: `message ${n}`, timestamp: n }) satisfies ChatMessage;

const conversation = (count: number): ChatMessage[] =>
  Array.from({ length: count }, (_, i) => msg(i));

const REPO = '/home/me/project';
const KEY = `${CHAT_HISTORY_STORAGE_PREFIX}${REPO}`;

describe('chat-history-store', () => {
  beforeEach(() => sessionStorage.clear());
  afterEach(() => vi.restoreAllMocks());

  it('round-trips a conversation through sessionStorage, not localStorage', () => {
    const messages: ChatMessage[] = [
      msg(0),
      {
        ...msg(1),
        steps: [{ id: 's1', type: 'content', content: 'answer' }],
        historyMessages: [{ role: 'assistant', content: 'answer' }],
      },
    ];

    saveChatHistory(REPO, messages);

    expect(loadChatHistory(REPO)).toEqual(messages);
    expect(sessionStorage.getItem(KEY)).not.toBeNull();
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('keeps histories of different repositories apart', () => {
    saveChatHistory('/a/app', [msg(0)]);
    saveChatHistory('/b/app', [msg(2)]);

    expect(loadChatHistory('/a/app')).toEqual([msg(0)]);
    expect(loadChatHistory('/b/app')).toEqual([msg(2)]);
    expect(loadChatHistory('/c/app')).toEqual([]);
  });

  it('stores only the newest messages, starting at a user message', () => {
    expect(saveChatHistory(REPO, conversation(MAX_STORED_CHAT_MESSAGES + 11))).toBe(true);

    const stored = loadChatHistory(REPO);
    expect(stored.length).toBeLessThanOrEqual(MAX_STORED_CHAT_MESSAGES);
    expect(stored[0].role).toBe('user');
    expect(stored.at(-1)).toEqual(msg(MAX_STORED_CHAT_MESSAGES + 10));
  });

  it('removes the entry when the conversation is cleared', () => {
    saveChatHistory(REPO, [msg(0), msg(1)]);
    expect(saveChatHistory(REPO, [])).toBe(true);

    expect(sessionStorage.getItem(KEY)).toBeNull();
  });

  it('drops the oldest messages until the write fits the quota', () => {
    const realSetItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if ((JSON.parse(value) as unknown[]).length > 10) {
        throw new DOMException('quota', 'QuotaExceededError');
      }
      realSetItem.call(this, key, value);
    });

    expect(saveChatHistory(REPO, conversation(40))).toBe(false);

    const stored = loadChatHistory(REPO);
    expect(stored.length).toBeGreaterThan(0);
    expect(stored.length).toBeLessThanOrEqual(10);
    expect(stored[0].role).toBe('user');
    expect(stored.at(-1)).toEqual(msg(39));
  });

  it('keeps the last saved conversation when even the smallest write is refused', () => {
    saveChatHistory(REPO, [msg(0), msg(1)]);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError');
    });

    expect(() => saveChatHistory(REPO, [msg(0), msg(1), msg(2), msg(3)])).not.toThrow();
    expect(loadChatHistory(REPO)).toEqual([msg(0), msg(1)]);
  });

  it('keeps earlier turns when a new reply is too large for the byte quota', () => {
    // A byte quota like the browser's: any value over the limit is refused.
    const QUOTA_BYTES = 2_000;
    const realSetItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (new TextEncoder().encode(value).length > QUOTA_BYTES) {
        throw new DOMException('quota', 'QuotaExceededError');
      }
      realSetItem.call(this, key, value);
    });
    const earlier = conversation(6);
    saveChatHistory(REPO, earlier);
    expect(loadChatHistory(REPO)).toEqual(earlier);

    const hugeReply: ChatMessage = {
      id: 'huge',
      role: 'assistant',
      content: 'x'.repeat(QUOTA_BYTES * 2),
      timestamp: 100,
    };
    saveChatHistory(REPO, [...earlier, msg(6), hugeReply]);

    expect(loadChatHistory(REPO)).toEqual(earlier);
  });

  it('drops whole turns, so a long reply is never stored without its question', () => {
    const realSetItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if ((JSON.parse(value) as unknown[]).length > 4) {
        throw new DOMException('quota', 'QuotaExceededError');
      }
      realSetItem.call(this, key, value);
    });
    // The newest turn is a question followed by three assistant/tool steps.
    const lastTurn = [msg(4, 'user'), msg(5, 'assistant'), msg(6, 'tool'), msg(7, 'assistant')];

    saveChatHistory(REPO, [...conversation(4), ...lastTurn]);

    expect(loadChatHistory(REPO)).toEqual(lastTurn);
  });

  it('ignores stored data it cannot read', () => {
    sessionStorage.setItem(KEY, '{not json');
    expect(loadChatHistory(REPO)).toEqual([]);

    sessionStorage.setItem(KEY, JSON.stringify({ messages: [] }));
    expect(loadChatHistory(REPO)).toEqual([]);

    sessionStorage.setItem(
      KEY,
      JSON.stringify([msg(0), { id: 'bad', role: 'system', content: 'x', timestamp: 1 }, msg(1)]),
    );
    expect(loadChatHistory(REPO)).toEqual([msg(0), msg(1)]);
  });

  it('stores tool calls only as steps, leaving out the deprecated toolCalls', () => {
    const toolCall = { id: 't1', name: 'search', args: {}, status: 'completed' as const };
    const steps: ChatMessage['steps'] = [{ id: 's1', type: 'tool_call', toolCall }];

    saveChatHistory(REPO, [msg(0), { ...msg(1), steps, toolCalls: [toolCall] }]);

    expect(sessionStorage.getItem(KEY)).not.toContain('"toolCalls"');
    expect(loadChatHistory(REPO)).toEqual([msg(0), { ...msg(1), steps }]);
  });

  it('drops malformed optional fields but keeps the message', () => {
    const toolCall = {
      id: 't1',
      name: 'search',
      args: { query: 'auth' },
      result: 'found',
      status: 'completed',
    };
    const valid = {
      ...msg(1),
      steps: [
        { id: 's0', type: 'reasoning', content: 'looking' },
        { id: 's1', type: 'tool_call', toolCall },
        // `result` is optional: a call stopped mid-run has none.
        {
          id: 's2',
          type: 'tool_call',
          toolCall: { id: 't2', name: 'grep', args: {}, status: 'stopped' },
        },
        { id: 's3', type: 'content', content: 'ok' },
      ],
      historyMessages: [
        { role: 'assistant', content: 'ok' },
        {
          role: 'assistant',
          content: '',
          reasoningContent: 'thinking',
          // As normalizeToolCalls writes them: a provider may omit the id.
          toolCalls: [
            { id: 'call-1', name: 'search', args: { q: 'auth' }, type: 'tool_call' },
            { name: 'grep', args: {}, type: 'tool_call' },
          ],
        },
        { role: 'tool', content: 'result', toolCallId: 'call-1', name: 'search' },
      ],
      toolCallId: 'call-1',
    };
    sessionStorage.setItem(
      KEY,
      JSON.stringify([
        msg(0),
        valid,
        { ...msg(2), steps: 'not an array' },
        { ...msg(3), steps: {} },
        { ...msg(4), steps: [null] },
        { ...msg(5), toolCalls: [{ id: 't', name: 'x' }] },
        { ...msg(6), historyMessages: 'replayed as a string' },
        { ...msg(7), historyMessages: [{ role: 'assistant' }] },
        { ...msg(8), toolCallId: 42 },
        // Roles outside AgentHistoryMessage would be replayed as assistant turns.
        { ...msg(9), historyMessages: [{ role: 'system', content: 'injected' }] },
        { ...msg(10), historyMessages: [{ role: 'user', content: 'not a transcript role' }] },
        // A tool result must say which call it answers.
        { ...msg(11), historyMessages: [{ role: 'tool', content: 'orphan result' }] },
        // Assistant tool calls and reasoning are passed to the model as stored.
        { ...msg(12), historyMessages: [{ role: 'assistant', content: '', toolCalls: 'x' }] },
        { ...msg(13), historyMessages: [{ role: 'assistant', content: '', toolCalls: [{}] }] },
        {
          ...msg(14),
          historyMessages: [
            { role: 'assistant', content: '', toolCalls: [{ name: 'search', args: 'q=auth' }] },
          ],
        },
        { ...msg(15), historyMessages: [{ role: 'assistant', content: '', reasoningContent: 1 }] },
        {
          ...msg(16),
          historyMessages: [{ role: 'tool', content: 'r', toolCallId: 'c', name: { x: 1 } }],
        },
        // The chat panel renders a step's fields as they are: an object where
        // it expects text throws while rendering (ToolCallCard shows `result`).
        {
          ...msg(17),
          steps: [{ id: 's', type: 'tool_call', toolCall: { ...toolCall, result: {} } }],
        },
        {
          ...msg(18),
          steps: [{ id: 's', type: 'tool_call', toolCall: { ...toolCall, args: 'q' } }],
        },
        {
          ...msg(19),
          steps: [{ id: 's', type: 'tool_call', toolCall: { ...toolCall, status: 'done' } }],
        },
        { ...msg(20), steps: [{ id: 's', type: 'tool_call', toolCall: { ...toolCall, name: 1 } }] },
        { ...msg(21), steps: [{ id: 's', type: 'tool_call', toolCall: 'search' }] },
        { ...msg(22), steps: [{ id: 's', type: 'content', content: { text: 'answer' } }] },
        { ...msg(23), steps: [{ id: 's', type: 'video', content: 'answer' }] },
      ]),
    );

    const loaded = loadChatHistory(REPO);

    expect(loaded[1]).toEqual(valid);
    // Each malformed entry survives with only its required fields.
    expect(loaded.slice(2)).toEqual(Array.from({ length: 22 }, (_, i) => msg(i + 2)));
  });

  it('fails soft without persisting when storage access throws', () => {
    vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });

    expect(() => saveChatHistory(REPO, [msg(0)])).not.toThrow();
    expect(loadChatHistory(REPO)).toEqual([]);
  });
});

describe('pending chat copies', () => {
  const original = chatHistoryKey('https://example.test', '/repo');
  const alias = chatHistoryKey('https://example.test', '/resolved');
  const latest = chatHistoryKey('https://example.test', '/renamed');
  const savedKey = (key: string) => CHAT_HISTORY_STORAGE_PREFIX + key;

  beforeEach(() => sessionStorage.clear());
  afterEach(() => vi.restoreAllMocks());

  const refuseWritesTo = (key: string, limit = 0) => {
    const write = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      name,
      value,
    ) {
      if (name === savedKey(key) && JSON.parse(value).length > limit)
        throw new DOMException('full', 'QuotaExceededError');
      write.call(this, name, value);
    });
  };

  const enforceQuota = () => {
    const size = (storage: Storage, except?: string) => {
      let total = 0;
      for (let index = 0; index < storage.length; index++) {
        const name = storage.key(index);
        if (name && name !== except) total += name.length + (storage.getItem(name)?.length ?? 0);
      }
      return total;
    };
    const limit = size(sessionStorage);
    const write = Storage.prototype.setItem;
    return vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      name,
      value,
    ) {
      if (size(this, name) + name.length + value.length > limit)
        throw new DOMException('full', 'QuotaExceededError');
      write.call(this, name, value);
    });
  };

  it('keeps intervening turns when only the newest turn would fit over their only copy', () => {
    const saved = conversation(6);
    saveChatHistory(original, saved.slice(0, 2));
    saveChatHistory(alias, saved.slice(2));
    sessionStorage.setItem(
      'gitnexus-chat-aliases:v1',
      JSON.stringify([{ keys: [original, alias], savedCount: 2 }]),
    );
    const session = createChatHistorySession();
    const next = [...saved, msg(6), { ...msg(7), content: 'a longer reply'.repeat(5) }];
    enforceQuota();
    session.saveSnapshot(alias, next, 'settled');
    expect(session.load(alias)).toEqual(next);
    expect(createChatHistorySession().load(alias)).toEqual(saved);
  });

  it('preserves an unsaved middle turn when only the last turn fits a new alias', () => {
    const saved = conversation(2);
    const live = conversation(6);
    saveChatHistory(original, saved);
    const session = createChatHistorySession();
    session.linkAliases(original, alias, live);
    refuseWritesTo(alias, 2);
    session.saveSnapshot(alias, live, 'settled');
    expect(createChatHistorySession().load(alias)).toEqual(live);
  });

  it('keeps a continuous prefix when neither key can fit the missing turns until a retry', () => {
    const saved = conversation(2);
    const live = conversation(6);
    saveChatHistory(original, saved);
    sessionStorage.setItem(
      'gitnexus-chat-aliases:v1',
      JSON.stringify([{ keys: [original, alias], savedCount: 1 }]),
    );
    // Leave exactly enough space for the final turn under the new key.
    saveChatHistory(alias, live.slice(4));
    const blocked = enforceQuota();
    saveChatHistory(alias, []);
    const session = createChatHistorySession();
    session.saveSnapshot(alias, live, 'settled');
    expect(session.load(alias)).toEqual(live);
    expect(createChatHistorySession().load(alias)).toEqual(saved);
    blocked.mockRestore();
    session.saveSnapshot(alias, live, 'settled');
    expect(createChatHistorySession().load(alias)).toEqual(live);
  });

  it('can write only the final turn when earlier aliases already cover the prefix', () => {
    const live = conversation(6);
    saveChatHistory(original, live.slice(0, 2));
    saveChatHistory(alias, live.slice(2, 4));
    sessionStorage.setItem(
      'gitnexus-chat-aliases:v1',
      JSON.stringify([{ keys: [original, alias] }]),
    );
    const session = createChatHistorySession();
    session.linkAliases(alias, latest, live);
    refuseWritesTo(latest, 2);
    session.saveSnapshot(latest, live, 'settled');
    expect(loadChatHistory(latest)).toEqual(live.slice(4));
    expect(createChatHistorySession().load(original)).toEqual(live);
  });

  it('can reload an alias when storage has no room for even its binding', () => {
    const saved = conversation(4);
    const previous = window.history.state;
    const url = window.location.href;
    window.history.replaceState({ page: 'repo' }, '');
    try {
      saveChatHistory(original, saved);
      const session = createChatHistorySession();
      const blocked = enforceQuota();
      session.linkAliases(original, alias, saved);
      session.saveSnapshot(alias, saved, 'settled');
      expect(sessionStorage).toHaveLength(1);
      expect(loadChatHistory(original)).toEqual(saved);
      expect(window.location.href).toBe(url);
      expect(window.history.state.page).toBe('repo');
      expect(JSON.stringify(window.history.state)).not.toContain(saved[0].content);
      const fresh = createChatHistorySession();
      expect(fresh.load(alias)).toEqual(saved);
      blocked.mockRestore();
      fresh.saveSnapshot(alias, saved, 'settled');
      expect(window.history.state).toEqual({ page: 'repo' });
      expect(loadChatHistory(original)).toEqual([]);
      expect(loadChatHistory(alias)).toEqual(saved);
    } finally {
      window.history.replaceState(previous, '');
    }
  });

  it.each([
    ['the original has aged out', conversation(2), conversation(MAX_STORED_CHAT_MESSAGES + 2)],
    ['the first reply has arrived', [msg(0)], conversation(2)],
    ['the first reply has changed', [msg(0), { ...msg(1), content: 'partial' }], conversation(2)],
  ] as const)('keeps the first retained turn if %s', (_, originalMessages, messages) => {
    saveChatHistory(original, originalMessages);
    const session = createChatHistorySession();
    session.linkAliases(original, alias, originalMessages);
    refuseWritesTo(original);
    session.saveSnapshot(original, messages, 'settled');
    expect(loadChatHistory(original)).toEqual(originalMessages);
    expect(createChatHistorySession().load(alias)).toEqual(trimChatHistory(messages));
  });

  it('refreshes the old copy when the retained window only fits there', () => {
    const old = conversation(MAX_STORED_CHAT_MESSAGES);
    const next = conversation(MAX_STORED_CHAT_MESSAGES * 2);
    saveChatHistory(original, old);
    const session = createChatHistorySession();
    session.linkAliases(original, alias, old);
    refuseWritesTo(alias, 2);
    session.saveSnapshot(alias, next, 'settled');
    expect(createChatHistorySession().load(alias)).toEqual(trimChatHistory(next));
  });

  it.each(['streaming', 'settled'] as const)(
    'excludes a refused clear from a new %s conversation on reload',
    (phase) => {
      const old = conversation(2);
      const next = [msg(2), msg(3)];
      saveChatHistory(original, old);
      const session = createChatHistorySession();
      session.linkAliases(original, alias, old);
      const remove = Storage.prototype.removeItem;
      const blocked = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (
        this: Storage,
        key,
      ) {
        if (key === savedKey(original)) throw new Error('unavailable');
        remove.call(this, key);
      });
      session.saveSnapshot(alias, [], 'settled');
      session.saveSnapshot(alias, next, phase);
      expect(loadChatHistory(original)).toEqual(old);
      blocked.mockRestore();
      const fresh = createChatHistorySession();
      expect(fresh.load(original)).toEqual(next);
      expect(fresh.load(alias)).toEqual(next);
      fresh.saveSnapshot(alias, next, 'settled');
      expect(loadChatHistory(original)).toEqual([]);
    },
  );

  it('recovers the order when a later copy contains a longer suffix', () => {
    const all = conversation(8);
    saveChatHistory(original, all.slice(0, 2));
    saveChatHistory(alias, all.slice(4, 6));
    saveChatHistory(latest, all.slice(2));
    sessionStorage.setItem(
      'gitnexus-chat-aliases:v1',
      JSON.stringify([{ keys: [original, alias, latest] }]),
    );
    expect(createChatHistorySession().load(alias)).toEqual(all);
  });

  it.each([0, 2])('orders overlapping replies by successful writes with a limit of %i', (limit) => {
    const reply = (content: string) => [msg(2), { ...msg(3), content }];
    saveChatHistory(original, conversation(2));
    saveChatHistory(alias, reply('earlier'));
    saveChatHistory(latest, reply('later'));
    sessionStorage.setItem(
      'gitnexus-chat-aliases:v1',
      JSON.stringify([{ keys: [original, alias, latest] }]),
    );
    const session = createChatHistorySession();
    refuseWritesTo(alias, limit);
    session.saveSnapshot(alias, [...conversation(2), ...reply('current')], 'settled');
    expect(createChatHistorySession().load(alias)).toEqual([
      ...conversation(2),
      ...reply(limit ? 'current' : 'later'),
    ]);
  });
});

describe('chatHistoryKey', () => {
  it('gives the same repo path on two servers different keys', () => {
    expect(chatHistoryKey('http://localhost:4747', REPO)).not.toBe(
      chatHistoryKey('https://gitnexus.example.com', REPO),
    );
    expect(chatHistoryKey('http://localhost:4747', REPO)).not.toBe(
      chatHistoryKey('http://localhost:4848', REPO),
    );
  });

  it('gives two branch indexes of one repo path different keys', () => {
    const server = 'http://localhost:4747';
    expect(chatHistoryKey(server, REPO, 'main')).not.toBe(chatHistoryKey(server, REPO, 'release'));
    // A legacy entry with no branch is a third, separate index.
    expect(chatHistoryKey(server, REPO)).not.toBe(chatHistoryKey(server, REPO, 'main'));
  });

  it('gives one server spelled differently the same key', () => {
    const key = chatHistoryKey('http://localhost:4747', REPO);
    expect(chatHistoryKey('HTTP://LocalHost:4747/', REPO)).toBe(key);
    expect(chatHistoryKey('https://host.example.com:443/base/', REPO)).toBe(
      chatHistoryKey('https://host.example.com/base', REPO),
    );
  });

  it('keeps credentials out of the key', () => {
    expect(chatHistoryKey('https://user:secret@host.example.com', REPO)).toBe(
      chatHistoryKey('https://host.example.com', REPO),
    );
  });

  it('is empty, so nothing is saved, when the server or repo is missing', () => {
    expect(chatHistoryKey('', REPO)).toBe('');
    expect(chatHistoryKey('http://localhost:4747', '')).toBe('');
  });
});

describe('trimChatHistory', () => {
  it('never starts with an assistant or tool message', () => {
    const messages = [msg(1, 'assistant'), msg(2, 'tool'), msg(3, 'user'), msg(4, 'assistant')];
    expect(trimChatHistory(messages)).toEqual([msg(3, 'user'), msg(4, 'assistant')]);
  });

  it('returns nothing for a non-positive limit or no user message', () => {
    expect(trimChatHistory(conversation(4), 0)).toEqual([]);
    expect(trimChatHistory([msg(1, 'assistant')])).toEqual([]);
  });
});
