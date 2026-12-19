import {
  describe,
  expect,
  getRelationships,
  it,
  suppressionReasonsAt,
  useFixture,
} from '../../../support/fixtures.js';

const factory = `package main
import "fmt"
type Item struct{}
type T struct{}
func (Item) Visit(){fmt.Print("Item.Visit ")}
func (T) Visit(){panic("T.Visit")}
type Factory[A any] struct{ value A }
func (f Factory[T]) Make() T{return f.value}
`;
const concrete =
  factory +
  `func Use(f Factory[Item]){{var f=f.Make();f.Visit()}}
func Short(f Factory[Item]){{f:=f.Make();f.Visit()}}
func main(){ Use(Factory[Item]{}); Short(Factory[Item]{}) }
`;
const open =
  factory +
  `func Use[X any](f Factory[X]){{var f=f.Make();f.Visit()}}
func Short[X any](f Factory[X]){{f:=f.Make();f.Visit()}}
func main(){}
`;

const declarations = ['Use', 'Short'] as const;

describe('Go method result in a shadowing generic receiver declaration', () => {
  const known = useFixture(
    'go-concrete-generic-initializer',
    { 'main.go': concrete },
    { skipGraphPhases: true },
  );
  const unknown = useFixture(
    'go-open-generic-initializer',
    { 'main.go': open },
    { skipGraphPhases: true },
  );

  it.each(declarations)('specializes the selected result at %s', (caller) => {
    const calls = getRelationships(known(), 'CALLS').filter((edge) => edge.source === caller);
    expect(calls.filter((edge) => edge.target === 'Make').map((edge) => edge.rel.targetId)).toEqual(
      ['Method:main.go:Factory[T].Make#0'],
    );
    expect(
      calls.filter((edge) => edge.target === 'Visit').map((edge) => edge.rel.targetId),
    ).toEqual(['Method:main.go:Item.Visit#0']);
  });

  it.each(declarations)('declines the open result at %s', (caller) => {
    const result = unknown();
    const calls = getRelationships(result, 'CALLS').filter((edge) => edge.source === caller);
    expect(calls.filter((edge) => edge.target === 'Make').map((edge) => edge.rel.targetId)).toEqual(
      ['Method:main.go:Factory[T].Make#0'],
    );
    expect(calls.filter((edge) => edge.target === 'Visit')).toEqual([]);
    const lines = open.split('\n');
    const row = lines.findIndex((line) => line.startsWith(`func ${caller}[`));
    expect(
      suppressionReasonsAt(result, [
        'main.go',
        row + 1,
        lines[row]?.indexOf('f.Visit()') ?? -1,
        'Visit',
        'call',
      ]),
    ).toEqual(['receiver-unresolved']);
  });
});
