import { describe, expect, it } from 'vitest';
import { classifyCppParameterDeclaration } from '../../../../src/core/ingestion/languages/cpp/arity-metadata.js';
import { getCppParser } from '../../../../src/core/ingestion/languages/cpp/query.js';
import { getCParser } from '../../../../src/core/ingestion/languages/c/query.js';

function parameterClasses(source: string) {
  const root = getCppParser().parse(source).rootNode;
  return root
    .descendantsOfType(['parameter_declaration', 'optional_parameter_declaration'])
    .map((param) => classifyCppParameterDeclaration(param, param.childForFieldName('type')!.text));
}

describe('C++ type and declarator boundaries', () => {
  it('ignores a default expression and operators inside template arguments', () => {
    const [flag, table] = parameterClasses(
      'template<class> struct Box {}; void f(bool b = true && false, Box<int*> table = {});',
    );
    expect(flag).toEqual({ base: 'bool', cv: 'none', indirection: 'value', pointerDepth: 0 });
    expect(table).toMatchObject({ base: 'Box', indirection: 'value', pointerDepth: 0 });
  });

  it('keeps pointee and pointer qualifiers across redundant parentheses', () => {
    const [simple, grouped, different] = parameterClasses(
      'void f(int* const* a, int* const (*b), const int *(*c));',
    );
    expect(grouped).toEqual(simple);
    expect(grouped.cvLevels).toEqual(['none', 'const']);
    expect(different.cvLevels).toEqual(['const', 'none']);
  });

  it('limits forwarding references to a deduced parameter of the current function', () => {
    const types = parameterClasses(`template<class T> struct S {
  void fixed(T&&);
  template<class U> void mixed(T&&, U&&);
};
template<class T> void S<T>::fixed(T&&) {}
template<class T> template<class U> void S<T>::mixed(T&&, U&&) {}
template<class V> void freeFn(V&&, const V&&);
void abbreviated(auto&&);`);
    expect(types.map((type) => type.forwardingReference === true)).toEqual([
      false,
      false,
      true,
      false,
      false,
      true,
      true,
      false,
      true,
    ]);
  });

  it('reads the declared template name through defaults and deleted function declarators', () => {
    const types = parameterClasses(`struct Widget {};
template<class Name = Widget> void defaulted(Widget&&, Name&&);
template<class X> void removed(X&&) = delete;`);
    expect(types.map((type) => type.forwardingReference === true)).toEqual([false, true, true]);
  });

  it('preserves scalar identity, function pointers and adjusted array parameters', () => {
    const [wide, fn, , , otherFn, , , array, pointer, pair, triple] = parameterClasses(
      'void f(long&&, int (*cb)(int&, int*), int (*other)(int&, long*), int xs[], int *xs2, int (*a)[2], int (*b)[3]);',
    );
    expect(wide).toMatchObject({ base: 'int', typeIdentity: 'long', indirection: 'rvalue-ref' });
    expect(fn).toMatchObject({ base: 'int', pointeeKind: 'function', pointerDepth: 1, cv: 'none' });
    expect(fn.typeIdentity).not.toEqual(otherFn.typeIdentity);
    expect(array).toEqual(pointer);
    expect(pair).toMatchObject({ pointeeKind: 'array', pointerDepth: 1 });
    expect(pair.typeIdentity).not.toEqual(triple.typeIdentity);
    const [empty, explicitVoid] = parameterClasses('void f(int (*a)(), int (*b)(void));');
    expect(explicitVoid).toEqual(empty);
  });

  it('keeps an ellipsis in a function pointer type, from either grammar', () => {
    // `...` is an anonymous token in one grammar and a named node in the other.
    const source = 'void f(int (*log)(const char*, ...), int (*plain)(const char*));';
    const [variadic, , plain] = parameterClasses(source);
    expect(variadic.typeIdentity).toContain('...');
    expect(variadic.typeIdentity).not.toEqual(plain.typeIdentity);

    const fromC = getCParser()
      .parse(source)
      .rootNode.descendantsOfType('parameter_declaration')
      .map((param) =>
        classifyCppParameterDeclaration(param, param.childForFieldName('type')!.text),
      );
    expect(fromC[0]).toEqual(variadic);
    expect(fromC[2]).toEqual(plain);
  });
});
