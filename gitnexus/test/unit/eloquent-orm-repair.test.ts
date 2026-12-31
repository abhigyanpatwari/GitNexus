import { describe, expect, it } from 'vitest';
import Parser from 'tree-sitter';
import PHP from 'tree-sitter-php';
import {
  ELOQUENT_AUTH_USER_BASE,
  composerApplicationKey,
  extractPhpOrmFileFacts,
  ormTargetKeyForTable,
  resolvePhpOrmQueries,
} from '../../src/core/ingestion/languages/php/eloquent-orm.js';

const parser = new Parser();
parser.setLanguage(PHP.php_only);
const parse = (source: string) => parser.parse(source);

const ROOT = { allPaths: ['composer.json'] as const };

describe('eloquent repair — property initializer fold', () => {
  it('folds static concatenation on $table and does not take a substring of concat', () => {
    const facts = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class Tag extends Model { protected $table = 'foo_' . 'bar'; }
`),
      'app/Models/Tag.php',
    )!;
    expect(facts.classRecords[0].tableEvidence).toBe('literal');
    expect(facts.classRecords[0].tableLiteral).toBe('foo_bar');
  });

  it('marks interpolation as invalid, not a partial literal', () => {
    const facts = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class Bad extends Model { protected $table = "foo_$bar"; }
`),
      'app/Models/Bad.php',
    )!;
    expect(facts.classRecords[0].tableEvidence).toBe('invalid');
  });

  it('treats explicit null as null_literal (conventional table)', () => {
    const facts = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class Note extends Model { protected $table = null; }
`),
      'app/Models/Note.php',
    )!;
    expect(facts.classRecords[0].tableEvidence).toBe('null_literal');
    const resolved = resolvePhpOrmQueries(
      [
        facts,
        extractPhpOrmFileFacts(
          parse(`<?php
namespace App\\Http;
use App\\Models\\Note;
class C { function x() { Note::where('a',1); } }
`),
          'app/Http/C.php',
        )!,
      ],
      ROOT,
    );
    expect(resolved[0]?.model).toBe('notes');
  });

  it('treats untyped uninitialized $table as null_literal and typed uninitialized $table as unknown', () => {
    const untyped = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class X extends Model { protected $table; }
`),
      'app/Models/X.php',
    )!;
    expect(untyped.classRecords[0].tableEvidence).toBe('null_literal');

    const typed = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class Y extends Model { protected ?string $table; }
`),
      'app/Models/Y.php',
    )!;
    expect(typed.classRecords[0].tableEvidence).toBe('unknown');

    const untypedConn = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class Z extends Model { protected $connection; }
`),
      'app/Models/Z.php',
    )!;
    expect(untypedConn.classRecords[0].connectionEvidence).toBe('null_literal');
  });
});

describe('eloquent repair — DB::table named args', () => {
  it('accepts reordered named table argument', () => {
    const facts = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use Illuminate\\Support\\Facades\\DB;
class C {
  function x() {
    DB::table(table: 'users');
    DB::table(as: 'u', table: 'orders');
  }
}
`),
      'app/Http/C.php',
    )!;
    expect(facts.querySites.map((s) => s.tableLiteral)).toEqual(['users', 'orders']);
  });

  it('rejects named as argument (table alias param, not table name)', () => {
    const facts = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use Illuminate\\Support\\Facades\\DB;
class C { function x() { DB::table(as: 'users'); } }
`),
      'app/Http/C.php',
    );
    expect(facts?.querySites ?? []).toHaveLength(0);
  });

  it('rejects named connection argument', () => {
    const facts = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use Illuminate\\Support\\Facades\\DB;
class C { function x() { DB::table('users', connection: 'mysql'); } }
`),
      'app/Http/C.php',
    );
    expect(facts?.querySites ?? []).toHaveLength(0);
  });

  it('accepts facade import alias before table()', () => {
    const facts = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use Illuminate\\Support\\Facades\\DB as Database;
class C { function x() { Database::table('t1'); } }
`),
      'app/Http/C.php',
    )!;
    expect(facts.querySites[0]?.tableLiteral).toBe('t1');
  });
});

describe('eloquent repair — scope allowlist', () => {
  it('rejects self:: and variable scopes', () => {
    const facts = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class M extends Model {
  function x($c) {
    self::where('a',1);
    $c::where('a',1);
  }
}
`),
      'app/Models/M.php',
    )!;
    expect(facts.querySites).toHaveLength(0);
  });
});

describe('eloquent repair — composer root', () => {
  it('maps repo-root composer.json to app key "."', () => {
    expect(composerApplicationKey('app/Models/User.php', ['composer.json'])).toBe('.');
    expect(composerApplicationKey('vendor/pkg/F.php', ['composer.json'])).toBe('.');
  });

  it('scopes nested composer applications', () => {
    const paths = ['composer.json', 'apps/shop/composer.json'] as const;
    expect(composerApplicationKey('apps/shop/app/Models/X.php', paths)).toBe('apps/shop');
    expect(composerApplicationKey('app/Models/Y.php', paths)).toBe('.');
  });

  it('assigns distinct ormTargetKey for the same table name in root vs nested composer app', () => {
    const paths = ['composer.json', 'apps/shop/composer.json'] as const;
    const rootModel = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class RootItem extends Model { protected $table = 'shared_tbl'; }
`),
      'app/Models/RootItem.php',
    )!;
    const nestedModel = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class ShopItem extends Model { protected $table = 'shared_tbl'; }
`),
      'apps/shop/app/Models/ShopItem.php',
    )!;
    const rootCaller = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use App\\Models\\RootItem;
class C { function x() { RootItem::where('a',1); } }
`),
      'app/Http/C.php',
    )!;
    const nestedCaller = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use App\\Models\\ShopItem;
class C { function x() { ShopItem::where('a',1); } }
`),
      'apps/shop/app/Http/C.php',
    )!;
    const resolved = resolvePhpOrmQueries([rootModel, nestedModel, rootCaller!, nestedCaller!], {
      allPaths: paths,
    });
    expect(resolved).toHaveLength(2);
    expect(
      resolved.map((r) => ({
        filePath: r.filePath,
        method: r.method,
        ormTargetKey: r.ormTargetKey,
      })),
    ).toEqual([
      {
        filePath: 'app/Http/C.php',
        method: 'where',
        ormTargetKey: ormTargetKeyForTable('.', 'shared_tbl'),
      },
      {
        filePath: 'apps/shop/app/Http/C.php',
        method: 'where',
        ormTargetKey: ormTargetKeyForTable('apps/shop', 'shared_tbl'),
      },
    ]);
    expect(ormTargetKeyForTable('.', 'shared_tbl')).not.toBe(
      ormTargetKeyForTable('apps/shop', 'shared_tbl'),
    );
  });
});

describe('eloquent repair — static modifier for table and connection', () => {
  it('marks static $table as invalid (Laravel uses instance properties)', () => {
    const facts = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class X extends Model { protected static $table = 'users'; }
`),
      'app/Models/X.php',
    )!;
    expect(facts.classRecords[0].tableEvidence).toBe('invalid');
    expect(facts.classRecords[0].tableLiteral).toBeNull();
  });

  it('marks static $connection as invalid', () => {
    const facts = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class X extends Model { protected static $connection = 'mysql'; }
`),
      'app/Models/X.php',
    )!;
    expect(facts.classRecords[0].connectionEvidence).toBe('invalid');
    expect(facts.classRecords[0].connectionLiteral).toBeNull();
  });

  it('does not synthesize ORM edges when only static $table is declared', () => {
    const model = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class Note extends Model { protected static $table = 'notes'; }
`),
      'app/Models/Note.php',
    )!;
    const caller = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use App\\Models\\Note;
class C { function x() { Note::where('a',1); } }
`),
      'app/Http/C.php',
    )!;
    expect(resolvePhpOrmQueries([model, caller!], ROOT)).toHaveLength(0);
  });

  it('reads instance $table literal for static query resolution', () => {
    const model = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class Note extends Model { protected $table = 'notes'; }
`),
      'app/Models/Note.php',
    )!;
    expect(model.classRecords[0].tableEvidence).toBe('literal');
    expect(model.classRecords[0].tableLiteral).toBe('notes');
    const caller = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use App\\Models\\Note;
class C { function x() { Note::where('a',1); } }
`),
      'app/Http/C.php',
    )!;
    expect(resolvePhpOrmQueries([model, caller!], ROOT)).toEqual([
      expect.objectContaining({ model: 'notes', method: 'where' }),
    ]);
  });
});

describe('eloquent repair — per-app registry and ormTargetKey', () => {
  it('does not share graph target keys across apps for the same table name', () => {
    const appA = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class Item extends Model { protected $table = 'shared'; }
`),
      'apps/a/app/Models/Item.php',
    )!;
    const appB = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class Item extends Model { protected $table = 'shared'; }
`),
      'apps/b/app/Models/Item.php',
    )!;
    const callerA = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use App\\Models\\Item;
use Illuminate\\Support\\Facades\\DB;
class C { function x() { Item::where('a',1); DB::table('shared'); } }
`),
      'apps/a/app/Http/C.php',
    )!;
    const callerB = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use App\\Models\\Item;
class C { function x() { Item::find(1); } }
`),
      'apps/b/app/Http/C.php',
    )!;
    const ctx = { allPaths: ['apps/a/composer.json', 'apps/b/composer.json'] };
    const resolved = resolvePhpOrmQueries([appA, appB, callerA, callerB], ctx);
    expect(
      resolved.map((r) => ({
        filePath: r.filePath,
        method: r.method,
        ormTargetKey: r.ormTargetKey,
      })),
    ).toEqual([
      {
        filePath: 'apps/a/app/Http/C.php',
        method: 'where',
        ormTargetKey: ormTargetKeyForTable('apps/a', 'shared'),
      },
      {
        filePath: 'apps/a/app/Http/C.php',
        method: 'table',
        ormTargetKey: ormTargetKeyForTable('apps/a', 'shared'),
      },
      {
        filePath: 'apps/b/app/Http/C.php',
        method: 'find',
        ormTargetKey: ormTargetKeyForTable('apps/b', 'shared'),
      },
    ]);
    expect(ormTargetKeyForTable('apps/a', 'shared')).not.toBe(
      ormTargetKeyForTable('apps/b', 'shared'),
    );
  });

  it('inherits parent $table in the same app', () => {
    const parent = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class Base extends Model { protected $table = 'inherited_tbl'; }
`),
      'app/Models/Base.php',
    )!;
    const child = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
class Child extends Base {}
`),
      'app/Models/Child.php',
    )!;
    const caller = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use App\\Models\\Child;
class C { function x() { Child::where('a',1); } }
`),
      'app/Http/C.php',
    )!;
    const resolved = resolvePhpOrmQueries([parent, child, caller], ROOT);
    expect(resolved[0]?.model).toBe('inherited_tbl');
  });

  it('blocks same-app duplicate FQCN with different tables', () => {
    const one = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class User extends Model { protected $table = 'u1'; }
`),
      'apps/x/app/Models/User.php',
    )!;
    const two = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class User extends Model { protected $table = 'u2'; }
`),
      'apps/x/legacy/User.php',
    )!;
    const caller = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use App\\Models\\User;
class C { function x() { User::where('a',1); } }
`),
      'apps/x/app/Http/C.php',
    )!;
    expect(
      resolvePhpOrmQueries([one, two, caller], { allPaths: ['apps/x/composer.json'] }),
    ).toHaveLength(0);
  });

  it('omits non-Eloquent classes (no proven Model ancestry); Authenticatable trait alone is not modeled', () => {
    const caller = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use App\\Support\\Plain;
class C { function x() { Plain::where('a',1); } }
`),
      'app/Http/C.php',
    )!;
    const base = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Support;
use Illuminate\\Auth\\Authenticatable;
class Base {}
class Plain extends Base {
  use Authenticatable;
}
`),
      'app/Support/Plain.php',
    )!;
    expect(resolvePhpOrmQueries([base, caller!], ROOT)).toHaveLength(0);
  });

  it('isolates same FQCN in two apps when ancestry differs', () => {
    const ctx = { allPaths: ['apps/one/composer.json', 'apps/two/composer.json'] };
    const oneBase = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class Base extends Model { protected $table = 'one_tbl'; }
class Item extends Base {}
`),
      'apps/one/app/Models/Item.php',
    )!;
    const twoBase = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
class Base {}
class Item extends Base {}
`),
      'apps/two/app/Models/Item.php',
    )!;
    const callOne = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use App\\Models\\Item;
class C { function x() { Item::where('a',1); } }
`),
      'apps/one/app/Http/C.php',
    )!;
    const callTwo = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use App\\Models\\Item;
class C { function x() { Item::where('a',1); } }
`),
      'apps/two/app/Http/C.php',
    )!;
    const resolved = resolvePhpOrmQueries([oneBase, twoBase, callOne!, callTwo!], ctx);
    expect(resolved.map((r) => ({ filePath: r.filePath, model: r.model }))).toEqual([
      { filePath: 'apps/one/app/Http/C.php', model: 'one_tbl' },
    ]);
  });

  it('uses leaf convention when BaseModel has no $table', () => {
    const facts = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class BaseModel extends Model {}
class Product extends BaseModel {}
`),
      'app/Models/Product.php',
    )!;
    const caller = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use App\\Models\\Product;
class C { function x() { Product::find(1); } }
`),
      'app/Http/C.php',
    )!;
    expect(resolvePhpOrmQueries([facts, caller!], ROOT)[0]?.model).toBe('products');
  });

  it('untyped uninitialized $table on leaf resets parent literal to convention; typed blocks it', () => {
    const facts = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class Base extends Model { protected $table = 'parent_tbl'; }
class Child extends Base { protected $table; }
class TypedChild extends Base { protected ?string $table; }
`),
      'app/Models/Child.php',
    )!;
    const caller = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use App\\Models\\Child;
use App\\Models\\TypedChild;
class C {
  function x() {
    Child::where('a', 1);
    TypedChild::where('a', 1);
  }
}
`),
      'app/Http/C.php',
    )!;
    expect(resolvePhpOrmQueries([facts, caller!], ROOT).map((r) => r.model)).toEqual(['children']);
  });

  it('explicit null $table on leaf uses convention not parent custom table', () => {
    const facts = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class Base extends Model { protected $table = 'parent_tbl'; }
class Child extends Base { protected $table = null; }
`),
      'app/Models/Child.php',
    )!;
    const caller = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use App\\Models\\Child;
class C { function x() { Child::create([]); } }
`),
      'app/Http/C.php',
    )!;
    expect(resolvePhpOrmQueries([facts, caller!], ROOT)[0]?.model).toBe('children');
  });

  it('blocks when duplicate FQCN includes a class without extends', () => {
    const a = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
class Shadow {}
`),
      'app/Models/Shadow.php',
    )!;
    const b = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class Shadow extends Model { protected $table = 's'; }
`),
      'app/Legacy/Shadow.php',
    )!;
    const caller = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use App\\Models\\Shadow;
class C { function x() { Shadow::where('a',1); } }
`),
      'app/Http/C.php',
    )!;
    expect(resolvePhpOrmQueries([a!, b!, caller!], ROOT)).toHaveLength(0);
  });

  it('null or empty-string connection on leaf preserves default connection and resets parent', () => {
    const facts = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class Base extends Model { protected $connection = 'analytics'; }
class Child extends Base { protected $connection = null; protected $table = 't'; }
class EmptyConn extends Base { protected $connection = ''; protected $table = 't_empty'; }
class EmptyTable extends Model { protected $table = ''; }
`),
      'app/Models/Child.php',
    )!;
    expect(facts.classRecords.find((r) => r.shortClassName === 'EmptyTable')?.tableEvidence).toBe(
      'invalid',
    );
    expect(
      facts.classRecords.find((r) => r.shortClassName === 'EmptyConn')?.connectionEvidence,
    ).toBe('literal');
    const caller = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use App\\Models\\Child;
use App\\Models\\EmptyConn;
use App\\Models\\EmptyTable;
class C {
  function x() {
    Child::where('a',1);
    EmptyConn::where('a',1);
    EmptyTable::where('a',1);
  }
}
`),
      'app/Http/C.php',
    )!;
    expect(resolvePhpOrmQueries([facts, caller!], ROOT).map((r) => r.model)).toEqual([
      't',
      't_empty',
    ]);
  });

  it('blocks inheritance deeper than walk limit', () => {
    let php = '<?php\nnamespace App\\Models;\nuse Illuminate\\Database\\Eloquent\\Model;\n';
    php += 'class M0 extends Model {}\n';
    for (let i = 1; i <= 65; i++) php += `class M${i} extends M${i - 1} {}\n`;
    php += 'class Leaf extends M65 {}\n';
    const models = extractPhpOrmFileFacts(parse(php), 'app/Models/Chain.php')!;
    const caller = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use App\\Models\\Leaf;
class C { function x() { Leaf::where('a',1); } }
`),
      'app/Http/C.php',
    )!;
    expect(resolvePhpOrmQueries([models, caller!], ROOT)).toHaveLength(0);
  });

  it('resolves Illuminate Foundation Auth User descendants', () => {
    expect(ELOQUENT_AUTH_USER_BASE).toBe('illuminate.foundation.auth.user');
    const admin = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Foundation\\Auth\\User;
class Admin extends User {}
`),
      'app/Models/Admin.php',
    )!;
    const caller = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use App\\Models\\Admin;
class C { function x() { Admin::create([]); } }
`),
      'app/Http/C.php',
    )!;
    const resolved = resolvePhpOrmQueries([admin, caller], ROOT);
    expect(resolved[0]?.model).toBe('admins');
  });
});
