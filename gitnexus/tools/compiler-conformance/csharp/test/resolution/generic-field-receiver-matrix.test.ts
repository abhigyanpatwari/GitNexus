import * as matrixApi from '../../../support/fixtures.js';
import {
  registerGenericFields,
  type Case,
} from '../../../../../test/helpers/generic-field-receiver.js';
const CASES: readonly Case[] = [
  {
    name: 'csharp',
    file: 'A.cs',
    source: `
class User {}
interface IRepo<T> { void Save(T x); }
class UserRepo : IRepo<User> { public void Save(User x) {} }
interface IPlain { void Save(User x); }
class PlainRepo : IPlain { public void Save(User x) {} }
class GenericSvc {
  private IRepo<User> repo;
  public void RunGeneric(User u) { this.repo.Save(u); }
}
class ControlSvc {
  private IPlain plain;
  public void RunControl(User u) { this.plain.Save(u); }
}
`,
    rows: [
      {
        caller: 'RunControl',
        targets: ['Method:A.cs:IPlain.Save#1', 'Method:A.cs:PlainRepo.Save#1'],
        note: 'control',
      },
      {
        caller: 'RunGeneric',
        targets: ['Method:A.cs:IRepo.Save#1', 'Method:A.cs:UserRepo.Save#1'],
        note: '#2833: matches the control exactly, primary + fan-out',
        pairsWith: 'RunControl',
      },
    ],
  },
  {
    name: 'csharp-partial-generic-cross-file',
    file: 'RepoA.cs',
    source: `
partial class Repo<T> { public void Save(T x) {} }
`,
    extraFiles: {
      'RepoB.cs': `
partial class Repo<T> { public void Load(T x) {} }
`,
      'Svc.cs': `
class User {}
class Plain { public void Save(User x) {} }
class Svc {
  private Repo<User> repo;
  private Plain plain;
  public void RunPartial(User u) { this.repo.Save(u); }
  public void RunPartialControl(User u) { this.plain.Save(u); }
}
`,
    },
    rows: [
      {
        caller: 'RunPartialControl',
        targets: ['Method:Svc.cs:Plain.Save#1'],
        note: 'control',
      },
      {
        caller: 'RunPartial',
        targets: ['Method:RepoA.cs:Repo.Save#1'],
        note: 'NON-REGRESSION: a generic `partial class` split across two files, with the field in a third, resolves — and TWO defs are registered under the base name `Repo`. This is the row that ruled out "return only on exactly one base-name candidate": that rule would have deleted this edge. The base-name route keeps `findClassBindingInScope`\'s own single-match-or-decline behaviour instead, which the partial halves survive because neither pins template arguments.',
        pairsWith: 'RunPartialControl',
      },
    ],
  },
];

const { it } = matrixApi;
registerGenericFields({ ...matrixApi, register: ({ title, run }) => it(title, run) }, CASES);
