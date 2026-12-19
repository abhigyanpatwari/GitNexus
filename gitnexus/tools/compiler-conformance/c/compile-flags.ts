import { checkConfigChanges } from '../support/incremental.js';

/** The same include-path edit must invalidate both C-family providers. */
export function checkCompileFlags(language: 'c' | 'cpp') {
  const header = language === 'c' ? 'helper.h' : 'helper.hpp';
  const main = 'main.' + language;
  checkConfigChanges(
    [false, true].map((sameHead) => ({
      name: `${sameHead ? 'ignored' : 'tracked'} compile_flags.txt include search path`,
      sameHead,
      files: {
        ...(sameHead && { '.gitignore': 'compile_flags.txt\n' }),
        'compile_flags.txt': '-IlibA\n',
        ['libA/' + header]: 'static int work(void) { return 1; }\n',
        ['libB/' + header]: 'static int work(void) { return 2; }\n',
        [main]: `#include <${header}>\nint run(void) { return work(); }\n`,
      },
      edit: { 'compile_flags.txt': '-IlibB\n' },
      relation: 'IMPORTS' as const,
      caller: 'File:' + main,
      before: ['File:libA/' + header],
      after: ['File:libB/' + header],
    })),
  );
}
