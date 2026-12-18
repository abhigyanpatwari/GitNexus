import { it } from '../../../support/fixtures.js';
import {
  assertWholeKeyDrop,
  registerPropertyDispatchBudgetTests,
  registerDispatchBudgetCases,
} from '../../../support/property-dispatch-budget.js';

it(
  'drops a whole over-budget key without affecting other calls (ts)',
  () => assertWholeKeyDrop('ts'),
  60_000,
);
registerPropertyDispatchBudgetTests('ts');
registerDispatchBudgetCases();
