import { describe, it } from '../../../support/fixtures.js';
import {
  checkCallSyntax,
  checkMethodIdentity,
} from '../../../typescript/test/resolution/call-syntax.js';

describe('Tagged calls in app.js', () => {
  for (const [title, body] of Object.entries(checkCallSyntax('app.js'))) it(title, body);
});

checkMethodIdentity('app.js');
