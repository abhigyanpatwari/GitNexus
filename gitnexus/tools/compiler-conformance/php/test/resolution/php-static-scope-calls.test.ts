/**
 * The class of a static call: `self`, `static`, `parent`, and a class name read
 * by PHP's name rules (a leading `\`, the file's namespace and `use` table, any
 * letter case). `make` is declared by several classes, so a link that only
 * guesses from the method name shows up as a wrong target.
 */
import { describe, expect, it, getRelationships, useFixture } from '../../../support/fixtures.js';

type Fixture = ReturnType<typeof useFixture>;

const targetsOf = (result: Fixture, caller: string, method: string): string[] => {
  // A caller that is missing from the graph would pass every negative check.
  const callers = [...result().graph.iterNodes()].filter((node) => node.properties.name === caller);
  expect(callers).toHaveLength(1);
  return getRelationships(result(), 'CALLS')
    .filter((edge) => edge.source === caller && edge.target === method)
    .map((edge) => edge.rel.targetId.replace(/^.*:/, '').replace(/#\d+$/, ''));
};

describe('PHP static calls on self, static and parent', () => {
  const result = useFixture('php-static-scope-keywords', {
    'src/Kid.php': `<?php
namespace Lib;

class Other
{
    public static function make(): int { return 9; }
    public static function inherited(): int { return 9; }
    public static function onlyOther(): int { return 9; }
}

class Base
{
    public static function make(): int { return 0; }
    public static function inherited(): int { return 0; }
}

class Kid extends Base
{
    public static function make(): int { return 1; }
    public function instanceOnly(): int { return 1; }
    public static function selfInStatic() { self::make(); }
    public static function staticInStatic() { static::make(); }
    public function selfInInstance() { self::make(); }
    public function staticInInstance() { static::make(); }
    public function staticTwice() { static::make(); return static::make() + 1; }
    public function instanceByStatic() { static::instanceOnly(); }
    public function inClosure() { return function () { return static::make(); }; }
    public function inStaticClosure() { return static function () { return static::make(); }; }
    public function inArrow() { return fn () => fn () => static::make(); }
    public function selfInherited() { self::inherited(); }
    public function staticInherited() { static::inherited(); }
    public function parentCall() { parent::make(); }
    public static function parentInStatic() { parent::make(); }
    public function upperSelf() { SELF::make(); }
    public function upperStatic() { Static::make(); }
    public function upperParent() { PARENT::make(); }
    public function notDeclared() { static::onlyOther(); }
}

class GrandKid extends Kid
{
    public static function make(): int { return 2; }
}

enum Suit
{
    case Hearts;
    public static function make(): int { return 3; }
    public function inEnum() { return static::make() + self::make(); }
}

class Shell
{
    public static function make(): int { return 4; }
    public function build()
    {
        return new class {
            public function anonymousStatic() { return static::make(); }
            public function anonymousSelf() { return self::make(); }
            public function anonymousClosure() { return fn () => static::make(); }
        };
    }
    public function afterAnonymous() { return static::make(); }
    public function anonymousArgument() { return new class(static::make()) {}; }
}
`,
    'src/traits.php': `<?php
namespace Lib;

trait Shared
{
    public static function make(): int { return 5; }
    public function traitStatic() { static::make(); }
}

trait Split
{
    public function splitStatic() { static::make(); }
}

class User { use Shared; }
class Left { use Split; public static function make(): int { return 6; } }
class Right { use Split; public static function make(): int { return 7; } }
`,
    'src/outside.php': `<?php
namespace Lib;

function outsideClass() { static::make(); }
`,
  });
  const make = (caller: string) => targetsOf(result, caller, 'make');

  it.each([
    'selfInStatic',
    'staticInStatic',
    'selfInInstance',
    'staticInInstance',
    'inClosure',
    'inStaticClosure',
    'inArrow',
    'upperSelf',
    'upperStatic',
  ])('links the method of the enclosing class, not a subclass override: %s', (caller) => {
    expect(make(caller)).toEqual(['Kid.make']);
  });

  it.each(['selfInherited', 'staticInherited'])('links an inherited method: %s', (caller) => {
    expect(targetsOf(result, caller, 'inherited')).toEqual(['Base.inherited']);
  });

  it.each(['parentCall', 'parentInStatic', 'upperParent'])(
    'links the method of the parent class: %s',
    (caller) => {
      expect(make(caller)).toEqual(['Base.make']);
    },
  );

  it('links each of two calls in one method', () => {
    expect(make('staticTwice')).toEqual(['Kid.make', 'Kid.make']);
  });

  it('links an instance method, an enum method and a method used through a trait', () => {
    expect(targetsOf(result, 'instanceByStatic', 'instanceOnly')).toEqual(['Kid.instanceOnly']);
    expect(make('inEnum')).toEqual(['Suit.make', 'Suit.make']);
    expect(make('traitStatic')).toEqual(['Shared.make']);
    expect(make('afterAnonymous')).toEqual(['Shell.make']);
    expect(make('anonymousArgument')).toEqual(['Shell.make']);
  });

  it.each(['splitStatic', 'anonymousStatic', 'anonymousSelf', 'anonymousClosure', 'outsideClass'])(
    'links nothing when the class is not known: %s',
    (caller) => {
      expect(make(caller)).toEqual([]);
    },
  );

  it('links nothing when the class has no such method', () => {
    expect(targetsOf(result, 'notDeclared', 'onlyOther')).toEqual([]);
  });
});

describe('PHP static calls on a class name', () => {
  const result = useFixture('php-static-scope-names', {
    'src/Kid.php': `<?php
namespace Lib;

class Base { public static function inherited(): int { return 0; } }

class Kid extends Base
{
    public static function make(): int { return 1; }
    public function zed(): int { return 1; }
}
`,
    'src/Nested.php': `<?php
namespace App\\Lib;

class Kid { public static function make(): int { return 2; } }
`,
    'src/GlobalKid.php': `<?php
class Kid { public static function make(): int { return 3; } }
class Lonely { public static function solo(): int { return 3; } }
`,
    'src/Twice.php': `<?php
namespace Twice;

if (PHP_VERSION_ID > 80000) {
    class Kid { public static function make(): int { return 4; } }
} else {
    class Kid { public static function make(): int { return 5; } }
}
`,
    'src/several.php': `<?php
namespace First { class One { public static function make(): int { return 6; } } }
namespace Second {
    class Two { public static function make(): int { return 7; } }
    function fromSeveral() { \\Lib\\Kid::make(); }
}
`,
    'src/imported.php': `<?php
namespace Site;

use Lib\\Kid;
use Lib\\Kid as K;
use Lib as Pack;

function imported() { Kid::make(); }
function aliased() { K::make(); }
function absolute() { \\Lib\\Kid::make(); }
function absoluteInherited() { \\Lib\\Kid::inherited(); }
function byNamespaceAlias() { Pack\\Kid::make(); }
function lowerName() { kid::make(); }
function lowerAlias() { k::make(); }
function lowerAbsolute() { \\lib\\kid::make(); }
function upperMethod() { Kid::MAKE(); }
function upperInherited() { kid::InHerited(); }
function upperInstance(Kid $kid) { $kid->ZED(); }
function absoluteGlobal() { \\Kid::make(); }

function unknownAbsolute() { \\Nope\\Kid::make(); }
function unknownRelative() { Lib\\Kid::make(); }
function unknownNamespace() { namespace\\Kid::make(); }
function unknownSolo() { \\Nope\\Lonely::solo(); }
function declaredTwice() { \\Twice\\Kid::make(); }
function variableClass($kid) { $kid::make(); }
function absentMethod() { \\Lib\\Kid::solo(); }
`,
    'src/app.php': `<?php
namespace App;

function relative() { Lib\\Kid::make(); }
function relativeKeyword() { namespace\\Lib\\Kid::make(); }
`,
  });
  // Each `make` belongs to a class of its own file, so the file tells them apart.
  const makeFiles = (caller: string): string[] => {
    targetsOf(result, caller, 'make');
    return getRelationships(result(), 'CALLS')
      .filter((edge) => edge.source === caller && edge.target === 'make')
      .map((edge) => edge.targetFilePath);
  };

  it.each([
    'imported',
    'aliased',
    'absolute',
    'byNamespaceAlias',
    'lowerName',
    'lowerAlias',
    'lowerAbsolute',
    'upperMethod',
    'fromSeveral',
  ])('links the class that PHP reads the name as: %s', (caller) => {
    expect(makeFiles(caller)).toEqual(['src/Kid.php']);
  });

  it('reads a path without a leading backslash from the namespace of the file', () => {
    expect(makeFiles('relative')).toEqual(['src/Nested.php']);
    expect(makeFiles('relativeKeyword')).toEqual(['src/Nested.php']);
  });

  it('reads a leading backslash as the global namespace', () => {
    expect(makeFiles('absoluteGlobal')).toEqual(['src/GlobalKid.php']);
  });

  it('links inherited and instance methods in any letter case', () => {
    expect(targetsOf(result, 'absoluteInherited', 'inherited')).toEqual(['Base.inherited']);
    expect(targetsOf(result, 'upperInherited', 'inherited')).toEqual(['Base.inherited']);
    expect(targetsOf(result, 'upperInstance', 'zed')).toEqual(['Kid.zed']);
  });

  it.each(['unknownAbsolute', 'unknownRelative', 'unknownNamespace', 'variableClass'])(
    'links nothing when no class has that name: %s',
    (caller) => {
      expect(makeFiles(caller)).toEqual([]);
    },
  );

  it.each(['unknownSolo', 'absentMethod'])(
    'does not fall back to the only method of that name: %s',
    (caller) => {
      expect(targetsOf(result, caller, 'solo')).toEqual([]);
    },
  );

  it('does not choose between two declarations of one class', () => {
    expect(makeFiles('declaredTwice')).toEqual([]);
  });
});
