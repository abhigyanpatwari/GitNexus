import {
  createCallableFixtures,
  callableCallSiteLines,
  callsFrom,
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
  it('resolves C function pointers, pointer copies, pointer-to-pointer loads, and two wrappers', async () => {
    const result = await runSource(
      'c',
      `
void target(void) {}
void callback(void) {}
void installed_target(void) {}
void invoke(void (*callback)(void)) { callback(); }
void outer(void (*cb)(void)) { invoke(cb); }
void install(void (**slot)(void)) { *slot = &installed_target; }

int entry(void) {
  void (*fp)(void) = &target;
  void (*fp2)(void) = fp;
  void (**slot)(void) = &fp2;
  fp();
  (*fp2)();
  (*slot)();
  (**slot)();
  invoke(*slot);
  outer(target);
  void (*installed)(void) = &callback;
  install(&installed);
  installed();
  return 0;
}
`,
    );

    expect(callsFrom(result, 'entry')).toEqual(
      expect.arrayContaining([
        { target: 'target', reason: 'callable-value-flow' },
        { target: 'installed_target', reason: 'callable-value-flow' },
        expect.objectContaining({ target: 'invoke' }),
        expect.objectContaining({ target: 'outer' }),
        expect.objectContaining({ target: 'install' }),
      ]),
    );
    expect(callsFrom(result, 'invoke')).toContainEqual({
      target: 'target',
      reason: 'callable-value-flow',
    });
    expect(callsFrom(result, 'invoke').some((edge) => edge.target === 'callback')).toBe(false);
    expect(callableCallSiteLines(result, 'entry', 'target')).toEqual([13, 14, 15, 16]);
    expect(callableCallSiteLines(result, 'entry', 'installed_target')).toEqual([21]);
    expect(callableCallSiteLines(result, 'invoke', 'target')).toEqual([5]);
  }, 60_000);

  it('joins C prototypes to cross-file definitions without leaking a static decoy', async () => {
    const result = await runSources({
      'target.c': 'void target(void) {}\n',
      'decoy.c': 'static void target(void) {}\n',
      'wrapper.c': 'void invoke(void (*callback)(void)) { callback(); }\n',
      'main.c': `
void target(void);
void invoke(void (*callback)(void));
int main(void) {
  void (*assigned)(void) = target;
  invoke(assigned);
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
    expect(callbackEdges[0]!.sourceFilePath).toBe('wrapper.c');
    expect(callbackEdges[0]!.targetFilePath).toBe('target.c');
  }, 60_000);

  it('resolves the C ops-vtable pattern: struct-field pointer stored then called (#2522 review)', async () => {
    const result = await runSource(
      'c',
      `
void handler(int x) {}
struct ops { void (*run)(int); };
int entry(struct ops *o) {
  o->run = handler;
  o->run(1);
  return 0;
}
`,
    );

    expect(callableCallSiteLines(result, 'entry', 'handler')).toEqual([6]);
  }, 60_000);

  it('resolves a file-scope function pointer assigned in one function and called in another (#2522 review)', async () => {
    const result = await runSource(
      'c',
      `
void handler(int x) {}
static void (*fp)(int);
void init(void) { fp = handler; }
void run(void) { fp(1); }
`,
    );

    expect(callableCallSiteLines(result, 'run', 'handler')).toEqual([5]);
  }, 60_000);

  it('binds variable-indexed function-pointer array cells to the array, not the index (#2522 review)', async () => {
    const result = await runSource(
      'c',
      `
void handler(int x) {}
int entry(void) {
  void (*tbl[2])(int);
  int i = 0;
  tbl[i] = handler;
  tbl[i](7);
  return 0;
}
`,
    );

    expect(callableCallSiteLines(result, 'entry', 'handler')).toEqual([7]);
  }, 60_000);

  it('does not store a factory function itself through a C pointer assignment', async () => {
    const result = await runSource(
      'c',
      `
void initial(void) {}
void produced(void) {}
void (*factory(void))(void) { return &produced; }
void install(void (**slot)(void)) { *slot = factory(); }
int entry(void) {
  void (*callback)(void) = &initial;
  install(&callback);
  callback();
  return 0;
}
`,
    );

    expect(callableCallSiteLines(result, 'entry', 'factory')).toEqual([]);
    expect(callableCallSiteLines(result, 'entry', 'initial')).toEqual([9]);
  }, 60_000);
});
