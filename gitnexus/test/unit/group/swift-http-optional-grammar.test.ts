import { afterEach, describe, expect, it, vi } from 'vitest';
import { SupportedLanguages } from 'gitnexus-shared';

// The parser loader reads GITNEXUS_SKIP_OPTIONAL_GRAMMARS once per module
// instance, so each load imports a fresh module graph with the env already set.
const ENV = 'GITNEXUS_SKIP_OPTIONAL_GRAMMARS';
const original = process.env[ENV];

async function loadFresh(skip: string | undefined) {
  if (skip === undefined) delete process.env[ENV];
  else process.env[ENV] = skip;
  vi.resetModules();
  const swift = await import('../../../src/core/group/extractors/http-patterns/swift.js');
  const registry = await import('../../../src/core/group/extractors/http-patterns/index.js');
  const loader = await import('../../../src/core/tree-sitter/parser-loader.js');
  return {
    plugin: swift.SWIFT_HTTP_PLUGIN,
    forSwift: registry.getPluginForFile('A.swift'),
    runtimeSkipped: loader.isGrammarRuntimeSkipped(SupportedLanguages.Swift),
  };
}

/**
 * Without the native Swift binding the plugin is null whatever the env says,
 * so a null plugin proves nothing about the opt-out: report skipped instead.
 */
async function swiftBindingAvailable(): Promise<boolean> {
  return (await loadFresh(undefined)).plugin !== null;
}

describe('Swift HTTP plugin and the optional-grammar runtime opt-out', () => {
  afterEach(() => {
    if (original === undefined) delete process.env[ENV];
    else process.env[ENV] = original;
    vi.resetModules();
  });

  it('is disabled and unregistered when GITNEXUS_SKIP_OPTIONAL_GRAMMARS names swift', async (ctx) => {
    if (!(await swiftBindingAvailable())) ctx.skip();
    const { plugin, forSwift, runtimeSkipped } = await loadFresh('swift');
    expect(runtimeSkipped).toBe(true);
    expect(plugin).toBeNull();
    expect(forSwift).toBeUndefined();
  });

  it('stays enabled when the opt-out names only other grammars', async (ctx) => {
    if (!(await swiftBindingAvailable())) ctx.skip();
    const { plugin, forSwift, runtimeSkipped } = await loadFresh('dart');
    expect(runtimeSkipped).toBe(false);
    expect(plugin).not.toBeNull();
    expect(forSwift).toBe(plugin);
  });
});
