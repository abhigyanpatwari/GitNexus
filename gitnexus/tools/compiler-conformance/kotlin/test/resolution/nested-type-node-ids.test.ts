import { registerNestedTypes } from '../../../../../test/helpers/nested-type-identity.js';
import { describe, expect, it } from '../../../support/fixtures.js';
import { parseFilesWithWorkers } from '../../../support/worker.js';

const CASES = [
  {
    language: 'Kotlin',
    path: 'K.kt',
    inner: 'Inner',
    member: 'foo',
    content:
      'package app\n' +
      'class A { class Inner { fun foo(): Int = 1 } }\n' +
      'class B { class Inner { fun foo(): Int = 2 } }\n',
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
