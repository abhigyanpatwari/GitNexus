import { describe, expect, it } from 'vitest';
import { compareCodeUnits } from '../../../tools/compiler-conformance/compare.mjs';
import { getRelationships, suppressionReasonsAt, useFixture } from './helpers.js';

const source = `package main

import "time"

type X struct{}
type Y struct{}
func (X) First() {}
func (Y) First() { panic("Y.First") }
func (X) Second() { panic("X.Second") }
func (Y) Second() {}
func (X) Error() string { return "X" }
func (Y) Error() string { return "Y" }
func (Y) Text() string { return "bad" }

func grouped(x X, y Y) {
	var (
		a, b = x, y
	)
	a.First()
	b.Second()
}

func values(x X, y Y) {
	var a, _, b = &X{}, x, y
	a.First()
	b.Second()
}

func pair() (X, Y) { return X{}, Y{} }
func results() {
	var a, b = pair()
	a.First()
	b.Second()
}

func parameter(pair func() (Y, X)) {
	var b, a = pair()
	a.First()
	b.Second()
}

func quotedArray() ([len("],")]X, Y) { return [len("],")]X{}, Y{} }
func arrayResult() {
	var _, b = quotedArray()
	b.Second()
}

type Service struct{}
func (Service) pair() (Y, X) { return Y{}, X{} }
func selected(s Service) {
	var b, a = s.pair()
	a.First()
	b.Second()
}

func opaque(b Y) {
	if true {
		b.Second()
		var _, b = time.Parse(time.RFC3339, b.Text())
		_ = b.Error()
	}
}
func main() {
	grouped(X{}, Y{})
	values(X{}, Y{})
	results()
	arrayResult()
	selected(Service{})
	parameter(func() (Y, X) { return Y{}, X{} })
	opaque(Y{})
}
`;

describe('Go VarSpec positional initializers', () => {
  const graph = useFixture('go-var-spec', { 'main.go': source }, { skipGraphPhases: true });

  it.each(['grouped', 'values', 'results', 'parameter', 'selected'])(
    'pairs each name in %s with its own type',
    (caller) => {
      const targets = getRelationships(graph(), 'CALLS')
        .filter(
          (edge) => edge.source === caller && (edge.target === 'First' || edge.target === 'Second'),
        )
        .map((edge) => edge.rel.targetId);
      expect(targets.sort(compareCodeUnits)).toEqual([
        'Method:main.go:X.First#0',
        'Method:main.go:Y.Second#0',
      ]);
    },
  );

  it('skips punctuation in an array length when splitting a result list', () => {
    const calls = getRelationships(graph(), 'CALLS').filter(
      (edge) => edge.source === 'arrayResult' && edge.target === 'Second',
    );
    expect(calls.map((edge) => edge.rel.targetId)).toEqual(['Method:main.go:Y.Second#0']);
  });

  it('declines an unknown external result and still types the receiver before the declaration', () => {
    const result = graph();
    const methods = getRelationships(result, 'CALLS').filter(
      (edge) => edge.source === 'opaque' && edge.targetLabel === 'Method',
    );
    expect(methods.map((edge) => edge.rel.targetId).sort(compareCodeUnits)).toEqual([
      'Method:main.go:Y.Second#0',
      'Method:main.go:Y.Text#0',
    ]);
    const lines = source.split('\n');
    const row = lines.findIndex((line) => line.includes('b.Error()'));
    expect(
      suppressionReasonsAt(result, [
        'main.go',
        row + 1,
        lines[row]?.indexOf('b.Error') ?? -1,
        'Error',
        'call',
      ]),
    ).toEqual(['receiver-unresolved']);
  });
});
