import { registerNestedTypes } from '../helpers/nested-type-identity.js';
import { describe, expect, it } from 'vitest';
import { parseFilesWithWorkers } from '../helpers/worker-parse.js';

const CASES = [
  {
    language: 'Python',
    path: 'forms.py',
    inner: 'Meta',
    member: 'clean',
    content:
      'class UserForm:\n' +
      '    class Meta:\n' +
      '        def clean(self):\n' +
      '            return 1\n' +
      '\n' +
      'class PostForm:\n' +
      '    class Meta:\n' +
      '        def clean(self):\n' +
      '            return 2\n',
  },
] as const;

describe('same-tail nested types keep distinct node ids (#4188)', () => {
  registerNestedTypes(
    {
      expect,
      register({ title, run }) {
        it(title, run);
      },
    },
    parseFilesWithWorkers,
    CASES,
  );
});
