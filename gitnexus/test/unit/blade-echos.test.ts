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
  ['{{ a }} {{ b', "'.e(a).' {{ b"],
];

describe('compileAttributeEchos', () => {
  it.each(LARAVEL_ROWS)('compiles %j as Laravel does', (input, compiled) => {
    expect(compileAttributeEchos(input)).toBe(compiled);
  });
});
