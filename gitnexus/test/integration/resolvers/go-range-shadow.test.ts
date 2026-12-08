import { describe, expect, it } from 'vitest';
import { compareCodeUnits } from '../../../src/lib/utils.js';
import { getRelationships, useFixture } from './helpers.js';

// go run prints User.Save for every call here: a range variable declared with :=
// hides an outer variable of the same name in its loop, and an inner range
// reads the type of the outer range variable.
const source = `package main

type User struct{}

func (User) Save() string { return "User.Save" }

type Other struct{}

func (Other) Save() string { return "Other.Save" }

func plainValue(items []User) {
	for _, item := range items {
		item.Save()
	}
}

func shadowOnly(items []User) {
	item := Other{}
	for _, item := range items {
		item.Save()
	}
	_ = item
}

func nested(rows [][]User) {
	for _, row := range rows {
		for _, cell := range row {
			cell.Save()
		}
	}
}

func nestedMap(m map[string][]User) {
	for _, list := range m {
		for _, u := range list {
			u.Save()
		}
	}
}

func shadowedByKey(items []Other) {
	item := User{}
	for item := range items {
		_ = item
	}
	item.Save()
}
`;

describe('Go range variables', () => {
  const result = useFixture('go-range-shadow', { 'main.go': source });
  it('binds a := range variable in the loop, not in the enclosing function', () => {
    const calls = getRelationships(result(), 'CALLS')
      .filter(({ target }) => target === 'Save')
      .map(({ source: caller, rel }) => [caller, rel.targetId]);
    expect(calls.sort(([a], [b]) => compareCodeUnits(a, b))).toEqual([
      ['nested', 'Method:main.go:User.Save#0'],
      ['nestedMap', 'Method:main.go:User.Save#0'],
      ['plainValue', 'Method:main.go:User.Save#0'],
      ['shadowOnly', 'Method:main.go:User.Save#0'],
      ['shadowedByKey', 'Method:main.go:User.Save#0'],
    ]);
  });
});
