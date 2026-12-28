/**
 * Vue SFC: scope-based resolution (RFC #909 Ring 3, issue #940).
 *
 * Three fixture repos covering the main Vue SFC patterns:
 *
 *   - vue-composition-api — `<script setup lang="ts">` with cross-file
 *     imports, computed refs, defineProps/defineEmits macros.
 *   - vue-options-api     — `<script lang="ts">` with defineComponent,
 *     data()/methods/computed; `this.X()` method calls.
 *   - vue-cross-file      — composable functions, class models, multi-
 *     component app with cross-file CALLS chains.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import path from 'path';
import {
  getRelationships,
  getNodesByLabel,
  getNodesByLabelFull,
  runPipelineFromRepo,
  useFixture,
  type PipelineResult,
} from './helpers.js';

const VUE_SCOPE_FIXTURES = path.resolve(__dirname, '..', '..', 'fixtures', 'vue-scope');

describe('returned callables imported into Vue scripts', () => {
  const script = `import imported from './lib';
const copy = imported;
export function direct() { return imported(); }
export function copied() { return copy(); }
export function shadow(copy) { return copy(); }`;
  const result = useFixture(
    'vue-imported-wrapper-results',
    {
      'wrapper.ts': `export function memo(value: () => number) {
  return function wrapped() { return 1; };
}`,
      'lib.ts': `import { memo } from './wrapper';
function Original() { return 0; }
export default memo(Original);`,
      'Js.vue': `<script lang="js">\n${script}\n</script>`,
      'Ts.vue': `<script lang="ts">\n${script.replace('shadow(copy)', 'shadow(copy: () => number)')}\n</script>`,
    },
    { skipDerivedGraphPhases: true, workerPoolSize: 1 },
  );

  it.each(['Js.vue', 'Ts.vue'])('resolves direct and copied wrapper calls in %s', (file) => {
    const calls = [...result().graph.iterRelationshipsByType('CALLS')]
      .filter((edge) => edge.sourceId.startsWith(`Function:${file}:`))
      .map(({ sourceId, targetId }) => `${sourceId} -> ${targetId}`);
    expect(calls.sort()).toEqual([
      `Function:${file}:copied -> Function:wrapper.ts:memo.wrapped@1:9`,
      `Function:${file}:direct -> Function:wrapper.ts:memo.wrapped@1:9`,
    ]);
  });
});

describe('call sources for functions assigned to this in Vue scripts', () => {
  const script = `function multilineTarget() {}
function firstTarget() {}
function secondTarget() {}
function Widget() {
  this.layout =
    () => multilineTarget();
  this.layout = () => firstTarget(); this.layout = () => secondTarget();
}`;
  const result = useFixture(
    'vue-this-assigned-call-sources',
    {
      'Js.vue': `<script lang="js">\n${script}\n</script>`,
      'Ts.vue': `<script lang="ts">\n${script}\n</script>`,
    },
    { skipDerivedGraphPhases: true, workerPoolSize: 1 },
  );

  it.each(['Js.vue', 'Ts.vue'])(
    'preserves each assigned function as its own caller in %s',
    (file) => {
      const calls = [...result().graph.iterRelationshipsByType('CALLS')].filter((edge) =>
        edge.targetId.startsWith(`Function:${file}:`),
      );
      expect(calls.map(({ sourceId, targetId }) => `${sourceId} -> ${targetId}`).sort()).toEqual([
        `Function:${file}:Widget.layout@5:2 -> Function:${file}:multilineTarget`,
        `Function:${file}:Widget.layout@7:2 -> Function:${file}:firstTarget`,
        `Function:${file}:Widget.layout@7:37 -> Function:${file}:secondTarget`,
      ]);
    },
  );
});

describe('inherited method resolution in Vue scripts', () => {
  const classes = [
    'export class Base { read() {} }',
    'export class Middle extends Base {}',
    'export class Leaf extends Middle { probe() { return super.read(); } }',
  ].join('\n');
  const result = useFixture(
    'vue-inherited-methods',
    {
      'Js.vue': `<script>\n${classes}\n</script>`,
      'Jsx.vue': `<script lang="jsx">\n${classes}\nexport function view() { return <div/>; }\n</script>`,
    },
    { skipDerivedGraphPhases: true, workerPoolSize: 1 },
  );

  it('resolves super through an intermediate JavaScript class in JS and JSX', () => {
    const calls = [...result().graph.iterRelationshipsByType('CALLS')];
    for (const file of ['Js.vue', 'Jsx.vue']) {
      expect(
        calls.filter((e) => e.sourceId === `Method:${file}:Leaf.probe`).map((e) => e.targetId),
      ).toEqual([`Method:${file}:Base.read`]);
    }
  });
});

// ─── Composition API (`<script setup lang="ts">`) ───────────────────────────

describe('Vue Composition API (<script setup>)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(
      path.join(VUE_SCOPE_FIXTURES, 'vue-composition-api'),
      () => {},
    );
  }, 60000);

  // Symbol extraction --------------------------------------------------------

  it('extracts Function nodes from <script setup> components', () => {
    const fns = getNodesByLabel(result, 'Function');
    expect(fns).toContain('loadData');
    expect(fns).toContain('handleSave');
    expect(fns).toContain('selectPost');
    expect(fns).toContain('getLabel');
    expect(fns).toContain('onPostSelected');
  });

  // Import resolution --------------------------------------------------------

  it('resolves default import from App.vue to UserProfile.vue', () => {
    const imports = getRelationships(result, 'IMPORTS');
    // import UserProfile from './UserProfile.vue' → 1 default-import edge
    const vueToVue = imports.filter(
      (e) => e.sourceFilePath.endsWith('App.vue') && e.targetFilePath.endsWith('UserProfile.vue'),
    );
    expect(vueToVue.length).toBe(1);
  });

  // <script setup> top-level export ------------------------------------------

  it('marks <script setup> top-level functions as exported', () => {
    const allFns = getNodesByLabelFull(result, 'Function');
    const loadData = allFns.find(
      (n) => n.properties.name === 'loadData' && n.properties.filePath.endsWith('UserProfile.vue'),
    );
    expect(loadData).toBeDefined();
    expect(loadData!.properties.isExported).toBe(true);
  });

  it('marks <script setup> top-level functions in PostList as exported', () => {
    const allFns = getNodesByLabelFull(result, 'Function');
    const selectPost = allFns.find(
      (n) => n.properties.name === 'selectPost' && n.properties.filePath.endsWith('PostList.vue'),
    );
    expect(selectPost).toBeDefined();
    expect(selectPost!.properties.isExported).toBe(true);
  });

  // Template event-handler CALLS --------------------------------------------

  it('emits CALLS edge from @click="handleSave" in UserProfile.vue template', () => {
    const calls = getRelationships(result, 'CALLS');
    const templateToSave = calls.filter(
      (e) =>
        e.sourceFilePath.endsWith('UserProfile.vue') &&
        e.target === 'handleSave' &&
        e.rel.reason === 'vue-template-callback',
    );
    expect(templateToSave.length).toBe(1);
  });

  it('emits BINDS_EVENT_HANDLER from onPostSelected to PostList (component event)', () => {
    const bindings = getRelationships(result, 'BINDS_EVENT_HANDLER');
    const toPostList = bindings.filter(
      (e) =>
        e.sourceFilePath.endsWith('App.vue') &&
        e.source === 'onPostSelected' &&
        e.targetFilePath.endsWith('PostList.vue') &&
        e.rel.reason === 'vue-event: @select',
    );
    expect(toPostList.length).toBe(1);
  });

  it('emits EMITS_EVENT from PostList.vue for emit("select")', () => {
    const emits = getRelationships(result, 'EMITS_EVENT');
    const postListEmit = emits.filter(
      (e) => e.sourceFilePath.endsWith('PostList.vue') && e.rel.reason === 'vue-emit: select',
    );
    expect(postListEmit.length).toBe(1);
  });

  // Template attribute-binding ACCESSES -------------------------------------

  it('emits ACCESSES edge for :userId="currentUserId" in App.vue template', () => {
    const accesses = getRelationships(result, 'ACCESSES');
    const attrAccess = accesses.filter(
      (e) =>
        e.sourceFilePath.endsWith('App.vue') &&
        e.target === 'currentUserId' &&
        e.rel.reason === 'vue-template-attribute',
    );
    expect(attrAccess.length).toBe(1);
  });

  it('emits ACCESSES edge for :posts="allPosts" in App.vue template', () => {
    const accesses = getRelationships(result, 'ACCESSES');
    const attrAccess = accesses.filter(
      (e) =>
        e.sourceFilePath.endsWith('App.vue') &&
        e.target === 'allPosts' &&
        e.rel.reason === 'vue-template-attribute',
    );
    expect(attrAccess.length).toBe(1);
  });

  // File nodes ---------------------------------------------------------------

  it('creates File nodes for .vue files', () => {
    const files = getNodesByLabel(result, 'File');
    expect(files.some((f) => f.endsWith('UserProfile.vue'))).toBe(true);
    expect(files.some((f) => f.endsWith('PostList.vue'))).toBe(true);
    expect(files.some((f) => f.endsWith('App.vue'))).toBe(true);
  });
});

// ─── Options API (`<script lang="ts">` + defineComponent) ──────────────────

describe('Vue Options API (defineComponent)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(VUE_SCOPE_FIXTURES, 'vue-options-api'), () => {});
  }, 60000);

  // Symbol extraction --------------------------------------------------------

  it('extracts Method nodes from methods block', () => {
    const methods = getNodesByLabel(result, 'Method');
    expect(methods).toContain('addTodo');
    expect(methods).toContain('toggleItem');
    expect(methods).toContain('clearDone');
    expect(methods).toContain('increment');
    expect(methods).toContain('decrement');
    expect(methods).toContain('reset');
  });

  // Non-setup scripts should not be implicitly exported ----------------------

  it('does not mark non-setup <script> methods as implicitly exported', () => {
    const allFns = getNodesByLabelFull(result, 'Function');
    const addTodo = allFns.find(
      (n) => n.properties.name === 'addTodo' && n.properties.filePath.endsWith('TodoList.vue'),
    );
    if (addTodo !== undefined) {
      expect(addTodo.properties.isExported).toBe(false);
    }
  });

  // Template event-handler CALLS --------------------------------------------

  it('emits CALLS edge from @keyup.enter="addTodo" in TodoList.vue template', () => {
    const calls = getRelationships(result, 'CALLS');
    const templateToAdd = calls.filter(
      (e) =>
        e.sourceFilePath.endsWith('TodoList.vue') &&
        e.target === 'addTodo' &&
        e.rel.reason === 'vue-template-callback',
    );
    expect(templateToAdd.length).toBe(1);
  });

  // File nodes ---------------------------------------------------------------

  it('creates File nodes for Options API .vue files', () => {
    const files = getNodesByLabel(result, 'File');
    expect(files.some((f) => f.endsWith('TodoList.vue'))).toBe(true);
    expect(files.some((f) => f.endsWith('Counter.vue'))).toBe(true);
  });
});

// ─── Cross-file: composables + class models ─────────────────────────────────

describe('Vue cross-file component events', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(VUE_SCOPE_FIXTURES, 'vue-cross-file'), () => {});
  }, 60000);

  // Template event-handler CALLS --------------------------------------------

  it('emits BINDS_EVENT_HANDLER from onUserLoaded to UserCard (component event)', () => {
    const bindings = getRelationships(result, 'BINDS_EVENT_HANDLER');
    const toUserCard = bindings.filter(
      (e) =>
        e.sourceFilePath.endsWith('App.vue') &&
        e.source === 'onUserLoaded' &&
        e.targetFilePath.endsWith('UserCard.vue') &&
        e.rel.reason === 'vue-event: @loaded',
    );
    expect(toUserCard.length).toBe(1);
  });

  it('emits EMITS_EVENT from UserCard.vue for emit("loaded")', () => {
    const emits = getRelationships(result, 'EMITS_EVENT');
    const userCardEmit = emits.filter(
      (e) => e.sourceFilePath.endsWith('UserCard.vue') && e.rel.reason === 'vue-emit: loaded',
    );
    expect(userCardEmit.length).toBe(1);
  });

  // File nodes ---------------------------------------------------------------

  it('creates File nodes for .vue components', () => {
    const files = getNodesByLabel(result, 'File');
    expect(files.some((f) => f.endsWith('UserCard.vue'))).toBe(true);
    expect(files.some((f) => f.endsWith('PostCard.vue'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// F90 — dual-script merge (<script> + <script setup>)
// ---------------------------------------------------------------------------

describe('F90 — dual-script (<script> + <script setup>)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(VUE_SCOPE_FIXTURES, 'vue-dual-script'), () => {});
  }, 60000);

  it('includes symbols from both the non-setup and setup blocks', () => {
    const funcs = getNodesByLabel(result, 'Function');
    expect(funcs).toContain('legacySetup');
    expect(funcs).toContain('setupInit');
  });
});

// ---------------------------------------------------------------------------
// F92 — JS-lang script block (<script lang="js">)
// ---------------------------------------------------------------------------

describe('F92 — JS-lang script block', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(VUE_SCOPE_FIXTURES, 'vue-js-lang'), () => {});
  }, 60000);

  it('parses <script lang="js"> content and finds functions', () => {
    const funcs = getNodesByLabel(result, 'Function');
    expect(funcs).toContain('greet');
  });
});
