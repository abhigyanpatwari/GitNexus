import path from 'node:path';
import {
  describe,
  expect,
  FIXTURES,
  getRelationships,
  it,
  useProject,
} from '../../../support/fixtures.js';

// api_impact follows the request function's callers across file boundaries (#3644).
describe('TypeScript callers of a request function', () => {
  const result = useProject(path.join(FIXTURES, 'api-impact-indirect-consumers'));

  it('reaches the callers one level up through CALLS edges into that function', () => {
    const callers = getRelationships(result(), 'CALLS')
      .filter((e) => e.target === 'fetchRepos' && e.targetFilePath === 'src/client.ts')
      .map((e) => `${e.sourceFilePath}:${e.source}`)
      .sort();
    expect(callers).toEqual(['src/app.ts:loadApp', 'src/header.ts:refreshHeader']);
  });
});
