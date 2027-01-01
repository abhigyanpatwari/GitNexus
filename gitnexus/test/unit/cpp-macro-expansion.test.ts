import { describe, expect, it, beforeEach } from 'vitest';
import { getCppParser } from '../../src/core/ingestion/languages/cpp/query.js';
import {
  clearCppMacroExpansionState,
  cppLocalMacroTable,
  expandCppMacroCall,
  recordCppMacroDirectives,
} from '../../src/core/ingestion/languages/cpp/macro-expansion.js';
import { stripUeMacros } from '../../src/core/ingestion/cpp-ue-preprocessor.js';

function tableFor(source: string, line: number) {
  const tree = getCppParser().parse(source);
  recordCppMacroDirectives(tree.rootNode, 'main.cpp');
  return cppLocalMacroTable('main.cpp', { startLine: line, startCol: 0 });
}

describe('C++ conservative macro expansion', () => {
  beforeEach(() => {
    clearCppMacroExpansionState();
  });

  it('expands a function-like macro to the substituted callee', () => {
    const table = tableFor('#define CALL(x) real_impl(x)\nvoid f() { CALL(3); }\n', 2);
    expect(expandCppMacroCall('CALL', 'CALL(3)', table)).toBe('real_impl');
  });

  it('expands an object-like macro used as a call', () => {
    const table = tableFor('#define GO real_impl\nvoid f() { GO(5); }\n', 2);
    expect(expandCppMacroCall('GO', 'GO(5)', table)).toBe('real_impl');
  });

  it('expands a zero-argument function-like macro', () => {
    const table = tableFor('#define MAKE() build()\nvoid f() { MAKE(); }\n', 2);
    expect(expandCppMacroCall('MAKE', 'MAKE()', table)).toBe('build');
  });

  it('rescans nested object-like macros within the depth bound', () => {
    const table = tableFor('#define INNER real_impl\n#define GO INNER\nvoid f() { GO(5); }\n', 3);
    expect(expandCppMacroCall('GO', 'GO(5)', table)).toBe('real_impl');
  });

  it('drops the macro after #undef', () => {
    const source =
      '#define GO real_impl\nvoid before() { GO(1); }\n#undef GO\nvoid after() { GO(2); }\n';
    expect(expandCppMacroCall('GO', 'GO(1)', tableFor(source, 2))).toBe('real_impl');
    expect(tableFor(source, 4).has('GO')).toBe(false);
  });

  it('keeps a still-defined macro ambiguous after a dead-branch #undef', () => {
    const source = `void GO(int) {}
void real_impl(int) {}
#define GO real_impl
void beforeUndef() { GO(1); }
#if 0
#undef GO
#endif
void before() { GO(1); }
`;
    expect(expandCppMacroCall('GO', 'GO(1)', tableFor(source, 4))).toBe('real_impl');
    const after = tableFor(source, 8);
    expect(after.has('GO')).toBe(true);
    expect(expandCppMacroCall('GO', 'GO(1)', after)).toBeUndefined();
  });

  it('ignores a conditional #undef of a name that is not bound', () => {
    const source = `#if 0
#undef GO
#endif
void f() { GO(1); }
`;
    expect(tableFor(source, 4).has('GO')).toBe(false);
  });

  it('expands an object-like alias of a function-like macro', () => {
    const table = tableFor(
      '#define CALL(x) real_impl(x)\n#define GO CALL\nvoid real_impl(int) {}\nvoid useAlias() { GO(3); }\n',
      4,
    );
    expect(expandCppMacroCall('GO', 'GO(3)', table)).toBe('real_impl');
    expect(expandCppMacroCall('GO', 'GO(3)', table)).not.toBe('CALL');
  });

  it('refuses stringify, paste, and variadic macros', () => {
    expect(
      expandCppMacroCall('STR', 'STR(x)', tableFor('#define STR(x) #x\nvoid f() { STR(x); }\n', 2)),
    ).toBeUndefined();
    expect(
      expandCppMacroCall(
        'CAT',
        'CAT(a, b)',
        tableFor('#define CAT(a, b) a ## b\nvoid f() { CAT(a, b); }\n', 2),
      ),
    ).toBeUndefined();
    expect(
      expandCppMacroCall(
        'ARGS',
        'ARGS(1)',
        tableFor('#define ARGS(...) real_impl(__VA_ARGS__)\nvoid f() { ARGS(1); }\n', 2),
      ),
    ).toBeUndefined();
  });

  it('refuses an expansion that does not name one callee', () => {
    const table = tableFor('#define BOTH() left(); right()\nvoid f() { BOTH(); }\n', 2);
    expect(expandCppMacroCall('BOTH', 'BOTH()', table)).toBeUndefined();
  });

  it('keeps include-guarded header macros', () => {
    const table = tableFor(
      '#ifndef UTIL_H\n#define UTIL_H\n#define MAKE() build()\n#endif\nvoid f() { MAKE(); }\n',
      5,
    );
    expect(expandCppMacroCall('MAKE', 'MAKE()', table)).toBe('build');
  });

  it('refuses a nested unsupported paste macro instead of naming it', () => {
    const table = tableFor(
      '#define TARGET(x) x ## _impl\n#define WRAP(x) TARGET(x)\nvoid f() { WRAP(foo); }\n',
      3,
    );
    expect(expandCppMacroCall('WRAP', 'WRAP(foo)', table)).toBeUndefined();
  });

  it('rescans an object-like alias with the following invocation tokens', () => {
    const table = tableFor(
      '#define INNER(x) real_impl(x)\n#define ALIAS INNER\n#define WRAP(x) ALIAS(x)\nvoid f() { WRAP(1); }\n',
      4,
    );
    expect(expandCppMacroCall('WRAP', 'WRAP(1)', table)).toBe('real_impl');
  });

  it('stops a nested self-macro instead of rescanning forever', () => {
    const table = tableFor('#define A A\n#define WRAP() A()\nvoid f() { WRAP(); }\n', 3);
    expect(expandCppMacroCall('WRAP', 'WRAP()', table)).toBe('A');
  });

  it('stops nested mutual object-like aliases', () => {
    const table = tableFor('#define A B\n#define B A\n#define WRAP() A()\nvoid f() { WRAP(); }\n', 4);
    expect(expandCppMacroCall('WRAP', 'WRAP()', table)).toBe('A');
  });

  it('treats an empty invocation as one empty argument when the macro requires it', () => {
    const table = tableFor('#define CALL(x) real_impl()\nvoid f() { CALL(); }\n', 2);
    expect(expandCppMacroCall('CALL', 'CALL()', table)).toBe('real_impl');
  });

  it('does not treat a non-macro call as an expansion', () => {
    const table = tableFor('void f() { real_impl(6); }\n', 1);
    expect(table.has('real_impl')).toBe(false);
    expect(expandCppMacroCall('real_impl', 'real_impl(6)', table)).toBeUndefined();
  });

  it('leaves Unreal stripping length-preserving', () => {
    const src = 'UCLASS()\nclass BRAWLUI_API UMyClass : public UObject { GENERATED_BODY() };';
    const out = stripUeMacros(src);
    expect(out.length).toBe(src.length);
    expect(out).not.toContain('UCLASS');
  });
});
