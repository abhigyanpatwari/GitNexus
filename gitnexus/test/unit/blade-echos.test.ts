import { describe, expect, it } from 'vitest';
import { compileAttributeEchos } from '../../src/core/ingestion/languages/php/blade-echos.js';

// Each expected value is what ComponentTagCompiler::compileAttributeEchos
// returns for the input in illuminate/view v13.45.0.
const LARAVEL_ROWS: readonly [input: string, compiled: string][] = [
  // The raw PHP block's `; ?>` is rewritten too: Laravel's str_replace is global.
  ['<?php echo $x; ?>', "'.$x.'"],
  // A `?>` inside a backtick string does not end the PHP section, so its quote stays.
  ["a <?php `x ?> y'` ?> b'c", "a <?php `x ?> y'` ?> b\\'c"],
  ["<?php $a = `?>`; ?>'q'", "<?php $a = `?>`.'\\'q\\'"],
  ["{{ `ls ?>` }} it's", "'.e(`ls ?>`).' it\\'s"],
  ["x {{ a }} 'y'", "x '.e(a).' \\'y\\'"],
  // An opener with no closer after it ends the pass; one with a closer spans later openers.
  ['{{ a {{ $x }}', "'.e(a {{ $x).'"],
  ['a {{}} {{ $x }}', "a '.e(}} {{ $x).'"],
  ['{{   }} {{ $x }}', "'.e(}} {{ $x).'"],
  ['<?php echo $x; ?> {{ $y }}', "'.$x.' '.e($y).'"],
  ['{{ $x;\u200b }}', "'.e($x;).'"],
  ['{{ a }} {{ b', "'.e(a).' {{ b"],
  // wrapInEchoHandler trims with Str::trim: Unicode whitespace (PHP's /u sets
  // UCP), NUL and Str::INVISIBLE_CHARACTERS such as U+200B, never the inside.
  ['{{\u00a0$a\u00a0$b\u200b }}', "'.e($a\u00a0$b).'"],
  ['{{ \0$x\ufeff }}', "'.e($x).'"],
  ['{!! \u{1d159}$x; !!}', "'.$x.'"],
  // U+0085 is white space to PCRE's \s under /u, though not to JavaScript's.
  ['{{ \u0085$x\u0085 }}', "'.e($x).'"],
];

describe('compileAttributeEchos', () => {
  it.each(LARAVEL_ROWS)('compiles %j as Laravel does', (input, compiled) => {
    expect(compileAttributeEchos(input)).toBe(compiled);
  });
});
