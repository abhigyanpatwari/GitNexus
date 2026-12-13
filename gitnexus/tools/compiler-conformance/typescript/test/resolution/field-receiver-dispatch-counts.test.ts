import * as matrixApi from '../../../support/fixtures.js';
import {
  registerFieldDispatch,
  type Fixture,
} from '../../../../../test/helpers/field-receiver-dispatch.js';
const FIXTURES: Fixture[] = [
  {
    language: 'TypeScript',
    files: {
      'repo.ts': `export interface Repo { save(u: string): void; }`,
      'sub-repo.ts': `import { Repo } from './repo';
        export interface SubRepo extends Repo {}`,
      'base-repo.ts': `import { Repo } from './repo';
        export abstract class BaseRepo implements Repo { abstract save(u: string): void; }`,
      'user-repo.ts': `import { Repo } from './repo';
        export class UserRepo implements Repo { save(u: string): void {} }`,
      'mock-repo.ts': `import { Repo } from './repo';
        export class MockRepo implements Repo { save(u: string): void {} }`,
      'sub-impl.ts': `import { SubRepo } from './sub-repo';
        export class SubImpl implements SubRepo { save(u: string): void {} }`,
      'values.ts': `interface Base { value: string }
        interface Refined extends Base { value: 'ready' }
        class Concrete implements Refined { value: 'ready' = 'ready' }
        interface Holder { model: Base }
        export function readValue(holder: Holder) { return holder.model.value; }
        export const value = readValue({ model: new Concrete() });`,
      'base-impl.ts': `import { BaseRepo } from './base-repo';
        export class BaseImpl extends BaseRepo { save(u: string): void {} }`,
      'service.ts': `import { Repo } from './repo';
        export class Service {
          private repo: Repo;
          constructor(repo: Repo) { this.repo = repo; }
          runField(u: string): void { this.repo.save(u); this.repo.save(u); }
          runParam(r: Repo, u: string): void { r.save(u); r.save(u); }
        }`,
    },
    targets: ['base-impl.ts', 'mock-repo.ts', 'repo.ts', 'sub-impl.ts', 'user-repo.ts'],
    edgesPerTarget: 2,
  },
];

const { it } = matrixApi;
registerFieldDispatch(
  { ...matrixApi, register: ({ title, run }) => it(title, run) },
  FIXTURES,
  (result) => {
    const { expect, getRelationships } = matrixApi;
    it('follows a redeclared interface field through to its concrete implementation', () => {
      const targets = getRelationships(result(), 'ACCESSES')
        .filter((edge) => edge.source === 'readValue' && edge.target === 'value')
        .map((edge) => [edge.rel.targetId, edge.rel.reason])
        .sort();
      expect(targets).toEqual([
        ['Property:values.ts:Base.value', 'global'],
        ['Property:values.ts:Concrete.value', 'interface-dispatch'],
      ]);
    });
  },
);
