import {
  describe,
  expect,
  getRelationships,
  it,
  type PipelineResult,
  useFixture,
} from '../../../support/fixtures.js';

/** Caller, then the file and name of the target without its overload suffix. */
function calls(result: PipelineResult) {
  return getRelationships(result, 'CALLS')
    .map(({ source, rel }) => [source, rel.targetId.replace(/^\w+:|[#~$].*$/g, '')])
    .sort();
}

/** Caller and zero-based line of the target. */
function targetLines(result: PipelineResult, name: string) {
  const lines = new Map<string, unknown>();
  result.graph.forEachNode((node) => lines.set(node.id, node.properties.startLine));
  return getRelationships(result, 'CALLS')
    .filter(({ target }) => target === name)
    .map(({ source, rel }) => [source, lines.get(rel.targetId)])
    .sort();
}

describe('C++ prototypes behind an export macro with other overloads', () => {
  const result = useFixture('cpp-macro-prototype-overloads', {
    'api.h': `struct Status {};
namespace log { API_EXPORT Status* open(int); }
namespace app { void open(long); }
namespace two { API_EXPORT Status load(long); void load(const char*); }`,
    'later.cpp': `#include "api.h"
namespace app { void open(int) {} }
namespace two {
Status load(int) { return {}; }
Status load(long) { return {}; }
}`,
    'main.cpp': `#include "api.h"
void otherNamespace() { app::open(1); }
void otherOverload() { two::load(1); }`,
  });

  it('declares only the function with its namespace and parameters', () => {
    const targets = getRelationships(result(), 'CALLS').map(({ source, rel }) => [
      source,
      rel.targetId.replace(/^\w+:|~shape.*$/g, ''),
    ]);
    expect(targets.sort()).toEqual([
      ['otherNamespace', 'api.h:open#1~long'],
      ['otherOverload', 'later.cpp:load#1~long'],
    ]);
  });
});

describe('C++ prototypes behind an export macro that follow a call', () => {
  const result = useFixture('cpp-macro-prototype-later', {
    'main.cpp': `struct Status {};
namespace app { void open(double) {} }
void early() { app::open(1); }
namespace app {
API_EXPORT Status open(int);
Status open(int) { return {}; }
}
void late() { app::open(1); }`,
  });

  it('declares the function only for the calls after it', () => {
    expect(
      getRelationships(result(), 'CALLS').map(({ source, rel }) => [source, rel.targetId]),
    ).toEqual([
      ['early', 'Function:main.cpp:open#1~double'],
      ['late', 'Function:main.cpp:open#1~int'],
    ]);
  });
});

describe('C++ prototypes behind an export macro on template instances', () => {
  const result = useFixture('cpp-macro-prototype-instances', {
    'api.h': `struct Status {};
template<class T> struct Box {};
namespace api { API_EXPORT Status load(Box<int>); }`,
    'int.cpp': `#include "api.h"
namespace api { Status load(Box<int> b) { return {}; } }`,
    'double.cpp': `#include "api.h"
namespace api { Status load(Box<double> b) { return {}; } }`,
    'main.cpp': `#include "api.h"
void empty() { api::load({}); }
void unknown() { api::load(elsewhere()); }`,
  });

  it('declares only the function with the same template arguments', () => {
    expect(calls(result())).toEqual([
      ['empty', 'int.cpp:load'],
      ['unknown', 'int.cpp:load'],
    ]);
  });
});

describe('C++ prototypes behind an export macro', () => {
  const result = useFixture('cpp-macro-prototypes', {
    'api.h': `#include <string>
struct Status { bool ok(); };
namespace api {
API_EXPORT std::string text(int);
API_EXPORT
Status stat(int a);
API_EXPORT const Status& ref(int a);
namespace internal {
API_EXPORT
Status load(const std::string& name, Status* out);
}
}`,
    'api.cpp': `#include "api.h"
namespace api {
std::string text(int) { return {}; }
Status stat(int a) { return {}; }
const Status& ref(int a) { static Status s; return s; }
namespace internal {
Status load(const std::string& name, Status* out) { return {}; }
}
}`,
    'main.cpp': `#include "api.h"
void text() { api::text(1); }
void stat() { api::stat(1); }
void ref() { api::ref(1); }
namespace api {
void relative(Status* s) { internal::load("x", s); }
void chained(Status* s) { internal::load("x", s).ok(); }
}`,
    'later.cpp': `namespace api { namespace later { int work(int); } }
void before() { api::late(1); }
namespace api { int late(int); }`,
  });

  it('links to the body although the parser does not see the prototype', () => {
    expect(calls(result())).toEqual([
      ['chained', 'api.cpp:load'],
      ['chained', 'api.h:Status.ok'],
      ['ref', 'api.cpp:ref'],
      ['relative', 'api.cpp:load'],
      ['stat', 'api.cpp:stat'],
      ['text', 'api.cpp:text'],
    ]);
  });
});

describe('C++ class templates declared before they are defined', () => {
  const result = useFixture('cpp-template-forward-uses', {
    'forward.h': 'template<class T> struct Box; template<class T, class M> struct Handle;',
    'box.h': `#include "forward.h"
template<class T> struct Box { void own() {} };
template<> struct Box<int> { void own() {} };
#define INLINE inline
template<class T> class Base : public missing::Root { public:
  INLINE bool weak() const;
  INLINE void reset();
  template<class P, class F> INLINE void onDrop(P* p, F f, int kind);
};
template<class T, class M> struct Handle : Base<T> { void own() {} };
template<class T> bool Base<T>::weak() const { return true; }
template<class T> void Base<T>::reset() {}`,
    'main.cpp': `#include <string>
#include "box.h"
class Opaque;
void text(Box<std::string>& b) { b.own(); }
void opaque(Box<Opaque>& b) { b.own(); }
void number(Box<double>& b) { b.own(); }
void integer(Box<int>& b) { b.own(); }
void weak(Handle<Opaque, int>& h) { h.weak(); }
void reset(Handle<Opaque, int>& h) { h.reset(); }
void own(Handle<Opaque, int>& h) { h.own(); }`,
  });

  it('chooses the specialization or the definition, never the forward declaration', () => {
    expect(targetLines(result(), 'own')).toEqual([
      ['integer', 2],
      ['number', 1],
      ['opaque', 1],
      ['own', 9],
      ['text', 1],
    ]);
  });

  it('finds members of a base whose template header the parser lost', () => {
    const inherited = calls(result()).filter(([caller]) => /weak|reset/.test(`${caller}`));
    expect(inherited).toEqual([
      ['reset', 'box.h:Base.reset'],
      ['weak', 'box.h:Base.weak'],
    ]);
  });
});

describe('C++ static members of a partial specialization', () => {
  const result = useFixture('cpp-static-partial-specialization', {
    'main.cpp': `#include <tuple>
namespace internal {
template<class R, class T, std::size_t N = std::tuple_size<T>::value> struct Setter {
  static void fill(int v) { Setter<R, T, N - 1>::fill(v); }
};
template<class R, class T> struct Setter<R, T, 0> {
  static void fill(int v) {}
};
}
template<class R> void go(R r) {
  using Row = std::tuple<int, int>;
  internal::Setter<R, Row>::fill(1);
}`,
  });

  it('links the primary template when the default is unknown', () => {
    expect(targetLines(result(), 'fill').filter(([caller]) => caller === 'go')).toEqual([
      ['go', 3],
    ]);
  });
});

describe('C++ constrained prototypes with bodies in the same file', () => {
  const result = useFixture('cpp-constrained-redeclaration', {
    'main.cpp': `#include <type_traits>
void forInteger() {}
void forOther() {}
template<class T> std::enable_if_t<std::is_integral_v<T>> work(T);
template<class T> std::enable_if_t<!std::is_integral_v<T>> work(T);
void integer() { work(1); }
void floating() { work(1.0); }
template<class T> std::enable_if_t<std::is_integral_v<T>> work(T t) { forInteger(); }
template<class T> std::enable_if_t<!std::is_integral_v<T>> work(T t) { forOther(); }`,
    'renamed.cpp': `#include <type_traits>
void forInteger() {}
void forOther() {}
template<class T> std::enable_if_t<std::is_integral_v<T>> task(T);
template<class T> std::enable_if_t<!std::is_integral_v<T>> task(T);
void integerTask() { task(1); }
void floatingTask() { task(1.0); }
template<class U> std::enable_if_t<std::is_integral_v<U>> task(U t) { forInteger(); }
template<class U> std::enable_if_t<!std::is_integral_v<U>> task(U t) { forOther(); }`,
  });

  it('keeps prototype and body of each overload in one node', () => {
    const edges = getRelationships(result(), 'CALLS').map(({ rel }) => rel);
    const from = (caller: string) =>
      edges.find(({ sourceId }) => sourceId.includes(`:${caller}#`))?.targetId;
    const callee = (body?: string) => edges.find(({ sourceId }) => sourceId === body)?.targetId;
    for (const suffix of ['', 'Task']) {
      expect(callee(from('integer' + suffix))).toContain(':forInteger#');
      expect(callee(from('floating' + suffix))).toContain(':forOther#');
    }
  });
});
