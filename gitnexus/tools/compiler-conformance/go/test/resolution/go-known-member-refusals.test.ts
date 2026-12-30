import {
  describe,
  expect,
  getRelationships,
  getResolutionOutcomes,
  it,
  useFixture,
} from '../../../support/fixtures.js';

const missing = `package main

type Item struct{}
type T struct{}

func (T) DecoyOnly() {}

type Bag[T any] []T

func typed(v Item) { v.DecoyOnly() }
func plain(xs []Item) {
	for _, v := range xs {
		v.DecoyOnly()
	}
}
func instantiated(xs Bag[Item]) {
	for _, v := range xs {
		v.DecoyOnly()
	}
}
func main() {}
`;

const controls = `package main

type Base struct{}

func (Base) Promoted() { println("Base.Promoted") }

type Holder struct {
	Base
	Callback func()
}

func (Holder) Own() { println("Holder.Own") }
func callback()     { println("callback") }

type Bag[T any] []T

func field(h Holder) { h.Callback() }
func promoted(h Holder) { h.Promoted() }
func methodValue(h Holder) { f := h.Own; f() }
func promotedValue(h Holder) { f := h.Promoted; f() }
func ranged(xs Bag[Holder]) {
	for _, h := range xs {
		h.Promoted()
		h.Callback()
		f := h.Own
		f()
	}
}
func main() {
	h := Holder{Callback: callback}
	field(h)
	promoted(h)
	methodValue(h)
	promotedValue(h)
	ranged(Bag[Holder]{h})
}
`;

describe('Go selects members of a known receiver', () => {
  const graph = useFixture(
    'go-known-member-refusals',
    { 'missing/main.go': missing, 'controls/main.go': controls },
    { skipGraphPhases: true },
  );

  it.each([
    ['typed', 10, 21],
    ['plain', 13, 2],
    ['instantiated', 18, 2],
  ] as const)(
    'reports an absent method on the declared Item in %s',
    (caller, startLine, startCol) => {
      const result = graph();
      for (const kind of ['CALLS', 'ACCESSES']) {
        expect(
          getRelationships(result, kind).filter(
            (edge) => edge.source === caller && edge.target === 'DecoyOnly',
          ),
        ).toEqual([]);
      }
      expect(result.resolutionOutcomes).toContainEqual(
        expect.objectContaining({
          kind: 'suppressed',
          reason: 'receiver-unresolved',
          receiverOrigin: 'in-program',
          candidateIds: [],
          filePath: 'missing/main.go',
          siteKind: 'call',
          name: 'DecoyOnly',
          range: expect.objectContaining({ startLine, startCol }),
        }),
      );
    },
  );

  it.each([
    ['field', 'ACCESSES', 'Callback', 'Property:controls/main.go:Holder.Callback'],
    ['promoted', 'CALLS', 'Promoted', 'Method:controls/main.go:Base.Promoted#0'],
    ['methodValue', 'ACCESSES', 'Own', 'Method:controls/main.go:Holder.Own#0'],
    ['promotedValue', 'ACCESSES', 'Promoted', 'Method:controls/main.go:Base.Promoted#0'],
    ['ranged', 'CALLS', 'Promoted', 'Method:controls/main.go:Base.Promoted#0'],
    ['ranged', 'ACCESSES', 'Callback', 'Property:controls/main.go:Holder.Callback'],
    ['ranged', 'ACCESSES', 'Own', 'Method:controls/main.go:Holder.Own#0'],
  ])('retains the selected %s %s %s', (caller, kind, member, target) => {
    const found = getRelationships(graph(), kind).filter(
      (edge) => edge.source === caller && edge.target === member,
    );
    expect(found.map((edge) => edge.rel.targetId)).toEqual([target]);
  });

  it('keeps all valid field and method selections eligible', () => {
    const selected = new Set(['Own', 'Callback', 'Promoted']);
    expect(
      getResolutionOutcomes(graph()).filter(
        (outcome) =>
          outcome.kind === 'suppressed' &&
          outcome.filePath === 'controls/main.go' &&
          selected.has(outcome.name),
      ),
    ).toEqual([]);
  });
});
