import { Draft, Invoice, heading } from './documents.js';

/**
 * @param {Draft} draft
 * @param {Invoice} invoice
 */
function preview(draft, invoice) {
  return [heading(), draft.print(), invoice.print(), draft.print()];
}
