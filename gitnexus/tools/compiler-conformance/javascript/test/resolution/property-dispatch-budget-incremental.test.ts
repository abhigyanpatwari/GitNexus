import { it } from '../../../support/fixtures.js';
import { compareIncrementalBudget } from '../../../support/property-dispatch-incremental.js';

it(
  'updates unchanged callers when a property key crosses the budget (js)',
  () => compareIncrementalBudget('js'),
  180_000,
);
