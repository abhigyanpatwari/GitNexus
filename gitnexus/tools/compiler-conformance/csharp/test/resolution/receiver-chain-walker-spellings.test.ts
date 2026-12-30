import * as matrixApi from '../../../support/fixtures.js';
import {
  registerReceiverChains,
  type LanguageCase,
} from '../../../../../test/helpers/receiver-chain-spellings.js';
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';
const CSHARP_MODELS = `using System.Threading.Tasks;

public class Address {
    public void Save() {}
}

public class User {
    public Address Address;
    public void Save() {}
}

public class Service {
    public User GetUser() { return new User(); }
    public async Task<User> GetUserAsync() { return new User(); }
    public User GetTyped<T>() { return new User(); }
}
`;

const CASES: readonly LanguageCase[] = [
  {
    language: SupportedLanguages.CSharp,
    files: {
      'Entry.cs': `using System.Threading.Tasks;
using Inventory = Vendor;
public class Row { public void Render() {} }
public class Table {
    public Task<Vendor.Row> LoadAsync() => null;
    public ValueTask<Vendor.Row> FindAsync() => default;
    public Task<Row> LocalAsync() => null;
    public Task<Missing.Row> AbsentAsync() => null;
    public Task<global::Vendor.Row> GlobalAsync() => null;
    public Task<Missing.Item> SuffixAsync() => null;
    public Task<Inventory.Row> AliasAsync() => null;
}
public class Caller {
    public async Task Load(Table t) { (await t.LoadAsync()).Render(); }
    public async Task Find(Table t) { (await t.FindAsync()).Render(); }
    public async Task Local(Table t) { (await t.LocalAsync()).Render(); }
    public async Task Absent(Table t) { (await t.AbsentAsync()).Render(); }
    public async Task Global(Table t) { (await t.GlobalAsync()).Render(); }
    public async Task Suffix(Table t) { (await t.SuffixAsync()).Render(); }
    public async Task Alias(Table t) { (await t.AliasAsync()).Render(); }
}
`,
      'Vendor.cs': `namespace Vendor { public class Row { public void Render() {} } }
namespace Other.Missing { public class Item { public void Render() {} } }`,
    },
    rows: [
      ...['Load', 'Find', 'Global', 'Alias'].map((source) => ({
        language: 'csharp',
        source,
        member: 'Render',
        targets: ['Method:Vendor.cs:Row.Render#0'],
        drops: [],
      })),
      {
        language: 'csharp',
        source: 'Local',
        member: 'Render',
        targets: ['Method:Entry.cs:Row.Render#0'],
        drops: [],
      },
      {
        language: 'csharp',
        source: 'Absent',
        member: 'Render',
        targets: [],
        drops: ['Entry.cs:17'],
      },
      {
        language: 'csharp',
        source: 'Suffix',
        member: 'Render',
        targets: [],
        drops: ['Entry.cs:19'],
      },
    ],
  },
  {
    language: SupportedLanguages.CSharp,
    files: {
      'Models.cs': CSHARP_MODELS,
      'Main.cs': `public class Caller {
    void ExplicitTypeArgs(Service svc) {
        svc.GetTyped<User>().Save();
    }
    void ExplicitTypeArgsThenField(Service svc) {
        svc.GetTyped<User>().Address.Save();
    }
    void NonNullAssert(Service svc) {
        svc!.GetUser().Save();
    }
    void OptionalChain(Service svc) {
        svc?.GetUser().Save();
    }
    void OptionalTypeArgs(Service svc) {
        svc?.GetTyped<User>().Save();
    }
    void OptionalField(User user) {
        user?.Address.Save();
    }
    void OptionalElement(User[] repos) {
        repos?[0].Save();
    }
    void IndexElement(User[] repos) {
        repos[0].Save();
    }
}
`,
    },
    rows: [
      {
        language: 'csharp',
        source: 'ExplicitTypeArgs',
        member: 'Save',
        targets: ['Method:Models.cs:User.Save#0'],
        drops: [],
      },
      {
        language: 'csharp',
        source: 'ExplicitTypeArgsThenField',
        member: 'Save',
        targets: ['Method:Models.cs:Address.Save#0'],
        drops: [],
      },
      {
        language: 'csharp',
        source: 'NonNullAssert',
        member: 'Save',
        targets: ['Method:Models.cs:User.Save#0'],
        drops: [],
      },
      {
        language: 'csharp',
        source: 'OptionalChain',
        member: 'Save',
        targets: ['Method:Models.cs:User.Save#0'],
        drops: [],
      },
      {
        language: 'csharp',
        source: 'OptionalTypeArgs',
        member: 'Save',
        targets: ['Method:Models.cs:User.Save#0'],
        drops: [],
      },
      {
        // Resolved before this change too, through the receiver-text cascade.
        // Pinned so the structural walk cannot regress it.
        language: 'csharp',
        source: 'OptionalField',
        member: 'Save',
        targets: ['Method:Models.cs:Address.Save#0'],
        drops: [],
      },
      {
        // An array-typed parameter (`User[] repos`) binds `User[]`, and the
        // index step peels it to the element type `User` (#4098).
        language: 'csharp',
        source: 'OptionalElement',
        member: 'Save',
        targets: ['Method:Models.cs:User.Save#0'],
        drops: [],
      },
      {
        language: 'csharp',
        source: 'IndexElement',
        member: 'Save',
        targets: ['Method:Models.cs:User.Save#0'],
        drops: [],
      },
    ],
  },
];

const { it } = matrixApi;
registerReceiverChains(
  { ...matrixApi, register: ({ title, run }) => it(title, run) },
  CASES,
  isLanguageAvailable,
);
