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
func commentedPointer(p * /* before */ [3] /* after */ User) { p[1].Save() }
func commentedElement(p *[3]* /* element */ User) { p[0].Save() }
func array(a [3]User) { a[1].Save() }
func pointerSlice(p *[ ]User) { p[0].Save() }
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
    expect(element('* /* before */ [3]User')).toBe('User');
    expect(element('*[3] /* after */ User')).toBe('User');
    expect(element('* // before\n[3] // after\nUser')).toBe('User');
    expect(element('*[3][]User')).toBe('[]User');
    expect(element('*[ /* comment */ 3]User')).toBe('User');
    expect(element('*[ /* ] */ 3]User')).toBe('User');
    expect(element('*[len("//")]User')).toBe('User');
    expect(element('*[len("]")]User')).toBe('User');
    expect(element('*[len([2]int{})]User')).toBe('User');
    expect(element('*[3][len("//")]User')).toBe('[len("//")]User');
    expect(element('*[]User')).toBeUndefined();
    expect(element('*[ ]User')).toBeUndefined();
    expect(element('*[\t]User')).toBeUndefined();
    expect(element('*[/* comment */]User')).toBeUndefined();
    expect(element('*[/* ] */]User')).toBeUndefined();
    expect(element('* /* unfinished')).toBeUndefined();
    expect(element('*[3] /* no element */')).toBeUndefined();
    expect(element('*map[string]User')).toBeUndefined();
    expect(element('**[3]User')).toBeUndefined();
  });

  it('does not link an invalid index into a pointer to a slice', () => {
    expect(
      getRelationships(result, 'CALLS').filter(
        (edge) => edge.source === 'pointerSlice' && edge.target === 'Save',
      ),
    ).toHaveLength(0);
  });

  it('links a pointer to an array with comments around its bound', () => {
    expect(
      getRelationships(result, 'CALLS').filter(
        (edge) => edge.source === 'commentedPointer' && edge.target === 'Save',
      ),
    ).toHaveLength(1);
  });

  it('links pointer elements with comments after their pointer marker', () => {
    expect(goScopeResolver.elementTypeOf?.('*[3]* /* element */ User', { kind: 'index' })).toBe(
      '*User',
    );
    expect(
      getRelationships(result, 'CALLS').filter(
        (edge) => edge.source === 'commentedElement' && edge.target === 'Save',
      ),
    ).toHaveLength(1);
  });
});
