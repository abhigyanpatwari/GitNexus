import { assert, describe, expect, it } from 'vitest';
import type { PhpFluentArguments } from '../../../src/core/ingestion/languages/php/fluent-arguments.js';
import { sourceRangeKey } from '../../../src/core/ingestion/utils/ast-helpers.js';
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

/** A proven invocation result belongs to the method, outside the name-based type bindings. */
const makeOrigin = (source: string) => {
  const parsed = extractParsedFile(phpProvider, `<?php\n${source}`, 'src/m.php');
  assert(parsed, 'expected a parsed PHP file');
  const method = parsed.localDefs.find(
    (def) => def.type === 'Method' && def.qualifiedName?.split('.').at(-1) === 'make',
  );
  assert(method?.nameRange, 'expected the make method and its source range');
  const facts = phpProvider.collectCaptureSideChannel?.('src/m.php') as
    | PhpFluentArguments
    | undefined;
  return facts?.formals[sourceRangeKey(method.nameRange)]?.origin;
};

/** The scope kind that holds a name-based `make` return binding. */
const makeScopeKind = (source: string) =>
  extractParsedFile(phpProvider, `<?php\n${source}`, 'src/m.php')?.scopes.find((scope) =>
    scope.typeBindings.has('make'),
  )?.kind;

describe('PHP `self` / `static` method return types', () => {
  it.each([
    ['static', 'class Factory { public function make(): static { return $this; } }'],
    ['nullable static', 'class Factory { public function make(): ?static { return $this; } }'],
    ['STATIC in any case', 'class Factory { public function make(): STATIC { return $this; } }'],
  ])('binds %s to the receiver', (_label, source) => {
    expect(makeOrigin(source)).toBe('receiver');
  });

  it.each([
    ['self', 'class Factory { public function make(): self { return $this; } }'],
    ['nullable self', 'class Factory { public function make(): ?self { return $this; } }'],
    ['self on an enum', 'enum Factory { case A; public function make(): self { return $this; } }'],
  ])('follows the returned receiver for %s', (_label, source) => {
    expect(makeOrigin(source)).toBe('receiver');
  });

  it('requires the make method before checking an absent origin', () => {
    expect(() => makeOrigin('class Factory { function other() {} }')).toThrow(/make/);
  });

  it('uses the declaring type for a static method constructing new self', () => {
    expect(
      makeOrigin('class Factory { static function make(): self { return new self(); } }'),
    ).toBe('declaring-type');
  });

  it('declines new self under a late-static return bound', () => {
    expect(
      makeOrigin('class Factory { function make(): static { return new self(); } }'),
    ).toBeUndefined();
  });

  it.each([
    'interface Factory { public function make(): static; }',
    'abstract class Factory { abstract public function make(): static; }',
  ])('declines a bodyless method on %s', (source) => {
    expect(makeOrigin(source)).toBeUndefined();
  });

  it.each([
    ['static', 'trait Factory { public function make(): static { return $this; } }'],
    ['self', 'trait Factory { public function make(): self { return $this; } }'],
  ])('binds %s in a trait to the receiver', (_label, source) => {
    expect(makeOrigin(source)).toBe('receiver');
  });

  it.each([
    ['static', 'class Factory { public function make(): static { return $this; } }'],
    ['self', 'class Factory { public function make(): self { return $this; } }'],
    ['static in a trait', 'trait Factory { public function make(): static { return $this; } }'],
  ])('keeps the %s invocation result out of lexical type bindings', (_label, source) => {
    expect(makeScopeKind(source)).toBeUndefined();
    expect(makeOrigin(source)).toBe('receiver');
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
      makeOrigin('$o = new class { public function make(): static { return $this; } };'),
    ).toBeUndefined();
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
