import { afterAll, beforeAll, describe, expect, it } from '../../../support/fixtures.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runPipelineFromRepo } from '../../../../../dist/core/ingestion/pipeline.js';

describe('C++ qualified callee collisions', () => {
  let root: string;
  let result: Awaited<ReturnType<typeof runPipelineFromRepo>>;
  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cpp-callee-collisions-'));
    await fs.writeFile(
      path.join(root, 'lib.h'),
      `
struct FreeProduct { void m(); };
struct MemberProduct { void m(); };
struct Factory { MemberProduct get() { return MemberProduct(); } };
inline FreeProduct get() { return FreeProduct(); }
namespace real { struct AliasProduct { void m(); }; AliasProduct make(); }
namespace handle { struct WrongProduct { void m(); }; WrongProduct make(); }
`,
    );
    await fs.writeFile(
      path.join(root, 'main.cpp'),
      `
#include "lib.h"
void bound() { auto x = get(); x.m(); }
void inlined() { get().m(); }
namespace client {
namespace handle = real;
void alias_inline() { handle::make().m(); }
void alias_bound() { auto x = handle::make(); x.m(); }
}
void block_inline() { namespace handle = real; handle::make().m(); }
void block_bound() { namespace handle = real; auto x = handle::make(); x.m(); }
void explicit_global() { namespace handle = real; ::handle::make().m(); }
void actual_namespace() { handle::make().m(); }
`,
    );
    result = await runPipelineFromRepo(root, () => {}, {});
  }, 120000);
  afterAll(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
  });
  function owners(caller: string): string[] {
    const edges = [...result.graph.iterRelationships()];
    return edges
      .filter(
        (edge) =>
          edge.type === 'CALLS' &&
          result.graph.getNode(edge.sourceId)?.properties.name === caller &&
          result.graph.getNode(edge.targetId)?.properties.name === 'm',
      )
      .map((edge) => {
        const owner = edges.find(
          (candidate) => candidate.type === 'HAS_METHOD' && candidate.targetId === edge.targetId,
        );
        return String(owner && result.graph.getNode(owner.sourceId)?.properties.name);
      })
      .sort();
  }
  it.each(['bound', 'inlined'])('%s keeps the free function return type', (caller) => {
    expect(owners(caller)).toEqual(['FreeProduct']);
  });
  it.each(['alias_inline', 'alias_bound', 'block_inline', 'block_bound'])(
    '%s uses the visible alias and never borrows the hidden namespace factory',
    (caller) => {
      expect(owners(caller)).toEqual(['AliasProduct']);
    },
  );
  it.each(['actual_namespace', 'explicit_global'])(
    '%s uses the global namespace factory',
    (caller) => {
      expect(owners(caller)).toEqual(['WrongProduct']);
    },
  );
});

describe('C++ out-of-class method definition vs free function collision (#4562)', () => {
  let root: string;
  let result: Awaited<ReturnType<typeof runPipelineFromRepo>>;
  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cpp-out-of-class-4562-'));
    await fs.writeFile(
      path.join(root, 'free_header.h'),
      `
struct HeaderAdmin { int save() { return 9; } };
struct HeaderUser { int save() { return 2; } };
struct HeaderFoo {
  HeaderUser u;
  HeaderUser choose();
};
HeaderAdmin choose();
namespace hns {
  struct HNsFoo {
    HeaderUser u;
    HeaderUser nsChoose();
  };
  HeaderAdmin nsChoose();
}
`,
    );
    await fs.writeFile(
      path.join(root, 'main.cpp'),
      `
#include "free_header.h"
struct User {
  int save() { return 1; }
};
struct Admin {
  int save() { return 7; }
};
struct Foo {
  User u;
  User pick();
  User* pickPtr();
};
Admin pick() { return Admin{}; }
User Foo::pick() { return u; }
Admin* pickPtr() { static Admin a; return &a; }
User* Foo::pickPtr() { return &u; }

namespace ns {
  struct NsFoo {
    User u;
    User nsPick();
  };
  Admin nsPick() { return Admin{}; }
  int runInNs() {
    NsFoo f;
    int a = nsPick().save();
    int b = f.nsPick().save();
    return a + b;
  }
}
User ns::NsFoo::nsPick() { return u; }

HeaderAdmin choose() { return HeaderAdmin{}; }
HeaderUser HeaderFoo::choose() { return u; }
HeaderUser hns::HNsFoo::nsChoose() { return u; }

int run() {
  Foo f;
  int a = pick().save();
  int b = f.pick().save();
  return a + b;
}

int runPtr() {
  Foo f;
  int a = pickPtr()->save();
  int b = f.pickPtr()->save();
  return a + b;
}

int runNamespace() {
  hns::HNsFoo f;
  int a = hns::nsChoose().save();
  int b = f.nsChoose().save();
  return a + b;
}

int runHeader() {
  HeaderFoo f;
  int a = choose().save();
  int b = f.choose().save();
  return a + b;
}
`,
    );
    result = await runPipelineFromRepo(root, () => {}, {});
  }, 120000);
  afterAll(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  function callsFrom(caller: string): string[] {
    const edges = [...result.graph.iterRelationships()];
    return edges
      .filter(
        (edge) =>
          edge.type === 'CALLS' && result.graph.getNode(edge.sourceId)?.properties.name === caller,
      )
      .map((edge) => {
        const target = result.graph.getNode(edge.targetId);
        const owner = edges.find(
          (candidate) => candidate.type === 'HAS_METHOD' && candidate.targetId === edge.targetId,
        );
        const targetName = String(target?.properties.name);
        if (owner !== undefined) {
          const ownerName = result.graph.getNode(owner.sourceId)?.properties.name;
          return `${ownerName}.${targetName}`;
        }
        return targetName;
      })
      .sort();
  }

  it('links both pick().save() -> Admin.save and f.pick().save() -> User.save alongside free pick()', () => {
    expect(callsFrom('run')).toEqual(['Admin.save', 'Foo.pick', 'User.save', 'pick']);
  });

  it('keeps pointer-return pickPtr()->save() -> Admin.save separate from Foo::pickPtr()', () => {
    expect(callsFrom('runPtr')).toEqual(['Admin.save', 'Foo.pickPtr', 'User.save', 'pickPtr']);
  });

  it('isolates out-of-class User ns::NsFoo::nsPick() and hns::HNsFoo::nsChoose() from free functions', () => {
    expect(callsFrom('runInNs')).toEqual(['Admin.save', 'NsFoo.nsPick', 'User.save', 'nsPick']);
    expect(callsFrom('runNamespace')).toEqual([
      'HNsFoo.nsChoose',
      'HeaderAdmin.save',
      'HeaderUser.save',
      'nsChoose',
    ]);
  });

  it('keeps cross-header choose() vs HeaderFoo::choose() resolution intact', () => {
    expect(callsFrom('runHeader')).toEqual([
      'HeaderAdmin.save',
      'HeaderFoo.choose',
      'HeaderUser.save',
      'choose',
    ]);
  });
});
