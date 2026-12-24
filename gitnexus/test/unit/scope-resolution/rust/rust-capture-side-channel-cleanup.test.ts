/**
 * The Rust provider records module-level macro facts during its capture pass
 * and the caller drains them through `collectCaptureSideChannel` after a
 * successful extraction (#4448). These cases force a failure after the facts
 * are recorded and check that nothing is retained or reused for the path.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { LanguageProvider } from '../../../../src/core/ingestion/language-provider.js';
import { rustProvider } from '../../../../src/core/ingestion/languages/rust.js';
import { emitRustScopeCaptures } from '../../../../src/core/ingestion/languages/rust/captures.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';

const FILE = 'src/lib.rs';
// rustc prints 71 for probe().
const WITH_FACTS = `macro_rules! stamp { () => { 71 } }
mod helpers;
pub fn probe() -> i32 { stamp!() }
`;
const FACT_FREE = `pub fn probe() -> i32 { 0 }
`;

const collect = () => rustProvider.collectCaptureSideChannel?.(FILE);

/** Runs the real Rust capture pass, then fails as a later extraction step would. */
const failingAfterCapture: LanguageProvider = {
  ...rustProvider,
  emitScopeCaptures: (...args: Parameters<NonNullable<LanguageProvider['emitScopeCaptures']>>) => {
    rustProvider.emitScopeCaptures?.(...args);
    throw new Error('forced failure after the capture pass');
  },
};

describe('Rust capture side channel after a failed extraction', () => {
  afterEach(() => {
    collect();
  });

  it('records facts on success and hands them over exactly once', () => {
    expect(extractParsedFile(rustProvider, WITH_FACTS, FILE)).toBeDefined();
    const facts = collect() as { macros: { name: string }[] } | undefined;
    expect(facts?.macros.map((macro) => macro.name)).toEqual(['stamp']);
    expect(collect()).toBeUndefined();
  });

  it('releases the facts recorded before the failure', () => {
    const warnings: string[] = [];
    expect(
      extractParsedFile(failingAfterCapture, WITH_FACTS, FILE, (message) => warnings.push(message)),
    ).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(collect()).toBeUndefined();
  });

  it('does not reuse facts from a failed run for a later fact-free source at the same path', () => {
    extractParsedFile(failingAfterCapture, WITH_FACTS, FILE, () => {});
    expect(extractParsedFile(rustProvider, FACT_FREE, FILE)).toBeDefined();
    expect(collect()).toBeUndefined();
  });

  it('does not reuse undrained facts when the same path is captured again', () => {
    emitRustScopeCaptures(WITH_FACTS, FILE);
    emitRustScopeCaptures(FACT_FREE, FILE);
    expect(collect()).toBeUndefined();
  });
});
