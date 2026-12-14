/**
 * A `static` closure or arrow function has no `$this`, even inside an
 * instance method (#4483): its scope owns the name, so a `$this` read in it
 * never takes the method's receiver type.
 */
import { describe, expect, it } from 'vitest';
import { emitPhpScopeCaptures } from '../../../../src/core/ingestion/languages/php/index.js';

/**
 * The names each callable's scope owns, by the callable's first line of text.
 * Every captured function scope gets an entry; one with no lexical names owns none.
 */
function ownedNames(source: string): Map<string, readonly string[]> {
  const owned = new Map<string, readonly string[]>();
  for (const match of emitPhpScopeCaptures(source, 'host.php')) {
    const fn = match['@scope.function'];
    if (fn === undefined) continue;
    const names = match['@scope.lexical-names'];
    owned.set(
      fn.text.split('\n')[0]!.trim(),
      names === undefined ? [] : (JSON.parse(names.text) as string[]),
    );
  }
  return owned;
}

const HOST = `<?php
class Host {
  public function save() {}
  public function run() {
    $a = function () { $this->save(); };
    $b = static function () { $this->save(); };
    $c = fn() => $this->save();
    $d = static fn() => $this->save();
  }
}
`;

describe('PHP `$this` in closures', () => {
  const owned = ownedNames(HOST);

  it.each([['static function () { $this->save(); }'], ['static fn() => $this->save()']])(
    'a static callable `%s` owns `$this`',
    (text) => {
      expect(owned.get(text)).toContain('$this');
    },
  );

  it.each([['function () { $this->save(); }'], ['fn() => $this->save()']])(
    'a non-static callable `%s` reads the method’s `$this`',
    (text) => {
      const names = owned.get(text);
      expect(names).toBeDefined();
      expect(names).not.toContain('$this');
    },
  );
});

describe('PHP superglobals in nested callables', () => {
  const source = `<?php
class SessionValue {
    function mark() { return 'A'; }
}
$_SESSION = new SessionValue();
$_session = new SessionValue();
function direct() { return $_SESSION->mark(); }
$read = function () { return $_SESSION->mark(); };
function makeReader() { return fn() => ($_session ?? $_SESSION)->mark(); }
function hidden() { return isset($_session); }
echo direct(), '/', $read(), '/', makeReader()(), '/', hidden() ? 'visible' : 'hidden', PHP_EOL;
`;
  const names = ownedNames(source);

  it('allows the session object in a function, closure and nested arrow', () => {
    expect(names.get('function direct() { return $_SESSION->mark(); }')).toEqual([]);
    expect(names.get('function () { return $_SESSION->mark(); }')).toEqual([]);
    expect(names.get('fn() => ($_session ?? $_SESSION)->mark()')).toEqual([]);
  });

  it('hides the differently cased file variable, including from the arrow a function returns', () => {
    expect(names.get('function hidden() { return isset($_session); }')).toEqual(['$_session']);
    expect(
      names.get('function makeReader() { return fn() => ($_session ?? $_SESSION)->mark(); }'),
    ).toEqual(['$_session']);
  });
});

it('stops a nested arrow read at the nearer arrow parameter', () => {
  const names = ownedNames(`<?php
$x = 1;
function makeShadowed() { return fn($x = 2) => fn() => $x; }
`);
  expect(names.get('function makeShadowed() { return fn($x = 2) => fn() => $x; }')).toEqual([]);
  expect(names.get('fn($x = 2) => fn() => $x')).toEqual(['$x']);
  expect(names.get('fn() => $x')).toEqual([]);
});
