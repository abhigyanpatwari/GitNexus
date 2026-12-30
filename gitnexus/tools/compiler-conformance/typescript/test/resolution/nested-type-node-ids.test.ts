import { registerNestedTypes } from '../../../../../test/helpers/nested-type-identity.js';
import { describe, expect, it } from '../../../support/fixtures.js';
import { parseFilesWithWorkers } from '../../../support/worker.js';
const CASES = [
  {
    language: 'TypeScript (control)',
    path: 'forms.ts',
    inner: 'Meta',
    member: 'clean',
    content:
      'class UserForm { make() { class Meta { clean() { return 1; } } return Meta; } }\n' +
      'class PostForm { make() { class Meta { clean() { return 2; } } return Meta; } }\n',
  },
] as const;

describe('same-tail nested types keep distinct node ids (#4188)', () => {
  registerNestedTypes(
    {
      expect,
      register({ title, run, skip }) {
        if (skip) it.skipIf(true)(title, run);
        else it(title, run);
      },
    },
    parseFilesWithWorkers,
    CASES,
  );
});
