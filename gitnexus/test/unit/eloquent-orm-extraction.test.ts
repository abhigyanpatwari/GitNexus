import { describe, expect, it } from 'vitest';
import Parser from 'tree-sitter';
import PHP from 'tree-sitter-php';
import {
  composerApplicationKey,
  extractPhpOrmFileFacts,
  resolvePhpOrmQueries,
} from '../../src/core/ingestion/languages/php/eloquent-orm.js';
import { laravelConventionTableName } from '../../src/core/ingestion/languages/php/eloquent-table-name.js';
import {
  namespaceScopes,
  resolvePhpClassRef,
  scopeAt,
} from '../../src/core/ingestion/languages/php/namespace-scopes.js';

const parser = new Parser();
parser.setLanguage(PHP.php_only);

const parse = (source: string) => parser.parse(source);

const ROOT_COMPOSER = { allPaths: ['composer.json'] as const };

describe('extractPhpOrmFileFacts — scoped imports (not file-wide)', () => {
  it('does not treat a class import in namespace A as visible in namespace B', () => {
    const userModel = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class User extends Model {}
`),
      'app/Models/User.php',
    );
    const multiNsFile = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\A {
    use App\\Models\\User;
    use Illuminate\\Database\\Eloquent\\Model;
    class CallerA {
        public function ok() { User::where('x', 1); }
    }
    class Box extends Model { protected $table = 'a_table'; }
}
namespace App\\B {
    class CallerB {
        public function miss() { User::where('x', 1); }
    }
    class NotModel extends Model { protected $table = 'b_table'; }
    class CallerNotModel {
        public function miss() { NotModel::where('x', 1); }
    }
}
`),
      'app/MultiNs.php',
    );
    expect(userModel).not.toBeNull();
    expect(multiNsFile).not.toBeNull();
    // Namespace A's import resolves User::where; Namespace B's unimported User and Model do not.
    expect(multiNsFile!.querySites.map((s) => s.resolvedCalleeFqn)).toEqual([
      'app.models.user',
      'app.b.user',
      'app.b.notmodel',
    ]);
    const notModel = multiNsFile!.classRecords.find((r) => r.shortClassName === 'NotModel');
    expect(notModel?.extendsFqn).toBe('app.b.model');
    const resolved = resolvePhpOrmQueries([userModel!, multiNsFile!], ROOT_COMPOSER);
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.model).toBe('users');
    expect(resolved[0]?.lineNumber).toBe(5);
  });

  it('applies use aliases only to references declared after the use statement', () => {
    const otherModel = extractPhpOrmFileFacts(
      parse(`<?php
namespace Other;
use Illuminate\\Database\\Eloquent\\Model;
class User extends Model {}
`),
      'app/Other/User.php',
    )!;
    const mixedOrder = extractPhpOrmFileFacts(
      parse(`<?php
namespace App;
class Before {
    public function f() { User::where('id', 1); }
}
use Other\\User;
class After {
    public function g() { User::where('id', 1); }
}
`),
      'app/MixedOrder.php',
    )!;
    expect(mixedOrder.querySites.map((s) => s.resolvedCalleeFqn)).toEqual([
      'app.user',
      'other.user',
    ]);
    const resolved = resolvePhpOrmQueries([otherModel, mixedOrder], ROOT_COMPOSER);
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.lineNumber).toBe(7);
  });
});

describe('resolvePhpOrmQueries — cross-file model and facade', () => {
  it('resolves imported model alias, custom $table, convention table, and DB facade to one table', () => {
    const modelFacts = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class User extends Model {
    protected $table = 'app_users';
}
`),
      'app/Models/User.php',
    );
    const orderFacts = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class Order extends Model {}
`),
      'app/Models/Order.php',
    );
    const ctrlFacts = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use App\\Models\\User;
use App\\Models\\Order as ShopOrder;
use Illuminate\\Support\\Facades\\DB;
class OrderController {
    public function index() {
        User::where('active', 1)->first();
        User::create(['name' => 'a']);
        ShopOrder::find(1);
        DB::table('app_users')->select('id');
    }
}
`),
      'app/Http/OrderController.php',
    );
    const resolved = resolvePhpOrmQueries([modelFacts!, orderFacts!, ctrlFacts!], ROOT_COMPOSER);
    const tables = resolved.map((r) => ({ file: r.filePath, model: r.model, method: r.method }));
    expect(tables).toContainEqual({
      file: 'app/Http/OrderController.php',
      model: 'app_users',
      method: 'where',
    });
    expect(tables).toContainEqual({
      file: 'app/Http/OrderController.php',
      model: 'app_users',
      method: 'create',
    });
    expect(tables).toContainEqual({
      file: 'app/Http/OrderController.php',
      model: 'orders',
      method: 'find',
    });
    expect(tables).toContainEqual({
      file: 'app/Http/OrderController.php',
      model: 'app_users',
      method: 'table',
    });
  });

  it('recognizes Laravel global \\DB and unnamespaced DB facade alias, but not namespaced DB without use', () => {
    const namespaced = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
\\DB::table('users');
DB::table('local_ignored');
`),
      'app/Http/GlobalDb.php',
    )!;
    const globalNs = extractPhpOrmFileFacts(
      parse(`<?php
DB::table('global_users');
`),
      'routes/web.php',
    )!;
    const resolved = resolvePhpOrmQueries([namespaced, globalNs], ROOT_COMPOSER);
    expect(resolved.map((r) => ({ file: r.filePath, model: r.model }))).toEqual([
      { file: 'app/Http/GlobalDb.php', model: 'users' },
      { file: 'routes/web.php', model: 'global_users' },
    ]);
  });

  it('skips global DB::table and \\DB::table when the app declares a non-Laravel global DB class', () => {
    const customGlobalDb = extractPhpOrmFileFacts(
      parse(`<?php
class DB { public static function table($name) {} }
`),
      'app/Legacy/DB.php',
    )!;
    const callers = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
DB::table('ignored_local');
\\DB::table('ignored_global');
`),
      'app/Http/LegacyCaller.php',
    )!;
    const globalCaller = extractPhpOrmFileFacts(
      parse(`<?php
DB::table('ignored_root');
`),
      'routes/legacy.php',
    )!;
    const facadeCaller = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use Illuminate\\Support\\Facades\\DB;
DB::table('facade_users');
`),
      'app/Http/FacadeCaller.php',
    )!;
    const resolved = resolvePhpOrmQueries(
      [customGlobalDb, callers, globalCaller, facadeCaller],
      ROOT_COMPOSER,
    );
    expect(resolved.map((r) => ({ file: r.filePath, model: r.model }))).toEqual([
      { file: 'app/Http/FacadeCaller.php', model: 'facade_users' },
    ]);
  });

  it('accepts extends via imported Model alias', () => {
    const facts = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model as EloquentModel;
class Post extends EloquentModel { protected $table = 'posts'; }
`),
      'app/Models/Post.php',
    );
    expect(facts?.classRecords).toHaveLength(1);
    const resolved = resolvePhpOrmQueries(
      [
        facts!,
        extractPhpOrmFileFacts(
          parse(`<?php
namespace App\\Http;
use App\\Models\\Post;
class P { function x() { Post::where('a',1); } }
`),
          'app/Http/P.php',
        )!,
      ],
      ROOT_COMPOSER,
    );
    expect(resolved).toContainEqual(
      expect.objectContaining({ model: 'posts', method: 'where', orm: 'eloquent' }),
    );
  });
});

describe('resolvePhpOrmQueries — negatives', () => {
  it('skips non-Model class, wrong DB owner, and dynamic table', () => {
    const plain = extractPhpOrmFileFacts(
      parse(`<?php
namespace App;
class PlainUser {}
class PlainCaller { function x() { PlainUser::where('a', 1); } }
`),
      'app/PlainUser.php',
    );
    const badDb = extractPhpOrmFileFacts(
      parse(`<?php
namespace App;
use App\\Support\\FakeDb as DB;
class C { function x() { DB::table('t'); } }
`),
      'app/C.php',
    );
    const dynamic = extractPhpOrmFileFacts(
      parse(`<?php
namespace App;
use Illuminate\\Support\\Facades\\DB;
class D { function x($t) { DB::table($t); } }
`),
      'app/D.php',
    );
    const batch = [plain, badDb, dynamic].filter((f): f is NonNullable<typeof f> => f != null);
    const resolved = resolvePhpOrmQueries(batch, ROOT_COMPOSER);
    expect(resolved).toHaveLength(0);
  });

  it('does not treat query() or with() alone as executed queries', () => {
    const facts = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use App\\Models\\User;
class Q {
  function a() { User::query(); }
  function b() { User::with('posts'); }
}
`),
      'app/Http/Q.php',
    );
    const model = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class User extends Model { protected $table = 'users'; }
`),
      'app/Models/User.php',
    );
    expect(facts?.querySites ?? []).toHaveLength(0);
    expect(resolvePhpOrmQueries([model!, facts!], ROOT_COMPOSER)).toHaveLength(0);
  });

  it('omits models with unknown $table or explicit $connection', () => {
    const dynamicTable = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class User extends Model { protected $table = self::TBL; }
`),
      'apps/a/Models/User.php',
    );
    const customConn = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class Order extends Model { protected $connection = 'analytics'; }
`),
      'apps/a/Models/Order.php',
    );
    const caller = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use App\\Models\\User;
use App\\Models\\Order;
class C {
  function x() {
    User::where('a', 1);
    Order::find(1);
  }
}
`),
      'apps/a/Http/C.php',
    );
    const resolved = resolvePhpOrmQueries([dynamicTable!, customConn!, caller!], {
      allPaths: ['apps/a/composer.json'],
    });
    expect(resolved).toHaveLength(0);
  });

  it('does not conflate conflicting table identity for the same FQCN in one app', () => {
    const a = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class User extends Model { protected $table = 'users_a'; }
`),
      'apps/a/Models/User.php',
    );
    const b = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class User extends Model { protected $table = 'users_b'; }
`),
      'apps/a/Legacy/User.php',
    );
    const caller = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use App\\Models\\User;
class C { function x() { User::where('x', 1); } }
`),
      'apps/a/Http/C.php',
    );
    const resolved = resolvePhpOrmQueries([a!, b!, caller!], {
      allPaths: ['apps/a/composer.json'],
    });
    expect(resolved).toHaveLength(0);
  });

  it('keeps facade and model queries on the same table target', () => {
    const model = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class User extends Model { protected $table = 'shared_tbl'; }
`),
      'app/Models/User.php',
    );
    const caller = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use App\\Models\\User;
use Illuminate\\Support\\Facades\\DB;
class C {
  function x() {
    User::where('a', 1);
    DB::table('shared_tbl')->get();
  }
}
`),
      'app/Http/C.php',
    );
    const resolved = resolvePhpOrmQueries([model!, caller!], ROOT_COMPOSER);
    expect(resolved.map((r) => r.model)).toEqual(['shared_tbl', 'shared_tbl']);
  });
});

describe('composerApplicationKey', () => {
  it('chooses the longest matching composer root', () => {
    const paths = ['composer.json', 'apps/shop/composer.json'] as const;
    expect(composerApplicationKey('apps/shop/app/Models/User.php', paths)).toBe('apps/shop');
    expect(composerApplicationKey('app/Models/User.php', paths)).toBe('.');
  });
});

describe('laravelConventionTableName', () => {
  it('matches dedicated table-name helper', () => {
    expect(laravelConventionTableName('OrderItem')).toBe('order_items');
  });
});

describe('resolvePhpClassRef — namespace\\ relative names', () => {
  it('resolves namespace\\Foo in named and global namespaces without applying use aliases', () => {
    const namedTree = parse(`<?php
namespace App\\Models;
use Other\\User;
class Local extends namespace\\Base {
  function f() { return namespace\\User::where('id', 1); }
}
`);
    const namedScopes = namespaceScopes(namedTree.rootNode);
    const namedRefs = namedTree.rootNode.descendantsOfType(['relative_name']);
    expect(namedRefs).toHaveLength(2);
    expect(resolvePhpClassRef(namedRefs[0], scopeAt(namedScopes, namedRefs[0]))).toBe(
      'app.models.base',
    );
    expect(resolvePhpClassRef(namedRefs[1], scopeAt(namedScopes, namedRefs[1]))).toBe(
      'app.models.user',
    );

    const globalTree = parse(`<?php
use Other\\User;
namespace\\User::where('id', 1);
namespace\\Sub\\Post::find(1);
`);
    const globalScopes = namespaceScopes(globalTree.rootNode);
    const globalRefs = globalTree.rootNode.descendantsOfType(['relative_name']);
    expect(globalRefs).toHaveLength(2);
    expect(resolvePhpClassRef(globalRefs[0], scopeAt(globalScopes, globalRefs[0]))).toBe('user');
    expect(resolvePhpClassRef(globalRefs[1], scopeAt(globalScopes, globalRefs[1]))).toBe(
      'sub.post',
    );
  });

  it('resolves Eloquent model queries written with namespace\\Model', () => {
    const model = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class Base extends Model {}
class Child extends namespace\\Base {}
`),
      'app/Models/Child.php',
    );
    const caller = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Other\\Child;
class C { function x() { namespace\\Child::where('a', 1); } }
`),
      'app/Models/C.php',
    );
    expect(model).not.toBeNull();
    expect(caller).not.toBeNull();
    const resolved = resolvePhpOrmQueries(
      [
        model ??
          (() => {
            throw new Error('missing model');
          })(),
        caller ??
          (() => {
            throw new Error('missing caller');
          })(),
      ],
      ROOT_COMPOSER,
    );
    expect(resolved.map((r) => r.model)).toEqual(['children']);
  });

  it('folds ASCII case only in PHP FQNs (keeps non-ASCII distinct like Café vs CafÉ)', () => {
    const tree = parse(`<?php
namespace App\\Models;
User::where('a', 1);
USER::find(1);
Café::where('a', 1);
CafÉ::where('a', 1);
`);
    const scopes = namespaceScopes(tree.rootNode);
    const refs = tree.rootNode.descendantsOfType(['name']);
    const resolved = refs
      .filter(
        (n) =>
          n.parent?.type === 'scoped_call_expression' &&
          n.parent.childForFieldName('scope')?.id === n.id,
      )
      .map((n) => resolvePhpClassRef(n, scopeAt(scopes, n)));
    expect(resolved).toEqual([
      'app.models.user',
      'app.models.user',
      'app.models.café',
      'app.models.cafÉ',
    ]);
    expect(resolved[2]).not.toBe(resolved[3]);
  });
});
