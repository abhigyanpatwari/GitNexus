import { registerNestedTypes } from '../helpers/nested-type-identity.js';
import { describe, expect, it } from 'vitest';
import { SupportedLanguages } from 'gitnexus-shared';
import { optionalGrammarGate } from '../helpers/optional-grammar.js';
import { parseFilesWithWorkers } from '../helpers/worker-parse.js';

const skipKotlin = optionalGrammarGate(SupportedLanguages.Kotlin).skip;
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
  {
    language: 'Kotlin',
    skip: skipKotlin,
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
      register({ title, run, skip }) {
        if (skip) it.skipIf(true)(title, run);
        else it(title, run);
      },
    },
    parseFilesWithWorkers,
    CASES,
  );
});
