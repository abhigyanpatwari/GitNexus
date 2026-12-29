import { describe, expect, it } from '../../../support/fixtures.js';
import { parseFilesWithWorkers } from '../../../support/worker.js';

describe('qualified class lookups', () => {
  it('derives canonical dot-separated names from namespaces, packages, and modules', async () => {
    const { model } = await parseFilesWithWorkers([
      {
        path: 'src/Services/User.cs',
        content: 'namespace Services.Auth;\npublic class User {}\n',
      },
      {
        path: 'src/Data/User.cs',
        content: 'namespace Data.Auth;\npublic class User {}\n',
      },

      {
        path: 'lib/admin/user.rb',
        content: 'module Admin\n  class User\n  end\nend\n',
      },
    ]);

    const userMatches = model.types.lookupClassByName('User');
    expect(userMatches).toHaveLength(3);
    expect(userMatches.map((match) => match.qualifiedName).sort()).toEqual(
      ['Admin.User', 'Data.Auth.User', 'Services.Auth.User'].sort(),
    );

    const servicesUser = model.types.lookupClassByQualifiedName('Services.Auth.User');
    expect(servicesUser).toHaveLength(1);
    expect(servicesUser[0].filePath).toBe('src/Services/User.cs');
    expect(servicesUser[0].qualifiedName).toBe('Services.Auth.User');

    const dataUser = model.types.lookupClassByQualifiedName('Data.Auth.User');
    expect(dataUser).toHaveLength(1);
    expect(dataUser[0].filePath).toBe('src/Data/User.cs');

    const rubyUser = model.types.lookupClassByQualifiedName('Admin.User');
    expect(rubyUser).toHaveLength(1);
    expect(rubyUser[0].qualifiedName).toBe('Admin.User');
  });
});
