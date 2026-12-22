import { checkConfigChanges } from '../support/incremental.js';

export function checkCompileFlags(language: 'c' | 'cpp') {
  const header = language === 'c' ? 'helper.h' : 'helper.hpp';
  const main = 'main.' + language;
  return (mode: 'tracked' | 'ignored') => {
    const sameHead = mode === 'ignored';
    return checkConfigChanges({
      name: `${mode} compile_flags.txt include search path`,
      sameHead,
      files: {
        ...(sameHead && { '.gitignore': 'compile_flags.txt\n' }),
        'compile_flags.txt': '-IlibA\n',
        ['libA/' + header]: 'static int work(void) { return 1; }\n',
        ['libB/' + header]: 'static int work(void) { return 2; }\n',
        [main]: `#include <${header}>\nint run(void) { return work(); }\n`,
      },
      edit: { 'compile_flags.txt': '-IlibB\n' },
      relation: 'IMPORTS',
      caller: 'File:' + main,
      before: ['File:libA/' + header],
      after: ['File:libB/' + header],
    });
  };
}
