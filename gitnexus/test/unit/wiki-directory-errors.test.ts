import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WikiGenerator } from '../../src/core/wiki/generator.js';

describe('WikiGenerator directory read errors', () => {
  let repoDir: string;

  /** A generator over a fresh temp repo; `createWikiDir: false` leaves the wiki directory missing. */
  async function makeGenerator(
    options: { force?: boolean; createWikiDir?: boolean } = {},
  ): Promise<WikiGenerator> {
    repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wiki-dir-errors-'));
    const storageDir = path.join(repoDir, '.gitnexus');
    if (options.createWikiDir !== false) {
      await fs.mkdir(path.join(storageDir, 'wiki'), { recursive: true });
    }
    return new WikiGenerator(
      repoDir,
      storageDir,
      '/dummy/lbug',
      {
        apiKey: 'test-key',
        baseUrl: 'https://test.local',
        model: 'test-model',
        maxTokens: 1000,
        temperature: 0,
        provider: 'openai',
      },
      { force: options.force },
    );
  }

  const ensureHTMLViewer = (generator: WikiGenerator): Promise<void> =>
    (generator as unknown as { ensureHTMLViewer(): Promise<void> }).ensureHTMLViewer();

  const rejectReaddirWith = (code: string): void => {
    vi.spyOn(fs, 'readdir').mockRejectedValue(Object.assign(new Error(code), { code }));
  };

  afterEach(async () => {
    vi.restoreAllMocks();
    if (repoDir) {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('propagates permission errors when checking the HTML viewer directory', async () => {
    const generator = await makeGenerator();
    rejectReaddirWith('EACCES');

    await expect(ensureHTMLViewer(generator)).rejects.toMatchObject({ code: 'EACCES' });
  });

  it('propagates permission errors when listing files in force mode', async () => {
    const generator = await makeGenerator({ force: true });
    rejectReaddirWith('EACCES');

    await expect(generator.run()).rejects.toMatchObject({ code: 'EACCES' });
  });

  it('still treats a missing wiki directory as having no pages', async () => {
    const generator = await makeGenerator({ createWikiDir: false });

    await expect(ensureHTMLViewer(generator)).resolves.toBeUndefined();
  });
});
