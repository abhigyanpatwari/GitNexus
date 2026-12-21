import { readFileSync } from 'node:fs';
import path from 'node:path';

export const fixturesRoot = path.resolve(import.meta.dirname, '../../test/fixtures');

export function manifestProjects(providerUrl, projectPattern, register) {
  let matches;
  return (candidate) => {
    const normalized = path.posix.normalize(candidate.replaceAll('\\', '/'));
    if (projectPattern.test(normalized)) return true;
    if (!matches) {
      const file = new URL('./fixtures.json', providerUrl);
      matches = register(JSON.parse(readFileSync(file, 'utf8')));
    }
    return matches(normalized.split('/'));
  };
}
