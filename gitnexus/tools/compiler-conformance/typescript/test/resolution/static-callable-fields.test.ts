import { describe, it } from '../../../support/fixtures.js';
import { checkStaticFields } from './static-callable-fields.js';

describe('class field methods in fields.ts', () => {
  for (const [title, body] of Object.entries(checkStaticFields('fields.ts'))) it(title, body);
});
