import { checkCompileFlags } from '../../../c/compile-flags.js';
import { it } from '../../../support/fixtures.js';

it.each(['tracked', 'ignored'])(
  '%s compile_flags.txt include search path matches a cold rebuild',
  checkCompileFlags('cpp'),
  180_000,
);
