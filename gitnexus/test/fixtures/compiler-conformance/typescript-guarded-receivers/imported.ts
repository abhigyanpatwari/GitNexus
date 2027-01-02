import type { Color } from './contracts.js';

// There is no union expression in the consumer.
export function viaAlias(value: Color) {
  if (value.kind === 'blue') value.save();
}
