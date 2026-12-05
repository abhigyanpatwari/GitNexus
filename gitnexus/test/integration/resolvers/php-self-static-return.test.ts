/**
 * Fluent chains through PHP `: static` / `: self` return types: the result is
 * typed as the enclosing class, so the next call in the chain gets its CALLS
 * edge. `static` follows the receiver (a subclass stays the subclass, a trait
 * method returns the using class); `self` stays the declaring class.
 */
import { describe, expect, it } from 'vitest';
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
      .sort();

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

  it('keeps the declaring class for an inherited `self` method', () => {
    expect(calls('useSubclassSelf')).toEqual(['Method:src/Query.php:Query.copy#0']);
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
      .sort();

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
