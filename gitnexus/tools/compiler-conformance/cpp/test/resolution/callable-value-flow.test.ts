import {
  createCallableFixtures,
  callableCallSiteLines,
  callsFrom,
  callableTargetQualifiedNames,
  callableTargetIds,
} from '../../../../../test/helpers/callable-value-flow.js';
import {
  describe,
  expect,
  it,
  getRelationships,
  runPipelineFromRepo,
} from '../../../support/fixtures.js';

const { runSource, runSources } = createCallableFixtures(runPipelineFromRepo);

describe('callable value flow', () => {
  it('writes a qualified pointer to its namespace even when a local has the same name', async () => {
    const result = await runSource(
      'cpp',
      `
namespace ns { int (*fp)(); }
namespace other { int (*fp)(); }
int target() { return 0; }
int different() { return 1; }
int local_target() { return 2; }
void install() {
  ns /* :: */ :: fp = &target;
  other::fp = different;
}
int run() {
  auto fp = local_target;
  (void)fp;
  return ::ns::fp();
}
int second() { return other::fp(); }
int local() {
  auto fp = local_target;
  ns::fp = target;
  return fp();
}
`,
    );
    const calls = getRelationships(result, 'CALLS');
    for (const [source, target] of [
      ['run', 'target'],
      ['second', 'different'],
      ['local', 'local_target'],
    ]) {
      expect(calls.filter((edge) => edge.source === source).map((edge) => edge.target)).toEqual([
        target,
      ]);
    }
  });

  it('matches qualified pointer writes and calls through the same declaring scope', async () => {
    const result = await runSource(
      'cpp',
      `
int target() { return 0; }
namespace ns { int (*fp)(); }
int run() { ns::fp = target; return ns::fp(); }
`,
    );
    expect(
      getRelationships(result, 'CALLS')
        .filter((edge) => edge.source === 'run')
        .map((edge) => edge.target),
    ).toEqual(['target']);
  });

  it('keeps qualified pointer writes and reads together across namespace blocks', async () => {
    const result = await runSource(
      'cpp',
      `
int target() { return 0; }
int different() { return 1; }
namespace ns { int (*fp)(); int (*second)(); }
namespace ns {
  int from_bare() { fp = target; return ns::fp(); }
  int to_bare() { ns::second = different; return second(); }
}
namespace separate { int fp() { return 2; } }
int direct() { ns::fp = target; return separate::fp(); }
`,
    );
    const calls = getRelationships(result, 'CALLS');
    for (const [source, target] of [
      ['from_bare', 'target'],
      ['to_bare', 'different'],
      ['direct', 'fp'],
    ]) {
      expect(calls.filter((edge) => edge.source === source).map((edge) => edge.target)).toEqual([
        target,
      ]);
    }
  });

  it('uses a qualified pointer from another block of a reopened namespace', async () => {
    const result = await runSource(
      'cpp',
      `
namespace ns { int target() { return 0; } }
namespace ns { auto fp = ns::target; }
namespace ns { int other() { return 1; } }
int run() {
  auto fp = ns::other;
  (void)fp;
  return ns::fp();
}
`,
    );
    expect(
      getRelationships(result, 'CALLS')
        .filter((edge) => edge.source === 'run')
        .map((edge) => edge.target),
    ).toEqual(['target']);
  });

  it('distinguishes a namespace function pointer from a same-named local', async () => {
    const result = await runSource(
      'cpp',
      `
namespace ns {
  int target() { return 0; }
  int other() { return 1; }
  auto fp = target;
  int indirect() { return ns::fp(); }
  int wrapped() { return (ns::fp)(); }
  int dereferenced() {
    auto fp = other;
    (void)fp;
    return (*ns::fp)();
  }
  int shadowed() {
    auto fp = other;
    (void)fp;
    return ns::fp();
  }
  int parameter(int (*fp)()) {
    (void)fp;
    return ns::fp();
  }
  int bare(int (*fp)()) { return fp(); }
  int local() {
    auto fp = other;
    return fp();
  }
  int direct() {
    auto target = other;
    (void)target;
    return ns::target();
  }
}
namespace sibling {
  auto fp = ns::other;
  int outside() { return ns::fp(); }
  int trivia() { return ns /* :: */ :: fp(); }
  int line_comment() { return ns // separated
    :: fp(); }
  int commented_wrapper() { return (*::ns::/* suffix */fp)(); }
  int nested() { return ((*(::ns::fp)))(); }
}
auto fp = ns::target;
int global() {
  auto fp = ns::other;
  (void)fp;
  return ::fp();
}
int exercise() { return ns::parameter(ns::other) + ns::bare(ns::other); }
`,
    );
    const calls = getRelationships(result, 'CALLS');
    for (const source of [
      'indirect',
      'direct',
      'shadowed',
      'parameter',
      'outside',
      'trivia',
      'line_comment',
      'commented_wrapper',
      'global',
      'wrapped',
      'dereferenced',
      'nested',
    ]) {
      expect(calls.filter((edge) => edge.source === source).map((edge) => edge.target)).toEqual([
        'target',
      ]);
    }
    for (const source of ['local', 'bare']) {
      expect(calls.filter((edge) => edge.source === source).map((edge) => edge.target)).toEqual([
        'other',
      ]);
    }
  });

  it('uses a C++ function-pointer signature to select one overload and suppresses untyped overload sets', async () => {
    const result = await runSource(
      'cpp',
      `
void target(int) {}
void target(double) {}

int entry() {
  void (*typed)(int) = &target;
  auto unresolved = target;
  typed(1);
  unresolved(1);
  return 0;
}
`,
    );

    expect(callableTargetQualifiedNames(result, 'entry')).toEqual(['target']);
    expect(callableCallSiteLines(result, 'entry', 'target')).toEqual([8]);
    const targetEdge = getRelationships(result, 'CALLS').find(
      (edge) =>
        edge.source === 'entry' &&
        edge.target === 'target' &&
        edge.rel.reason === 'callable-value-flow',
    );
    expect(result.graph.getNode(targetEdge!.rel.targetId)?.properties.parameterTypes).toEqual([
      'int',
    ]);
  }, 60_000);

  it('retains C++ pointer and member-pointer signatures across split declaration and assignment', async () => {
    const result = await runSource(
      'cpp',
      `
void target(int) {}
void target(double) {}
struct Base {
  virtual void run() const {}
  virtual void run() {}
};
struct Derived : Base {
  void run() const override {}
  void run() override {}
};
void invoke(void (*callback)(int), Derived& value, void (Base::*member)() const) {
  callback(1);
  (value.*member)();
}
int entry() {
  void (*callback)(int);
  callback = &target;
  void (Base::*member)() const;
  member = &Base::run;
  Derived value;
  invoke(callback, value, member);
  return 0;
}
`,
      { skipGraphPhases: false },
    );

    const targets = getRelationships(result, 'CALLS')
      .filter((edge) => edge.source === 'invoke' && edge.rel.reason === 'callable-value-flow')
      .map((edge) => ({
        id: edge.rel.targetId,
        properties: result.graph.getNode(edge.rel.targetId)?.properties,
      }));
    expect(targets).toHaveLength(2);
    expect(
      targets.some(
        ({ id, properties }) =>
          id.includes('target') &&
          JSON.stringify(properties?.parameterTypes) === JSON.stringify(['int']),
      ),
    ).toBe(true);
    expect(
      targets.some(
        ({ id, properties }) => id.includes('Derived.run') && properties?.isConst === true,
      ),
    ).toBe(true);
    expect(
      targets.some(
        ({ id, properties }) =>
          JSON.stringify(properties?.parameterTypes) === JSON.stringify(['double']) ||
          (id.includes('Derived.run') && properties?.isConst !== true),
      ),
    ).toBe(false);
  }, 90_000);

  it('resolves an imported C++ function assigned through an auto pointer', async () => {
    const result = await runSources({
      'target.hpp': 'void target();\n',
      'target.cpp': '#include "target.hpp"\nvoid target() {}\n',
      'main.cpp': '#include "target.hpp"\nint entry() { auto callback = &target; callback(); }\n',
    });

    const targetEdges = getRelationships(result, 'CALLS').filter(
      (edge) =>
        edge.source === 'entry' &&
        edge.target === 'target' &&
        edge.rel.reason === 'callable-value-flow',
    );
    expect(targetEdges).toHaveLength(1);
    expect(result.graph.getNode(targetEdges[0]!.rel.targetId)?.properties.filePath).toBe(
      'target.cpp',
    );
  }, 90_000);

  it.each([
    [
      'a concrete rvalue-reference declaration is not defined by a forwarding template',
      'struct T {};\nvoid run(T&&);\n',
      'template <class T> void run(T&&) {}\n',
      'void (*cb)(T&&) = run;',
      'api.hpp',
    ],
    [
      'a forwarding template declaration is defined by the forwarding template',
      'struct Item {};\ntemplate <class T> void run(T&&);\n',
      'template <class T> void run(T&&) {}\n',
      'void (*cb)(Item&&) = run;',
      'impl.cpp',
    ],
  ])(
    '%s',
    async (_label, header, implementation, declaration, definingFile) => {
      // g++ -std=c++20 accepts both programs. In the first one the pointer names the
      // header's non-template run(T&&), which has no definition in the program.
      const result = await runSources({
        'api.hpp': header,
        'impl.cpp': implementation,
        'main.cpp': `#include "api.hpp"\nvoid go() {\n  ${declaration}\n  cb({});\n}\n`,
      });

      const targets = getRelationships(result, 'CALLS')
        .filter((edge) => edge.source === 'go' && edge.target === 'run')
        .map((edge) => result.graph.getNode(edge.rel.targetId)?.properties.filePath);
      expect(targets).toEqual([definingFile]);
    },
    90_000,
  );

  it('dispatches C++ member pointers through object/reference and pointer receivers to the virtual override', async () => {
    const result = await runSource(
      'cpp',
      `
struct Base {
  virtual void run() {}
};
struct Derived : Base {
  void run() override {}
};

void invoke(Derived& value, void (Base::*member)()) {
  (value.*member)();
  Derived* pointer = &value;
  (pointer->*member)();
}

int entry() {
  Derived value;
  auto member = &Base::run;
  invoke(value, member);
  return 0;
}
`,
      { skipGraphPhases: false },
    );

    const targets = callableTargetIds(result, 'invoke');
    expect(targets).toHaveLength(2);
    expect(new Set(targets)).toEqual(new Set(['Method:main.cpp:Derived.run#0']));
  }, 90_000);

  it('resolves (obj->*ptr)() regardless of tree-sitter ERROR-recovery grouping (#2522 review)', async () => {
    const result = await runSource(
      'cpp',
      `
struct Base {
  virtual void run() {}
};
struct Derived : Base {
  void run() override {}
};

void invoke(Derived& v, void (Base::*ptr)()) {
  Derived* obj = &v;
  (obj->*ptr)();
}

int entry() {
  Derived v;
  auto ptr = &Base::run;
  invoke(v, ptr);
  return 0;
}
`,
      { skipGraphPhases: false },
    );

    const targets = callableTargetIds(result, 'invoke');
    expect(targets).toHaveLength(1);
    expect(new Set(targets)).toEqual(new Set(['Method:main.cpp:Derived.run#0']));
  }, 90_000);

  it('keeps non-virtual C++ member pointers exact and dispatches virtual overload/cv signatures precisely', async () => {
    const result = await runSource(
      'cpp',
      `
struct Base {
  virtual void run(int) {}
  virtual void run(double) {}
  void fixed() {}
  virtual void cv() const {}
  virtual void cv() {}
};
struct Derived : Base {
  void run(int) override {}
  void run(double) override {}
  void fixed() {}
  void cv() const override {}
  void cv() override {}
};

void invoke(
  Derived& value,
  void (Base::*runMember)(int),
  void (Base::*fixedMember)(),
  void (Base::*constMember)() const,
  void (Base::*mutableMember)()
) {
  (value.*runMember)(1);
  (value.*fixedMember)();
  (value.*constMember)();
  (value.*mutableMember)();
}

int entry() {
  Derived value;
  void (Base::*runMember)(int) = &Base::run;
  void (Base::*fixedMember)() = &Base::fixed;
  void (Base::*constMember)() const = &Base::cv;
  void (Base::*mutableMember)() = &Base::cv;
  invoke(value, runMember, fixedMember, constMember, mutableMember);
  return 0;
}
`,
      { skipGraphPhases: false },
    );

    const targets = getRelationships(result, 'CALLS')
      .filter((edge) => edge.source === 'invoke' && edge.rel.reason === 'callable-value-flow')
      .map((edge) => ({
        id: edge.rel.targetId,
        properties: result.graph.getNode(edge.rel.targetId)?.properties,
      }));
    expect(targets).toHaveLength(4);
    expect(
      targets.some(
        ({ id, properties }) =>
          id.includes('Derived.run') &&
          JSON.stringify(properties?.parameterTypes) === JSON.stringify(['int']),
      ),
    ).toBe(true);
    expect(
      targets.some(
        ({ id, properties }) =>
          id.includes('Derived.run') &&
          JSON.stringify(properties?.parameterTypes) === JSON.stringify(['double']),
      ),
    ).toBe(false);
    expect(targets.some(({ id }) => id.includes('Base.fixed'))).toBe(true);
    expect(targets.some(({ id }) => id.includes('Derived.fixed'))).toBe(false);
    expect(
      targets.some(
        ({ id, properties }) => id.includes('Derived.cv') && properties?.isConst === true,
      ),
    ).toBe(true);
    expect(
      targets.some(
        ({ id, properties }) => id.includes('Derived.cv') && properties?.isConst !== true,
      ),
    ).toBe(true);
  }, 90_000);

  it('resolves C++ function references and references to pointer variables', async () => {
    const result = await runSource(
      'cpp',
      `
void target() {}
void invoke(void (&cb)()) { cb(); }

int entry() {
  void (*fp)(void) = &target;
  void (&fr)(void) = target;
  void (*&fpr)(void) = fp;
  fr();
  fpr();
  invoke(fr);
  return 0;
}
`,
    );

    expect(callsFrom(result, 'entry')).toEqual(
      expect.arrayContaining([
        { target: 'target', reason: 'callable-value-flow' },
        expect.objectContaining({ target: 'invoke' }),
      ]),
    );
    expect(callsFrom(result, 'invoke')).toContainEqual({
      target: 'target',
      reason: 'callable-value-flow',
    });
    expect(callableCallSiteLines(result, 'entry', 'target')).toEqual([9, 10]);
    expect(callableCallSiteLines(result, 'invoke', 'target')).toEqual([3]);
  }, 60_000);

  it('propagates a C++ function reference through a cross-file prototype and formal', async () => {
    const result = await runSources({
      'target.cpp': 'void target() {}\n',
      'decoy.cpp': 'static void target() {}\n',
      'wrapper.cpp': `
using Callback = void (*)();
void invoke(Callback callback) { callback(); }
`,
      'main.cpp': `
using Callback = void (*)();
void target();
void invoke(Callback callback);
int main() {
  void (&reference)() = target;
  invoke(reference);
  return 0;
}
`,
    });

    const callbackEdges = getRelationships(result, 'CALLS').filter(
      (edge) =>
        edge.source === 'invoke' &&
        edge.target === 'target' &&
        edge.rel.reason === 'callable-value-flow',
    );
    expect(callbackEdges).toHaveLength(1);
    expect(callbackEdges[0]!.sourceFilePath).toBe('wrapper.cpp');
    expect(callbackEdges[0]!.targetFilePath).toBe('target.cpp');
  }, 60_000);

  it('does not leak actuals between distinct C++ wrapper overloads', async () => {
    const result = await runSource(
      'cpp',
      `
void target() {}
void invoke(void (*callback)()) { callback(); }
void invoke(void (*callback)(), int) { callback(); }
int entry() {
  invoke(target);
  return 0;
}
`,
    );

    const sourceParameterCounts = getRelationships(result, 'CALLS')
      .filter((edge) => edge.target === 'target' && edge.rel.reason === 'callable-value-flow')
      .map((edge) => result.graph.getNode(edge.rel.sourceId)?.properties.parameterCount)
      .sort();
    expect(sourceParameterCounts).toEqual([1]);
  }, 90_000);
});
