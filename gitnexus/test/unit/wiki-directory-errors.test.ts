
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WikiGenerator } from '../../src/core/wiki/generator.js';

describe('WikiGenerator directory read errors', () => {
  let repoDir: string;
  let storageDir: string;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (repoDir) {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('propagates permission errors when checking the HTML viewer directory', async () => {
    repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wiki-dir-errors-'));
    storageDir = path.join(repoDir, '.gitnexus');
    const wikiDir = path.join(storageDir, 'wiki');
    await fs.mkdir(wikiDir, { recursive: true });

    const generator = new WikiGenerator(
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
    );

    const permissionError = Object.assign(
      new Error('Permission denied'),
      { code: 'EACCES' },
    );

    vi.spyOn(fs, 'readdir').mockRejectedValue(permissionError);

    await expect(
      (generator as any).ensureHTMLViewer(),
    ).rejects.toMatchObject({ code: 'EACCES' });
  });

  it('propagates permission errors when listing files in force mode', async () => {
    repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wiki-force-errors-'));
    storageDir = path.join(repoDir, '.gitnexus');
    const wikiDir = path.join(storageDir, 'wiki');
    await fs.mkdir(wikiDir, { recursive: true });

    const generator = new WikiGenerator(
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
      { force: true },
    );

    const permissionError = Object.assign(
      new Error('Permission denied'),
      { code: 'EACCES' },
    );

    vi.spyOn(fs, 'readdir').mockRejectedValue(permissionError);

    await expect(generator.run()).rejects.toMatchObject({ code: 'EACCES' });
  });
});
