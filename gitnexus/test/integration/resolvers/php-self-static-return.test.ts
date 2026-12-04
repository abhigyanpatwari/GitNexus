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

  it('types a variable assigned from a `static` call', () => {
    expect(calls('useVariable')).toContain('Method:src/Query.php:Query.run#0');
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
