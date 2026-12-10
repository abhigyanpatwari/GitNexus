/**
 * Fluent chains through PHP `: static` / `: self` return types: the result is
 * typed as the enclosing class, so the next call in the chain gets its CALLS
 * edge when the method body proves which object it returns.
 */
import { describe, expect, it } from 'vitest';
import { compareCodeUnits } from '../../../src/lib/utils.js';
import { getRelationships, useFixture } from './helpers.js';

describe('PHP `self` / `static` return type chains', () => {
  const result = useFixture('php-self-static-return', {
    'src/Query.php': `<?php
namespace App;

class Query
{
    public function where(string $clause): static
    {
        return $this;
    }

    public function orderBy(string $column): ?static
    {
        return $this;
    }

    public function copy(): self
    {
        return clone $this;
    }

    public function run(): array
    {
        return [];
    }

    public function runAll(): array
    {
        return $this->where('a')->run();
    }
}
`,
    'src/AuditedQuery.php': `<?php
namespace App;

class AuditedQuery extends Query
{
    public function audit(): bool
    {
        return true;
    }
}
`,
    'src/Tappable.php': `<?php
namespace App;

trait Tappable
{
    public function tap(): static
    {
        return $this;
    }
}

class Report
{
    use Tappable;

    public function render(): string
    {
        return '';
    }
}
`,
    'src/app.php': `<?php
namespace App;

function useChain()
{
    $q = new Query();
    $q->where('a')->orderBy('b')->run();
}

function useVariable()
{
    $q = new Query();
    $narrowed = $q->where('a');
    $narrowed->run();
}

function useSubclassStatic()
{
    $q = new AuditedQuery();
    $q->where('a')->audit();
}

function useSubclassSelf()
{
    $q = new AuditedQuery();
    $q->copy()->audit();
}

function useTrait()
{
    $r = new Report();
    $r->tap()->render();
}

function useSubclassVariable()
{
    $q = new AuditedQuery();
    $narrowed = $q->where('a');
    $narrowed->run();
}
`,
  });

  const calls = (caller: string): string[] =>
    getRelationships(result(), 'CALLS')
      .filter((c) => c.source === caller && c.rel.targetId.startsWith('Method:'))
      .map((c) => c.rel.targetId)
      .sort(compareCodeUnits);

  it('follows every link of a chain through `static` and `?static`', () => {
    expect(calls('useChain')).toEqual([
      'Method:src/Query.php:Query.orderBy#1',
      'Method:src/Query.php:Query.run#0',
      'Method:src/Query.php:Query.where#1',
    ]);
  });

  it('does not type a variable assigned from a `static` call by method name alone', () => {
    // The assignment is typed from the method NAME, which cannot tell the
    // receiver's class from the declaring one: `Query` here would be wrong
    // for the `AuditedQuery` receiver, and any other class's `where()` could
    // answer instead.
    expect(calls('useSubclassVariable')).toEqual(['Method:src/Query.php:Query.where#1']);
  });

  it('follows `$this->where()->run()` inside the class', () => {
    expect(calls('runAll')).toContain('Method:src/Query.php:Query.run#0');
  });

  it('keeps the subclass for an inherited `static` method', () => {
    expect(calls('useSubclassStatic')).toContain(
      'Method:src/AuditedQuery.php:AuditedQuery.audit#0',
    );
  });

  it('keeps the concrete subclass when an inherited `self` method clones $this', () => {
    expect(calls('useSubclassSelf')).toEqual([
      'Method:src/AuditedQuery.php:AuditedQuery.audit#0',
      'Method:src/Query.php:Query.copy#0',
    ]);
  });

  it('types a trait `static` method as the using class', () => {
    expect(calls('useTrait')).toContain('Method:src/Tappable.php:Report.render#0');
  });
});

describe('PHP `self` / `static` return types on classes that share a method name', () => {
  // The Module scope keeps one return binding per method name, so a
  // `self` / `static` binding kept there would answer for the other class too.
  const result = useFixture('php-self-static-shared-name', {
    'src/Same.php': `<?php
namespace App;

class Other
{
    public function run(): string
    {
        return '';
    }
}

class Plain
{
    public function where(): Other
    {
        return new Other();
    }

    public function run(): string
    {
        return '';
    }
}

class Fluent
{
    public function where(): static
    {
        return $this;
    }

    public function copy(): self
    {
        return $this;
    }

    public function run(): string
    {
        return '';
    }
}
`,
    'src/app.php': `<?php
namespace App;

function useSharedNameFluent()
{
    $f = new Fluent();
    $f->where()->run();
    $f->copy()->run();
}

function useSharedNamePlain()
{
    $p = new Plain();
    $p->where()->run();
}
`,
  });

  const calls = (caller: string): string[] =>
    getRelationships(result(), 'CALLS')
      .filter((c) => c.source === caller && c.rel.targetId.startsWith('Method:'))
      .map((c) => c.rel.targetId)
      .sort(compareCodeUnits);

  it('types each class by its own `self` / `static` method', () => {
    expect(calls('useSharedNameFluent')).toEqual([
      'Method:src/Same.php:Fluent.copy#0',
      'Method:src/Same.php:Fluent.run#0',
      'Method:src/Same.php:Fluent.run#0',
      'Method:src/Same.php:Fluent.where#0',
    ]);
    expect(calls('useSharedNamePlain')).toEqual([
      'Method:src/Same.php:Other.run#0',
      'Method:src/Same.php:Plain.where#0',
    ]);
  });
});

describe('PHP `static` results of private and protected methods', () => {
  // PHP runs `Base::inner` and `Base::guarded` from inside the hierarchy and
  // refuses both from outside it, so only the inside chains may continue.
  const result = useFixture('php-self-static-restricted', {
    'src/Hierarchy.php': `<?php
namespace App;

class Base
{
    private function inner(): static
    {
        return $this;
    }

    protected function guarded(): static
    {
        return $this;
    }

    public function run(): void
    {
    }

    public function go(): void
    {
        $this->inner()->run();
    }
}

class Other
{
    public function run(): void
    {
    }
}

class Kid extends Base
{
    public function run(): void
    {
    }

    public function kidGo(): void
    {
        $this->guarded()->run();
    }
}

function outside(Base $b): void
{
    $b->inner()->run();
    $b->guarded()->run();
}
`,
  });

  const calls = (caller: string): string[] =>
    getRelationships(result(), 'CALLS')
      .filter((c) => c.source === caller && c.rel.targetId.startsWith('Method:'))
      .map((c) => c.rel.targetId)
      .sort(compareCodeUnits);

  it('continues a chain through a private `static` method inside its class', () => {
    expect(calls('go')).toEqual([
      'Method:src/Hierarchy.php:Base.inner#0',
      'Method:src/Hierarchy.php:Base.run#0',
    ]);
  });

  it('continues a chain through a protected `static` method inside a subclass', () => {
    expect(calls('kidGo')).toEqual([
      'Method:src/Hierarchy.php:Base.guarded#0',
      'Method:src/Hierarchy.php:Kid.run#0',
    ]);
  });

  it('does not link the chain from outside the hierarchy', () => {
    expect(calls('outside')).toEqual([]);
  });
});

describe('PHP protected members declared in a subclass', () => {
  // PHP lets a parent class call a protected method that only its subclass
  // declares (`Parent::callChild` prints `Child::hidden`), and refuses a
  // sibling subclass and an unrelated class.
  const result = useFixture('php-protected-subclass-member', {
    'src/Protected.php': `<?php
namespace App;

class Base
{
    public function callChild(Child $c): void
    {
        $c->hidden();
    }

    public function callUnrelated(Unrelated $u): void
    {
        $u->hidden();
    }
}

class Child extends Base
{
    protected function hidden(): void
    {
    }
}

class Sibling extends Base
{
    public function callChild2(Child $c): void
    {
        $c->hidden();
    }
}

class Unrelated
{
    protected function hidden(): void
    {
    }
}
`,
  });

  const calls = (caller: string): string[] =>
    getRelationships(result(), 'CALLS')
      .filter((c) => c.source === caller && c.rel.targetId.startsWith('Method:'))
      .map((c) => c.rel.targetId);

  it('links the call from the parent, not from a sibling or an unrelated class', () => {
    expect(calls('callChild')).toEqual(['Method:src/Protected.php:Child.hidden#0']);
    expect(calls('callChild2')).toEqual([]);
    expect(calls('callUnrelated')).toEqual([]);
  });
});

describe('PHP method result dispatch', () => {
  const result = useFixture('php-call-result-dispatch', {
    'calls.php': `<?php
declare(strict_types=1);
namespace Checks;
class Value { function tag() { return __METHOD__; } }
class Base { public Value $item; function __construct() { $this->item = new Value; } }
class Child extends Base {
    function item(): self { return $this; }
    function tag() { return __METHOD__; }
    function __get($name): Value { return new Value; }
    function virtual(): self { return $this; }
}
function readField() { $c = new Child; return $c->item->tag(); }
function callMethod() { $c = new Child; return $c->item()->tag(); }
function magicField() { $c = new Child; return $c->virtual->tag(); }
class Source { function adapt(): Value { return new Value; } }
function factory(): Value { return new Value; }
class Observer {
    function adapt(): self { return $this; }
    function factory(): self { return $this; }
    function tag() { return __METHOD__; }
    function assigned(Source $source) { $x = $source->adapt(); return $x->tag(); }
    function direct(Source $source) { return $source->adapt()->tag(); }
    function freeChain() { return factory()->tag(); }
    function freeStored() { $x = factory(); return $x->tag(); }
    function qualified() { return \\Checks\\factory()->tag(); }
}
trait Build {
    function lexical(): self { return new self(); }
    function late(): static { return new static(); }
}
class Owner {
    use Build;
    function copy(): self { return clone $this; }
    function same(): self { return $this; }
    function exact(): self { return new self(); }
    function derived(): static { return new Sub(); }
    function tag() { return __METHOD__; }
}
class Sub extends Owner { function tag() { return __METHOD__; } }
function traitSelf() { $c = new Sub; return $c->lexical()->tag(); }
function traitStatic() { $c = new Sub; return $c->late()->tag(); }
function selfClone() { $c = new Sub; return $c->copy()->tag(); }
function selfThis() { $c = new Sub; return $c->same()->tag(); }
function selfNew() { $c = new Sub; return $c->exact()->tag(); }
function staticSubtype() { $c = new Owner; return $c->derived()->tag(); }
class Closed {
    function open(): self { return new self; }
    private function finish() { return __METHOD__; }
    function __call($name, $args) { return __METHOD__; }
    function inside() { return $this->open()->finish(); }
}
function outside() { $c = new Closed; return $c->open()->finish(); }
class Maybe {
    function emptyResult(): ?static { return null; }
    function tag() { return __METHOD__; }
}
function nullsafe() { $c = new Maybe; return $c->emptyResult()?->tag(); }
class Arguments {
    function required(string $name): self { return $this; }
    function union(string|int $value): static { return $this; }
    function approximate(float /* |string| */ | Arguments $value): static { return $this; }
    function optional(?string $value): static { return $this; }
    function collect(...$items): static { return $this; }
    function byReference(&$name): self { return $this; }
    private function hidden(): self { return $this; }
    function __call($name, $args): Value { return new Value; }
    function tag() { return __METHOD__; }
}
function missingArg() { $a = new Arguments; return $a->required()->tag(); }
function unknownArg() { $a = new Arguments; return $a->required(other: 'x')->tag(); }
function namedArg() { $a = new Arguments; return $a->required(name: 'x')->tag(); }
function extraArg() { $a = new Arguments; return $a->required('x', 'y')->tag(); }
function variadicArg() { $a = new Arguments; return $a->collect(other: 'x')->tag(); }
function wrongType() { $a = new Arguments; return $a->required([])->tag(); }
function wrongScalar() { $a = new Arguments; return $a->required(123)->tag(); }
function literalReference() { $a = new Arguments; return $a->byReference('x')->tag(); }
function typedMatch() { $a = new Arguments; return $a->required('x')->tag(); }
function unionString() { $a = new Arguments; return $a->union('x')->tag(); }
function unionInt() { $a = new Arguments; return $a->union(value: 2)->tag(); }
function widenInt() { $a = new Arguments; return $a->approximate(4)->tag(); }
function commentType() { $a = new Arguments; return $a->approximate('text')->tag(); }
function nullableArg() { $a = new Arguments; return $a->optional(null)->tag(); }
function unionInvalid() { $a = new Arguments; return $a->union([])->tag(); }
function hiddenProducer() { $a = new Arguments; return $a->hidden()->tag(); }
interface Contract { function again(): static; function dispatch(); }
final class Implementation implements Contract {
    function again(): static { return $this; }
    function dispatch() { return __METHOD__; }
}
function interfaceDirect(Contract $c) { return $c->dispatch(); }
function interfaceChain(Contract $c) { return $c->again()->dispatch(); }
class self\u00a0 { function tag() { return __METHOD__; } }
class \u00a0static { function tag() { return __METHOD__; } }
class Unicode {
    function suffix(): self\u00a0 { return new self\u00a0(); }
    function prefix(): \u00a0static { return new \u00a0static(); }
    function tag() { return __METHOD__; }
}
function spacedSelf() { $c = new Unicode; return $c->suffix()->tag(); }
function spacedStatic() { $c = new Unicode; return $c->prefix()->tag(); }
`,
  });

  const targets = (caller: string, method: string) =>
    getRelationships(result(), 'CALLS')
      .filter((edge) => edge.source === caller && edge.rel.targetId.endsWith(`.${method}#0`))
      .map((edge) => edge.rel.targetId);

  it.each([
    ['readField', 'Value'],
    ['callMethod', 'Child'],
    ['direct', 'Value'],
    ['qualified', 'Value'],
    ['traitStatic', 'Sub'],
    ['selfClone', 'Sub'],
    ['selfThis', 'Sub'],
    ['selfNew', 'Owner'],
    ['traitSelf', 'Owner'],
    ['typedMatch', 'Arguments'],
    ['unionString', 'Arguments'],
    ['unionInt', 'Arguments'],
    ['widenInt', 'Arguments'],
    ['nullableArg', 'Arguments'],
    ['namedArg', 'Arguments'],
    ['extraArg', 'Arguments'],
    ['variadicArg', 'Arguments'],
  ])('%s dispatches to %s::tag', (caller, owner) => {
    expect(targets(caller, 'tag')).toEqual([`Method:calls.php:${owner}.tag#0`]);
  });

  it.each([
    ['magicField', 'Child'],
    ['missingArg', 'Arguments'],
    ['unknownArg', 'Arguments'],
    ['hiddenProducer', 'Arguments'],
    ['wrongType', 'Arguments'],
    ['unionInvalid', 'Arguments'],
    ['commentType', 'Arguments'],
    ['wrongScalar', 'Arguments'],
    ['literalReference', 'Arguments'],
    ['assigned', 'Observer'],
    ['freeChain', 'Observer'],
    ['freeStored', 'Observer'],
    ['traitSelf', 'Sub'],
    ['staticSubtype', 'Owner'],
    ['nullsafe', 'Maybe'],
    ['spacedSelf', 'Unicode'],
    ['spacedStatic', 'Unicode'],
  ])('%s does not dispatch to %s::tag', (caller, wrongOwner) => {
    expect(targets(caller, 'tag')).not.toContain(`Method:calls.php:${wrongOwner}.tag#0`);
  });

  it('keeps direct interface dispatch and declines a bodyless call result', () => {
    expect(targets('interfaceDirect', 'dispatch').sort(compareCodeUnits)).toEqual([
      'Method:calls.php:Contract.dispatch#0',
      'Method:calls.php:Implementation.dispatch#0',
    ]);
    expect(targets('interfaceChain', 'dispatch')).not.toContain(
      'Method:calls.php:Contract.dispatch#0',
    );
  });

  it('respects the private method boundary on a chained call', () => {
    expect(targets('outside', 'finish')).toEqual([]);
    expect(targets('inside', 'finish')).toEqual(['Method:calls.php:Closed.finish#0']);
  });
});

// php 8.6: a private trait method runs from the class that uses the trait (also
// through `$this` inside the trait) and is refused from outside and from a
// subclass ("Call to private method UsesSecret::secret() from scope SubSecret");
// a subclass that uses the trait itself, and a trait that uses another trait, run
// the private method too.
describe('PHP private trait methods', () => {
  const result = useFixture('php-private-trait-method', {
    'src/Traits.php': `<?php
namespace App;

trait Secret
{
    private function secret(): string { return 'trait'; }
    public function viaThis(): string { return $this->secret(); }
}

class UsesSecret
{
    use Secret;
    public function own(): string { return $this->secret(); }
}

class SubSecret extends UsesSecret
{
    public function child(): string { return $this->secret(); }
}

function outsideTrait(UsesSecret $u): string { return $u->secret(); }

class SubAgain extends UsesSecret
{
    use Secret;
    public function again(): string { return $this->secret(); }
}

trait InnerTrait { private function hidden(): string { return 'inner'; } }
trait OuterTrait
{
    use InnerTrait;
    public function go(): string { return $this->hidden(); }
}
class UsesOuter
{
    use OuterTrait;
    public function ownInner(): string { return $this->hidden(); }
}
`,
  });

  const targets = (caller: string): string[] =>
    getRelationships(result(), 'CALLS')
      .filter((c) => c.source === caller && c.rel.targetId.startsWith('Method:'))
      .map((c) => c.rel.targetId)
      .sort(compareCodeUnits);

  it.each([
    ['own', 'Secret.secret'],
    ['viaThis', 'Secret.secret'],
    ['again', 'Secret.secret'],
    ['go', 'InnerTrait.hidden'],
    ['ownInner', 'InnerTrait.hidden'],
  ])('%s binds to %s', (caller, target) => {
    expect(targets(caller)).toEqual([`Method:src/Traits.php:${target}#0`]);
  });

  it.each(['child', 'outsideTrait'])('refuses the private call in %s, as php does', (caller) => {
    expect(targets(caller)).toEqual([]);
  });
});

// php 8.6: a call written in `P` reaches `P`'s own private `m` on a `C` receiver,
// whatever `C` declares under that name (private, protected or public); written
// in a class that does not declare it, it is refused: "Call to private method
// C3::m() from scope P3", "P5::m() from scope C5".
describe('PHP private methods by the class the call is written in', () => {
  const result = useFixture('php-private-calling-scope', {
    'src/Scope.php': `<?php
namespace App;

class P
{
    private function m(): string { return 'P'; }
    public function callPrivate(CPrivate $c): string { return $c->m(); }
    public function callProtected(CProtected $c): string { return $c->m(); }
    public function callPublic(CPublic $c): string { return $c->m(); }
}
class CPrivate extends P { private function m(): string { return 'CPrivate'; } }
class CProtected extends P { protected function m(): string { return 'CProtected'; } }
class CPublic extends P { public function m(): string { return 'CPublic'; } }

class P3 { public function callM3(C3 $c): string { return $c->m(); } }
class C3 extends P3 { private function m(): string { return 'C3'; } }

class P5 { private function m(): string { return 'P5'; } }
class C5 extends P5 { public function callM5(): string { return $this->m(); } }

function outsideChild(CPrivate $c): string { return $c->m(); }
`,
  });

  const targets = (caller: string): string[] =>
    getRelationships(result(), 'CALLS')
      .filter((c) => c.source === caller && c.rel.targetId.startsWith('Method:'))
      .map((c) => c.rel.targetId)
      .sort(compareCodeUnits);

  it.each(['callPrivate', 'callProtected', 'callPublic'])('%s binds to P.m', (caller) => {
    expect(targets(caller)).toEqual(['Method:src/Scope.php:P.m#0']);
  });

  it.each(['callM3', 'callM5', 'outsideChild'])(
    'refuses the private call in %s, as php does',
    (caller) => {
      expect(targets(caller)).toEqual([]);
    },
  );
});

describe('PHP parenthesised fluent receivers', () => {
  // php 8.6: `($q->where())->run()` calls the same `run` as `$q->where()->run()`.
  const result = useFixture('php-parenthesised-receiver', {
    'src/Chain.php': `<?php
namespace App;

class Query
{
    public function where(): static { return $this; }
    public function run(): string { return 'query'; }
}
class Other { public function run(): string { return 'other'; } }
class Wrapper { public function __construct(public Query $q) {} public function run(): string { return 'wrapper'; } }
function wrap(Query $q): Other { return new Other; }

function direct(Query $q): string { return $q->where()->run(); }
function grouped(Query $q): string { return ($q->where())->run(); }
function groupedTwice(Query $q): string { return (($q->where()))->run(); }
function groupedChain(Query $q): string { return ($q->where()->where())->run(); }
function conditional(Query $q, Query $r, bool $c): string { return ($c ? $q->where() : $r->where())->run(); }
function viaArgument(Query $q): string { return (wrap($q->where()))->run(); }
function coalesced(Query $q, Other $o): string { return ($q->where() ?? $o)->run(); }
function ternary(Query $q, Other $o, bool $c): string { return ($c ? $q->where() : $o)->run(); }
function constructed(Query $q): string { return (new Wrapper($q->where()))->run(); }
function cloned(Query $q): string { return (clone $q->where())->run(); }
`,
  });

  const runTargets = (caller: string): string[] =>
    getRelationships(result(), 'CALLS')
      .filter((c) => c.source === caller && c.rel.targetId.includes('.run#'))
      .map((c) => c.rel.targetId);

  it.each(['direct', 'grouped', 'groupedTwice', 'groupedChain'])(
    '%s reaches Query.run',
    (caller) => {
      expect(runTargets(caller)).toEqual(['Method:src/Chain.php:Query.run#0']);
    },
  );

  it.each(['conditional', 'viaArgument', 'coalesced', 'ternary', 'constructed', 'cloned'])(
    '%s stays unresolved: the group is not exactly one `where()` call',
    (caller) => {
      expect(runTargets(caller)).toEqual([]);
    },
  );
});

// php 8.6 under `declare(strict_types=1)`: a literal is accepted for exactly the
// parameter types listed here, anything else is a TypeError. `true` and `false`
// are standalone types that take only themselves; an array literal fits `array`
// and `iterable`; a closure fits `Closure`, `callable` and `object`. A coercive
// file accepts more scalars, so the index stays with the strict reading.
describe('PHP literal arguments of a fluent call', () => {
  const result = useFixture('php-fluent-literal-arguments', {
    'src/Literals.php': `<?php
declare(strict_types=1);
namespace App;

class Query
{
    public function flag(true $f): static { return $this; }
    public function off(false $f): static { return $this; }
    public function boolean(bool $f): static { return $this; }
    public function maybe(?bool $f): static { return $this; }
    public function where(array $filters): static { return $this; }
    public function each(iterable $items): static { return $this; }
    public function mixedUp(?array $f, int|array $g): static { return $this; }
    public function call(callable $c): static { return $this; }
    public function closure(\\Closure $c): static { return $this; }
    public function bareClosure(Closure $c): static { return $this; }
    public function object(object $o): static { return $this; }
    public function text(string $s): static { return $this; }
    public function limit(int $n): static { return $this; }
    public function run(): string { return __METHOD__; }
}

function trueToTrue(Query $q): string { return $q->flag(true)->run(); }
function falseToFalse(Query $q): string { return $q->off(false)->run(); }
function trueToBool(Query $q): string { return $q->boolean(true)->run(); }
function falseToBool(Query $q): string { return $q->boolean(false)->run(); }
function falseToNullableBool(Query $q): string { return $q->maybe(false)->run(); }
function emptyArray(Query $q): string { return $q->where([])->run(); }
function listArray(Query $q): string { return $q->where([1, 2])->run(); }
function keyedArray(Query $q): string { return $q->where(['k' => 1])->run(); }
function longArray(Query $q): string { return $q->where(array(1))->run(); }
function arrayToIterable(Query $q): string { return $q->each([1])->run(); }
function nullAndArray(Query $q): string { return $q->mixedUp(null, [1])->run(); }
function closureToCallable(Query $q): string { return $q->call(function () {})->run(); }
function arrowToCallable(Query $q): string { return $q->call(fn() => 1)->run(); }
function arrowToClosure(Query $q): string { return $q->closure(fn() => 1)->run(); }
function closureToObject(Query $q): string { return $q->object(function () {})->run(); }
function negativeInt(Query $q): string { return $q->limit(-1)->run(); }

function falseToTrue(Query $q): string { return $q->flag(false)->run(); }
function trueToFalse(Query $q): string { return $q->off(true)->run(); }
function intToArray(Query $q): string { return $q->where(1)->run(); }
function arrayToString(Query $q): string { return $q->text([])->run(); }
function intToBool(Query $q): string { return $q->boolean(1)->run(); }
function nullToArray(Query $q): string { return $q->where(null)->run(); }
function arrayToClosure(Query $q): string { return $q->closure([])->run(); }
function arrowToBareClosure(Query $q): string { return $q->bareClosure(fn() => 1)->run(); }
function stringToIterable(Query $q): string { return $q->each('x')->run(); }
function arrayToObject(Query $q): string { return $q->object([])->run(); }
function closureToString(Query $q): string { return $q->text(function () {})->run(); }
function negativeToString(Query $q): string { return $q->text(-1)->run(); }
function floatToInt(Query $q): string { return $q->limit(1.5)->run(); }
function unknownName(Query $q): string { return $q->flag(where: 1)->run(); }

function variable(Query $q, array $a): string { return $q->where($a)->run(); }
function classConstant(Query $q): string { return $q->where(Query::class)->run(); }
`,
  });

  const runTargets = (caller: string): string[] =>
    getRelationships(result(), 'CALLS')
      .filter((c) => c.source === caller && c.rel.targetId.includes('.run#'))
      .map((c) => c.rel.targetId);

  it.each([
    'trueToTrue',
    'falseToFalse',
    'trueToBool',
    'falseToBool',
    'falseToNullableBool',
    'emptyArray',
    'listArray',
    'keyedArray',
    'longArray',
    'arrayToIterable',
    'nullAndArray',
    'closureToCallable',
    'arrowToCallable',
    'arrowToClosure',
    'closureToObject',
    'negativeInt',
  ])('%s: php accepts the literal, so the chain reaches Query.run', (caller) => {
    expect(runTargets(caller)).toEqual(['Method:src/Literals.php:Query.run#0']);
  });

  // The first thirteen are a TypeError in php (`arrowToBareClosure`: in `namespace App` a
  // bare `Closure` is `App\Closure`, "must be of type App\Closure, Closure given").
  // `unknownName` is "Unknown named parameter $where"; a variable and a class
  // constant have a type this check does not know (php runs the first and rejects
  // the second: `Query::class` is a string).
  it.each([
    'falseToTrue',
    'trueToFalse',
    'intToArray',
    'arrayToString',
    'intToBool',
    'nullToArray',
    'arrayToClosure',
    'arrowToBareClosure',
    'stringToIterable',
    'arrayToObject',
    'closureToString',
    'negativeToString',
    'floatToInt',
    'unknownName',
    'variable',
    'classConstant',
  ])('%s does not establish the chain', (caller) => {
    expect(runTargets(caller)).toEqual([]);
  });
});

// php 8.6: `new self` in a trait method constructs the class that uses the
// trait, whichever subclass the call goes through: `(new Sub)->inst()` is an
// Owner, `(new Leaf)->inst()` a Mid (the nearest class on the chain that uses
// the trait; Mid uses it again), and `(new Wrapped)->inst()` a Wrapped (the trait
// reaches it through `Wrapper`). On the trait's own `$this` no single class is
// known, so the result is left untyped.
describe('PHP trait `new self` through the using class', () => {
  const result = useFixture('php-trait-new-self', {
    'src/Build.php': `<?php
namespace App;

trait Build {
    function inst(): self { return new self(); }
    function late(): static { return new static(); }
    function viaThis() { return $this->inst()->tag(); }
}
class Owner { use Build; function tag() { return __METHOD__; } }
class Sub extends Owner { function tag() { return __METHOD__; } }
class Other { use Build; function tag() { return __METHOD__; } }
class Mid extends Owner { use Build; function tag() { return __METHOD__; } }
class Leaf extends Mid { function tag() { return __METHOD__; } }
trait Wrapper { use Build; }
class Wrapped { use Wrapper; function tag() { return __METHOD__; } }

function viaOwner() { $c = new Owner; return $c->inst()->tag(); }
function viaSub() { $c = new Sub; return $c->inst()->tag(); }
function viaOther() { $c = new Other; return $c->inst()->tag(); }
function viaMid() { $c = new Mid; return $c->inst()->tag(); }
function viaLeaf() { $c = new Leaf; return $c->inst()->tag(); }
function viaWrapped() { $c = new Wrapped; return $c->inst()->tag(); }
function viaSubLate() { $c = new Sub; return $c->late()->tag(); }
`,
  });

  const tagTargets = (caller: string): string[] =>
    getRelationships(result(), 'CALLS')
      .filter((c) => c.source === caller && c.rel.targetId.includes('.tag#'))
      .map((c) => c.rel.targetId);

  it.each([
    ['viaOwner', 'Owner'],
    ['viaSub', 'Owner'],
    ['viaOther', 'Other'],
    ['viaMid', 'Mid'],
    ['viaLeaf', 'Mid'],
    ['viaWrapped', 'Wrapped'],
    ['viaSubLate', 'Sub'],
  ])('%s dispatches to %s::tag', (caller, owner) => {
    expect(tagTargets(caller)).toEqual([`Method:src/Build.php:${owner}.tag#0`]);
  });

  it('declines on the trait itself, which several classes use', () => {
    expect(tagTargets('viaThis')).toEqual([]);
  });
});

// php 8.6: a trait method runs in the scope of the class that uses it. A private
// or protected member is reachable from `Peek::peek` because `Owner`, the only
// class using `Peek`, can reach it; `Shared` is also used by `Bystander`, which
// cannot ("Call to private method Holder::secret() from scope Bystander"), and
// a private method of an unrelated class is refused from every user.
describe('PHP calls written in a trait', () => {
  const result = useFixture('php-trait-caller-scope', {
    'src/Peek.php': `<?php
namespace App;

trait Peek {
    public function peek(Owner $o): string { return $o->secret(); }
    public function peekChain(Owner $o): string { return $o->same()->secret(); }
    public function peekProtected(Owner $o): string { return $o->guarded(); }
    public function peekStranger(Stranger $s): string { return $s->hidden(); }
}
class Owner {
    use Peek;
    private function secret(): string { return __METHOD__; }
    private function same(): static { return $this; }
    protected function guarded(): string { return __METHOD__; }
}
class Stranger { private function hidden(): string { return __METHOD__; } }

trait Shared {
    public function peekPrivate(Holder $h): string { return $h->secret(); }
    public function peekGuarded(Holder $h): string { return $h->guarded(); }
}
class Holder {
    use Shared;
    private function secret(): string { return __METHOD__; }
    protected function guarded(): string { return __METHOD__; }
}
class Bystander { use Shared; }
`,
  });

  const targets = (caller: string): string[] =>
    getRelationships(result(), 'CALLS')
      .filter((c) => c.source === caller && c.rel.targetId.startsWith('Method:'))
      .map((c) => c.rel.targetId)
      .sort(compareCodeUnits);

  it.each([
    ['peek', ['Owner.secret']],
    ['peekChain', ['Owner.same', 'Owner.secret']],
    ['peekProtected', ['Owner.guarded']],
  ])('%s reaches the private or protected member of the only using class', (caller, owners) => {
    expect(targets(caller)).toEqual(owners.map((name) => `Method:src/Peek.php:${name}#0`));
  });

  it.each(['peekStranger', 'peekPrivate', 'peekGuarded'])(
    '%s is refused: a class using the trait cannot reach the member',
    (caller) => {
      expect(targets(caller)).toEqual([]);
    },
  );
});

// php 8.6: a call written in a trait reaches the private method of the class that
// uses the trait, whatever the receiver's own class declares: `(new Base)->call(new
// Child)` runs `Base::m`. Where two classes use the trait, `(new Base2)->call(new
// Child2)` runs `Base2::m` and `(new Other2)->call(new Child2)` runs `Child2::m`:
// the call has no single target.
describe('PHP private methods named from a trait', () => {
  const result = useFixture('php-trait-private-owner', {
    'src/Owners.php': `<?php
namespace App;

trait Dispatch { public function call(Child $x): string { return $x->m(); } }
class Base {
    use Dispatch;
    private function m(): string { return __METHOD__; }
}
class Child extends Base { public function m(): string { return __METHOD__; } }

trait Both { public function callBoth(Child2 $x): string { return $x->m(); } }
class Base2 {
    use Both;
    private function m(): string { return __METHOD__; }
}
class Other2 { use Both; }
class Child2 extends Base2 { public function m(): string { return __METHOD__; } }
`,
  });

  const targets = (caller: string): string[] =>
    getRelationships(result(), 'CALLS')
      .filter((c) => c.source === caller && c.rel.targetId.includes('.m#'))
      .map((c) => c.rel.targetId);

  it('binds to the private method of the only class using the trait', () => {
    expect(targets('call')).toEqual(['Method:src/Owners.php:Base.m#0']);
  });

  it('does not bind when the classes using the trait disagree', () => {
    expect(targets('callBoth')).toEqual([]);
  });
});

// php 8.6: `$this->name()` in a trait method runs in the class that uses the trait,
// so it reaches that class's private and protected methods: `(new C)->go()` runs
// `C::secret`. With several users the call goes where each user's class sends it:
// `(new Lacks)->goLacking()` is "Call to undefined method Lacks::secretOnce()",
// `A3::goBoth` and `B3::goBoth` run different `name` methods, and `X4` and `Y4`
// both inherit `Parent4::inherited`.
describe('PHP `$this` calls written in a trait', () => {
  const result = useFixture('php-trait-this-calls', {
    'src/This.php': `<?php
namespace App;

trait Go {
    public function go(): string { return $this->secret(); }
    public function goProtected(): string { return $this->guarded(); }
    public function goPublic(): string { return $this->shown(); }
}
class C {
    use Go;
    private function secret(): string { return __METHOD__; }
    protected function guarded(): string { return __METHOD__; }
    public function shown(): string { return __METHOD__; }
}

trait Lacking { public function goLacking(): string { return $this->secretOnce(); } }
class Has { use Lacking; private function secretOnce(): string { return __METHOD__; } }
class Lacks { use Lacking; }

trait Both { public function goBoth(): string { return $this->name(); } }
class A3 { use Both; public function name(): string { return __METHOD__; } }
class B3 { use Both; public function name(): string { return __METHOD__; } }

class Parent4 { public function inherited(): string { return __METHOD__; } }
trait Same { public function goSame(): string { return $this->inherited(); } }
class X4 extends Parent4 { use Same; }
class Y4 extends Parent4 { use Same; }

class Unrelated { private function hidden(): string { return __METHOD__; } }
trait Foreign { public function goForeign(): string { return $this->hidden(); } }
class Plain { use Foreign; }
`,
  });

  const targets = (caller: string): string[] =>
    getRelationships(result(), 'CALLS')
      .filter((c) => c.source === caller && c.rel.targetId.startsWith('Method:'))
      .map((c) => c.rel.targetId);

  it.each([
    ['go', 'C.secret'],
    ['goProtected', 'C.guarded'],
    ['goPublic', 'C.shown'],
    ['goSame', 'Parent4.inherited'],
  ])('%s reaches %s', (caller, target) => {
    expect(targets(caller)).toEqual([`Method:src/This.php:${target}#0`]);
  });

  it.each(['goLacking', 'goBoth', 'goForeign'])('%s has no single target, as in php', (caller) => {
    expect(targets(caller)).toEqual([]);
  });
});

// php 8.6: `$this->m()` in a trait method dispatches in the class that uses the
// trait, so a using class that declares its own `m` runs it instead of the trait's:
// `(new O3)->go3()` prints `O3::m`, `(new P2)->go2()` prints `T2::m` and
// `(new O2)->go2()` prints `O2::m` (the trait has no single target), a subclass
// of the only user that overrides `m` runs `S5::m` for its own objects only, and a
// private trait method that the user declares again is the user's (`O6::m`).
// `self::m()` names the same method in the using class, never a subclass's, also
// from a static method (`O9::go9()` prints `O9::m`).
describe('PHP `$this` calls in a trait whose using class overrides the method', () => {
  const result = useFixture('php-trait-this-override', {
    'src/Over.php': `<?php
namespace App;

trait T1 {
    public function m(): string { return __METHOD__; }
    public function go1(): string { return $this->m(); }
    public function self1(): string { return self::m(); }
}
class P1 { use T1; }

trait T2 {
    public function m(): string { return __METHOD__; }
    public function go2(): string { return $this->m(); }
}
class P2 { use T2; }
class O2 { use T2; public function m(): string { return __METHOD__; } }

trait T3 {
    public function m(): string { return __METHOD__; }
    public function go3(): string { return $this->m(); }
    public function self3(): string { return self::m(); }
}
class O3 { use T3; public function m(): string { return __METHOD__; } }

trait T4 {
    public function m(): string { return __METHOD__; }
    public function go4(): string { return $this->m(); }
}
class A4 { use T4; public function m(): string { return __METHOD__; } }
class B4 { use T4; public function m(): string { return __METHOD__; } }

trait T5 {
    public function m(): string { return __METHOD__; }
    public function go5(): string { return $this->m(); }
    public function self5(): string { return self::m(); }
}
class U5 { use T5; }
class S5 extends U5 { public function m(): string { return __METHOD__; } }

trait T6 {
    private function m(): string { return __METHOD__; }
    public function go6(): string { return $this->m(); }
    public function self6(): string { return self::m(); }
}
class O6 { use T6; private function m(): string { return __METHOD__; } }

trait T7 {
    private function m(): string { return __METHOD__; }
    public function go7(): string { return $this->m(); }
}
class P7 { use T7; }

trait T8 {
    public static function m(): string { return __METHOD__; }
    public static function go8(): string { return self::m(); }
}
class P8 { use T8; }

trait T9 {
    public static function m(): string { return __METHOD__; }
    public static function go9(): string { return self::m(); }
}
class O9 { use T9; public static function m(): string { return __METHOD__; } }
`,
  });

  const targets = (caller: string): string[] =>
    getRelationships(result(), 'CALLS')
      .filter((c) => c.source === caller && c.rel.targetId.startsWith('Method:'))
      .map((c) => c.rel.targetId);

  it.each([
    ['go1', 'T1.m'],
    ['self1', 'T1.m'],
    ['go3', 'O3.m'],
    ['self3', 'O3.m'],
    ['go5', 'T5.m'],
    ['self5', 'T5.m'],
    ['go6', 'O6.m'],
    ['self6', 'O6.m'],
    ['go7', 'T7.m'],
    ['go8', 'T8.m'],
    ['go9', 'O9.m'],
  ])('%s runs %s', (caller, target) => {
    expect(targets(caller)).toEqual([`Method:src/Over.php:${target}#0`]);
  });

  it.each(['go2', 'go4'])('%s has no single target: the using classes disagree', (caller) => {
    expect(targets(caller)).toEqual([]);
  });
});

// php 8.6: a private trait method is one declaration however many classes in a
// hierarchy use the trait. `(new Ba)->f(new Sa)` and `(new Sa)->f(new Sa)` both
// print `Ta::p`; when `Sb` declares its own private `p`, `(new Bb)->f(new Sb)`
// prints `Tb::p` and `(new Sb)->f(new Sb)` prints `Sb::p`. Two unrelated users
// that leave the method alone both run `Td::p` from `$this`; one that declares
// its own (`Be`) runs that instead.
describe('PHP private trait methods used by a class and its subclass', () => {
  const result = useFixture('php-trait-private-shared-use', {
    'src/Shared.php': `<?php
namespace App;

trait Ta {
    private function p(): string { return __METHOD__; }
    public function fa(Sa $s): string { return $s->p(); }
}
class Ba { use Ta; }
class Sa extends Ba { use Ta; }

trait Tb {
    private function p(): string { return __METHOD__; }
    public function fb(Sb $s): string { return $s->p(); }
}
class Bb { use Tb; }
class Sb extends Bb { use Tb; private function p(): string { return __METHOD__; } }

trait Td {
    private function p(): string { return __METHOD__; }
    public function gd(): string { return $this->p(); }
}
class Ad { use Td; }
class Bd { use Td; }

trait Te {
    private function p(): string { return __METHOD__; }
    public function ge(): string { return $this->p(); }
}
class Ae { use Te; }
class Be { use Te; private function p(): string { return __METHOD__; } }
`,
  });

  const targets = (caller: string): string[] =>
    getRelationships(result(), 'CALLS')
      .filter((c) => c.source === caller && c.rel.targetId.startsWith('Method:'))
      .map((c) => c.rel.targetId);

  it.each([
    ['fa', 'Ta.p'],
    ['gd', 'Td.p'],
  ])('%s reaches the one declaration %s', (caller, target) => {
    expect(targets(caller)).toEqual([`Method:src/Shared.php:${target}#0`]);
  });

  it.each(['fb', 'ge'])('%s has no single target: the copies differ', (caller) => {
    expect(targets(caller)).toEqual([]);
  });
});
