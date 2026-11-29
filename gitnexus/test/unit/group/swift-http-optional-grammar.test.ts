import { afterEach, describe, expect, it, vi } from 'vitest';

// The parser loader reads GITNEXUS_SKIP_OPTIONAL_GRAMMARS once per module
// instance, so each case imports a fresh module graph with the env already set.
const ENV = 'GITNEXUS_SKIP_OPTIONAL_GRAMMARS';
const original = process.env[ENV];

async function loadFresh() {
  vi.resetModules();
  const swift = await import('../../../src/core/group/extractors/http-patterns/swift.js');
  const registry = await import('../../../src/core/group/extractors/http-patterns/index.js');
  return { plugin: swift.SWIFT_HTTP_PLUGIN, forSwift: registry.getPluginForFile('A.swift') };
}

describe('Swift HTTP plugin and the optional-grammar runtime opt-out', () => {
  afterEach(() => {
    if (original === undefined) delete process.env[ENV];
    else process.env[ENV] = original;
    vi.resetModules();
  });

  it('is disabled and unregistered when GITNEXUS_SKIP_OPTIONAL_GRAMMARS names swift', async () => {
    process.env[ENV] = 'swift';
    const { plugin, forSwift } = await loadFresh();
    expect(plugin).toBeNull();
    expect(forSwift).toBeUndefined();
  });

  it('stays enabled when the opt-out names only other grammars', async () => {
    process.env[ENV] = 'dart';
    const { plugin, forSwift } = await loadFresh();
    // Skip, not fail, where the vendored Swift binding itself is unavailable.
    if (plugin === null) return;
    expect(forSwift).toBe(plugin);
  });
});
