import { expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';
const source = `package sample
type User struct{}
func (User) Store() {}
type Users []User
func WrongString(v string) { _ = v[0].Store }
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
  for (const name of ['WrongString', 'WrongBound', 'WrongAlias', 'WrongSlice', 'WrongAny'])
    expect(
      edges.some((e) => e.source === name),
      name,
    ).toBe(false);
  for (const name of ['RightAlias', 'RightSlice'])
    expect(
      edges.some((e) => e.source === name),
      name,
    ).toBe(true);
});
