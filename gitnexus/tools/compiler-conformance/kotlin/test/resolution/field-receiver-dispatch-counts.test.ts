import * as matrixApi from '../../../support/fixtures.js';
import {
  registerFieldDispatch,
  type Fixture,
} from '../../../../../test/helpers/field-receiver-dispatch.js';
const FIXTURES: Fixture[] = [
  {
    language: 'Kotlin',
    files: {
      'Repo.kt': `package probe
        interface Repo { fun save(u: String) }`,
      'SubRepo.kt': `package probe
        interface SubRepo : Repo`,
      'BaseRepo.kt': `package probe
        abstract class BaseRepo : Repo`,
      'UserRepo.kt': `package probe
        class UserRepo : Repo { override fun save(u: String) {} }`,
      'MockRepo.kt': `package probe
        class MockRepo : Repo { override fun save(u: String) {} }`,
      'SubImpl.kt': `package probe
        class SubImpl : SubRepo { override fun save(u: String) {} }`,
      'BaseImpl.kt': `package probe
        class BaseImpl : BaseRepo() { override fun save(u: String) {} }`,
      'Service.kt': `package probe
        class Service(private val repo: Repo) {
          fun runField(u: String) { this.repo.save(u); this.repo.save(u) }
          fun runParam(r: Repo, u: String) { r.save(u); r.save(u) }
        }`,
    },
    targets: ['BaseImpl.kt', 'MockRepo.kt', 'Repo.kt', 'SubImpl.kt', 'UserRepo.kt'],
    edgesPerTarget: 2,
  },
];

const { it } = matrixApi;
registerFieldDispatch({ ...matrixApi, register: ({ title, run }) => it(title, run) }, FIXTURES);
