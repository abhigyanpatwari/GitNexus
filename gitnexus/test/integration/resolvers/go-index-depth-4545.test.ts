import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { goScopeResolver } from '../../../src/core/ingestion/languages/go/scope-resolver.js';
import {
  getRelationships,
  runPipelineFromRepo,
  writeFixtureRepo,
  type PipelineResult,
} from './helpers.js';

describe('Go index depth and pointers to arrays (#4545)', () => {
  let repoDir: string;
  let result: PipelineResult;

  beforeAll(async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-go-index-depth-'));
    writeFixtureRepo(repoDir, {
      'go.mod': 'module example.com/indexdepth\n\ngo 1.21\n',
      'main.go': `package main
type User struct{}
func (User) Save() {}
func pointer(p *[3]User) { p[2].Save() }
func array(a [3]User) { a[1].Save() }
`,
    });
    result = await runPipelineFromRepo(repoDir, () => {}, {});
  }, 60000);

  afterAll(() => {
    if (repoDir !== undefined) fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it.each(['pointer', 'array'])('links the valid array index in %s', (caller) => {
    expect(
      getRelationships(result, 'CALLS').filter(
        (edge) => edge.source === caller && edge.target === 'Save',
      ),
    ).toHaveLength(1);
  });

  it('does not treat pointers to slices or maps as directly indexable', () => {
    const element = (type: string) => goScopeResolver.elementTypeOf?.(type, { kind: 'index' });
    expect(element('*[3]User')).toBe('User');
    expect(element('*[3][]User')).toBe('[]User');
    expect(element('*[]User')).toBeUndefined();
    expect(element('*map[string]User')).toBeUndefined();
    expect(element('**[3]User')).toBeUndefined();
  });
});
