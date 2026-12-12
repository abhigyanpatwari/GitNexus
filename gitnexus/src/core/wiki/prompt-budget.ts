/**
 * Prompt budgeting for wiki generation.
 *
 * `estimateTokens` (chars / 4) undershoots for identifier- and path-heavy
 * text, so a prompt it calls "small" can still overflow the model's context
 * window. Everything here uses a more pessimistic estimate and reserves room
 * for the completion, the system prompt and a safety margin.
 */

import { fillTemplate } from './prompts.js';

/**
 * Costs are counted in thirds of a token. An ASCII code unit (code, paths,
 * identifiers) costs one third: a heuristic for source text, not a bound, as
 * dense data such as base64 can cost more. Any other character costs a token
 * per UTF-8 byte, the most a byte-level tokenizer can spend on it: cl100k
 * spends two or three tokens on less common CJK characters, so a token per
 * character let clipped CJK text overflow the window (`--lang` can ask for
 * Chinese, and generated summaries are fed back into later prompts).
 */
const THIRDS_PER_TOKEN = 3;

/** Cost of the UTF-16 code unit at a position whose `codePointAt` is `code`. */
function unitCost(code: number): number {
  if (code < 0x80) return 1;
  if (code < 0x800) return 2 * THIRDS_PER_TOKEN;
  // The high half of a surrogate pair: with its low half (3 tokens) it makes
  // the 4 bytes of the pair. A lone surrogate costs 3, like the U+FFFD that
  // replaces it in UTF-8.
  if (code > 0xffff) return THIRDS_PER_TOKEN;
  return 3 * THIRDS_PER_TOKEN;
}

function costInThirds(text: string): number {
  let cost = 0;
  for (let i = 0; i < text.length; i++) cost += unitCost(text.codePointAt(i) ?? 0);
  return cost;
}

/** Longest prefix of `text` costing at most `limit` thirds, never splitting a surrogate pair. */
function prefixWithin(text: string, limit: number): string {
  let cost = 0;
  let end = 0;
  while (end < text.length) {
    const next = cost + unitCost(text.codePointAt(end) ?? 0);
    if (next > limit) break;
    cost = next;
    end++;
  }
  // Never end on a high surrogate: codePointAt(end - 1) is above U+FFFF when a
  // pair is cut in half, and is the surrogate itself when it stands alone.
  const last = end > 0 ? (text.codePointAt(end - 1) ?? 0) : 0;
  if (end < text.length && (last > 0xffff || (last >= 0xd800 && last <= 0xdbff))) end--;
  return text.slice(0, end);
}
/** Tokens held back for tokenizer variance and request framing. */
const SAFETY_MARGIN_TOKENS = 2_000;
/** Smallest user-prompt budget wiki generation can work with. */
const MIN_PROMPT_TOKENS = 4_000;

export const TRUNCATION_NOTICE = '\n\n... (truncated to fit the model context window)';

export function estimateTokensSafe(text: string): number {
  return Math.ceil(costInThirds(text) / THIRDS_PER_TOKEN);
}

/**
 * Room held for a system prompt when checking the smallest window. Every wiki
 * system prompt, with the longest `--lang` instruction appended, fits in it
 * (pinned by a test), so a window `minContextWindow` accepts can always budget
 * a prompt.
 */
export const SYSTEM_PROMPT_RESERVE_TOKENS = 500;

/**
 * Smallest context window that leaves room for the completion, the safety
 * margin, a system prompt and a minimal user prompt.
 */
export function minContextWindow(maxCompletionTokens: number): number {
  return (
    maxCompletionTokens + SAFETY_MARGIN_TOKENS + SYSTEM_PROMPT_RESERVE_TOKENS + MIN_PROMPT_TOKENS
  );
}

/**
 * Tokens available for the user prompt: the context window minus the
 * completion budget, the system prompt and a safety margin. Throws when that
 * leaves less than a minimal prompt, since any request would then overflow.
 */
export function promptTokenBudget(
  contextWindow: number,
  maxCompletionTokens: number,
  systemPrompt = '',
): number {
  const budget =
    contextWindow - maxCompletionTokens - estimateTokensSafe(systemPrompt) - SAFETY_MARGIN_TOKENS;
  if (budget < MIN_PROMPT_TOKENS) {
    throw new Error(
      `Context window (${contextWindow} tokens) is too small: after ${maxCompletionTokens} ` +
        `completion tokens, the system prompt and a ${SAFETY_MARGIN_TOKENS}-token margin, ` +
        `less than ${MIN_PROMPT_TOKENS} tokens are left for the prompt. Raise --context-window ` +
        `or lower --max-completion-tokens.`,
    );
  }
  return budget;
}

/** Cut `text` to at most `maxTokens` (pessimistic estimate), marking the cut. */
export function clipToTokens(text: string, maxTokens: number): string {
  const limit = Math.max(0, maxTokens) * THIRDS_PER_TOKEN;
  if (costInThirds(text) <= limit) return text;
  const notice = costInThirds(TRUNCATION_NOTICE);
  // No room for the notice: a plain cut is the only way to stay within budget.
  if (limit <= notice) return prefixWithin(text, limit);
  return prefixWithin(text, limit - notice) + TRUNCATION_NOTICE;
}

/**
 * Split `total` tokens among parts that want `wanted[i]` each. Parts under
 * their equal share keep what they want, and the room they leave over is
 * split among the larger ones, so a few large parts cannot starve the small.
 */
function shareBudget(wanted: number[], total: number): number[] {
  const shares = [...wanted];
  let remaining = Math.max(0, total);
  let left = wanted.length;
  const order = wanted
    .map((tokens, index) => ({ index, tokens }))
    .sort((a, b) => a.tokens - b.tokens);
  for (const { index, tokens } of order) {
    shares[index] = Math.min(tokens, Math.floor(remaining / left));
    remaining -= shares[index];
    left -= 1;
  }
  return shares;
}

/**
 * Fit several sections into one shared token budget. Sections under their
 * equal share keep their text, and the room they leave over is split among
 * the longer ones, so a few large sections cannot starve the small ones.
 */
export function fitSectionsToBudget(sections: string[], maxTokens: number): string[] {
  const joinCost = 1; // newline-ish separators are cheap; keep one token each
  const remaining = Math.max(0, maxTokens - sections.length * joinCost);
  const tokens = sections.map(estimateTokensSafe);
  if (tokens.reduce((sum, t) => sum + t, 0) <= remaining) return sections;
  const shares = shareBudget(tokens, remaining);
  return sections.map((text, i) => (tokens[i] > shares[i] ? clipToTokens(text, shares[i]) : text));
}

/** Tokens held back for the "N more omitted" line in `joinSectionsToBudget`. */
const OMITTED_NOTE_TOKENS = 10;

/** Separator `joinSectionsToBudget` puts between sections (reserved at one token per join). */
const SECTION_SEPARATOR = '\n\n';

/**
 * Join sections with a blank line and keep the whole string within
 * `maxTokens`. Each join is budgeted at one token, which holds for the fixed
 * `'\n\n'` separator. When there is less than about two tokens per section,
 * only the first sections are kept and a final line says how many were left out.
 * Returns '' when that is the case and `maxTokens` is below the 10-token
 * reserve for the omission note.
 */
export function joinSectionsToBudget(sections: string[], maxTokens: number): string {
  if (sections.length * 2 <= maxTokens) {
    return fitSectionsToBudget(sections, maxTokens).join(SECTION_SEPARATOR);
  }
  if (maxTokens < OMITTED_NOTE_TOKENS) return '';
  const room = maxTokens - OMITTED_NOTE_TOKENS;
  const keep = Math.floor(room / 2);
  const note = `... (${sections.length - keep} more omitted)`;
  return [...fitSectionsToBudget(sections.slice(0, keep), room), note].join(SECTION_SEPARATOR);
}

/**
 * Return the first `maxLines` lines of a newline-separated block. When lines
 * were dropped, the kept lines are followed by one "... (N more omitted)" line.
 */
export function capLines(text: string, maxLines: number): string {
  const lines = text.split('\n');
  if (lines.length <= maxLines) return text;
  return `${lines.slice(0, maxLines).join('\n')}\n... (${lines.length - maxLines} more omitted)`;
}

/**
 * Keep whole lines from the start, at most `max` of them, within `maxTokens`,
 * and say how many were left out.
 */
function keepLines(lines: string[], maxTokens: number, max: number): string {
  const full = lines.join('\n');
  if (lines.length <= max && estimateTokensSafe(full) <= maxTokens) return full;
  if (maxTokens < OMITTED_NOTE_TOKENS) return '';
  const room = (maxTokens - OMITTED_NOTE_TOKENS) * THIRDS_PER_TOKEN;
  let cost = 0;
  let kept = 0;
  while (kept < Math.min(max, lines.length)) {
    const next = cost + costInThirds(lines[kept]) + (kept ? 1 : 0);
    if (next > room) break;
    cost = next;
    kept++;
  }
  const note = `... (${lines.length - kept} more omitted)`;
  return [...lines.slice(0, kept), note].join('\n');
}

/**
 * A variable in `fillTemplateWithinBudget`: plain text is clipped at the end;
 * `sections` keeps every section and clips the long ones; `lines` keeps whole
 * lines in order, at most `max` of them, and reports the rest as omitted.
 */
export type PromptPart = string | { sections: string[] } | { lines: string[]; max?: number };

/** Tokens a part needs to come through whole, including the per-section join reserve. */
function partTokens(part: PromptPart): number {
  if (typeof part === 'string') return estimateTokensSafe(part);
  if ('sections' in part)
    return part.sections.reduce((sum, section) => sum + estimateTokensSafe(section) + 1, 0);
  const max = part.max ?? part.lines.length;
  const note = part.lines.length > max ? OMITTED_NOTE_TOKENS : 0;
  return estimateTokensSafe(part.lines.slice(0, max).join('\n')) + note;
}

/** Fit one part into `limit` tokens. */
function fitPart(part: PromptPart, limit: number): string {
  if (typeof part === 'string') return clipToTokens(part, limit);
  if ('sections' in part) return joinSectionsToBudget(part.sections, limit);
  return keepLines(part.lines, limit, part.max ?? part.lines.length);
}

/**
 * Fill `template` so the complete prompt stays within `budget` tokens. The
 * template's own text is fixed; every variable shares what it leaves, so no
 * single reference block (call edges, process lists, project info) can push
 * the request past the window. Throws when the template alone does not fit.
 */
export function fillTemplateWithinBudget(
  template: string,
  parts: Record<string, PromptPart>,
  budget: number,
): string {
  const keys = Object.keys(parts);
  const empty = Object.fromEntries(keys.map((key) => [key, '']));
  const room = budget - estimateTokensSafe(fillTemplate(template, empty));
  if (room < 0) throw new Error('The prompt template alone exceeds its token budget');
  // A variable used twice costs twice.
  const uses = keys.map((key) => template.split(`{{${key}}}`).length - 1);
  const wanted = keys.map((key, i) => partTokens(parts[key]) * uses[i]);
  const shares = shareBudget(wanted, room);
  const vars: Record<string, string> = {};
  keys.forEach((key, i) => {
    const limit = uses[i] ? Math.floor(shares[i] / uses[i]) : 0;
    vars[key] = fitPart(parts[key], limit);
  });
  return fillTemplate(template, vars);
}
