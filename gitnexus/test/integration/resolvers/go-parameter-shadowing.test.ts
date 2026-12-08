/**
 * Go — a local or range variable that reuses a parameter's name types the
 * receiver only where Go scopes it (#4483).
 *
 * Go cannot shadow a parameter in the function's top block, which shares the
 * parameters' scope: `l, fresh := ...` there redeclares `l`, reusing the
 * parameter and its type, and a lone `l := ...` does not compile. An inner
 * block may shadow it (`if ... { l := GUser{} }`), and so may a for statement
 * (`for _, l := range xs`), whose range variables are scoped to the loop. The
 * range binding used to be written onto the enclosing FUNCTION scope, which
 * overwrote the parameter's type for the whole body: the calls before and after
 * the loop were then typed by the loop's element and lost.
 *
 * A variable declared in a block is in scope from the end of its ShortVarDecl
 * or VarSpec to the end of the block (Go spec, Declarations and scope), and one
 * declared in an if, for or switch header through that whole statement. The
 * block's fact for the name used to cover the whole block, so the declaration's
 * own initializer and every earlier call in the block read the new local.
 *
 * Both types carry every method name, so a leak SWAPS a target (`GAddress.After`
 * becomes `GUser.After`) instead of merely dropping an edge. Both `Arg` methods
 * return `GAddress`: a local initialized from `recv.Arg()` is typed by the
 * method's name, not its receiver's type, so a fixture where the two `Arg`s
 * returned different types would measure that, not scope.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getRelationships,
  runPipelineFromRepo,
  writeFixtureRepo,
  type PipelineResult,
} from './helpers.js';
import { cleanupTempDirSync } from '../../helpers/test-db.js';

const FILE = 'main.go';

const SOURCE = `package main

import "example.com/ext"

type GUser struct{}

func (u GUser) Save()   {}
func (u GUser) Before() {}
func (u GUser) After()  {}

type GAddress struct{}

func (a GAddress) Save()   {}
func (a GAddress) Before() {}
func (a GAddress) After()  {}

func loopLeak(l GAddress, xs []GUser) {
	l.Before()
	for _, l := range xs {
		l.Save()
	}
	l.After()
}

func innerBlock(l GAddress) {
	l.Before()
	if true {
		l := GUser{}
		l.Save()
	}
	l.After()
}

type Cell struct{}

func (c Cell) Paint() {}

func nestedRange(rows [][]Cell) {
	for _, row := range rows {
		for _, cell := range row {
			cell.Paint()
		}
	}
}

type Other struct{}

func (o Other) Paint() {}

func shadowedRow(rows [][]Cell, ch chan []Other) {
	for _, row := range rows {
		_ = row
		row := <-ch
		for _, cell := range row {
			cell.Paint()
		}
	}
}

var pkgRow []Cell

func shadowedParam(row []Cell, ch chan []Other) {
	if true {
		row := <-ch
		for _, cell := range row {
			cell.Paint()
		}
	}
}

func shadowedPackageVar(ch chan []Other) {
	if true {
		pkgRow := <-ch
		for _, cell := range pkgRow {
			cell.Paint()
		}
	}
}

func laterLocal(row []Cell, ch chan []Other) {
	if true {
		for _, cell := range row {
			cell.Paint()
		}
		row, fresh := <-ch, 0
		_, _ = row, fresh
	}
}

func laterTyped(row []Cell) {
	if true {
		for _, cell := range row {
			cell.Paint()
		}
		row := []Other{}
		_ = row
	}
}

func plainRange(a GAddress, xs []GUser) {
	for _, u := range xs {
		u.Save()
	}
	a.Save()
}

func useBefore() {
	for _, u := range laterUsers {
		u.Save()
	}
}

var laterUsers []GUser

type Holder struct {
	items []GUser
	rows  [][]GUser
}

func (a GAddress) Holder() Holder { return Holder{} }

func selectorRange(h Holder, l GAddress) {
	for _, l := range h.items {
		l.Save()
	}
	l.After()
}

func nestedSelector(h Holder, row []GAddress) {
	for _, row := range h.rows {
		for _, cell := range row {
			cell.Save()
		}
	}
}

func rangeOverParam(l GAddress) {
	for _, l := range l.Holder().items {
		l.Save()
	}
}

type Key struct{}

func (k Key) Save() {}

type Val struct{}

func (v Val) Save() {}

func mapKeyBlockLocal(k Key) {
	if true {
		var mm map[Key]Val
		for k := range mm {
			k.Save()
		}
	}
}

func mapKeyOnly(mm map[Key]Val) {
	for k := range mm {
		k.Save()
	}
}

func mapKeyValue(mm map[Key]Val) {
	for k, v := range mm {
		k.Save()
		v.Save()
	}
}

func sliceIndex(l GAddress, xs []GUser) {
	for l := range xs {
		l.Save()
	}
	l.After()
}

func arrayIndex(l GAddress, xs [3]GUser) {
	for l := range xs {
		l.Save()
	}
	l.After()
}

func chanElement(l GAddress, ch chan GUser, in <-chan GUser) {
	for l := range ch {
		l.Save()
	}
	for l := range in {
		l.Before()
	}
	l.After()
}

func (u GUser) Arg() GAddress    { return GAddress{} }
func (a GAddress) Arg() GAddress { return a }

func Users(a GAddress) []GUser { return nil }

func rangeHeaderCall(l GAddress) {
	for _, l := range Users(l.Arg()) {
		l.Save()
	}
}

func bodyRedeclares(xs []GUser) {
	for _, l := range xs {
		_ = l
		l := GAddress{}
		l.After()
	}
}

func makeMapKey() {
	mm := make(map[Key]Val)
	for k := range mm {
		k.Save()
	}
}

func makeMapKeyValue() {
	mm := make(map[Key]Val)
	for k, v := range mm {
		k.Save()
		v.Save()
	}
}

func makeSliceIndex(l GAddress) {
	xs := make([]GUser, 0)
	for l := range xs {
		l.Save()
	}
}

func makeSliceElement() {
	xs := make([]GUser, 0)
	for _, u := range xs {
		u.Save()
	}
}

func rangeHeaderBodyRedeclares(l GAddress) {
	for _, l := range Users(l.Arg()) {
		_ = l
		l := GAddress{}
		l.After()
	}
}

func bodyUsesBeforeRedeclare(xs []GUser) {
	for _, l := range xs {
		l.Save()
		l := GAddress{}
		l.After()
	}
}

// ext.Load returns a type from outside the repository: the index cannot type it.
func bodyUsesBeforeUntypedRedeclare(xs []GUser) {
	for _, l := range xs {
		l.Save()
		l := ext.Load()
		l.After()
	}
}

type Box[T any] struct{}

func makeGenericKeyMap() {
	mm := make(map[Box[int]]Val)
	for _, v := range mm {
		v.Save()
	}
}

func makeArrayKeyMap() {
	mm := make(map[[2]int]Val)
	for _, v := range mm {
		v.Save()
	}
}

func paramGenericKeyMap(mm map[Box[int]]Val) {
	for _, v := range mm {
		v.Save()
	}
}

func LoadUsers() ([]GUser, error)   { return nil, nil }
func LoadMap() (map[Key]Val, error) { return nil, nil }

func multiResultSliceIndex(l GAddress) {
	xs, err := LoadUsers()
	for l := range xs {
		l.Save()
	}
	l.After()
	_ = err
}

func multiResultMapKey() {
	mm, err := LoadMap()
	for k := range mm {
		k.Save()
	}
	_ = err
}

func multiResultMapKeyValue() {
	mm, err := LoadMap()
	for k, v := range mm {
		k.Save()
		v.Save()
	}
	_ = err
}

func blockShortDecl(l GUser) {
	if true {
		l.Before()
		l := l.Arg()
		l.Save()
	}
	l.After()
}

func blockVarDecl(l GUser) {
	if true {
		l.Before()
		var l = l.Arg()
		l.After()
	}
}

func blockTypedVarDecl(l GUser) {
	if true {
		l.Before()
		var l GAddress = l.Arg()
		l.After()
	}
}

func groupedVarDecl(l GUser) {
	if true {
		var (
			l = l.Arg()
			m = l.Arg()
		)
		m.After()
	}
}

func groupedVarAlias(l GUser) {
	if true {
		var (
			a = l
			l = GAddress{}
			b = l
		)
		a.Before()
		b.After()
	}
}

func multiNameShortDecl(l GUser) {
	if true {
		l.Before()
		l, n := l.Arg(), 1
		l.After()
		_ = n
	}
}

func ifHeaderDecl(l GUser) {
	if l := l.Arg(); true {
		l.Save()
	} else {
		l.Before()
	}
	l.After()
}

func switchHeaderDecl(l GUser) {
	switch l := l.Arg(); {
	case true:
		l.Save()
	default:
		l.Before()
	}
	l.After()
}

func forHeaderDecl(l GUser) {
	for l := l.Arg(); ; {
		l.Save()
		break
	}
	l.After()
}

type Afterer interface{ After() }

func typeSwitchCases(l Afterer) {
	switch l := l.(type) {
	case GAddress:
		l.Save()
	case *GUser:
		l.Before()
	}
}

func typeSwitchShared(l Afterer) {
	switch l := l.(type) {
	case GAddress, GUser:
		l.After()
	default:
		l.After()
	}
}

func nestedBlockDecl(l GUser) {
	if true {
		l := l.Arg()
		if true {
			l.Before()
			l := GUser{}
			l.Save()
		}
		l.After()
	}
}

func closureDecl(l GUser) {
	inner := func() {
		l.Before()
		l := l.Arg()
		l.After()
	}
	inner()
	l.Save()
}

func closureNamed(l GAddress) {
	inner := func(p GUser) (r GUser) {
		p.Before()
		r.After()
		return
	}
	reuse := func(p Afterer) {
		p, fresh := GAddress{}, 0
		p.After()
		_ = fresh
	}
	reuse(GUser{})
	each := func(xs ...GUser) {
		for _, x := range xs {
			x.Save()
		}
	}
	each()
	inner(GUser{})
}

func topBlockReuse(l GUser) {
	l.Before()
	l, fresh := GUser{}, 0
	l.After()
	_ = fresh
}

func topBlockReuseInterface(l Afterer) {
	l.After()
	l, fresh := GAddress{}, 0
	_, _ = l, fresh
}

func topBlockReuseUntyped(l GUser) {
	l, fresh := ext.Load(), 0
	l.After()
	_ = fresh
}

func topBlockReuseTwice(l GUser) {
	l.Before()
	l, a := ext.Load(), 0
	l, b := ext.Load(), 1
	l.After()
	_, _ = a, b
}

func (u GUser) topBlockReuseReceiver() {
	u, fresh := ext.Load(), 0
	u.Save()
	_ = fresh
}

func topBlockReuseRange(xs []GUser) {
	xs, n := ext.LoadAll(), 1
	for _, x := range xs {
		x.Save()
	}
	_ = n
}

func topBlockReuseRangeKeyValue(xs []GUser, l GAddress) {
	xs, n := ext.LoadAll(), 1
	for l := range xs {
		l.Save()
	}
	if n > 0 {
		for i, x := range xs {
			x.Before()
			_ = i
		}
	}
	l.After()
}

var namedOut GAddress

func namedResultReuse() (namedOut GUser, err error) {
	namedOut.Before()
	namedOut, fresh := ext.Load(), 0
	namedOut.After()
	_ = fresh
	return
}

func namedResultReuseInterface() (l Afterer) {
	l, fresh := GAddress{}, 0
	l.After()
	_ = fresh
	return
}

func (u GUser) namedResultReuseMethod() (l GAddress) {
	l, fresh := ext.Load(), 0
	l.Save()
	_ = fresh
	return
}

func spacedMapKeyValue(mm map [Key] Val) {
	for k, v := range mm {
		k.Save()
		v.Save()
	}
}

func spacedMakeMapKey() {
	mm := make(map [Key]Val)
	for k := range mm {
		k.Save()
	}
}

func spacedRecvChanElement(l GAddress, in <- chan GUser) {
	for l := range in {
		l.Save()
	}
	l.After()
}

func spacedSliceIndex(l GAddress, xs [ ]GUser) {
	for l := range xs {
		l.Save()
	}
	l.After()
}

func nestedMapKey(outer []map[Key]Val) {
	for _, inner := range outer {
		for k := range inner {
			k.Save()
		}
	}
}

func nestedMapOfMapKey(outer map[string]map[Key]Val) {
	for _, inner := range outer {
		for k, v := range inner {
			k.Save()
			v.Save()
		}
	}
}

func nestedChanOfMapKey(ch chan map[Key]Val) {
	for m := range ch {
		for k := range m {
			k.Save()
		}
	}
}

func nestedSliceIndex(l GAddress, ch chan []GUser) {
	for row := range ch {
		for l := range row {
			l.Save()
		}
	}
	l.After()
}

var variadicXs []GAddress

func variadicRange(variadicXs ...GUser) {
	for _, x := range variadicXs {
		x.Save()
	}
}

func variadicReuse(variadicXs ...GUser) {
	variadicXs, n := ext.LoadAll(), 1
	for _, x := range variadicXs {
		x.Before()
	}
	_ = n
}

func (u GUser) variadicMethodRange(variadicXs ...GUser) {
	for _, x := range variadicXs {
		x.After()
	}
}

func typeSwitchGuardType(l GAddress, x any) {
	switch l := x.(type) {
	case GUser, *GUser:
		l.Save()
	case nil:
		l.After()
	default:
		l.Save()
	}
	l.Before()
}

func typeSwitchGuardInterface(l GAddress, x Afterer) {
	switch l := x.(type) {
	case GUser, *GUser:
		l.After()
	}
}

func LoadAny() any { return nil }

func typeSwitchGuardCall(l GAddress) {
	switch l := LoadAny().(type) {
	case GUser, *GUser:
		l.Save()
	default:
		l.After()
	}
	l.Before()
}
`;

const method = (name: string) => `Method:${FILE}:${name}#0`;

describe('Go parameter shadowing by block and range variables (#4483)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-go-param-shadow-'));
    try {
      writeFixtureRepo(dir, {
        'go.mod': 'module example.com/shadow\n\ngo 1.21\n',
        [FILE]: SOURCE,
      });
      result = await runPipelineFromRepo(dir, () => {}, { skipGraphPhases: true });
    } finally {
      cleanupTempDirSync(dir);
    }
  }, 120000);

  /** Distinct METHOD call targets of one exact caller, sorted. Constructor-style
   *  edges to the struct itself (`GUser{}`) are not what this file measures. */
  function methodTargets(caller: string, callerId = `Function:${FILE}:${caller}`): string[] {
    expect(result.graph.getNode(callerId)).toBeDefined();
    return [
      ...new Set(
        getRelationships(result, 'CALLS')
          .filter((edge) => edge.rel.sourceId === callerId)
          .map((edge) => edge.rel.targetId)
          .filter((id) => id.startsWith('Method:')),
      ),
    ].sort();
  }

  it('a range variable shadows the parameter only inside the loop', () => {
    expect(methodTargets('loopLeak')).toEqual(
      [method('GAddress.After'), method('GAddress.Before'), method('GUser.Save')].sort(),
    );
  });

  it('a short variable declaration shadows the parameter only inside its block', () => {
    expect(methodTargets('innerBlock')).toEqual(
      [method('GAddress.After'), method('GAddress.Before'), method('GUser.Save')].sort(),
    );
  });

  it('a nested range reads the enclosing loop variable', () => {
    expect(methodTargets('nestedRange')).toEqual([method('Cell.Paint')]);
  });

  it('a nested range does not read an outer variable its own block shadows', () => {
    // `row := <-ch` has no type fact, but it still hides the outer `row`.
    expect(methodTargets('shadowedRow')).not.toContain(method('Cell.Paint'));
  });

  it('a block declaration also hides a parameter or package variable from a range', () => {
    expect(methodTargets('shadowedParam')).not.toContain(method('Cell.Paint'));
    expect(methodTargets('shadowedPackageVar')).not.toContain(method('Cell.Paint'));
  });

  it('a declaration after the range does not hide the name from it', () => {
    expect(methodTargets('laterLocal')).toEqual([method('Cell.Paint')]);
    expect(methodTargets('laterTyped')).toEqual([method('Cell.Paint')]);
  });

  it('a range variable with a fresh name still types its element calls', () => {
    expect(methodTargets('plainRange')).toEqual(
      [method('GAddress.Save'), method('GUser.Save')].sort(),
    );
  });

  it('a package variable declared after the function still types its range', () => {
    expect(methodTargets('useBefore')).toEqual([method('GUser.Save')]);
  });

  it('a range variable of unknown element type still hides the parameter in the loop', () => {
    const selector = methodTargets('selectorRange');
    expect(selector).toContain(method('GAddress.After'));
    expect(selector).not.toContain(method('GAddress.Save'));
    expect(selector).not.toContain(method('GUser.After'));
    // The outer loop's `row` hides the parameter from the inner range.
    expect(methodTargets('nestedSelector')).not.toContain(method('GAddress.Save'));
  });

  it('the range expression still reads the parameter its loop variable hides', () => {
    const targets = methodTargets('rangeOverParam');
    expect(targets).toContain(method('GAddress.Holder'));
    expect(targets).not.toContain(method('GAddress.Save'));
  });

  it('a one-variable range over a map binds the key type', () => {
    expect(methodTargets('mapKeyBlockLocal')).toEqual([method('Key.Save')]);
    expect(methodTargets('mapKeyOnly')).toEqual([method('Key.Save')]);
  });

  it('a two-variable range over a map binds the key and the value types', () => {
    expect(methodTargets('mapKeyValue')).toEqual([method('Key.Save'), method('Val.Save')]);
  });

  it('a one-variable range over a slice or array binds the int index, not the element', () => {
    // The index has no class, yet it still hides the parameter in the loop.
    expect(methodTargets('sliceIndex')).toEqual([method('GAddress.After')]);
    expect(methodTargets('arrayIndex')).toEqual([method('GAddress.After')]);
  });

  it('a one-variable range over a channel binds the element type', () => {
    expect(methodTargets('chanElement')).toEqual(
      [method('GAddress.After'), method('GUser.Before'), method('GUser.Save')].sort(),
    );
  });

  it('a typed range variable does not reach its own range expression', () => {
    // `Users(l.Arg())` is evaluated with the parameter `l`, before the loop
    // variable `l` exists.
    expect(methodTargets('rangeHeaderCall')).toEqual(
      [method('GAddress.Arg'), method('GUser.Save')].sort(),
    );
  });

  it("the body's own declaration of the name still hides the range variable", () => {
    expect(methodTargets('bodyRedeclares')).toEqual([method('GAddress.After')]);
  });

  it('a range over a make() map binds the key, or the key and the value', () => {
    expect(methodTargets('makeMapKey')).toEqual([method('Key.Save')]);
    expect(methodTargets('makeMapKeyValue')).toEqual([method('Key.Save'), method('Val.Save')]);
  });

  it('a one-variable range over a make() slice binds the int index, not the element', () => {
    expect(methodTargets('makeSliceIndex')).toEqual([]);
    expect(methodTargets('makeSliceElement')).toEqual([method('GUser.Save')]);
  });

  it('the range expression reads the parameter when the body redeclares the loop variable', () => {
    expect(methodTargets('rangeHeaderBodyRedeclares')).toEqual(
      [method('GAddress.After'), method('GAddress.Arg')].sort(),
    );
  });

  it('the range variable owns the name in the body until the body redeclares it', () => {
    expect(methodTargets('bodyUsesBeforeRedeclare')).toEqual(
      [method('GAddress.After'), method('GUser.Save')].sort(),
    );
    // An untyped redeclaration ends the range variable's type too.
    expect(methodTargets('bodyUsesBeforeUntypedRedeclare')).toEqual([method('GUser.Save')]);
  });

  it('a map whose key type has brackets still ranges its value type', () => {
    // The key ends at the `]` that balances `map[`, not at the first `]`.
    expect(methodTargets('makeGenericKeyMap')).toEqual([method('Val.Save')]);
    expect(methodTargets('makeArrayKeyMap')).toEqual([method('Val.Save')]);
    expect(methodTargets('paramGenericKeyMap')).toEqual([method('Val.Save')]);
  });

  it('a range over the first result of a multi-value call reads that result kind', () => {
    // `xs, err := LoadUsers()` holds the `[]GUser` of `([]GUser, error)`: one
    // variable is its int index, as over any slice.
    expect(methodTargets('multiResultSliceIndex')).toEqual([method('GAddress.After')]);
    expect(methodTargets('multiResultMapKey')).toEqual([method('Key.Save')]);
    expect(methodTargets('multiResultMapKeyValue')).toEqual([
      method('Key.Save'),
      method('Val.Save'),
    ]);
  });

  /** The caller id of the closure `outer` assigns to `name`: `outer.name@row:col`, 0-based. */
  function closureCaller(outer: string, name: string): string {
    const lines = SOURCE.split('\n');
    const start = lines.findIndex((line) => line.startsWith(`func ${outer}(`));
    const row = start + lines.slice(start).findIndex((line) => line.includes(`${name} := func(`));
    return `${outer}.${name}@${row}:${lines[row]!.indexOf(name)}`;
  }

  it("a block's short declaration owns the name only from its end to the block's end", () => {
    // The earlier call and the initializer read the parameter; the call after
    // the block reads it again.
    expect(methodTargets('blockShortDecl')).toEqual(
      [
        method('GAddress.Save'),
        method('GUser.After'),
        method('GUser.Arg'),
        method('GUser.Before'),
      ].sort(),
    );
  });

  it("a block's var declaration owns the name only from the end of its spec", () => {
    expect(methodTargets('blockVarDecl')).toEqual(
      [method('GAddress.After'), method('GUser.Arg'), method('GUser.Before')].sort(),
    );
    expect(methodTargets('blockTypedVarDecl')).toEqual(
      [method('GAddress.After'), method('GUser.Arg'), method('GUser.Before')].sort(),
    );
  });

  it('a grouped var declaration declares each name at the end of its own spec', () => {
    // The second spec reads the `l` the first declared, not the parameter.
    expect(methodTargets('groupedVarDecl')).toEqual(
      [method('GAddress.After'), method('GAddress.Arg'), method('GUser.Arg')].sort(),
    );
    expect(methodTargets('groupedVarAlias')).toEqual(
      [method('GAddress.After'), method('GUser.Before')].sort(),
    );
  });

  it('a multi-name short declaration owns each new name from its end', () => {
    expect(methodTargets('multiNameShortDecl')).toEqual(
      [method('GAddress.After'), method('GUser.Arg'), method('GUser.Before')].sort(),
    );
  });

  it('an if, switch or for header declaration owns the name through the statement only', () => {
    // Every branch or case reads the header's `l`; its own initializer and the
    // call after the statement read the parameter.
    const branches = [
      method('GAddress.Before'),
      method('GAddress.Save'),
      method('GUser.After'),
      method('GUser.Arg'),
    ].sort();
    expect(methodTargets('ifHeaderDecl')).toEqual(branches);
    expect(methodTargets('switchHeaderDecl')).toEqual(branches);
    expect(methodTargets('forHeaderDecl')).toEqual(
      [method('GAddress.Save'), method('GUser.After'), method('GUser.Arg')].sort(),
    );
  });

  it("a type switch binds the name to each single-type clause's type", () => {
    expect(methodTargets('typeSwitchCases')).toEqual(
      [method('GAddress.Save'), method('GUser.Before')].sort(),
    );
    // A clause with several types, and `default`, keep the guard's type.
    expect(methodTargets('typeSwitchShared')).toEqual(
      [method('Afterer.After'), method('GAddress.After'), method('GUser.After')].sort(),
    );
  });

  it('a nested block reads the enclosing block declaration until its own', () => {
    expect(methodTargets('nestedBlockDecl')).toEqual(
      [
        method('GAddress.After'),
        method('GAddress.Before'),
        method('GUser.Arg'),
        method('GUser.Save'),
      ].sort(),
    );
  });

  it("a closure body's declaration owns the name only from its end", () => {
    expect(methodTargets(closureCaller('closureDecl', 'inner'))).toEqual(
      [method('GAddress.After'), method('GUser.Arg'), method('GUser.Before')].sort(),
    );
    expect(methodTargets('closureDecl')).toEqual([method('GUser.Save')]);
  });

  it('a top-block redeclaration reuses the parameter and keeps its declared type', () => {
    expect(methodTargets('topBlockReuse')).toEqual(
      [method('GUser.After'), method('GUser.Before')].sort(),
    );
    // Before the redeclaration `l` is still the interface-typed parameter.
    expect(methodTargets('topBlockReuseInterface')).toEqual(
      [method('Afterer.After'), method('GAddress.After'), method('GUser.After')].sort(),
    );
    // A value the index cannot type, or a second redeclaration, leaves `l`
    // the parameter, and so does a redeclared receiver.
    expect(methodTargets('topBlockReuseUntyped')).toEqual([method('GUser.After')]);
    expect(methodTargets('topBlockReuseTwice')).toEqual(
      [method('GUser.After'), method('GUser.Before')].sort(),
    );
    expect(methodTargets('topBlockReuseReceiver', method('GUser.topBlockReuseReceiver'))).toEqual([
      method('GUser.Save'),
    ]);
  });

  it('a range over a reused parameter reads its declared type', () => {
    // `xs, n := ext.LoadAll(), 1` assigns to the parameter `xs`, so ranging
    // over `xs` still yields `GUser` elements.
    expect(methodTargets('topBlockReuseRange')).toEqual([method('GUser.Save')]);
  });

  it('a range over a reused parameter gives the index and the element their own types', () => {
    // The lone variable over a slice is its int index, with no methods; the
    // second variable is the element, also from a nested block.
    expect(methodTargets('topBlockReuseRangeKeyValue')).toEqual(
      [method('GAddress.After'), method('GUser.Before')].sort(),
    );
  });

  it('a function literal types its own parameters and named results', () => {
    expect(methodTargets(closureCaller('closureNamed', 'inner'))).toEqual(
      [method('GUser.After'), method('GUser.Before')].sort(),
    );
    // A variadic parameter of a literal is a `[]T` too.
    expect(methodTargets(closureCaller('closureNamed', 'each'))).toEqual([method('GUser.Save')]);
    // `p, fresh := ...` assigns to the parameter: it keeps its declared type.
    expect(methodTargets(closureCaller('closureNamed', 'reuse'))).toEqual(
      [method('Afterer.After'), method('GAddress.After'), method('GUser.After')].sort(),
    );
  });

  it('a named result keeps its declared type through a top-block redeclaration', () => {
    // A named result is a variable of the function body, as a parameter is: it
    // hides the package variable of its name, and `l, fresh := ...` assigns to
    // it rather than declaring a local typed by the value.
    expect(methodTargets('namedResultReuse')).toEqual(
      [method('GUser.After'), method('GUser.Before')].sort(),
    );
    expect(methodTargets('namedResultReuseInterface')).toEqual(
      [method('Afterer.After'), method('GAddress.After'), method('GUser.After')].sort(),
    );
    expect(methodTargets('namedResultReuseMethod', method('GUser.namedResultReuseMethod'))).toEqual(
      [method('GAddress.Save')],
    );
  });

  it('a range types its variables from a collection written with spaces gofmt drops', () => {
    // `map [Key] Val`, `<- chan GUser` and `[ ]GUser` are the types gofmt
    // writes as `map[Key]Val`, `<-chan GUser` and `[]GUser`.
    expect(methodTargets('spacedMapKeyValue')).toEqual([method('Key.Save'), method('Val.Save')]);
    expect(methodTargets('spacedMakeMapKey')).toEqual([method('Key.Save')]);
    expect(methodTargets('spacedRecvChanElement')).toEqual(
      [method('GAddress.After'), method('GUser.Save')].sort(),
    );
    expect(methodTargets('spacedSliceIndex')).toEqual([method('GAddress.After')]);
  });

  it('a range over a range variable reads the kind of the element it holds', () => {
    // `inner` is a `map[Key]Val` and `row` a `[]GUser`: the lone variable
    // ranging over them is the map's key and the slice's int index.
    expect(methodTargets('nestedMapKey')).toEqual([method('Key.Save')]);
    expect(methodTargets('nestedSliceIndex')).toEqual([method('GAddress.After')]);
    // A map of maps and a channel of maps collapse to the inner map's name.
    expect(methodTargets('nestedMapOfMapKey')).toEqual([method('Key.Save'), method('Val.Save')]);
    expect(methodTargets('nestedChanOfMapKey')).toEqual([method('Key.Save')]);
  });

  it('a variadic parameter is a []T that hides a package variable and survives reuse', () => {
    // `variadicXs ...GUser` is a `[]GUser`; the package `variadicXs` is a
    // `[]GAddress`. `variadicXs, n := ext.LoadAll(), 1` assigns to the parameter.
    expect(methodTargets('variadicRange')).toEqual([method('GUser.Save')]);
    expect(methodTargets('variadicReuse')).toEqual([method('GUser.Before')]);
    const variadicMethod = `Method:${FILE}:GUser.variadicMethodRange`;
    expect(methodTargets('variadicMethodRange', variadicMethod)).toEqual([method('GUser.After')]);
  });

  it("a type switch clause without a single type binds the guard's type, not an outer name", () => {
    // Several types, `nil` and `default` give `l` the type of the guard `x`:
    // `any` has no methods, so only the call after the switch reads the
    // parameter. An interface guard dispatches through the interface.
    expect(methodTargets('typeSwitchGuardType')).toEqual([method('GAddress.Before')]);
    expect(methodTargets('typeSwitchGuardInterface')).toEqual(
      [method('Afterer.After'), method('GAddress.After'), method('GUser.After')].sort(),
    );
    // A guard that is no plain name leaves the clause's `l` untyped.
    expect(methodTargets('typeSwitchGuardCall')).toEqual([method('GAddress.Before')]);
  });
});
