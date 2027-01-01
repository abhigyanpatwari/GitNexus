/**
 * Chat history per server and repository that survives page reloads (#432).
 *
 * Stored in sessionStorage, like the LLM provider settings
 * (`settings-service.ts`) and the deploy token (`AUTH_TOKEN_STORAGE_KEY`): a
 * reload restores the conversation, but closing the tab does not leave code
 * excerpts from it on disk. It also keeps the history's lifetime in step with
 * the API key the agent needs to continue it.
 *
 * Every function here fails soft: if storage is unavailable, full or holds
 * something unreadable, chat keeps working in memory exactly as before.
 */
import type { ChatMessage } from './types';

export const CHAT_HISTORY_STORAGE_PREFIX = 'gitnexus-chat-history:v1:';
export const MAX_STORED_CHAT_MESSAGES = 50;

const ROLES: ReadonlySet<string> = new Set(['user', 'assistant', 'tool']);

const storageKey = (repoKey: string): string => `${CHAT_HISTORY_STORAGE_PREFIX}${repoKey}`;

/** `value` without its trailing slashes; a scan, so linear on any input. */
const withoutTrailingSlashes = (value: string): string => {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end--;
  return value.slice(0, end);
};

/**
 * `serverUrl` reduced to origin plus base path, so spellings of one server
 * (`HTTP://Host:80/`, `http://host`) share a key and credentials never enter
 * it. A relative same-origin base resolves against the page.
 */
const serverIdentity = (serverUrl: string): string => {
  const trimmed = serverUrl.trim();
  try {
    const base = typeof location === 'undefined' ? undefined : location.href;
    const url = new URL(trimmed, base);
    return `${url.origin}${withoutTrailingSlashes(url.pathname)}`;
  } catch {
    return withoutTrailingSlashes(trimmed);
  }
};

/**
 * The key a conversation is saved under: the server it came from, the repo's
 * identity on that server (its path, or its name when the server reports no
 * path) and the branch its index was built from (`BackendRepo.branch`, absent
 * on legacy and non-git entries). Each part keeps apart transcripts that would
 * otherwise share a key, so that one index's code excerpts never show up in,
 * or get replayed to the agent of, another's chat:
 * - two servers can each report a repo at the same path;
 * - since #3199 a branch-pinned analyze registers its own entry for the same
 *   path, and only `branch` tells those entries apart.
 * Empty when the server or repo is missing, which loads and saves nothing.
 */
export const chatHistoryKey = (serverUrl: string, repoIdentity: string, branch?: string): string =>
  serverUrl && repoIdentity
    ? JSON.stringify([serverIdentity(serverUrl), repoIdentity, branch ?? ''])
    : '';

const getStorage = (): Storage | null => {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    // Some browsers throw on access when site data is blocked.
    return null;
  }
};

type Fields = Record<string, unknown>;

const isObject = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** `value` if it is an array whose every item passes `isItem`, else undefined. */
const arrayOf = (value: unknown, isItem: (item: Fields) => boolean): unknown[] | undefined =>
  Array.isArray(value) && value.every((item) => isObject(item) && isItem(item)) ? value : undefined;

/** Absent, or a value of type `type`. */
const isOptional = (value: unknown, type: 'string'): boolean =>
  value === undefined || typeof value === type;

const STEP_TYPES: ReadonlySet<string> = new Set(['reasoning', 'tool_call', 'content']);
const TOOL_CALL_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'running',
  'completed',
  'error',
  'stopped',
]);

// A ToolCallInfo. ToolCallCard renders `name`, `result` and the status label
// as they are, so a non-string there would throw while the chat renders.
const isToolCallInfo = (value: unknown): boolean =>
  isObject(value) &&
  typeof value.id === 'string' &&
  typeof value.name === 'string' &&
  isObject(value.args) &&
  isOptional(value.result, 'string') &&
  typeof value.status === 'string' &&
  TOOL_CALL_STATUSES.has(value.status);

// A MessageStep. The chat panel renders `content` and `toolCall` as they are.
const isStep = (s: Fields) =>
  typeof s.id === 'string' &&
  typeof s.type === 'string' &&
  STEP_TYPES.has(s.type) &&
  isOptional(s.content, 'string') &&
  (s.toolCall === undefined || isToolCallInfo(s.toolCall));

// An AgentToolCall as normalizeToolCalls writes it: `id` can be missing and
// `type` is whatever the provider sent, but `name` and `args` are always set.
const isAgentToolCall = (t: Fields) =>
  typeof t.name === 'string' &&
  isObject(t.args) &&
  isOptional(t.id, 'string') &&
  isOptional(t.type, 'string');

// Matches AgentHistoryMessage: only assistant turns and tool results, and a
// tool result must name the call it answers. The agent replays any other role
// as an assistant message, and passes an assistant turn's `toolCalls` and
// `reasoningContent` to the model as they are, so anything that does not have
// that shape is rejected rather than replayed.
const isHistoryMessage = (h: Fields) => {
  if (typeof h.content !== 'string') return false;
  if (h.role === 'assistant') {
    return (
      isOptional(h.reasoningContent, 'string') &&
      (h.toolCalls === undefined || arrayOf(h.toolCalls, isAgentToolCall) !== undefined)
    );
  }
  return h.role === 'tool' && typeof h.toolCallId === 'string' && isOptional(h.name, 'string');
};

/**
 * The fields of a message that are stored. The deprecated `toolCalls` is left
 * out: every tool call is also a `steps` entry, and the chat panel renders
 * `toolCalls` only for a message without steps, which never has tool calls.
 */
const toStoredMessage = (m: ChatMessage): ChatMessage => {
  const stored: ChatMessage = {
    id: m.id,
    role: m.role,
    content: m.content,
    timestamp: m.timestamp,
  };
  if (m.steps) stored.steps = m.steps;
  if (m.historyMessages) stored.historyMessages = m.historyMessages;
  if (m.toolCallId !== undefined) stored.toolCallId = m.toolCallId;
  return stored;
};

/**
 * A stored entry as a ChatMessage, or null if its required fields are
 * missing. The optional `steps` and `historyMessages` are kept only when they
 * are arrays of the right shape: the chat panel maps over `steps` and the
 * agent replays `historyMessages`, so a malformed one is dropped rather than
 * allowed to break rendering or the next turn.
 */
const toChatMessage = (value: unknown): ChatMessage | null => {
  if (!isObject(value)) return null;
  const { id, role, content, timestamp } = value;
  if (
    typeof id !== 'string' ||
    typeof role !== 'string' ||
    !ROLES.has(role) ||
    typeof content !== 'string' ||
    typeof timestamp !== 'number'
  ) {
    return null;
  }
  const message: ChatMessage = {
    id,
    role: role as ChatMessage['role'],
    content,
    timestamp,
  };
  const steps = arrayOf(value.steps, isStep);
  if (steps) message.steps = steps as ChatMessage['steps'];
  const historyMessages = arrayOf(value.historyMessages, isHistoryMessage);
  if (historyMessages) message.historyMessages = historyMessages as ChatMessage['historyMessages'];
  if (typeof value.toolCallId === 'string') message.toolCallId = value.toolCallId;
  return message;
};

/**
 * The newest `limit` messages, starting at a user message, so a trimmed
 * transcript never opens with an assistant reply or tool result whose
 * question was cut away.
 */
export const trimChatHistory = (
  messages: readonly ChatMessage[],
  limit: number = MAX_STORED_CHAT_MESSAGES,
): ChatMessage[] => {
  if (limit <= 0) return [];
  const tail = messages.slice(-limit);
  const firstUser = tail.findIndex((m) => m.role === 'user');
  return firstUser === -1 ? [] : tail.slice(firstUser);
};

export const loadChatHistory = (repoKey: string): ChatMessage[] => {
  const storage = getStorage();
  if (!storage || !repoKey) return [];
  try {
    const raw = storage.getItem(storageKey(repoKey));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const messages = parsed.map(toChatMessage).filter((m): m is ChatMessage => m !== null);
    return trimChatHistory(messages);
  } catch {
    return [];
  }
};

/**
 * Store the newest messages for `repoKey`. An empty list removes the entry.
 * Return true only for a clear or a complete write within the retention limit.
 * After a quota retry, an older key may still hold the only complete copy.
 *
 * By default, if the write is refused (usually the quota), the oldest whole turns
 * are dropped one at a time until it fits. If not even the newest turn fits,
 * the entry saved last time is left as it is: a reload then shows the
 * conversation up to that point rather than losing all of it.
 */
export const saveChatHistory = (
  repoKey: string,
  messages: readonly ChatMessage[],
  onQuota: 'trim' | 'preserve' = 'trim',
): boolean => {
  const minimum = onQuota === 'preserve' ? messages.length : 0;
  return writeChatHistory(repoKey, messages, minimum) === 'complete';
};

// A partial write updates the order of alias copies. A refused write does not.
function writeChatHistory(repoKey: string, messages: readonly ChatMessage[], minimum: number) {
  const storage = getStorage();
  if (!storage || !repoKey) return 'refused';
  const key = storageKey(repoKey);
  const toStore = trimChatHistory(messages).map(toStoredMessage);
  if (toStore.length === 0) {
    try {
      storage.removeItem(key);
      return 'complete';
    } catch {
      return 'refused';
    }
  }
  // trimChatHistory starts at a user message, so each turn starts at one.
  const turnStarts = toStore.flatMap((m, i) => (m.role === 'user' ? [i] : []));
  for (const start of turnStarts) {
    // Always try the complete retained history. During a migration
    // only drop turns that are already recoverable from another copy.
    if (start > 0 && toStore.length - start < minimum) break;
    try {
      storage.setItem(key, JSON.stringify(start === 0 ? toStore : toStore.slice(start)));
      return start === 0 ? 'complete' : 'partial';
    } catch {
      // Retry with the next whole turn if the retention limit allows it.
    }
  }
  return 'refused';
}

// Only unresolved migrations need a record. Keep the keys that still
// need cleanup separate from the copies that can be read, oldest first.
const PENDING_ALIASES = 'gitnexus-chat-aliases:v1';

type PendingChatHistory = {
  keys: Set<string>;
  copies: Set<string>;
  messages?: ChatMessage[];
};

const parseHistoryKey = (key: unknown): string | undefined => {
  if (typeof key !== 'string') return;
  let fields: unknown;
  try {
    fields = JSON.parse(key);
  } catch {
    return undefined;
  }
  if (!Array.isArray(fields) || fields.length !== 3 || !fields.every((v) => typeof v === 'string'))
    return;
  const [server, repo, branch] = fields;
  if (server && repo) return JSON.stringify([server, branch]);
};

const validAliasKeys = (keys: unknown): keys is string[] => {
  if (!Array.isArray(keys) || keys.length === 0) return false;
  const scope = parseHistoryKey(keys[0]);
  return !!scope && keys.every((key) => parseHistoryKey(key) === scope);
};

function readCopies(record: Fields, keys: Set<string>) {
  // Earlier records either merged every key or suppressed the whole group.
  if (record.cleared === true) return new Set<string>();
  const count = record.savedCount === undefined ? keys.size : record.savedCount;
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 0 || count > keys.size)
    return;
  return new Set([...keys].slice(0, count));
}

// If the tab quota is exhausted, the current history entry can carry
// just the key binding through a reload. Never put messages in history
// or change the bookmark to store this fallback.
function readAliasFallback() {
  try {
    const state: unknown = window.history.state;
    if (isObject(state) && typeof state[PENDING_ALIASES] === 'string')
      return state[PENDING_ALIASES];
  } catch {
    // History access is optional.
  }
}

function setAliasFallback(binding?: string) {
  try {
    const state: unknown = window.history.state;
    if (state !== null && !isObject(state)) return;
    if (state?.[PENDING_ALIASES] === binding) return;
    const next = { ...state };
    if (binding) next[PENDING_ALIASES] = binding;
    else delete next[PENDING_ALIASES];
    window.history.replaceState(next, '');
  } catch {
    // With both browser stores unavailable the session remains in memory.
  }
}

function readPendingAliases() {
  const pending = new Map<string, PendingChatHistory>();
  try {
    const records: unknown = JSON.parse(
      readAliasFallback() ?? getStorage()?.getItem(PENDING_ALIASES) ?? '[]',
    );
    if (!Array.isArray(records)) return pending;
    for (const record of records) {
      if (!isObject(record) || !validAliasKeys(record.keys)) continue;
      const keys = new Set(record.keys);
      // A refused clear can leave exactly one stale key to remove on reload.
      const copies = readCopies(record, keys);
      if (!copies || (keys.size < 2 && copies.size > 0)) continue;
      if (record.keys.some((key) => pending.has(key))) continue;
      const history = { keys, copies };
      for (const key of keys) pending.set(key, history);
    }
  } catch {
    // Unreadable alias records cannot redirect a conversation.
  }
  return pending;
}

function storePendingAliases(pending: Map<string, PendingChatHistory>) {
  const storage = getStorage();
  if (!storage) return;
  // Store each key once. Only the first savedCount entries contribute
  // messages. A refused removal stays in the list solely for cleanup.
  const records = Array.from(new Set(pending.values()), ({ keys, copies }) => ({
    keys: [...new Set([...copies, ...keys])],
    savedCount: copies.size,
  }));
  const binding = JSON.stringify(records);
  try {
    if (records.length) storage.setItem(PENDING_ALIASES, binding);
    else storage.removeItem(PENDING_ALIASES);
    setAliasFallback();
  } catch {
    setAliasFallback(binding);
  }
}

function mergeStoredTurns(keys: Set<string>): ChatMessage[] {
  const messages = new Map<string, ChatMessage>();
  for (const key of keys) {
    // The newer copy can overlap the original or finish a streaming reply.
    // Replace the whole overlapping suffix in its saved order, including
    // turns missing from a shorter, earlier copy.
    for (const message of loadChatHistory(key)) {
      messages.delete(message.id);
      messages.set(message.id, message);
    }
  }
  return trimChatHistory([...messages.values()]);
}

// Skip only whole turns that the other copies can restore exactly.
// Keep the newest turn as a useful standalone snapshot even if all agree.
function snapshotToStore(copies: Set<string>, destination: string, messages: ChatMessage[]) {
  const remaining = new Set(copies);
  remaining.delete(destination);
  const source = mergeStoredTurns(remaining);
  const start = source.findIndex((m) => m.id === messages[0]?.id);
  if (start < 0) return messages;
  let turn = 0;
  try {
    for (const [i, message] of messages.entries()) {
      if (message.role === 'user') turn = i;
      const saved = source[start + i];
      if (
        !saved ||
        JSON.stringify(toStoredMessage(saved)) !== JSON.stringify(toStoredMessage(message))
      )
        break;
    }
  } catch {
    // An unserializable turn cannot be treated as saved.
  }
  return messages.slice(turn);
}

function recordSnapshot(history: PendingChatHistory, key: string) {
  history.copies.delete(key);
  history.copies.add(key);
}

/** Track only verified path changes. Keys already include server and branch.
 * A completed write or an explicit clear can retire the other spellings. */
export function createChatHistorySession() {
  const pending = readPendingAliases();

  const linkAliases = (from: string, to: string, messages: readonly ChatMessage[]) => {
    const previous = pending.get(from);
    const keys = new Set([...(previous?.keys ?? [from]), ...(pending.get(to)?.keys ?? [to])]);
    const copies = new Set(previous?.copies ?? [from]);
    const history = { keys, copies, messages: trimChatHistory(messages) };
    for (const key of keys) pending.set(key, history);
  };

  const load = (key: string) => {
    const history = pending.get(key);
    if (!history) return loadChatHistory(key);
    history.messages ??= mergeStoredTurns(history.copies);
    return history.messages;
  };

  const savePendingSnapshot = (
    key: string,
    history: PendingChatHistory,
    messages: ChatMessage[],
  ) => {
    // Reserve space for the binding first. If the write fails we still
    // need the previous merge order and any pending removals on reload.
    storePendingAliases(pending);
    const [original, ...aliases] = history.copies;
    const alternate = aliases.at(-1) ?? [...history.keys].find((k) => k !== original);
    const destination = key === original ? alternate : key;
    if (!destination) return;
    const snapshot = snapshotToStore(history.copies, destination, messages);
    const full = snapshot.length === messages.length;
    const candidate = full ? messages : trimChatHistory(messages.slice(1));
    // Even the first write to an alias must retain every uncovered turn.
    const result = writeChatHistory(destination, candidate, snapshot.length);
    if (result === 'refused') {
      // Replacing the original can fit when duplicating it cannot. Never
      // trim it or replace a split history with an incomplete snapshot.
      const canRefresh = full || !history.copies.has(destination);
      if (!original || key === original || !canRefresh) return;
      if (!saveChatHistory(original, messages, 'preserve')) return;
      history.copies = new Set([original]);
    } else {
      if (result === 'complete' && full) history.copies.clear();
      recordSnapshot(history, destination);
    }
    storePendingAliases(pending);
  };

  const dropStaleKeys = (history: PendingChatHistory, key: string, complete: boolean) => {
    for (const alias of history.keys) {
      if (alias !== key && saveChatHistory(alias, [])) {
        history.keys.delete(alias);
        pending.delete(alias);
      }
    }
    if (complete && history.keys.size === 1) pending.delete(key);
  };

  const saveSnapshot = (
    key: string,
    messages: readonly ChatMessage[],
    phase: 'streaming' | 'settled',
  ) => {
    const history = pending.get(key);
    if (!history) {
      saveChatHistory(key, messages);
      return;
    }
    history.messages = trimChatHistory(messages);
    const complete = saveChatHistory(key, messages, 'preserve');
    if (!complete && history.messages.length) {
      savePendingSnapshot(key, history, history.messages);
      return;
    }
    // A complete snapshot supersedes even copies we cannot remove.
    // Keep an empty set on a refused clear, until fresh data is written.
    history.copies.clear();
    if (history.messages.length) history.copies.add(key);
    if (phase === 'settled') dropStaleKeys(history, key, complete);
    storePendingAliases(pending);
  };

  return { linkAliases, load, saveSnapshot };
}
