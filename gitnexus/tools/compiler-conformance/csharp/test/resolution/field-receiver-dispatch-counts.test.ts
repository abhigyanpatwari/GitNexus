import * as matrixApi from '../../../support/fixtures.js';
import {
  registerFieldDispatch,
  type Fixture,
} from '../../../../../test/helpers/field-receiver-dispatch.js';
const FIXTURES: Fixture[] = [
  {
    language: 'C#',
    files: {
      'IRepo.cs': `namespace Probe;
        public interface IRepo { void Save(string u); }`,
      'ISubRepo.cs': `namespace Probe;
        public interface ISubRepo : IRepo {}`,
      'BaseRepo.cs': `namespace Probe;
        public abstract class BaseRepo : IRepo { public abstract void Save(string u); }`,
      'UserRepo.cs': `namespace Probe;
        public class UserRepo : IRepo { public void Save(string u) {} }`,
      'MockRepo.cs': `namespace Probe;
        public class MockRepo : IRepo { public void Save(string u) {} }`,
      'SubImpl.cs': `namespace Probe;
        public class SubImpl : ISubRepo { public void Save(string u) {} }`,
      'BaseImpl.cs': `namespace Probe;
        public class BaseImpl : BaseRepo { public override void Save(string u) {} }`,
      'Service.cs': `namespace Probe;
        public class Service {
          private IRepo repo;
          public void RunField(string u) { this.repo.Save(u); this.repo.Save(u); }
          public void RunParam(IRepo r, string u) { r.Save(u); r.Save(u); }
        }`,
    },
    targets: ['BaseImpl.cs', 'IRepo.cs', 'MockRepo.cs', 'SubImpl.cs', 'UserRepo.cs'],
    edgesPerTarget: 1,
  },
];

const { it } = matrixApi;
registerFieldDispatch({ ...matrixApi, register: ({ title, run }) => it(title, run) }, FIXTURES);
