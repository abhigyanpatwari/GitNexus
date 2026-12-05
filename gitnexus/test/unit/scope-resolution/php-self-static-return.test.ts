/**
 * PHP native `: self` / `: static` method return types name the enclosing
 * type instead of being dropped as pseudo-types. `static` (late static
 * binding) is receiver-relative; `self` is the declaring type, except inside a
 * trait, where only the receiver knows the using class.
 */
import { describe, expect, it } from 'vitest';
import { phpProvider } from '../../../src/core/ingestion/languages/php.js';
import { extractParsedFile } from '../../../src/core/ingestion/scope-extractor-bridge.js';

const makeReturn = (source: string) => {
  const parsed = extractParsedFile(phpProvider, `<?php\n${source}`, 'src/m.php');
  expect(parsed).toBeDefined();
  const ref = parsed?.scopes
    .map((scope) => scope.typeBindings.get('make'))
    .find((binding) => binding !== undefined);
  return { rawName: ref?.rawName, receiverRelative: ref?.receiverRelative };
};

/** The scope kind that holds the `make` return binding. */
const makeScopeKind = (source: string) =>
  extractParsedFile(phpProvider, `<?php\n${source}`, 'src/m.php')?.scopes.find((scope) =>
    scope.typeBindings.has('make'),
  )?.kind;

describe('PHP `self` / `static` method return types', () => {
  it.each([
    ['static', 'class Factory { public function make(): static { return $this; } }'],
    ['nullable static', 'class Factory { public function make(): ?static { return $this; } }'],
    ['static on an interface', 'interface Factory { public function make(): static; }'],
    [
      'static on an abstract method',
      'abstract class Factory { abstract public function make(): static; }',
    ],
    ['STATIC in any case', 'class Factory { public function make(): STATIC { return $this; } }'],
  ])('binds %s to the receiver', (_label, source) => {
    expect(makeReturn(source)).toEqual({ rawName: 'Factory', receiverRelative: true });
  });

  it.each([
    ['self', 'class Factory { public function make(): self { return $this; } }'],
    ['nullable self', 'class Factory { public function make(): ?self { return $this; } }'],
    [
      'a static method returning self',
      'class Factory { public static function make(): self { return new self(); } }',
    ],
    ['self on an enum', 'enum Factory { case A; public function make(): self { return $this; } }'],
  ])('binds %s to the declaring type', (_label, source) => {
    expect(makeReturn(source)).toEqual({ rawName: 'Factory', receiverRelative: undefined });
  });

  it.each([
    ['static', 'trait Factory { public function make(): static { return $this; } }'],
    ['self', 'trait Factory { public function make(): self { return $this; } }'],
  ])('binds %s in a trait to the receiver', (_label, source) => {
    expect(makeReturn(source)).toEqual({ rawName: 'Factory', receiverRelative: true });
  });

  it.each([
    ['static', 'class Factory { public function make(): static { return $this; } }'],
    ['self', 'class Factory { public function make(): self { return $this; } }'],
    ['static in a trait', 'trait Factory { public function make(): static { return $this; } }'],
  ])('keeps the %s binding in its class scope, not the shared Module scope', (_label, source) => {
    expect(makeScopeKind(source)).toBe('Class');
  });

  it('still hoists a written class return type to the Module scope', () => {
    expect(
      makeScopeKind(
        'class Other {}\nclass Factory { public function make(): Other { return new Other(); } }',
      ),
    ).toBe('Module');
  });

  it('binds nothing for `static` in an anonymous class', () => {
    expect(
      makeReturn('$o = new class { public function make(): static { return $this; } };'),
    ).toEqual({ rawName: undefined, receiverRelative: undefined });
  });

  it('keeps a written class return type as written', () => {
    expect(
      makeReturn(
        'class Other {}\nclass Factory { public function make(): Other { return new Other(); } }',
      ),
    ).toEqual({ rawName: 'Other', receiverRelative: undefined });
  });

  it('still drops a real primitive return type', () => {
    expect(makeReturn('class Factory { public function make(): int { return 1; } }')).toEqual({
      rawName: undefined,
      receiverRelative: undefined,
    });
  });
});
