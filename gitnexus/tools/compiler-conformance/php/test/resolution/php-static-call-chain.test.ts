/**
 * Chains that start at a static call: `Kid::make()->zed()` is typed from what
 * `make()` returns, as `$k = Kid::make(); $k->zed();` already is.
 */
import { describe, expect, it, getRelationships, useFixture } from '../../../support/fixtures.js';

describe('PHP chains on a static call', () => {
  const result = useFixture('php-static-call-chain', {
    'src/Kid.php': `<?php
namespace Lib;

class Base
{
    public static function build(): static { return new static(); }
    public static function own(): self { return new self(); }
    public function zed(): int { return 0; }
}

class Other
{
    public function zed(): int { return 9; }
}

class Kid extends Base
{
    public Other $pal;
    public static function make(): Kid { return new Kid(); }
    public static function other(): Other { return new Other(); }
    public static function count(): int { return 1; }
    /** @return Kid */
    public static function documented() { return new Kid(); }
    public function next(): Kid { return $this; }
    public function zed(): int { return 1; }
    public function viaParent(): void { parent::own()->zed(); }
}
`,
    'src/app.php': `<?php
use Lib\\Kid;
use Lib\\Kid as Alias;

function declared() { Kid::make()->zed(); }
function aliased() { Alias::make()->zed(); }
function documented() { Kid::documented()->zed(); }
function grouped() { (Kid::make())->zed(); }
function nullsafe() { Kid::make()?->zed(); }
function spaced() { Kid :: make( ) /* c */ -> zed(); }
function lookalikeArgument() { Kid::make('Other::other()->x')->zed(); }
function onInstance(Kid $k) { $k::make()->zed(); }
function threeCalls() { Kid::make()->next()->next()->zed(); }
function longChain() { Kid::make()->next()->next()->next()->next()->zed(); }
function multiline()
{
    Kid::make()
        ->next()
        ->zed();
}
function lateStatic() { Kid::build()->zed(); }
function declaringSelf() { Kid::own()->zed(); }
function otherClass() { Kid::other()->zed(); }
function property() { Kid::make()->pal->zed(); }

function scalarResult() { Kid::count()->zed(); }
function unknownClass() { Missing::make()->zed(); }
function unknownVariable($c) { $c::make()->zed(); }
function dynamicStatic($make) { Kid::$make()->zed(); }
function dynamicBraces($make) { Kid::{$make}()->zed(); }
function dynamicStep($next) { Kid::make()->$next()->zed(); }
function dynamicLongChain($next) { Kid::make()->next()->next()->$next()->next()->zed(); }
function dynamicProperty($pal) { Kid::make()->$pal->zed(); }
function dynamicMember(Kid $k, $next) { $k->$next()->zed(); }
function dynamicMemberProperty(Kid $k, $pal) { $k->$pal->zed(); }
`,
  });

  const zedTargets = (caller: string): string[] =>
    getRelationships(result(), 'CALLS')
      .filter((edge) => edge.source === caller && edge.target === 'zed')
      .map((edge) => edge.rel.targetId);

  it.each([
    'declared',
    'aliased',
    'documented',
    'grouped',
    'nullsafe',
    'spaced',
    'lookalikeArgument',
    'onInstance',
    'threeCalls',
    'longChain',
    'multiline',
  ])('follows the factory result to its class: %s', (caller) => {
    expect(zedTargets(caller)).toEqual([expect.stringContaining(':Kid.zed')]);
  });

  it('types a `: static` factory as the class it was called on', () => {
    expect(zedTargets('lateStatic')).toEqual([expect.stringContaining(':Kid.zed')]);
  });

  it.each(['declaringSelf', 'viaParent'])(
    'types a `: self` factory as the class that declares it: %s',
    (caller) => {
      expect(zedTargets(caller)).toEqual([expect.stringContaining(':Base.zed')]);
    },
  );

  it.each(['otherClass', 'property'])('follows a result of another class: %s', (caller) => {
    expect(zedTargets(caller)).toEqual([expect.stringContaining(':Other.zed')]);
  });

  it.each(['scalarResult', 'unknownClass', 'unknownVariable'])(
    'links nothing when the result has no known class: %s',
    (caller) => {
      expect(zedTargets(caller)).toEqual([]);
    },
  );

  it.each([
    'dynamicStatic',
    'dynamicBraces',
    'dynamicStep',
    'dynamicLongChain',
    'dynamicProperty',
    'dynamicMember',
    'dynamicMemberProperty',
  ])('links nothing when a variable names the member: %s', (caller) => {
    expect(zedTargets(caller)).toEqual([]);
  });
});
