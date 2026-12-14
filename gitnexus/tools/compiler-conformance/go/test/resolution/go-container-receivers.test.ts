import {
  describe,
  expect,
  getRelationships,
  it,
  suppressionReasonsAt,
  useFixture,
} from '../../../support/fixtures.js';
import { goProvider } from '../../../../../dist/core/ingestion/languages/go.js';
import { populateGoOwners } from '../../../../../dist/core/ingestion/languages/go/method-owners.js';
import { extractParsedFile } from '../../../../../dist/core/ingestion/scope-extractor-bridge.js';

const invalidSource = `package invalid

type Item struct{}
type Decoy struct{}
func (Item) Visit() {}
func (Decoy) Visit() {}

func sliceCase(v any) { switch p := v.(type) { case []Item: p.Visit() } }
func mapCase(v any) { switch p := v.(type) { case map[string]Item: p.Visit() } }
func channelCase(v any) { switch p := v.(type) { case chan Item: p.Visit() } }
func functionCase(v any) { switch p := v.(type) { case func() Item: p.Visit() } }
func variadic(xs ...Item) { xs.Visit() }
func literal() { use := func(xs []Item) { xs.Visit() }; use(nil) }
func result() (xs []Item) { xs.Visit(); return }
func arrayKey(xs map[[1]Item]int) { for k := range xs { k.Visit() } }

func (Item) Probe() {}
func (Decoy) Probe() {}
func functionValue(f func() Item) { (f).Probe() }
func tupleResult(f func() (Item, error)) { f().Probe() }
func sliceResult(f func() []Item) { f().Probe() }
func wrongArity(f func(int) Item) { f().Probe() }
type SliceAlias = []Item
func unnamedAlias(xs SliceAlias) { xs.Probe() }
`;

const validSource = `package valid

type Item struct{}
type Decoy struct{}
func (Item) Visit() {}
func (Decoy) Visit() {}

func indexed(xs ...Item) { xs[0].Visit() }
func mapped(xs map[string]Item) { xs["key"].Visit() }
func ranged(xs []Item) { for _, x := range xs { x.Visit() } }
func invoked(f func() Item) { f().Visit() }
func (Item) Probe() {}
func (Decoy) Probe() {}
func groupedCallee(f func() Item) { (f)().Visit() }
func variadicCallee(f func(...int) Item) { f(1, 2).Visit() }
func shadowed(f func() Item, g func() Decoy) {
	{
		f().Visit()
		var f func() Decoy
		f = g
		f().Probe()
	}
}

type Bag []Item
func (Bag) Count() int { return 1 }
func named(xs Bag) int { return xs.Count() }
`;

describe('Go method selection on unnamed containers', () => {
  const graph = useFixture(
    'go-container-receivers',
    {
      'go.mod': 'module example.com/receivers\n\ngo 1.21\n',
      'invalid/main.go': invalidSource,
      'valid/main.go': validSource,
    },
    { skipGraphPhases: true },
  );

  it.each([
    ['Visit', /\b(?:p|xs|k)\.Visit\(/, 8],
    ['Probe', /(?:\(f\)|\bf\(\)|\bxs)\.Probe\(/, 5],
  ] as const)(
    'records each compiler-rejected %s without a call or member read',
    (name, pattern, count) => {
      const result = graph();
      for (const kind of ['CALLS', 'ACCESSES']) {
        expect(
          getRelationships(result, kind).filter(
            (edge) => edge.sourceFilePath === 'invalid/main.go' && edge.target === name,
          ),
        ).toEqual([]);
      }

      const sites = invalidSource.split('\n').flatMap((line, index) => {
        const start = pattern.exec(line)?.index;
        return start === undefined ? [] : [{ line: index + 1, col: start }];
      });
      expect(sites).toHaveLength(count);
      for (const { line, col } of sites) {
        for (const kind of ['call', 'read'] as const) {
          expect(suppressionReasonsAt(result, ['invalid/main.go', line, col, name, kind])).toEqual([
            'receiver-unresolved',
          ]);
        }
      }
    },
  );

  it.each(['indexed', 'mapped', 'ranged', 'invoked', 'groupedCallee', 'variadicCallee'])(
    'resolves the projected value in %s',
    (caller) => {
      expect(
        getRelationships(graph(), 'CALLS')
          .filter((edge) => edge.source === caller && edge.target === 'Visit')
          .map((edge) => edge.rel.targetId),
      ).toEqual(['Method:valid/main.go:Item.Visit#0']);
    },
  );

  it('uses the callback declaration active at each invocation', () => {
    const calls = getRelationships(graph(), 'CALLS').filter(
      (edge) => edge.source === 'shadowed' && edge.targetLabel === 'Method',
    );
    expect(new Set(calls.map((edge) => edge.rel.targetId))).toEqual(
      new Set(['Method:valid/main.go:Item.Visit#0', 'Method:valid/main.go:Decoy.Probe#0']),
    );
  });

  it('lets a named slice select its own method', () => {
    expect(
      getRelationships(graph(), 'CALLS')
        .filter((edge) => edge.source === 'named' && edge.target === 'Count')
        .map((edge) => edge.rel.targetId),
    ).toEqual(['Method:valid/main.go:Bag.Count#0']);
  });

  it('associates the declared slice with the method from its receiver clause', () => {
    const parsed = extractParsedFile(goProvider, validSource, 'valid/main.go');
    if (parsed === undefined) throw new Error('Go scope extraction failed for valid/main.go');
    populateGoOwners(parsed);
    const bag = parsed.localDefs.find((def) => def.qualifiedName === 'Bag');
    const method = parsed.localDefs.find((def) => def.qualifiedName === 'Bag.Count');
    expect(bag?.type).toBe('Class');
    expect(method?.ownerId).toBe(bag?.nodeId);
  });
});
