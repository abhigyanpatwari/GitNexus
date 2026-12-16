import { describe, expect, it } from 'vitest';
import { emitGoScopeCaptures } from '../../../../src/core/ingestion/languages/go/index.js';

const tagNames = (matches: readonly Record<string, unknown>[]) =>
  matches.flatMap((m) => Object.keys(m));

describe('Go scope captures — smoke', () => {
  it('retains the qualified path separately from the embedded type name', () => {
    const matches = emitGoScopeCaptures(
      'package p\ntype Holder struct { *other.Box[int] }',
      'embed.go',
    );
    const base = matches.find((match) => match['@reference.inherits']);
    expect(base?.['@reference.name']?.text).toBe('Box');
    expect(base?.['@reference.qualified-name']?.text).toBe('other.Box');
    expect(base?.['@reference.embedded-pointer']).toBeDefined();
  });

  it('only gives a new method owner to a defined type in a mixed type block', () => {
    const matches = emitGoScopeCaptures(
      'package p\ntype (\n Defined int\n Alias = Defined\n Imported = pkg.T\n)\n',
      'owners.go',
    );
    expect(
      matches.filter((m) => m['@declaration.class']).map((m) => m['@declaration.name']?.text),
    ).toEqual(['Defined']);
    expect(tagNames(matches)).not.toContain('@scope.class');
  });

  it('emits grouped imports once per import spec', () => {
    const src = `
package main

import (
  "fmt"
  "os"
)
`;
    const matches = emitGoScopeCaptures(src, 'main.go');
    const imports = matches
      .filter((m) => m['@import.source'] !== undefined)
      .map((m) => m['@import.source']!.text);

    expect(imports).toEqual(['fmt', 'os']);
  });

  it('emits module, struct, interface, function, method, import, call, read, write captures', () => {
    const src = `
package main

import (
  "example.com/app/internal/models"
  util "example.com/app/internal/util"
)

type User struct { Name string }
type Saver interface { Save() }

func NewUser(name string) *User { return &User{Name: name} }

func (u *User) Save(prefix string) { util.Log(prefix); models.Touch() }

func main() {
  u := NewUser("alice")
  u.Save("hello")
  fmt.Println(u.Name)
  u.Name = "bob"
}
`;
    const matches = emitGoScopeCaptures(src, 'cmd/main.go');
    const tags = tagNames(matches);

    expect(tags).toContain('@scope.module');
    expect(tags).toContain('@scope.class');
    expect(tags).toContain('@scope.function');
    expect(tags).toContain('@declaration.struct');
    expect(tags).toContain('@declaration.interface');
    expect(tags).toContain('@declaration.function');
    expect(tags).toContain('@declaration.method');
    expect(tags).toContain('@import.statement');
    expect(tags).toContain('@reference.call.free');
    expect(tags).toContain('@reference.call.member');
    expect(tags).toContain('@reference.call.constructor');
    expect(tags).toContain('@reference.read');
    expect(tags).toContain('@reference.write');
  });

  // #2782: a selector in CALLEE position is MARKED, not dropped. The capture
  // layer cannot tell `h.dep.Work()` dispatching through a method from the same
  // syntax dispatching through a `Work func() error` struct field — only the
  // resolved tail's kind can, so the position is recorded and edge emission
  // decides. Dropping the site here deleted the func-typed field's only read.
  it('marks a member call callee as callee-position instead of dropping the read', () => {
    const src = `
package main

type Dep struct{ Work func() error }
type Host struct{ dep *Dep }

func (h *Host) Run() error {
	f := h.dep.Work
	_ = f
	return h.dep.Work()
}
`;
    const reads = emitGoScopeCaptures(src, 'main.go')
      .filter((m) => m['@reference.read'] !== undefined)
      .map((m) => ({
        text: m['@reference.read']!.text,
        calleePosition: m['@reference.callee-position'] !== undefined,
      }));
    // Four reads, in source order: the method VALUE's inner `h.dep` and outer
    // `h.dep.Work` (neither in callee position), then the CALL's inner `h.dep`
    // and its outer `h.dep.Work` — the only one in callee position.
    expect(reads).toEqual([
      { text: 'h.dep', calleePosition: false },
      { text: 'h.dep.Work', calleePosition: false },
      { text: 'h.dep', calleePosition: false },
      { text: 'h.dep.Work', calleePosition: true },
    ]);
  });

  it('emits every name from multi-name const, var, and field declarations', () => {
    const src = `
package main

const X, Y,Z,A,B = 1, 2,3,4,5
var a, b int
var (
  c, d string
)
const (
  C, D = 3, 4
)
type Point struct { X, y int }
`;
    const matches = emitGoScopeCaptures(src, 'main.go');

    const constNames = matches
      .filter((m) => m['@declaration.const'] !== undefined)
      .map((m) => m['@declaration.name']!.text);
    expect(constNames.sort()).toEqual(['A', 'B', 'C', 'D', 'X', 'Y', 'Z']);

    const variableNames = matches
      .filter((m) => m['@declaration.variable'] !== undefined)
      .map((m) => m['@declaration.name']!.text);
    expect(variableNames.sort()).toEqual(['a', 'b', 'c', 'd']);

    const fieldNames = matches
      .filter((m) => m['@declaration.field'] !== undefined)
      .map((m) => m['@declaration.name']!.text);
    expect(fieldNames.sort()).toEqual(['X', 'y']);
  });

  // ── Edge shapes the #1915 captured-node refactor reasons about but no
  //    lang-resolution fixture exercises (issue #1848 follow-up U2). ──

  it('synthesizes a receiver for a method but not for a func_literal scope', () => {
    // Source has BOTH a real method and a closure. A weak "no @type-binding.self
    // anywhere" assertion would pass even if the method_declaration receiver
    // branch regressed (a closure-only fixture has none to lose); asserting the
    // method's receiver IS present catches that regression.
    const src = `
package main

type User struct{ Name string }

func (u *User) Save() { _ = u.Name }

func main() {
  f := func() int { return 1 }
  _ = f()
}
`;
    const matches = emitGoScopeCaptures(src, 'main.go');
    // The closure is still captured as a @scope.function...
    expect(matches.some((m) => m['@scope.function']?.text.startsWith('func()'))).toBe(true);
    // ...and the method's receiver self-binding is synthesized with its raw pointer shape...
    const selves = matches.filter((m) => m['@type-binding.self'] !== undefined);
    expect(selves).toHaveLength(1); // exactly one — from the method, not the closure
    expect(selves[0]!['@type-binding.name']?.text).toBe('u');
    expect(selves[0]!['@type-binding.type']?.text).toBe('*User');
  });

  it('infers a var binding from a type assertion only when the type is omitted', () => {
    const src = `
package main

func main() {
  var x = any(1).(int)
  var y any = any(1).(int)
  _, _ = x, y
}
`;
    const bindings = emitGoScopeCaptures(src, 'main.go').filter(
      (m) => m['@type-binding.name'] !== undefined,
    );
    expect(bindings).toHaveLength(2);
    const inferred = bindings.find((m) => m['@type-binding.name']?.text === 'x');
    expect(inferred?.['@type-binding.assertion']).toBeDefined();
    expect(inferred?.['@type-binding.type']?.text).toBe('int');
    const declared = bindings.find((m) => m['@type-binding.name']?.text === 'y');
    expect(declared?.['@type-binding.assignment']).toBeDefined();
    expect(declared?.['@type-binding.type']?.text).toBe('any');
  });

  it('does not drop a var-form call-return binding', () => {
    const src = `
package main

func NewThing() int { return 1 }

func main() {
  var y = NewThing()
  _ = y
}
`;
    const callReturn = emitGoScopeCaptures(src, 'main.go').find(
      (m) => m['@type-binding.call-return'] !== undefined,
    );
    expect(callReturn).toBeDefined();
    expect(callReturn!['@type-binding.name']?.text).toBe('y');
  });

  it('resolves a single unparenthesized import the same as a grouped one', () => {
    // Exercises resolveImportNode's no-import_spec_list parent chain. NOTE: not
    // redundant with go-imports.test.ts, which calls splitGoImportStatement
    // directly and bypasses captures.ts / resolveImportNode.
    const single = emitGoScopeCaptures(
      `
package main

import "fmt"

func main() { fmt.Println() }
`,
      'main.go',
    );
    const sources = single
      .filter((m) => m['@import.source'] !== undefined)
      .map((m) => m['@import.source']!.text);
    expect(sources).toEqual(['fmt']);
  });

  it('does not mark a bare generic constructor as package-qualified', () => {
    const src = `
package main

type Box[T any] struct{}

func main() { _ = Box[int]{} }
`;
    const refs = emitGoScopeCaptures(src, 'main.go').filter(
      (m) => m['@reference.call.constructor'] !== undefined,
    );
    expect(refs.some((m) => m['@reference.name']?.text === 'Box')).toBe(true);
    expect(refs.some((m) => m['@reference.qualified-name'] !== undefined)).toBe(false);
  });

  it('keeps the written spelling for a package-qualified generic constructor', () => {
    const src = `
package main

import "example.com/models"

func main() { _ = models.Box[int]{} }
`;
    const box = emitGoScopeCaptures(src, 'main.go').find(
      (m) => m['@reference.call.constructor'] !== undefined && m['@reference.name']?.text === 'Box',
    );
    expect(box).toBeDefined();
    expect(box!['@reference.qualified-name']?.text).toBe('models.Box[int]');
  });

  it('captures a generic function declaration', () => {
    const src = `
package main

func Map[T any](x T) T { return x }
`;
    const decl = emitGoScopeCaptures(src, 'main.go').find(
      (m) => m['@declaration.function'] !== undefined,
    );
    expect(decl).toBeDefined();
    expect(decl!['@declaration.name']?.text).toBe('Map');
  });

  it('expands grouped named return types into separate return values', () => {
    const src = `
package main

type Pairer interface {
  Pair() (a, b int)
}
`;
    const matches = emitGoScopeCaptures(src, 'main.go');
    const pairDecl = matches.find(
      (m) => m['@declaration.method'] !== undefined && m['@declaration.name']?.text === 'Pair',
    );

    expect(pairDecl?.['@declaration.return-type']?.text).toBe('(int, int)');
  });

  it('captures interface method return signatures for structural matching', () => {
    const src = `
package main

type Shapes interface {
  Touch()
  Close() error
  Pair() (int, error)
  NamedPair() (a, b int)
}
`;
    const methods = emitGoScopeCaptures(src, 'main.go')
      .filter((m) => m['@declaration.method'] !== undefined)
      .map((m) => ({
        name: m['@declaration.name']?.text,
        returns: m['@declaration.return-type']?.text,
      }))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));

    expect(methods).toEqual([
      { name: 'Close', returns: 'error' },
      { name: 'NamedPair', returns: '(int, int)' },
      { name: 'Pair', returns: '(int, error)' },
      { name: 'Touch', returns: undefined },
    ]);
  });

  it('a var spec that writes its type binds only that type, grouped or not', () => {
    // The callee's return type (or an aliased variable's type) must not
    // compete with the written type: on equal strength the later fact wins.
    const src = `
package main

func f(src Impl) {
  var a Iface = newImpl()
  var (
    b Iface = newImpl()
    c Iface = src
  )
  var d = newImpl()
  var (
    e = src
  )
}
`;
    const bindings = emitGoScopeCaptures(src, 'main.go')
      .filter(
        (m) => m['@type-binding.name'] !== undefined && m['@type-binding.parameter'] === undefined,
      )
      .map((m) => {
        const kind = Object.keys(m).find(
          (k) =>
            k.startsWith('@type-binding.') &&
            k !== '@type-binding.name' &&
            k !== '@type-binding.type',
        );
        return `${m['@type-binding.name'].text}:${kind}:${m['@type-binding.type'].text}`;
      })
      .sort();

    expect(bindings).toEqual([
      'a:@type-binding.assignment:Iface',
      'b:@type-binding.assignment:Iface',
      'c:@type-binding.assignment:Iface',
      'd:@type-binding.call-return:newImpl',
      'e:@type-binding.alias:src',
    ]);
  });
});
