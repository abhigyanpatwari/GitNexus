import {
  describe,
  expect,
  getRelationships,
  it,
  suppressionReasonsAt,
  useFixture,
} from '../../../support/fixtures.js';

const source = `package main
import ("fmt"; "time")
type Left struct{}
type Right struct{}
func (Left) Visit(){fmt.Print("Left.Visit ")}
func (Right) Visit(){fmt.Print("Right.Visit ")}
func (Left) Make() Right{return Right{}}
func (Right) Make() Left{return Left{}}
func (Left) Seconds() int64{return 1}
func (Left) String() string{return "Left.String"}
func Var(l Left){{l.Visit(); var l=l.Make();l.Visit()}}
func TypedVar(l Left){{l.Visit(); var l Right=l.Make();l.Visit()}}
func ReturnScope(l Left){ {var(l=l.Make();m=l);m.Visit()};l.Visit() }
func Reverse(l Right){ {var l=l.Make();l.Visit()};l.Visit() }
func Positional(l Left){ {var l,n=l.Make(),1;_=n;l.Visit()};l.Visit() }
func Opaque(l Left){ {var(l=time.Unix(l.Seconds(),0);m=l);_=l.String();_=m.String()};_=l.String() }
func If(l Left){if l:=l.Make();true{l.Visit()}}
func Else(l Left){if l:=l.Make();false{l.Visit()}else{l.Visit()}}
func Switch(l Left){switch l:=l.Make(); {case true:l.Visit()}}
func Loop(l Left){for l:=l.Make(); ; {l.Visit();break}}
func Block(l Left){{l.Visit(); l:=l.Make();l.Visit()}}
func Parallel(l Left){{l,n:=l.Make(),1;l.Visit();_=n};l.Visit()}
func Reusing(l Left){l,n:=l,1;l.Visit();_=n}
func OpaqueShort(l Left){{l:=time.Unix(l.Seconds(),0);_=l.String()};_=l.String()}
func Composite(l Left, take bool){l.Visit();if l:=(Right{});take{l.Visit()}else{l.Visit()};l.Visit()}
func MapValue(l Left, rows map[int]Right){l.Visit();if l,ok:=rows[1];ok{delete(rows,1);l.Visit()};l.Visit()}
func Receive(rows []Left, in <-chan []Right){ {for _,v:=range rows{v.Visit()};rows:= <-in;for _,v:=range rows{v.Visit()}};for _,v:=range rows{v.Visit()} }
func main(){Var(Left{});TypedVar(Left{});ReturnScope(Left{});Reverse(Right{});Positional(Left{});Opaque(Left{})}
`;

describe('Go method results in local var initializers', () => {
  const graph = useFixture(
    'go-var-initializer-scope',
    { 'main.go': source },
    { skipGraphPhases: true },
  );
  const expected = [
    [
      'Var',
      [
        [18, 'Left.Visit'],
        [35, 'Left.Make'],
        [44, 'Right.Visit'],
      ],
    ],
    [
      'TypedVar',
      [
        [23, 'Left.Visit'],
        [46, 'Left.Make'],
        [55, 'Right.Visit'],
      ],
    ],
    [
      'ReturnScope',
      [
        [33, 'Left.Make'],
        [47, 'Right.Visit'],
        [58, 'Left.Visit'],
      ],
    ],
    [
      'Reverse',
      [
        [30, 'Right.Make'],
        [39, 'Left.Visit'],
        [50, 'Right.Visit'],
      ],
    ],
    [
      'Positional',
      [
        [34, 'Left.Make'],
        [49, 'Right.Visit'],
        [60, 'Left.Visit'],
      ],
    ],
    [
      'Opaque',
      [
        [38, 'Left.Seconds'],
        [87, 'Left.String'],
      ],
    ],
    [
      'If',
      [
        [22, 'Left.Make'],
        [36, 'Right.Visit'],
      ],
    ],
    [
      'Else',
      [
        [24, 'Left.Make'],
        [39, 'Right.Visit'],
        [54, 'Right.Visit'],
      ],
    ],
    [
      'Switch',
      [
        [30, 'Left.Make'],
        [51, 'Right.Visit'],
      ],
    ],
    [
      'Loop',
      [
        [25, 'Left.Make'],
        [38, 'Right.Visit'],
      ],
    ],
    [
      'Block',
      [
        [20, 'Left.Visit'],
        [34, 'Left.Make'],
        [43, 'Right.Visit'],
      ],
    ],
    [
      'Parallel',
      [
        [28, 'Left.Make'],
        [39, 'Right.Visit'],
        [54, 'Left.Visit'],
      ],
    ],
    ['Reusing', [[30, 'Left.Visit']]],
    [
      'OpaqueShort',
      [
        [39, 'Left.Seconds'],
        [70, 'Left.String'],
      ],
    ],
    [
      'Composite',
      [
        [34, 'Left.Visit'],
        [65, 'Right.Visit'],
        [80, 'Right.Visit'],
        [91, 'Left.Visit'],
      ],
    ],
    [
      'MapValue',
      [
        [42, 'Left.Visit'],
        [87, 'Right.Visit'],
        [98, 'Left.Visit'],
      ],
    ],
    [
      'Receive',
      [
        [67, 'Left.Visit'],
        [110, 'Right.Visit'],
        [142, 'Left.Visit'],
      ],
    ],
  ] as const;

  function rowOf(caller: string): number {
    return source.split('\n').findIndex((line) => line.startsWith(`func ${caller}(`)) + 1;
  }

  it.each(expected)('selects methods at the initializer and each use in %s', (caller, sites) => {
    const row = rowOf(caller);
    const targets = getRelationships(graph(), 'CALLS')
      .filter((edge) => edge.source === caller && edge.targetLabel === 'Method')
      .map(({ rel }) => {
        const [line = -1, col = -1] = rel.id.split(':').slice(-4, -2).map(Number);
        return { line, col, id: rel.targetId };
      })
      .sort((a, b) => a.col - b.col);
    expect(targets).toEqual(
      sites.map(([col, owner]) => ({ line: row, col, id: `Method:main.go:${owner}#0` })),
    );
    const reads = getRelationships(graph(), 'ACCESSES').filter(
      (edge) => edge.source === caller && edge.targetLabel === 'Method',
    );
    expect(reads).toEqual([]);
  });

  it('records why a method on the external result and its alias could not be resolved', () => {
    for (const [caller, col] of [
      ['Opaque', 60],
      ['Opaque', 73],
      ['OpaqueShort', 56],
    ] as const) {
      expect(
        suppressionReasonsAt(graph(), ['main.go', rowOf(caller), col, 'String', 'call']),
      ).toEqual(['receiver-unresolved']);
    }
  });
});

const rejected = `package main
import "fmt"
type Left struct{}
type Right struct{}
func (Left) Visit(){fmt.Print("Left.Visit ")}
func (Right) Visit(){fmt.Print("Right.Visit ")}
func SendOnly(rows []Left, in chan<- []Right){ {rows:= <-in;for _,v:=range rows{v.Visit()}};for _,v:=range rows{v.Visit()} }
func main(){}
`;

describe('Go receive from a send-only initializer', () => {
  const graph = useFixture(
    'go-invalid-receive-initializer',
    { 'main.go': rejected },
    { skipGraphPhases: true },
  );

  it('keeps the outer slice and declines the invalid inner slice element', () => {
    const result = graph();
    const branches = getRelationships(result, 'CALLS').filter(
      (edge) => edge.source === 'SendOnly' && edge.target === 'Visit',
    );
    expect(
      branches.map(({ rel }) => [rel.targetId, rel.id.split(':').slice(-4, -2).map(Number)]),
    ).toEqual([['Method:main.go:Left.Visit#0', [7, 112]]]);
    expect(suppressionReasonsAt(result, ['main.go', 7, 80, 'Visit', 'call'])).toEqual([
      'receiver-type-unresolved',
    ]);
  });
});
