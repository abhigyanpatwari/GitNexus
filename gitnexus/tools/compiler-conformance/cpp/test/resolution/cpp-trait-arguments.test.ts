import {
  describe,
  expect,
  getRelationships,
  it,
  type PipelineResult,
  useFixture,
} from '../../../support/fixtures.js';

/** Two overloads, one for each answer of the trait. */
const PAIR = (trait: string, name: string, head = 'class T', args = 'T') =>
  ['', '!']
    .map(
      (not) =>
        `namespace api { template<${head}> std::enable_if_t<${not}std::${trait}_v<${args}>> ${name}() {} }`,
    )
    .join('\n');

/** The callers linked to an overload whose condition holds (or is negated). */
function callers(result: PipelineResult, negated: boolean) {
  return getRelationships(result, 'CALLS')
    .filter(({ rel }) => rel.targetId.includes('!') === negated)
    .map(({ source }) => source)
    .sort();
}

describe('C++ type traits of project types', () => {
  const result = useFixture('cpp-trait-project-types', {
    'types.h': `enum Color { red };
enum class Strong { on };
union Either { int a; float b; };
struct Value { using number = int; using self = Value; };
template<class T> struct Box { struct Inner {}; using held = T; enum Kind { one }; };
template<class T> using Same = T;
using ColorAlias = Color;
typedef struct { int x; } Anonymous;
namespace n { struct Deep {}; enum Flag { set }; }`,
    'main.cpp': `#include <type_traits>
#include "types.h"
${PAIR('is_class', 'object')}
${PAIR('is_enum', 'enumeration')}
void plainEnum() { api::enumeration<Color>(); api::object<Color>(); }
void strongEnum() { api::enumeration<Strong>(); api::object<Strong>(); }
void enumAlias() { api::enumeration<ColorAlias>(); }
void nestedEnum() { api::enumeration<n::Flag>(); }
void unionType() { api::object<Either>(); api::enumeration<Either>(); }
void classType() { api::object<Value>(); }
void templateType() { api::object<Box<int>>(); }
void nestedClass() { api::object<n::Deep>(); }
void typedefClass() { api::object<Anonymous>(); }
void memberAlias() { api::object<Value::self>(); }
void memberNumber() { api::object<Value::number>(); }
void pointerType() { api::object<Value*>(); }
void referenceType() { api::object<Value&>(); }`,
  });

  // No trait here knows a union, so unionType has no call.
  it('knows an enum from a class', () => {
    expect(callers(result(), false)).toEqual([
      'classType',
      'enumAlias',
      'memberAlias',
      'nestedClass',
      'nestedEnum',
      'plainEnum',
      'strongEnum',
      'templateType',
      'typedefClass',
    ]);
    expect(callers(result(), true)).toEqual([
      'memberNumber',
      'plainEnum',
      'pointerType',
      'referenceType',
      'strongEnum',
    ]);
  });
});

describe('C++ type traits of compound types', () => {
  const result = useFixture('cpp-trait-compound-types', {
    'main.cpp': `#include <type_traits>
struct Item { int field; };
using Reference = int&;
using Constant = const int;
${PAIR('is_const', 'constant')}
${PAIR('is_reference', 'reference')}
${PAIR('is_lvalue_reference', 'lvalue')}
${PAIR('is_pointer', 'pointer')}
void constReference() { api::constant<const int&>(); }
void constValue() { api::constant<const int>(); }
void constAlias() { api::constant<Constant>(); }
void referenceAlias() { api::reference<Reference>(); }
void collapsed() { api::lvalue<Reference&&>(); }
void rvalue() { api::lvalue<int&&>(); }
void functionPointer() { api::pointer<void (*)(int)>(); }
void value() { api::reference<Item>(); }`,
  });

  it('applies const to the whole type and collapses references', () => {
    expect(callers(result(), false)).toEqual([
      'collapsed',
      'constAlias',
      'constValue',
      'functionPointer',
      'referenceAlias',
    ]);
    expect(callers(result(), true)).toEqual(['constReference', 'rvalue', 'value']);
  });
});

describe('C++ requires-clauses on a written type', () => {
  const result = useFixture('cpp-trait-written-parameter', {
    'main.cpp': `#include <type_traits>
enum class Color { red };
using Alias = Color;
struct Item { int field; };
typedef int Item::*Field;
typedef int* Pointer;
namespace api {
template<class T> requires std::is_enum_v<T> int value(T);
template<class T> requires (!std::is_enum_v<T>) long value(T);
template<class T> requires std::is_enum_v<T> int reference(const T&);
template<class T> requires (!std::is_enum_v<T>) long reference(const T&);
template<class T> requires std::is_pointer_v<T> int pointer();
template<class T> requires (!std::is_pointer_v<T>) long pointer();
}
void written(Color c) { api::value<Color>(c); }
void alias(Color c) { api::value<Alias>(c); }
void reference(Color c) { api::reference<Color>(c); }
void otherClass(Item i) { api::value<Item>(i); }
void typedefPointer() { api::pointer<Pointer>(); }
void typedefMember() { api::pointer<Field>(); }`,
  });

  it('takes the kind from the declaration behind the name', () => {
    const lines = new Map<string, unknown>();
    result().graph.forEachNode((node) => lines.set(node.id, node.properties.startLine));
    const calls = getRelationships(result(), 'CALLS');
    // typedefMember has no call: the traits here do not know int Item::*.
    expect(calls.map(({ source, rel }) => [source, lines.get(rel.targetId)]).sort()).toEqual([
      ['alias', 7],
      ['otherClass', 8],
      ['reference', 9],
      ['typedefPointer', 11],
      ['written', 7],
    ]);
  });
});

describe('C++ is_same', () => {
  const result = useFixture('cpp-trait-same', {
    'main.cpp': `#include <type_traits>
struct Only {};
namespace one { struct Item {}; }
namespace other { struct Item {}; }
using Number = int;
using Remote = other::Item;
${PAIR('is_same', 'same', 'class T, class U', 'T, U')}
void spelledShort() { api::same<short, short int>(); }
void spelledUnsigned() { api::same<unsigned, unsigned int>(); }
void eastConst() { api::same<char const*, const char*>(); }
void alias() { api::same<int, Number>(); }
void qualifiedAlias() { api::same<other::Item, Remote>(); }
void otherWidth() { api::same<int, long>(); }
void otherSign() { api::same<char, unsigned char>(); }
void otherConst() { api::same<const int, int>(); }
void otherReference() { api::same<int&, int>(); }
void otherNamespace() { api::same<one::Item, other::Item>(); }
void otherKind() { api::same<Only, int>(); }`,
  });

  it('compares types and not their spelling', () => {
    expect(callers(result(), false)).toEqual([
      'alias',
      'eastConst',
      'qualifiedAlias',
      'spelledShort',
      'spelledUnsigned',
    ]);
    expect(callers(result(), true)).toEqual([
      'otherConst',
      'otherKind',
      'otherNamespace',
      'otherReference',
      'otherSign',
      'otherWidth',
    ]);
  });
});

describe('C++ written arguments of a parameter type', () => {
  const both = (trait: string, name: string, parameter: string) =>
    `namespace api {
template<class T> requires std::${trait}_v<T> void ${name}(${parameter}) {}
template<class T> requires (!std::${trait}_v<T>) void ${name}(${parameter}) {}
}`;
  const result = useFixture('cpp-trait-written-parameter', {
    'main.cpp': `#include <string>
#include <type_traits>
#include <vector>
struct Item {};
typedef void (*Callback)(int);
using Number = unsigned;
${both('is_integral', 'number', 'const T& x')}
${both('is_const', 'constant', 'const T& x')}
${both('is_reference', 'reference', 'T& x')}
${both('is_pointer', 'pointer', 'T x')}
${both('is_integral', 'pointee', 'T* x')}
void vector(std::vector<int> v) { api::number<std::vector<int>>(v); }
void text(std::string s) { api::number<std::string>(s); }
void twoStars(int** p) { api::number<int**>(p); }
void constItem(Item i) { api::constant<const Item>(i); }
void plainItem(Item i) { api::constant<Item>(i); }
void itemReference(Item i) { api::reference<Item&>(i); }
void callback(Callback c) { api::pointer<Callback>(c); }
void alias(Number n) { api::pointee<Number>(&n); }`,
  });

  it('uses what the call writes and not the substituted parameter', () => {
    const lines = new Map<string, unknown>();
    result().graph.forEachNode((node) => lines.set(node.id, node.properties.startLine));
    const calls = getRelationships(result(), 'CALLS');
    expect(calls.map(({ source, rel }) => [source, lines.get(rel.targetId)]).sort()).toEqual([
      ['alias', 23],
      ['callback', 19],
      ['constItem', 11],
      ['itemReference', 15],
      ['plainItem', 12],
      ['text', 8],
      ['twoStars', 8],
      ['vector', 8],
    ]);
  });
});

describe('C++ type names seen from the call', () => {
  const result = useFixture('cpp-trait-scoped-names', {
    'main.cpp': `#include <sys/types.h>
#include <cstddef>
#include <type_traits>
namespace proc { struct pid_t { int value; }; }
namespace a { enum Mode { on }; namespace b { enum Mode { off }; } }
namespace z { namespace fs { struct Mode {}; } namespace b2 { struct Mode {}; } }
namespace fs = a::b;
namespace b2 { using a::Mode; }
using Constant = const int;
${PAIR('is_class', 'object')}
namespace api {
template<class T> std::enable_if_t<std::is_enum_v<T>> mode(T) {}
template<class T> std::enable_if_t<!std::is_enum_v<T>> mode(T) {}
template<class T> std::enable_if_t<std::is_const_v<T>> constant(const T&) {}
template<class T> std::enable_if_t<!std::is_const_v<T>> constant(const T&) {}
template<class To, class From> std::enable_if_t<std::is_same_v<To, From>> cast(From) {}
template<class To, class From> std::enable_if_t<!std::is_same_v<To, From>> cast(From) {}
}
void systemType() { api::object<::pid_t>(); }
void ownType() { api::object<proc::pid_t>(); }
void namespaceAlias(fs::Mode m) { api::mode(m); }
void usingDeclaration(b2::Mode m) { api::mode(m); }
void otherNamespace(z::fs::Mode m) { api::mode(m); }
void constAlias(Constant c) { api::constant(c); }
void sameNumber(long n) { api::cast<long>(n); }
void sizeNumber(std::size_t n) { api::cast<int>(n); }`,
  });

  // systemType and sizeNumber have no call: nothing here tells what they are.
  it('looks a name up where it is written', () => {
    expect(callers(result(), false)).toEqual([
      'namespaceAlias',
      'ownType',
      'sameNumber',
      'usingDeclaration',
    ]);
    expect(callers(result(), true)).toEqual(['constAlias', 'otherNamespace']);
  });
});
