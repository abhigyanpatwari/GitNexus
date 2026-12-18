import { it } from '../../../support/fixtures.js';
import {
  compareIncrementalBudget,
  registerBudgetChange,
} from '../../../support/property-dispatch-incremental.js';

it(
  'updates unchanged callers when a property key crosses the budget (ts)',
  () => compareIncrementalBudget('ts'),
  180_000,
);
registerBudgetChange();
