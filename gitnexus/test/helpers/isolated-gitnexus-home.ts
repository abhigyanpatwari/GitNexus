/**
 * Vitest global setup: run the suite against a throwaway GITNEXUS_HOME.
 *
 * getGlobalDir() falls back to ~/.gitnexus, so a test that reaches the real
 * registry, upload root or auto-sync state without setting GITNEXUS_HOME
 * itself writes into the developer's own home. A local `npm test` otherwise
 * leaves its temp repos in ~/.gitnexus/registry.json, where `gitnexus list`
 * and the MCP server pick them up. The embedding runtime has its own variable,
 * so it is pointed into the same directory: an install that a test forgets to
 * stub lands here instead of in ~/.gitnexus/embedding-runtime.
 *
 * Workers are forked after global setup and inherit both variables, as do CLI
 * children spawned with `{ ...process.env }`. Tests that check the ~/.gitnexus
 * fallback delete the variable themselves.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export default function setup(): () => void {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-test-home-'));
  // Setup and uninstall tests redirect HOME. An inherited CODEX_HOME would
  // still point them at the developer's real MCP config and hooks.
  delete process.env.CODEX_HOME;
  process.env.GITNEXUS_HOME = home;
  process.env.GITNEXUS_EMBEDDING_RUNTIME_DIR = path.join(home, 'embedding-runtime');
  return () => {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  };
}
