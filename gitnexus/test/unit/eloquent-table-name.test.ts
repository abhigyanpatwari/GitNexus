import { describe, expect, it } from 'vitest';
import { laravelConventionTableName } from '../../src/core/ingestion/languages/php/eloquent-table-name.js';

describe('laravelConventionTableName', () => {
  it('snake-cases and pluralizes the last Studly segment', () => {
    expect(laravelConventionTableName('Order')).toBe('orders');
    expect(laravelConventionTableName('OrderItem')).toBe('order_items');
    expect(laravelConventionTableName('UserProfile')).toBe('user_profiles');
    expect(laravelConventionTableName('Category')).toBe('categories');
  });

  it('uses pluralize irregular rules on the final word', () => {
    expect(laravelConventionTableName('Person')).toBe('people');
  });
});
