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

  it('matches Laravel Str::snake(Str::pluralStudly) on consecutive capitals', () => {
    expect(laravelConventionTableName('APIKey')).toBe('a_p_i_keys');
    expect(laravelConventionTableName('HTTP2Client')).toBe('h_t_t_p2_clients');
    expect(laravelConventionTableName('OAuthToken')).toBe('o_auth_tokens');
  });

  it('matches Laravel Str::snake(Str::pluralStudly) including underscores', () => {
    expect(laravelConventionTableName('Blog_Post')).toBe('blog__posts');
    expect(laravelConventionTableName('blog_post')).toBe('blog_posts');
    expect(laravelConventionTableName('API_Key')).toBe('a_p_i__keys');
    expect(laravelConventionTableName('')).toBe('');
  });
});
