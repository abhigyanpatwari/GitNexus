import { expect, getRelationships, it, useFixture } from '../../../support/fixtures.js';

const indexed = useFixture('go-indexed-producer', {
  'go.mod': `module example.test/indexed

go 1.23
`,
  'main.go': `package p
type User struct{}
func (User) Save() {}
type Factory struct{}
func (Factory) Make() []User { return nil }
func Valid(items []Factory, key int) { items[key].Make()[0].Save() }
func BadFirst(items []Factory, key bool) { items[key].Make()[0].Save() }
func BadLast(items []Factory, key bool) { items[0].Make()[key].Save() }
func BadOnly(items []Factory, key bool) { items[key].Make() }
`,
});

it('requires a valid index on the producer receiver and on the returned slice', () => {
  const calls = getRelationships(indexed(), 'CALLS');
  const callers = (target: string) =>
    calls
      .filter((edge) => edge.target === target)
      .map((edge) => edge.source)
      .sort();
  expect(callers('Make')).toEqual(['BadLast', 'Valid']);
  expect(callers('Save')).toEqual(['Valid']);
});
