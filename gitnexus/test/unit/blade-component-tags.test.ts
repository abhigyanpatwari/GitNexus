import { describe, expect, it } from 'vitest';
import { compileComponentTags } from '../../src/core/ingestion/languages/php/blade-component-tags.js';

it.each(['<x-foo :$bar />', '<x-foo :$bar/>', '<x-foo    :$bar id="y"/>'])(
  'preserves the first short-bound attribute of %s',
  (tag) => {
    expect(compileComponentTags(tag).text).toContain("'bar' => $bar");
  },
);

describe('compileComponentTags slots', () => {
  it('reads <x-slottery> as a component, never a slot: a slot name needs `:`', () => {
    // Laravel's compileSlots pattern is `x[\-\:]slot(?:\:inlineName)?` and then
    // whitespace before every part, so `tery` cannot follow `slot`.
    expect(compileComponentTags('<x-slottery />').components).toEqual(['slottery']);
  });

  it('camelizes an inline slot name only when it holds a dash, as Laravel does', () => {
    // compileSlots: `if (Str::contains($name, '-') && ! empty($matches['inlineName']))`.
    expect(compileComponentTags('<x-slot:foo-bar>A</x-slot>').text).toContain("@slot('fooBar'");
    expect(compileComponentTags('<x-slot:foo_bar>A</x-slot>').text).toContain("@slot('foo_bar'");
  });
});
