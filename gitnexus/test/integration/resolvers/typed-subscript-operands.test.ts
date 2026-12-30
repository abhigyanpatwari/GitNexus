import { describe, expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';
describe.each(['', ' lang="js"'])('Vue JavaScript indexed member reads (%s)', (lang) => {
  const result = useFixture('vue-js-indexed-reads', {
    'App.vue': `<script setup${lang}>
class User { marker = 1 }
function coerced(v) { return v[true].marker }
coerced({true: new User()})
</script>`,
  });
  it('retains the existing read for a coerced JavaScript property key', () => {
    const reads = getRelationships(result(), 'ACCESSES').filter(
      ({ source }) => source === 'coerced',
    );
    expect(reads.map(({ rel }) => rel.targetId)).toEqual(['Property:App.vue:User.marker']);
  });
});
