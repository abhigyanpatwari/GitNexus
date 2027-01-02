import {
  describe,
  expect,
  getRelationships,
  it,
  type PipelineResult,
  useFixture,
} from '../../../support/fixtures.js';

/** Caller, then the file and zero-based line of each function that it calls. */
function targets(result: PipelineResult) {
  const lines = new Map<string, string>();
  result.graph.forEachNode(({ id, properties }) =>
    lines.set(id, `${properties.filePath}:${properties.startLine}`),
  );
  return getRelationships(result, 'CALLS')
    .map(({ source, rel }) => `${source} ${lines.get(rel.targetId)}`)
    .sort();
}

describe('C++ factories called through the global namespace', () => {
  const result = useFixture('cpp-global-factories', {
    'main.cpp': `struct Result { void run() {} };
struct Input { void run() {} };
template<class T> Result make() { return {}; }
template<class T> T same() { return {}; }
namespace used { struct Plain { void run() {} }; }
using namespace used;
namespace n {
template<class T> Input make() { return {}; }
void stored() { auto x = ::make<Input>(); x.run(); }
void direct() { ::make<Input>().run(); }
}
void argument() { auto x = ::same<Input>(); x.run(); }
void object() { auto x = ::Plain{}; x.run(); }
void undeclared() { auto x = ::elsewhere<Input>(); x.run(); }`,
  });

  it('types the result from the global declaration', () => {
    expect(targets(result())).toEqual([
      'argument main.cpp:1',
      'argument main.cpp:3',
      'direct main.cpp:0',
      'direct main.cpp:2',
      'object main.cpp:4',
      'stored main.cpp:0',
      'stored main.cpp:2',
      // A factory from a missing header usually returns its argument.
      'undeclared main.cpp:1',
    ]);
  });
});

describe('C++ functions called through the global namespace', () => {
  const result = useFixture('cpp-global-functions', {
    'io.h': 'void close(int);',
    'io.cpp': '#include "io.h"\nvoid close(int) {}',
    'other.cpp': 'void unseen(int) {}',
    'main.cpp': `#include "io.h"
struct File {
  void close() {}
  void shut() { ::close(1); }
  void again() { close(); }
};
namespace n {
void close(int) {}
void hidden(int) {}
void global() { ::close(1); }
void nearer() { close(1); }
void full() { ::n::close(1); }
void missing() { ::hidden(1); }
void invisible() { ::unseen(1); }
}`,
  });

  it('skips the members of the class and namespace around the call', () => {
    expect(targets(result())).toEqual([
      'again main.cpp:2',
      'full main.cpp:7',
      'global io.cpp:1',
      'nearer main.cpp:7',
      'shut io.cpp:1',
    ]);
  });
});

describe('C++ global calls of names that may hold a callback', () => {
  const result = useFixture('cpp-global-callbacks', {
    'main.cpp': `int *pointer() { return nullptr; }
int target() { return 1; }
int (*callback)() = target;
void first() { ::pointer(); }
void second() { ::callback(); }`,
  });

  it('links each call once', () => {
    expect(targets(result())).toEqual(['first main.cpp:0', 'second main.cpp:1']);
  });
});
