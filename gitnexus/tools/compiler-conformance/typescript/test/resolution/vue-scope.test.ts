import { vueProvider } from '../../../../../dist/core/ingestion/languages/vue.js';
import { extractParsedFile } from '../../../../../dist/core/ingestion/scope-extractor-bridge.js';
import { decodeReceiverChain } from '../../../../../dist/core/ingestion/utils/receiver-chain-codec.js';
import path from 'node:path';
import {
  beforeAll,
  describe,
  expect,
  getNodesByLabel,
  getRelationships,
  it,
  runPipelineFromRepo,
  useFixture,
  type PipelineResult,
} from '../../../support/fixtures.js';
import { readFileSync } from 'node:fs';

describe('Vue object literal receivers', () => {
  const result = useFixture(
    'vue-object-literal-this',
    {
      'Widget.vue': `<script setup lang="ts">
const object = {
  inner() {},
  closer() { const go = () => this.inner(); go(); },
  isolated() { function nested() { this.inner(); } nested(); },
};
</script>`,
    },
    { skipDerivedGraphPhases: true, workerPoolSize: 1 },
  );

  it('inherits this only through the nested arrow function', () => {
    const callers = [...result().graph.iterRelationshipsByType('CALLS')]
      .filter((edge) => edge.targetId === 'Method:Widget.vue:object.inner')
      .map((edge) => edge.sourceId.split('@')[0]);
    expect(callers).toEqual(['Function:Widget.vue:object.closer.go']);
  });
});

describe('ordinary overloads in Vue scripts', () => {
  const calls = `import { Api } from './api';
export function text(api: Api) { return api.pick('word'); }
export function num(api: Api) { return api.pick(3); }
export function invalid(api: Api) { return api.pick(true); }`;
  const result = useFixture(
    'vue-member-overloads',
    {
      'api.ts':
        'export class Api { pick(value: string): string; pick(value: number): number; pick(value: string | number) { return value; } }',
      'Call.vue': `<script lang="ts">
${calls}
</script>`,
      'control.ts': calls,
    },
    { skipDerivedGraphPhases: true, workerPoolSize: 1 },
  );
  it('resolves valid overloads to their implementation and rejects an incompatible argument', () => {
    const edges = [...result().graph.iterRelationshipsByType('CALLS')];
    for (const file of ['control.ts', 'Call.vue']) {
      for (const caller of ['text', 'num', 'invalid']) {
        const targets = edges
          .filter((edge) => edge.sourceId === 'Function:' + file + ':' + caller)
          .map((edge) => edge.targetId);
        expect(targets, file + ':' + caller).toEqual(
          caller === 'invalid' ? [] : ['Method:api.ts:Api.pick#1'],
        );
      }
    }
  });
});

for (const strictNullChecks of [false, true]) {
  describe(`Vue overloads with strictNullChecks=${strictNullChecks}`, () => {
    const calls = `import { Api } from './api';
export function nil(api: Api) { return api.pick(null); }
export function absent(api: Api) { return api.pick(undefined); }
export function text(api: Api) { return api.pick('word'); }`;
    const result = useFixture(
      'vue-null-overloads-' + strictNullChecks,
      {
        'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, strictNullChecks } }),
        'api.ts':
          'export class Api { pick(value: string): string; pick(value: number): number; pick(value: string | number) { return value; } }',
        'Call.vue': `<script lang="ts">\n${calls}\n</script>`,
        'control.ts': calls,
      },
      { skipDerivedGraphPhases: true, workerPoolSize: 1 },
    );
    it('uses the same nullability as an ordinary TypeScript file in the project', () => {
      const edges = [...result().graph.iterRelationshipsByType('CALLS')];
      for (const file of ['control.ts', 'Call.vue']) {
        const sources = edges
          .filter(
            (edge) =>
              edge.targetId === 'Method:api.ts:Api.pick#1' &&
              edge.sourceId.startsWith('Function:' + file + ':'),
          )
          .map((edge) => edge.sourceId.slice(edge.sourceId.lastIndexOf(':') + 1))
          .sort();
        expect(sources, file).toEqual(strictNullChecks ? ['text'] : ['absent', 'nil', 'text']);
      }
    });
  });
}

describe('inherited method resolution in Vue scripts', () => {
  const interfaces = readFileSync(
    new URL(
      '../../../../../test/fixtures/compiler-conformance/typescript-interface-contracts/index.ts',
      import.meta.url,
    ),
    'utf8',
  );
  const result = useFixture(
    'vue-inherited-methods',
    {
      'plain.ts': interfaces,
      'Typed.vue': `<script lang="ts">\n${interfaces}</script>`,
      'Tsx.vue': `<script lang="tsx">\n${interfaces}</script>`,
    },
    { skipDerivedGraphPhases: true, workerPoolSize: 1 },
  );

  it('selects the compiler declaration for both orders of the same interface bases', () => {
    const { graph } = result();
    const calls = [...graph.iterRelationshipsByType('CALLS')].filter(
      (edge) => edge.reason !== 'interface-dispatch',
    );
    const overrides = [...graph.iterRelationshipsByType('METHOD_OVERRIDES')];
    for (const file of ['plain.ts', 'Typed.vue', 'Tsx.vue']) {
      const suffix = file === 'plain.ts' ? '#1' : '';
      for (const [caller, derived, owner] of [
        ['first', 'Joined', 'TextReader'],
        ['second', 'Flipped', 'Reader'],
      ]) {
        const expected = [`Method:${file}:${owner}.read${suffix}`];
        expect(
          calls.filter((e) => e.sourceId === `Function:${file}:${caller}`).map((e) => e.targetId),
        ).toEqual(expected);
        expect(
          overrides
            .filter((e) => e.sourceId === `Interface:${file}:${derived}`)
            .map((e) => e.targetId),
        ).toEqual(expected);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// VUE-01: Array indexed element receiver resolution (repos[0].save())
// ---------------------------------------------------------------------------

describe('Vue array indexed element resolution (VUE-01)', () => {
  const files = {
    'models.ts': `export class User {
    save(): void {}
}

export class Address {
    save(): void {}
}

export class Store { users: User[] = [new User()]; }

export interface Box<T> {
    marker?: T;
    [index: number]: Address;
}

export class Decoy {
    static save(): void {}
}
`,
    'App.vue': `<script setup lang="ts">
import { User, Address, Decoy, type Box } from './models';

function processUsers(repos: User[]) {
  repos[0].save();
}

function processBox(box: Box<User>) {
  box[0].save();
}

function invalidIndices(repos: User[], key: string) {
  // @ts-expect-error An array does not accept a boolean index.
  repos[true].save();
  // @ts-expect-error This key does not name an array member.
  repos["absent"].save();
  // @ts-expect-error A string variable need not contain an array index.
  repos[key].save();
}

function processUntyped(repos: any[]) {
  repos[0].save();
}
</script>

<template>
  <div>App</div>
</template>
`,
    'FromJs.vue': `<script lang="js">
import { Store } from './models';

export function jsGood() {
  const store = new Store();
  store.users[0].save();
}

export function jsBad() {
  const store = new Store();
  // @ts-expect-error An array does not accept a boolean index.
  store.users[true].save();
}
</script>`,
  };
  const getResult = useFixture('vue-array-index', files);

  it('retains the invalid index refusal in direct SFC extraction', () => {
    const parsed = extractParsedFile(vueProvider, files['FromJs.vue'], 'FromJs.vue');
    const saves = parsed?.referenceSites.filter(
      (site) => site.kind === 'call' && site.name === 'save',
    );
    expect(saves?.map((site) => decodeReceiverChain(site.receiverChain)?.truncated)).toEqual([
      false,
      true,
    ]);
  });

  it('resolves repos[0].save() to User.save with no decoy edges', () => {
    const calls = getRelationships(getResult(), 'CALLS').filter((e) => e.source === 'processUsers');
    expect(calls).toHaveLength(1);
    expect(calls[0].target).toBe('save');
    expect(calls[0].targetFilePath).toBe('models.ts');
    expect(calls[0].rel.targetId).toContain('User.save');
  });

  it('does not emit spurious edges to Address.save or Decoy.save from array callers', () => {
    const calls = getRelationships(getResult(), 'CALLS').filter((e) => e.source === 'processUsers');
    for (const call of calls) {
      expect(call.rel.targetId).not.toContain('Address.save');
      expect(call.rel.targetId).not.toContain('Decoy.save');
    }
  });

  it('does not use a generic argument as the result of a custom index signature', () => {
    const calls = getRelationships(getResult(), 'CALLS').filter((e) => e.source === 'processBox');
    const targets = calls.map((edge) => edge.rel.targetId);
    expect([[], ['Method:models.ts:Address.save#0']]).toContainEqual(targets);
  });

  it('leaves invalid array indices unresolved', () => {
    const calls = getRelationships(getResult(), 'CALLS').filter(
      (e) => e.source === 'invalidIndices',
    );
    expect(calls).toHaveLength(0);
  });

  it('checks the index in JavaScript SFCs with a typed array field', () => {
    const calls = getRelationships(getResult(), 'CALLS').filter((edge) => edge.target === 'save');
    expect(
      calls.filter((edge) => edge.source === 'jsGood').map((edge) => edge.rel.targetId),
    ).toEqual(['Method:models.ts:User.save#0']);
    expect(calls.filter((edge) => edge.source === 'jsBad')).toHaveLength(0);
  });

  it('leaves untyped array receiver with no call edge to User.save', () => {
    const calls = getRelationships(getResult(), 'CALLS').filter(
      (e) => e.source === 'processUntyped',
    );
    expect(calls).toHaveLength(0);
  });
});

const VUE_SCOPE_FIXTURES = path.resolve(
  import.meta.dirname,
  '../../../../../test/fixtures/vue-scope',
);

describe('Vue Composition API (<script setup>)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(
      path.join(VUE_SCOPE_FIXTURES, 'vue-composition-api'),
      () => {},
    );
  }, 60000);

  it('extracts Function nodes from .ts utility files', () => {
    const fns = getNodesByLabel(result, 'Function');
    expect(fns).toContain('formatUser');
    expect(fns).toContain('formatPost');
    expect(fns).toContain('fetchUser');
    expect(fns).toContain('fetchPosts');
    expect(fns).toContain('saveUser');
  });

  it('extracts Interface nodes from .ts files', () => {
    const ifaces = getNodesByLabel(result, 'Interface');
    expect(ifaces).toContain('User');
    expect(ifaces).toContain('Post');
  });

  // Import resolution --------------------------------------------------------

  it('resolves value imports from UserProfile.vue to types.ts', () => {
    const imports = getRelationships(result, 'IMPORTS');
    // File-level IMPORTS edge: multiple imported symbols collapse to one edge.
    const vueToTypes = imports.filter(
      (e) => e.sourceFilePath.endsWith('UserProfile.vue') && e.targetFilePath.endsWith('types.ts'),
    );
    expect(vueToTypes.length).toBe(1);
  });

  it('resolves value imports from UserProfile.vue to api.ts', () => {
    const imports = getRelationships(result, 'IMPORTS');
    // File-level IMPORTS edge: multiple imported symbols collapse to one edge.
    const vueToApi = imports.filter(
      (e) => e.sourceFilePath.endsWith('UserProfile.vue') && e.targetFilePath.endsWith('api.ts'),
    );
    expect(vueToApi.length).toBe(1);
  });

  // CALLS edges --------------------------------------------------------------

  it('emits CALLS edge from <script setup> to imported formatUser', () => {
    const calls = getRelationships(result, 'CALLS');
    const toFormatUser = calls.filter(
      (e) => e.sourceFilePath.endsWith('UserProfile.vue') && e.target === 'formatUser',
    );
    expect(toFormatUser.length).toBe(1);
  });

  it('emits CALLS edge from <script setup> to imported fetchUser', () => {
    const calls = getRelationships(result, 'CALLS');
    const toFetchUser = calls.filter(
      (e) => e.sourceFilePath.endsWith('UserProfile.vue') && e.target === 'fetchUser',
    );
    expect(toFetchUser.length).toBe(1);
  });

  it('emits CALLS edge from <script setup> to imported saveUser', () => {
    const calls = getRelationships(result, 'CALLS');
    const toSaveUser = calls.filter(
      (e) => e.sourceFilePath.endsWith('UserProfile.vue') && e.target === 'saveUser',
    );
    expect(toSaveUser.length).toBe(1);
  });

  it('emits CALLS edge from PostList.vue to formatPost', () => {
    const calls = getRelationships(result, 'CALLS');
    const toFormatPost = calls.filter(
      (e) => e.sourceFilePath.endsWith('PostList.vue') && e.target === 'formatPost',
    );
    expect(toFormatPost.length).toBe(1);
  });
});

describe('Vue Options API (defineComponent)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(VUE_SCOPE_FIXTURES, 'vue-options-api'), () => {});
  }, 60000);

  it('extracts utility functions from .ts file', () => {
    const fns = getNodesByLabel(result, 'Function');
    expect(fns).toContain('createTodo');
    expect(fns).toContain('toggleTodo');
    expect(fns).toContain('filterDone');
    expect(fns).toContain('filterPending');
  });

  it('extracts Interface node for Todo', () => {
    const ifaces = getNodesByLabel(result, 'Interface');
    expect(ifaces).toContain('Todo');
  });

  // Import resolution --------------------------------------------------------

  it('resolves value imports from TodoList.vue to utils.ts', () => {
    const imports = getRelationships(result, 'IMPORTS');
    // File-level IMPORTS edge: multiple imported symbols collapse to one edge.
    const vueToUtils = imports.filter(
      (e) => e.sourceFilePath.endsWith('TodoList.vue') && e.targetFilePath.endsWith('utils.ts'),
    );
    expect(vueToUtils.length).toBe(1);
  });

  // CALLS edges --------------------------------------------------------------

  it('emits CALLS edge from addTodo in TodoList.vue to createTodo', () => {
    const calls = getRelationships(result, 'CALLS');
    const toCreateTodo = calls.filter(
      (e) => e.sourceFilePath.endsWith('TodoList.vue') && e.target === 'createTodo',
    );
    expect(toCreateTodo.length).toBe(1);
  });

  it('emits CALLS edge from TodoList.vue to filterDone (computed doneCount)', () => {
    const calls = getRelationships(result, 'CALLS');
    const toFilterDone = calls.filter(
      (e) => e.sourceFilePath.endsWith('TodoList.vue') && e.target === 'filterDone',
    );
    expect(toFilterDone.length).toBe(1);
  });

  it('emits CALLS edge from TodoList.vue to filterPending (computed pendingTodos)', () => {
    const calls = getRelationships(result, 'CALLS');
    const toFilterPending = calls.filter(
      (e) => e.sourceFilePath.endsWith('TodoList.vue') && e.target === 'filterPending',
    );
    // Two call sites in the same file: `pendingTodos` and `clearDone`.
    expect(toFilterPending.length).toBe(2);
  });

  it('emits CALLS edge from clearDone to filterPending', () => {
    const calls = getRelationships(result, 'CALLS');
    const toClearDone = calls.filter(
      (e) => e.source === 'clearDone' && e.target === 'filterPending',
    );
    expect(toClearDone.length).toBe(1);
  });
});

describe('Vue cross-file composable and class resolution', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(VUE_SCOPE_FIXTURES, 'vue-cross-file'), () => {});
  }, 60000);

  // Symbol extraction --------------------------------------------------------

  it('extracts Class nodes from .ts model file', () => {
    const classes = getNodesByLabel(result, 'Class');
    expect(classes).toContain('UserModel');
    expect(classes).toContain('PostModel');
  });

  it('extracts Method nodes from UserModel', () => {
    const methods = getNodesByLabel(result, 'Method');
    expect(methods).toContain('isAdmin');
    expect(methods).toContain('displayName');
  });

  it('extracts Method nodes from PostModel', () => {
    const methods = getNodesByLabel(result, 'Method');
    expect(methods).toContain('summary');
    expect(methods).toContain('wordCount');
  });

  it('extracts composable functions from useUser.ts', () => {
    const fns = getNodesByLabel(result, 'Function');
    expect(fns).toContain('useUser');
    expect(fns).toContain('useUserList');
  });

  it('extracts composable function usePost from usePost.ts', () => {
    const fns = getNodesByLabel(result, 'Function');
    expect(fns).toContain('usePost');
  });

  // Import resolution --------------------------------------------------------

  it('resolves import from useUser.ts to models.ts (1 named export: UserModel)', () => {
    const imports = getRelationships(result, 'IMPORTS');
    const compToModel = imports.filter(
      (e) => e.sourceFilePath.endsWith('useUser.ts') && e.targetFilePath.endsWith('models.ts'),
    );
    expect(compToModel.length).toBe(1);
  });

  it('resolves import from UserCard.vue to useUser.ts (1 named export: useUser)', () => {
    const imports = getRelationships(result, 'IMPORTS');
    const vueToComp = imports.filter(
      (e) => e.sourceFilePath.endsWith('UserCard.vue') && e.targetFilePath.endsWith('useUser.ts'),
    );
    expect(vueToComp.length).toBe(1);
  });

  it('resolves import from App.vue to useUser.ts (1 named export: useUserList)', () => {
    const imports = getRelationships(result, 'IMPORTS');
    const appToComp = imports.filter(
      (e) => e.sourceFilePath.endsWith('App.vue') && e.targetFilePath.endsWith('useUser.ts'),
    );
    expect(appToComp.length).toBe(1);
  });

  it('resolves import from App.vue to models.ts (1 named export: UserModel)', () => {
    const imports = getRelationships(result, 'IMPORTS');
    const appToModel = imports.filter(
      (e) => e.sourceFilePath.endsWith('App.vue') && e.targetFilePath.endsWith('models.ts'),
    );
    expect(appToModel.length).toBe(1);
  });

  // CALLS edges --------------------------------------------------------------

  it('emits CALLS edge from UserCard.vue to useUser composable', () => {
    const calls = getRelationships(result, 'CALLS');
    const toUseUser = calls.filter(
      (e) => e.sourceFilePath.endsWith('UserCard.vue') && e.target === 'useUser',
    );
    expect(toUseUser.length).toBe(1);
  });

  it('emits CALLS edge from PostCard.vue to usePost composable', () => {
    const calls = getRelationships(result, 'CALLS');
    const toUsePost = calls.filter(
      (e) => e.sourceFilePath.endsWith('PostCard.vue') && e.target === 'usePost',
    );
    expect(toUsePost.length).toBe(1);
  });

  it('emits CALLS edge from App.vue to useUserList composable', () => {
    const calls = getRelationships(result, 'CALLS');
    const toUseUserList = calls.filter(
      (e) => e.sourceFilePath.endsWith('App.vue') && e.target === 'useUserList',
    );
    expect(toUseUserList.length).toBe(1);
  });

  it('emits CALLS edge from useUser.ts to UserModel constructor', () => {
    const calls = getRelationships(result, 'CALLS');
    const toUserModel = calls.filter(
      (e) => e.sourceFilePath.endsWith('useUser.ts') && e.target === 'UserModel',
    );
    expect(toUserModel.length).toBe(1);
  });

  it('does not currently emit CALLS edge to addUser returned from useUserList', () => {
    const calls = getRelationships(result, 'CALLS');
    const toAddUser = calls.filter(
      (e) => e.sourceFilePath.endsWith('App.vue') && e.target === 'addUser',
    );
    expect(toAddUser.length).toBe(0);
  });

  it('creates File nodes for the TypeScript composables and models', () => {
    const files = getNodesByLabel(result, 'File');
    expect(files.some((f) => f.endsWith('useUser.ts'))).toBe(true);
    expect(files.some((f) => f.endsWith('models.ts'))).toBe(true);
  });
});
