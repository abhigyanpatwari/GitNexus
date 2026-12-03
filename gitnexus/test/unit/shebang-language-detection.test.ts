import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SupportedLanguages } from 'gitnexus-shared';
import { classifyContentLanguages } from '../../src/core/ingestion/content-language-classification.js';
import {
  getLanguageForFileContent,
  needsContentLanguageClassification,
} from '../../src/core/ingestion/languages/index.js';
import {
  isExtensionlessPath,
  readFileHead,
  shebangInterpreter,
} from '../../src/core/ingestion/utils/shebang.js';

// Expectations follow Linux execve: the kernel passes everything after the
// interpreter as one argument, so `env` splits words only under `-S`, and `\r`
// stays part of the name. Checked against GNU env 9.7 with PATH wrappers.
describe('shebangInterpreter', () => {
  it.each([
    ['#!/usr/bin/python3\n', 'python3'],
    ['#!/usr/bin/python3.13\n', 'python3.13'],
    ['#!/usr/bin/python3 -u\n', 'python3'],
    ['#!/usr/bin/env python3\n', 'python3'],
    ['#! /usr/bin/env python3\n', 'python3'],
    ['#!\t/usr/bin/python3\n', 'python3'],
    ['#!/usr/bin/env -S python3 -u\n', 'python3'],
    ['#!/usr/bin/env -Spython3\n', 'python3'],
    ['#!/usr/bin/env -vS python3\n', 'python3'],
    ['#!/usr/bin/env --split-string=python3 -u\n', 'python3'],
    ['#!/usr/bin/env -S PYTHONUTF8=1 python3\n', 'python3'],
    ['#!/usr/bin/env -S -u HOME ruby\n', 'ruby'],
    ['#!/usr/bin/env -S -C /tmp python3\n', 'python3'],
    ['#!/usr/bin/env -S --chdir /tmp python3\n', 'python3'],
    ['#!/usr/bin/env -S --chdir=/tmp python3\n', 'python3'],
    // -a sets the command's argv[0]; env still runs node.
    ['#!/usr/bin/env -S -a python3 node\n', 'node'],
    ['#!/usr/bin/env -S python3 -u\r\n', 'python3'],
    ['#!/bin/bash\n', 'bash'],
    ['#!/usr/bin/env -S npx tsx\n', 'tsx'],
    ['#!/usr/bin/env -S npx --yes ts-node\n', 'ts-node'],
    ['#!/usr/bin/env -S npx -p tsx node\n', 'node'],
    ['#!/usr/bin/env -S npx --package=tsx node\n', 'node'],
    ['#!/usr/bin/env -S bunx tsx\n', 'tsx'],
    ['#!/usr/bin/env -S FOO="a b" python3\n', 'python3'],
    ["#!/usr/bin/env -S FOO='a b' BAR=1 node\n", 'node'],
    // Names env cannot find: they run nothing, so no provider claims them.
    ['#!/usr/bin/env python3 -u\n', 'python3 -u'],
    ['#!/usr/bin/env -S "python3 -u"\n', 'python3 -u'],
    ["#!/usr/bin/env -S 'python3 -u'\n", 'python3 -u'],
    ['#!/usr/bin/env npx tsx\n', 'npx tsx'],
    ['#!/usr/bin/env node\r\nconsole.log(1)\r\n', 'node\r'],
    ['#!/usr/bin/python3\r\n', 'python3\r'],
  ])('reads %j as %j', (source, expected) => {
    expect(shebangInterpreter(source)).toBe(expected);
  });

  it.each([
    [''],
    ['#!\n'],
    ['#!/usr/bin/env\n'],
    ['# comment\n#!/usr/bin/env python3\n'],
    // Without -S, env reads the whole rest of the line as one option or assignment.
    ['#!/usr/bin/env PYTHONUTF8=1 python3\n'],
    ['#!/usr/bin/env -u HOME ruby\n'],
    ['#!/usr/bin/env -C /tmp python3\n'],
    ['#!/usr/bin/env --chdir=/tmp python3\n'],
    ['#!/usr/bin/env -i python3\n'],
  ])('finds no interpreter in %j', (source) => {
    expect(shebangInterpreter(source)).toBeUndefined();
  });
});

describe('isExtensionlessPath', () => {
  it('matches only names without an extension', () => {
    expect(isExtensionlessPath('scripts/deploy')).toBe(true);
    expect(isExtensionlessPath('a.b/deploy')).toBe(true);
    expect(isExtensionlessPath('scripts\\deploy')).toBe(true);
    expect(isExtensionlessPath('scripts/deploy.py')).toBe(false);
    expect(isExtensionlessPath('.envrc')).toBe(false);
    expect(isExtensionlessPath('scripts/')).toBe(false);
  });
});

describe('shebang language classification (#2707)', () => {
  let repoDir = '';
  afterEach(async () => {
    if (repoDir) await fs.rm(repoDir, { recursive: true, force: true });
  });

  it('asks for content only for extensionless paths', () => {
    expect(needsContentLanguageClassification('scripts/deploy')).toBe(true);
    expect(needsContentLanguageClassification('scripts/deploy.py')).toBe(false);
  });

  it.each([
    ['#!/usr/bin/env python3\n', SupportedLanguages.Python],
    ['#!/usr/bin/python3.12 -u\n', SupportedLanguages.Python],
    ['#!/usr/bin/env pypy3\n', SupportedLanguages.Python],
    ['#!/usr/bin/env pypy3.10\n', SupportedLanguages.Python],
    ['#!/usr/bin/env python3.13t\n', SupportedLanguages.Python],
    ['#!/usr/local/bin/ruby -w\n', SupportedLanguages.Ruby],
    ['#!/usr/bin/env jruby\n', SupportedLanguages.Ruby],
    ['#!/usr/bin/env node\n', SupportedLanguages.JavaScript],
    ['#!/usr/bin/php\n<?php\n', SupportedLanguages.PHP],
    ['#!/usr/bin/env swift\n', SupportedLanguages.Swift],
    ['#!/usr/bin/env Rscript\n', SupportedLanguages.R],
    ['#!/usr/bin/env dart\n', SupportedLanguages.Dart],
    ['#!/usr/bin/env kotlin\n', SupportedLanguages.Kotlin],
    ['#!/usr/bin/env ts-node\n', SupportedLanguages.TypeScript],
    ['#!/usr/bin/env -S npx tsx\n', SupportedLanguages.TypeScript],
  ])('classifies an extensionless %j script', (source, language) => {
    expect(getLanguageForFileContent('scripts/tool', source)).toBe(language);
  });

  it.each([
    ['#!/bin/bash\n'],
    ['#!/usr/bin/env deno run\n'],
    ['#!/usr/bin/env bun\n'],
    ['#!/usr/bin/env -S npx prettier\n'],
    ['#!/usr/bin/env -S "python3 -u"\n'],
    ['#!/usr/bin/env python3\r\nprint(1)\r\n'],
    ['#!/usr/bin/env pythonista\n'],
    ['def main():\n    pass\n'],
  ])('leaves %j unclassified', (source) => {
    expect(getLanguageForFileContent('scripts/tool', source)).toBeNull();
  });

  it('never lets a shebang override an extension or a known filename', () => {
    expect(getLanguageForFileContent('run.js', '#!/usr/bin/env python3\n')).toBe(
      SupportedLanguages.JavaScript,
    );
    expect(getLanguageForFileContent('run.sh', '#!/usr/bin/env python3\n')).toBeNull();
    expect(getLanguageForFileContent('Rakefile', 'task :default\n')).toBe(SupportedLanguages.Ruby);
    // A known filename keeps its language even when the shebang names another one.
    for (const shebang of [
      '#!/usr/bin/env python3\n',
      '#!/usr/bin/php\n',
      '#!/usr/bin/env dart\n',
      '#!/usr/bin/env node\n',
    ]) {
      expect(getLanguageForFileContent('Rakefile', shebang)).toBe(SupportedLanguages.Ruby);
      expect(getLanguageForFileContent('scripts/Gemfile', shebang)).toBe(SupportedLanguages.Ruby);
      // Windows separators name the same known file.
      expect(getLanguageForFileContent('tools\\Rakefile', shebang)).toBe(SupportedLanguages.Ruby);
    }
  });

  it('records decisions from disk', async () => {
    repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'shebang-'));
    await fs.writeFile(
      path.join(repoDir, 'deploy'),
      '#!/usr/bin/env python3\ndef deploy(): pass\n',
    );
    await fs.writeFile(path.join(repoDir, 'build'), '#!/bin/bash\necho hi\n');

    const result = await classifyContentLanguages(repoDir, ['deploy', 'build']);
    expect([...result.entries()]).toEqual([
      ['deploy', SupportedLanguages.Python],
      ['build', null],
    ]);
  });
});

describe('readFileHead', () => {
  it.skipIf(process.platform === 'win32')(
    'does not open a device reached through a symlink',
    async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-head-'));
      const link = path.join(dir, 'deploy');
      await fs.symlink('/dev/null', link);
      const open = vi.spyOn(fs, 'open');
      try {
        expect(await readFileHead(link)).toBe('');
        expect(open).not.toHaveBeenCalled();
      } finally {
        open.mockRestore();
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );
  it.skipIf(process.platform === 'win32')(
    'does not block on a FIFO even when a path check calls it a file',
    async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-head-'));
      const fifo = path.join(dir, 'deploy');
      execFileSync('mkfifo', [fifo]);
      // Simulates a FIFO swapped in after a path-based check.
      const stat = vi
        .spyOn(fs, 'stat')
        .mockResolvedValue({ isFile: () => true } as Awaited<ReturnType<typeof fs.stat>>);
      try {
        expect(await readFileHead(fifo)).toBe('');
      } finally {
        stat.mockRestore();
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
    5_000,
  );
});
