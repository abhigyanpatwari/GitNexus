import { getRelationships } from './resolution-graph.js';
import type { ResolutionTests } from './resolution-matrix.js';
import { compareCodeUnits } from '../../tools/compiler-conformance/compare.mjs';

// Assert every CALLS producer. A lexical member-cell fallback must not add back
// the overwritten target after ordered property dispatch has resolved the site.
export function registerReceiverAllocations(
  {
    describe,
    register,
    expect,
    useFixture,
  }: Pick<ResolutionTests, 'describe' | 'register' | 'expect' | 'useFixture'>,
  extension: 'js' | 'ts',
) {
  describe('receiver allocations in .' + extension, () => {
    const cases = [
      ['before', 'box.run = first; box.run(); box = {}; box.run = last;', ['first']],
      ['after', 'box.run = first; box = {}; box.run();', []],
      ['afterArray', 'box.run = first; box = []; box.run();', []],
      ['reinstall', 'box.run = first; box = {}; box.run = last; box.run();', ['last']],
      ['later', 'box.run = first; box = {}; box.run(); box.run = last;', []],
      ['optional', 'box.run = first; if (flag) box = {}; box.run();', ['first']],
      ['loop', 'box.run = first; while (flag) { box = {}; flag = false; } box.run();', ['first']],
      ['shadow', 'box.run = first; { let box = {}; box = {}; } box.run();', ['first']],
      [
        'conditionalClass',
        'box.run = first; if (flag) {class C {static {box = {};}}} box.run();',
        ['first'],
      ],
      ['opaque', 'box.run = first; box.run = flag.lookup(); box.run();', []],
      ['twoOwners', 'const other = {}; box.run = first; other.run = last; box.run();', ['first']],
      ['staticWrites', 'class C {static {box.run = first; box.run = last; box.run();}}', ['last']],
      ['staticClear', 'class C {static {box.run = first; box.run = 3; box.run();}}', []],
      ['sharedAlias', 'box = flag; if(flag) box.run(); box.run = first;', ['first']],
      ['unassignedOwner', 'const other = {}; box.run = first; other.run();', []],
      ['logical', 'box.run = first; if (flag) box.run &&= last; box.run();', ['first', 'last']],
      ['indirect', 'box.run = first; box.run = flag ? last : first; box.run();', ['first', 'last']],
      [
        'interveningCall',
        'box = flag; box.run = first; flag.interleave(); box.run(); box.run = last;',
        ['first', 'last'],
      ],
      ['sharedClear', 'box = flag; box.run = first; box.run = 0; box.run();', []],
      ['priorInvocation', 'box = flag; box.run(); box.run = first; box.run = 3;', []],
      ['compound', 'box.run += first; box.run();', []],
    ] as const;

    const varCases = [
      ['varLocal', 'var box={}; box.run=first; box.run(); box.run=last;', ['first']],
      ['varBeforeInit', 'box?.run(); var box={}; box.run=last;', []],
      ['varHoisted', 'var box; box={}; box.run=first; box.run(); box.run=last;', ['first']],
      ['varBareRedeclare', 'var box={}; box.run=first; {var box;} box.run();', ['first']],
      ['varNested', '{ let marker; var box={}; box.run=first; } box.run();', ['first']],
      ['varReplaced', 'var box={}; box.run=first; box={}; box.run();', []],
      [
        'varInterleaved',
        'var box={}; box={}; box.run=first; { let x; var box={}; } box.run();',
        [],
      ],
      ['varConditional', 'var box={}; box.run=first; if(flag){var box={};} box.run();', ['first']],
      ['varLoopInit', 'for(var box={};flag;) {box.run(); box.run=first;}', ['first']],
      ['varEachLoop', 'while(flag){var box={};box.run();box.run=first;}', []],
      ['varBeforeLoopInit', 'while(flag){box?.run();var box={};box.run=first;}', ['first']],
      [
        'varSkippedLoopInit',
        'while(flag){if(flag.use){var box={};}box?.run();box.run=first;}',
        ['first'],
      ],
      ['varLoopHeader', 'while(box?.run()) {var box={}; box.run=first;}', []],
      [
        'varReachableHeader',
        'while(flag || box?.run()){flag=false;var box={};box.run=first;}',
        ['first'],
      ],
      [
        'varSeededHeader',
        'box={};box.run=last;while(box?.run()){var box={};box.run=first;}',
        ['first', 'last'],
      ],
      ['varLoopObject', 'while(flag){var box={marker:1};box.run?.();box.run=first;}', []],
      ['varLoopArray', 'while(flag){var box=[1];box.run?.();box.run=first;}', []],
      ['varInitializerCall', 'while(flag){var box={marker:box?.run()};box.run=first;}', ['first']],
      [
        'varStaticScopes',
        'class A {static {var box={}; box.run=first;}} class B {static {var box={}; box.run=last; box.run();}}',
        ['last'],
      ],
      ['varAfterLoop', 'while(flag){var box={};box.run=first;} box.run();', ['first']],
      ['varAliased', 'var box={}; { var box=flag; } if(flag)box.run();box.run=last;', ['last']],
      ['varShadow', 'var box={};box.run=first;{let box={};box.run=last;}box.run();', ['first']],
    ] as const;

    const files: Record<string, string> = {
      ['handlers.' + extension]: 'export function first() {} export function last() {}',
    };
    for (const [name, body] of cases) {
      files[name + '.' + extension] =
        `import { first, last } from './handlers'; export function ${name}(flag) { let box = {}; ${body} }`;
    }
    for (const [name, body] of varCases) {
      files[name + '.' + extension] =
        `import { first, last } from './handlers'; export function ${name}(flag) { ${body} }`;
    }
    files['same-file.' + extension] =
      `function localHandler(){} export function cleared() { let box={}; box.run=localHandler; box={}; box.run(); }`;
    const result = useFixture('receiver-lifetime-' + extension, files, {}, 120_000);
    const calls = () => getRelationships(result(), 'CALLS');

    register({
      title: 'clears a same-file callable seed when the receiver changes',
      run() {
        expect(
          calls().filter((edge) => edge.source === 'cleared' && edge.target === 'localHandler'),
        ).toEqual([]);
      },
    });

    for (const [name, , expected] of [...cases, ...varCases]) {
      register({
        title: name + ' calls only the reaching handlers',
        run() {
          const handlers = calls().filter(
            (edge) =>
              edge.sourceFilePath === name + '.' + extension &&
              edge.targetFilePath === 'handlers.' + extension,
          );
          expect(handlers.map((edge) => edge.target).sort(compareCodeUnits)).toEqual(expected);
        },
      });
    }
  });
}
