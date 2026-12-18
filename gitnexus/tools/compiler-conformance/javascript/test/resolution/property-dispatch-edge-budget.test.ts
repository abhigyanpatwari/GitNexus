import { it } from '../../../support/fixtures.js';
import {
  assertWholeKeyDrop,
  registerPropertyDispatchBudgetTests,
} from '../../../support/property-dispatch-budget.js';

it(
  'drops a whole over-budget key without affecting other calls (js)',
  () => assertWholeKeyDrop('js'),
  60_000,
);
registerPropertyDispatchBudgetTests('js');
