import { describe, it, expect } from 'vitest';
import {
  TRUNCATION_NOTICE,
  capLines,
  clipToTokens,
  estimateTokensSafe,
  fitSectionsToBudget,
  joinSectionsToBudget,
  minContextWindow,
  fillTemplateWithinBudget,
  SYSTEM_PROMPT_RESERVE_TOKENS,
  promptTokenBudget,
} from '../../src/core/wiki/prompt-budget.js';

describe('promptTokenBudget', () => {
  it('reserves the completion, system prompt and a safety margin', () => {
    const budget = promptTokenBudget(131_072, 16_384, 'x'.repeat(300));
    expect(budget).toBeLessThan(131_072 - 16_384);
    expect(budget).toBeGreaterThan(100_000);
  });

  it('throws instead of returning a budget that cannot fit the window', () => {
    expect(() => promptTokenBudget(8_000, 16_384)).toThrow(
      'Context window (8000 tokens) is too small',
    );
    expect(() => promptTokenBudget(8_000, 2_000, 'x'.repeat(3_000))).toThrow('too small');
  });

  it('accepts the smallest window minContextWindow allows, even with a full-size system prompt', () => {
    const systemPrompt = 'x'.repeat(SYSTEM_PROMPT_RESERVE_TOKENS * 3);
    expect(promptTokenBudget(minContextWindow(16_384), 16_384, systemPrompt)).toBe(4_000);
  });
});

describe('clipToTokens', () => {
  it('leaves short text alone', () => {
    expect(clipToTokens('short', 100)).toBe('short');
  });

  it('cuts long text to the budget and marks the cut', () => {
    const clipped = clipToTokens('a'.repeat(10_000), 500);
    expect(estimateTokensSafe(clipped)).toBeLessThanOrEqual(500);
    expect(clipped.endsWith(TRUNCATION_NOTICE)).toBe(true);
  });

  it('stays within budgets too small for the notice', () => {
    expect(clipToTokens('a'.repeat(1_000), 0)).toBe('');
    const tiny = clipToTokens('a'.repeat(1_000), 5);
    expect(estimateTokensSafe(tiny)).toBeLessThanOrEqual(5);
  });
});

describe('fitSectionsToBudget', () => {
  it('returns sections unchanged when they already fit', () => {
    const sections = ['one', 'two'];
    expect(fitSectionsToBudget(sections, 1_000)).toEqual(sections);
  });

  it('keeps small sections intact and clips only the large ones', () => {
    const small = 'small section';
    const big = 'b'.repeat(30_000);
    const fitted = fitSectionsToBudget([small, big, big], 3_000);
    expect(fitted[0]).toBe(small);
    const total = fitted.reduce((sum, s) => sum + estimateTokensSafe(s), 0);
    expect(total).toBeLessThanOrEqual(3_000);
  });

  it('bounds the total for many sections', () => {
    const sections = Array.from({ length: 500 }, (_, i) => `#### m${i}\n${'x'.repeat(2_000)}`);
    const fitted = fitSectionsToBudget(sections, 20_000);
    expect(fitted).toHaveLength(500);
    expect(fitted.reduce((sum, s) => sum + estimateTokensSafe(s), 0)).toBeLessThanOrEqual(20_000);
  });

  it('bounds the total when each share is smaller than the truncation notice', () => {
    const sections = Array.from({ length: 500 }, () => 'y'.repeat(300));
    const fitted = fitSectionsToBudget(sections, 2_000);
    expect(fitted.reduce((sum, s) => sum + estimateTokensSafe(s), 0)).toBeLessThanOrEqual(2_000);
  });
});

describe('joinSectionsToBudget', () => {
  it('joins sections that fit without dropping any', () => {
    expect(joinSectionsToBudget(['a', 'b'], 1_000)).toBe('a\n\nb');
  });

  it('stays within budget when there are more sections than tokens', () => {
    const sections = Array.from({ length: 10_000 }, () => '');
    const joined = joinSectionsToBudget(sections, 4_000);
    expect(estimateTokensSafe(joined)).toBeLessThanOrEqual(4_000);
    expect(joined).toMatch(/\.\.\. \(\d+ more omitted\)$/);
  });

  it('stays within budget for many non-empty sections', () => {
    const sections = Array.from({ length: 5_000 }, (_, i) => `#### m${i}\n${'z'.repeat(400)}`);
    for (const budget of [3_000, 9_999, 20_000]) {
      expect(estimateTokensSafe(joinSectionsToBudget(sections, budget))).toBeLessThanOrEqual(
        budget,
      );
    }
  });

  it('takes no separator argument, so every join stays covered by the one-token reserve', () => {
    // @ts-expect-error a caller-chosen separator would not be budgeted
    expect(joinSectionsToBudget(['a', 'b'], 1_000, 'x'.repeat(100))).toBe('a\n\nb');
  });
});

describe('capLines', () => {
  it('keeps the first lines and reports how many were omitted', () => {
    const text = Array.from({ length: 10 }, (_, i) => `l${i}`).join('\n');
    expect(capLines(text, 3)).toBe('l0\nl1\nl2\n... (7 more omitted)');
    expect(capLines('a\nb', 3)).toBe('a\nb');
  });
});

describe('CJK-aware estimate', () => {
  it('counts a non-ASCII character at a token per UTF-8 byte and ASCII as a third', () => {
    expect(estimateTokensSafe('abc')).toBe(1);
    expect(estimateTokensSafe('模組說明')).toBe(12);
    expect(estimateTokensSafe('ab模')).toBe(4);
    expect(estimateTokensSafe('é')).toBe(2);
    expect(estimateTokensSafe('😀')).toBe(4);
    expect(estimateTokensSafe('\ud800')).toBe(3);
  });

  it('never budgets non-ASCII text below its UTF-8 size', () => {
    // A spread of CJK ideographs: cl100k_base spends 11,045 tokens on the
    // 4,697 a token per character allowed.
    let text = '';
    for (let i = 0; i < 20_000; i++) text += String.fromCodePoint(0x4e00 + ((i * 7919) % 0x5200));
    const kept = clipToTokens(text, 4_697).replace(TRUNCATION_NOTICE, '');
    expect(Buffer.byteLength(kept)).toBeLessThanOrEqual(4_697);
  });

  it('clips CJK text to its token budget', () => {
    const clipped = clipToTokens('模'.repeat(1_000), 100);
    expect(estimateTokensSafe(clipped)).toBeLessThanOrEqual(100);
    expect(clipped).toContain('truncated');
  });

  it('never splits a surrogate pair', () => {
    const clipped = clipToTokens('😀'.repeat(50), 15);
    expect(estimateTokensSafe(clipped)).toBeLessThanOrEqual(15);
    expect(clipped.replace(TRUNCATION_NOTICE, '')).toMatch(/^(?:😀)*$/u);
  });

  it('never ends clipped text on a lone high surrogate', () => {
    const text = '\ud800a'.repeat(200);
    for (let budget = 1; budget <= 60; budget++) {
      const kept = clipToTokens(text, budget).replace(TRUNCATION_NOTICE, '');
      const last = kept.codePointAt(kept.length - 1) ?? 0;
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
    }
  });
});

describe('fillTemplateWithinBudget', () => {
  const template = 'Head {{A}}\nEdges:\n{{B}}\nDocs:\n{{C}}\nTail {{A}}';

  it('leaves everything whole when it fits', () => {
    expect(
      fillTemplateWithinBudget(
        template,
        { A: 'x', B: { lines: ['1', '2'] }, C: { sections: ['d'] } },
        1_000,
      ),
    ).toBe('Head x\nEdges:\n1\n2\nDocs:\nd\nTail x');
  });

  it('keeps the whole prompt within budget for random mixed-script parts', () => {
    let seed = 11;
    const next = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
    const text = (n: number) =>
      Array.from({ length: n }, () => (next(3) === 0 ? '模' : 'ab ')).join('');
    for (let trial = 0; trial < 200; trial++) {
      const budget = 40 + next(400);
      const prompt = fillTemplateWithinBudget(
        template,
        {
          A: text(next(200)),
          B: { lines: Array.from({ length: next(60) }, () => text(next(40))), max: 1 + next(50) },
          C: { sections: Array.from({ length: next(30) }, () => text(next(300))) },
        },
        budget,
      );
      expect(estimateTokensSafe(prompt)).toBeLessThanOrEqual(budget);
    }
  });

  it('throws when the template alone exceeds the budget', () => {
    expect(() => fillTemplateWithinBudget('x'.repeat(300), {}, 50)).toThrow('template alone');
  });
});
