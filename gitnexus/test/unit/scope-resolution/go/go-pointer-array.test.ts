import { expect, it } from 'vitest';
import { splitTopLevelGoList } from '../../../../src/core/ingestion/languages/go/generic-type-parameters.js';
import { goScopeResolver } from '../../../../src/core/ingestion/languages/go/scope-resolver.js';

it('ignores commas and brackets in comments and literals inside a Go type list', () => {
  expect(splitTopLevelGoList('T /* ] [ , */ any, U [len("],")]int, V // ,\n any')).toEqual([
    'T /* ] [ , */ any',
    'U [len("],")]int',
    'V // ,\n any',
  ]);
});

it('does not treat pointers to slices or maps as directly indexable', () => {
  const element = (type: string) => goScopeResolver.elementTypeOf?.(type, { kind: 'index' });
  expect(element('*[3]* /* element */ User')).toBe('*User');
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
  expect(element('map /* [ */ [string]User')).toBe('User');
  expect(element('map // key\n[string]*User')).toBe('*User');
  expect(element('map /* incomplete [string]User')).toBeUndefined();
  expect(element('mapping[string]User')).toBeUndefined();
  expect(element('**[3]User')).toBeUndefined();
});
