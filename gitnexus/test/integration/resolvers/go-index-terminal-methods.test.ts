import { expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';
const source = `package sample
type User struct{}
func (User) Store() {}
type Users []User
func WrongString(v string) { _ = v[0].Store }
func WrongSigned(v string, n int) { _ = v[-n].Store }
func RightSigned(v Users, n int) { _ = v[-n].Store }
func WrongBound(v string) { _ = v[true].Store }
func WrongAlias(v Users){ s:=v; _=s[true].Store }
func RightAlias(v Users){ s:=v; _=s[0].Store }
func WrongSlice(v []Users){ _ = v[0][-1].Store }
func WrongAny(v []any){ _ = v[0][true].Store }
func RightSlice(v []Users){ _ = v[0][0].Store }
`;
const fixture = useFixture(
  'go-index-terminal-methods',
  { 'main.go': source },
  { workerPoolSize: 1, skipGraphPhases: true },
);
it('only records a method value reachable on the indexed result', () => {
  const edges = getRelationships(fixture(), 'ACCESSES').filter((e) => e.target === 'Store');
  for (const name of [
    'WrongString',
    'WrongSigned',
    'WrongBound',
    'WrongAlias',
    'WrongSlice',
    'WrongAny',
  ])
    expect(
      edges.some((e) => e.source === name),
      name,
    ).toBe(false);
  for (const name of ['RightAlias', 'RightSlice', 'RightSigned'])
    expect(
      edges.some((e) => e.source === name),
      name,
    ).toBe(true);
});

const packages = useFixture(
  'go-index-package-fields',
  {
    'go.mod': 'module example.org/keys\n\ngo 1.23\n',
    'a/key.go': 'package a\ntype Hidden struct { x int }; type Public struct { X int }',
    'b/use.go': `package b
import . "example.org/keys/a"
import "io"
type Item struct{}
func (Item) Save(){}
type Local struct { x int }
type ReadKey interface { io.Reader }
func ForeignPrivate(m map[struct{x int}]Item, key Hidden) { m[key].Save() }
func LocalPrivate(m map[struct{x int}]Item, key Local) { m[key].Save() }
func ForeignPublic(m map[struct{X int}]Item, key Public) { m[key].Save() }
func MissingReader(m map[ReadKey]Item) { m[7].Save() }
func NilReader(m map[ReadKey]Item) { m[nil].Save() }
`,
  },
  { workerPoolSize: 1, skipGraphPhases: true },
);
it('qualifies unexported struct fields and checks embedded interface keys', () => {
  const edges = getRelationships(packages(), 'CALLS').filter((edge) => edge.target === 'Save');
  expect(new Set(edges.map((edge) => edge.source))).toEqual(
    new Set(['LocalPrivate', 'ForeignPublic', 'NilReader']),
  );
});
