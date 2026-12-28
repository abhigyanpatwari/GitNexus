import { describe, expect, it } from 'vitest';
import Parser from 'tree-sitter';
import PHP from 'tree-sitter-php';
import {
  dbFacadeTableLiteral,
  extractPhpOrmFileFacts,
  resolvePhpOrmQueries,
} from '../../src/core/ingestion/languages/php/eloquent-orm.js';
import {
  ormGraphIdentitySuffix,
  ormTargetKeyForTable,
  parseOrmTargetKey,
} from '../../src/core/ingestion/languages/php/eloquent-target-key.js';
import { generateId } from '../../src/lib/utils.js';
import { assertValidGraphNodeId } from '../../src/core/graph/node-identity.js';

const parser = new Parser();
parser.setLanguage(PHP.php_only);
const parse = (source: string) => parser.parse(source);

describe('ormTargetKey framing', () => {
  it('is injective across app/table boundaries (no pipe collision)', () => {
    const a = ormTargetKeyForTable('apps/a|suffix', 'tbl');
    const b = ormTargetKeyForTable('apps/a', 'suffix|tbl');
    expect(a).not.toBe(b);
    expect(parseOrmTargetKey(a)).toEqual({ app: 'apps/a|suffix', table: 'tbl' });
    expect(parseOrmTargetKey(b)).toEqual({ app: 'apps/a', table: 'suffix|tbl' });
  });

  it('rejects NUL and other graph-invalid characters in components', () => {
    for (const bad of ['bad\u0000', 'bad\x7F', 'bad\uD800', 'bad\uFFFE', 'bad\uFFFF', 'bad\x01']) {
      expect(() => ormTargetKeyForTable('apps/a', bad)).toThrow();
      expect(() => ormTargetKeyForTable(bad, 'users')).toThrow();
    }
    expect(parseOrmTargetKey(JSON.stringify({ v: 1, a: 'apps/a', t: 'bad\x7F' }))).toBeNull();
    expect(parseOrmTargetKey(JSON.stringify({ v: 1, a: 'apps/a', t: 'bad\uFFFF' }))).toBeNull();
  });

  it('omits DB::table and model $table literals containing NUL or graph-invalid chars instead of throwing', () => {
    const caller = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use Illuminate\\Support\\Facades\\DB;
class C {
  function x() {
    DB::table("\\0");
    DB::table("users\\0evil");
    DB::table("users\\x7fevil");
    DB::table("users\\u{ffff}evil");
    DB::table('valid_tbl');
  }
}
`),
      'app/Http/C.php',
    );
    const model = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class BadModel extends Model { protected $table = "users\\0"; }
class BadDelModel extends Model { protected $table = "users\\x7f"; }
class BadFffeModel extends Model { protected $table = "users\\u{fffe}"; }
class Caller {
  function y() {
    BadModel::where('a', 1);
    BadDelModel::where('a', 1);
    BadFffeModel::where('a', 1);
  }
}
`),
      'app/Models/BadModel.php',
    );
    expect(caller?.querySites.map((s) => s.tableLiteral)).toEqual(['valid_tbl']);
    expect(model?.classRecords[0]?.tableEvidence).toBe('invalid');
    expect(model?.classRecords[0]?.tableLiteral).toBeNull();
    expect(model?.classRecords[1]?.tableEvidence).toBe('invalid');
    expect(model?.classRecords[2]?.tableEvidence).toBe('invalid');

    const resolved = resolvePhpOrmQueries([caller!, model!], {
      allPaths: ['composer.json'],
    });
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.model).toBe('valid_tbl');
  });

  it('splits multi-app same display table for graph ids', () => {
    const ka = ormGraphIdentitySuffix(ormTargetKeyForTable('apps/one', 'shared'));
    const kb = ormGraphIdentitySuffix(ormTargetKeyForTable('apps/two', 'shared'));
    expect(generateId('CodeElement', ka)).not.toBe(generateId('CodeElement', kb));
  });

  it('framed keys survive graph node id validation (persisted COPY)', () => {
    const suffix = ormGraphIdentitySuffix(ormTargetKeyForTable('apps/a|suffix', 'tbl'));
    assertValidGraphNodeId(generateId('CodeElement', suffix), 'test');
  });
});

describe('DB facade named args', () => {
  it('ignores optional as named arg when table is present', () => {
    const tree = parse(`<?php
namespace App\\Http;
use Illuminate\\Support\\Facades\\DB;
class C { function x() { DB::table(table: 'users', as: 'u'); } }
`);
    const call = tree.rootNode.descendantsOfType(['scoped_call_expression'])[0];
    expect(dbFacadeTableLiteral(call)).toBe('users');
  });

  it('does not treat as alone as table name', () => {
    const tree = parse(`<?php
namespace App\\Http;
use Illuminate\\Support\\Facades\\DB;
class C { function x() { DB::table(as: 'users'); } }
`);
    const call = tree.rootNode.descendantsOfType(['scoped_call_expression'])[0];
    expect(dbFacadeTableLiteral(call)).toBeNull();
  });

  it('stops at variadic unpacking when extracting DB::table arguments', () => {
    const beforeUnpack = parse(`<?php
namespace App\\Http;
use Illuminate\\Support\\Facades\\DB;
class C { function x() { DB::table('users', ...$extra); } }
`).rootNode.descendantsOfType(['scoped_call_expression'])[0];
    expect(dbFacadeTableLiteral(beforeUnpack)).toBe('users');

    const afterUnpack = parse(`<?php
namespace App\\Http;
use Illuminate\\Support\\Facades\\DB;
class C { function x() { DB::table(...$extra, table: 'users'); } }
`).rootNode.descendantsOfType(['scoped_call_expression'])[0];
    expect(dbFacadeTableLiteral(afterUnpack)).toBeNull();
  });

  it('strips inline SQL table aliases from DB::table literals', () => {
    const lowerAs = parse(`<?php
namespace App\\Http;
use Illuminate\\Support\\Facades\\DB;
class C { function x() { DB::table('users as u'); } }
`).rootNode.descendantsOfType(['scoped_call_expression'])[0];
    expect(dbFacadeTableLiteral(lowerAs)).toBe('users');

    const upperSchemaAs = parse(`<?php
namespace App\\Http;
use Illuminate\\Support\\Facades\\DB;
class C { function x() { DB::table('analytics.users AS u'); } }
`).rootNode.descendantsOfType(['scoped_call_expression'])[0];
    expect(dbFacadeTableLiteral(upperSchemaAs)).toBe('analytics.users');

    const malformed = parse(`<?php
namespace App\\Http;
use Illuminate\\Support\\Facades\\DB;
class C { function x() { DB::table('users as '); } }
`).rootNode.descendantsOfType(['scoped_call_expression'])[0];
    expect(dbFacadeTableLiteral(malformed)).toBeNull();
  });

  it('skips PHP 8.1+ first-class callable expressions', () => {
    const facts = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use App\\Models\\User;
use Illuminate\\Support\\Facades\\DB;
class C {
  function x() {
    $a = User::find(...);
    $b = User::where(...);
    $c = DB::table(...);
  }
}
`),
      'app/Http/C.php',
    );
    expect(facts?.querySites ?? []).toHaveLength(0);
  });

  it('resolves import alias Database for facade calls', () => {
    const facts = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use Illuminate\\Support\\Facades\\DB as Database;
class C { function x() { Database::table('t'); } }
`),
      'app/Http/C.php',
    )!;
    expect(facts.querySites[0]?.tableLiteral).toBe('t');
  });
});

describe('ancestor method overrides', () => {
  const ROOT = { allPaths: ['composer.json'] as const };

  it('blocks child with literal $table when parent declares getTable', () => {
    const models = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class Base extends Model {
  protected $table = 'parent_tbl';
  public function getTable() { return 'dynamic'; }
}
class Child extends Base { protected $table = 'child_tbl'; }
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
    expect(resolvePhpOrmQueries([models, caller!], ROOT)).toHaveLength(0);
  });

  it('blocks case-insensitive WHERE override on leaf', () => {
    const models = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class User extends Model {
  protected $table = 'users';
  public static function WHERE() {}
}
`),
      'app/Models/User.php',
    )!;
    const caller = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use App\\Models\\User;
class C { function x() { User::where('a',1); } }
`),
      'app/Http/C.php',
    )!;
    expect(resolvePhpOrmQueries([models, caller!], ROOT)).toHaveLength(0);
  });

  it('blocks model overriding getConnectionName and child inheriting ancestor getConnectionName', () => {
    const models = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use Illuminate\\Database\\Eloquent\\Model;
class DirectConn extends Model {
  protected $table = 'direct_tbl';
  public function getConnectionName() { return 'analytics'; }
}
class BaseConn extends Model {
  public function getConnectionName() { return 'analytics'; }
}
class ChildConn extends BaseConn {
  protected $connection = null;
  protected $table = 'child_tbl';
}
`),
      'app/Models/ConnModels.php',
    )!;
    const caller = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use App\\Models\\DirectConn;
use App\\Models\\ChildConn;
class C {
  function x() {
    DirectConn::where('a', 1);
    ChildConn::where('a', 1);
  }
}
`),
      'app/Http/C.php',
    )!;
    expect(resolvePhpOrmQueries([models, caller!], ROOT)).toHaveLength(0);
  });
});

describe('trait overrides and global DB facade table overrides', () => {
  const ROOT = { allPaths: ['composer.json'] as const };

  it('suppresses conventional table when a used trait overrides getTable()', () => {
    const trait = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Traits;
trait TenantTable {
  public function getTable() { return 'tenant_users'; }
}
`),
      'app/Traits/TenantTable.php',
    )!;
    const model = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use App\\Traits\\TenantTable;
use Illuminate\\Database\\Eloquent\\Model;
class User extends Model {
  use TenantTable;
}
`),
      'app/Models/User.php',
    )!;
    const caller = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use App\\Models\\User;
class C { function x() { User::find(1); } }
`),
      'app/Http/C.php',
    )!;
    expect(resolvePhpOrmQueries([trait, model, caller], ROOT)).toHaveLength(0);
  });

  it('suppresses queries when a trait overrides getConnectionName() or find() or aliases getTable', () => {
    const traits = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Traits;
trait TenantConn { public function getConnectionName() { return 'tenant'; } }
trait CustomFinder { public static function find($id) { return null; } }
trait HelperTrait { public function customTable() { return 'x'; } }
`),
      'app/Traits/ModelTraits.php',
    )!;
    const models = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use App\\Traits\\TenantConn;
use App\\Traits\\CustomFinder;
use App\\Traits\\HelperTrait;
use Illuminate\\Database\\Eloquent\\Model;
class ConnUser extends Model { use TenantConn; }
class FinderUser extends Model { use CustomFinder; }
class AliasUser extends Model {
  use HelperTrait { customTable as getTable; }
}
`),
      'app/Models/Users.php',
    )!;
    const caller = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use App\\Models\\ConnUser;
use App\\Models\\FinderUser;
use App\\Models\\AliasUser;
class C {
  function x() {
    ConnUser::find(1);
    FinderUser::find(1);
    AliasUser::find(1);
  }
}
`),
      'app/Http/C.php',
    )!;
    expect(resolvePhpOrmQueries([traits, models, caller], ROOT)).toHaveLength(0);
  });

  it('suppresses conventional table when a trait alias uses qualified Trait::method as getTable (with or without visibility)', () => {
    const trait = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Traits;
trait TenantTable {
  public function actualTable() { return 'tenant_users'; }
}
`),
      'app/Traits/TenantTable.php',
    )!;
    const models = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use App\\Traits\\TenantTable;
use Illuminate\\Database\\Eloquent\\Model;
class QualifiedAliasUser extends Model {
  use TenantTable { TenantTable::actualTable as getTable; }
}
class FqnVisibilityAliasUser extends Model {
  use TenantTable { \\App\\Traits\\TenantTable::actualTable as public getTable; }
}
class VisibilityOnlyUser extends Model {
  use TenantTable { TenantTable::actualTable as protected; }
}
`),
      'app/Models/QualifiedAliasUsers.php',
    )!;
    const caller = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use App\\Models\\QualifiedAliasUser;
use App\\Models\\FqnVisibilityAliasUser;
use App\\Models\\VisibilityOnlyUser;
class C {
  function x() {
    QualifiedAliasUser::find(1);
    FqnVisibilityAliasUser::find(1);
    VisibilityOnlyUser::find(1);
  }
}
`),
      'app/Http/C.php',
    )!;
    const resolved = resolvePhpOrmQueries([trait, models, caller], ROOT);
    expect(resolved.map((r) => r.model)).toEqual(['visibility_only_users']);
  });

  it('uses literal $table from a trait and keeps external traits like HasFactory working', () => {
    const trait = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Traits;
trait ExplicitTable {
  protected $table = 'tenant_users';
}
`),
      'app/Traits/ExplicitTable.php',
    )!;
    const models = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use App\\Traits\\ExplicitTable;
use Illuminate\\Database\\Eloquent\\Factories\\HasFactory;
use Illuminate\\Database\\Eloquent\\Model;
class TenantUser extends Model {
  use ExplicitTable;
}
class StandardUser extends Model {
  use HasFactory;
}
`),
      'app/Models/Models.php',
    )!;
    const caller = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use App\\Models\\TenantUser;
use App\\Models\\StandardUser;
class C {
  function x() {
    TenantUser::find(1);
    StandardUser::find(1);
  }
}
`),
      'app/Http/C.php',
    )!;
    const resolved = resolvePhpOrmQueries([trait, models, caller], ROOT);
    expect(resolved.map((r) => r.model)).toEqual(['tenant_users', 'standard_users']);
  });

  it('resets inherited non-default $connection when a used trait declares $connection = null or empty string', () => {
    const traits = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Traits;
trait NullConn { protected $connection = null; }
trait EmptyConn { protected $connection = ''; }
trait AnalyticsConn { protected $connection = 'analytics'; }
`),
      'app/Traits/ConnTraits.php',
    )!;
    const models = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use App\\Traits\\NullConn;
use App\\Traits\\EmptyConn;
use App\\Traits\\AnalyticsConn;
use Illuminate\\Database\\Eloquent\\Model;
class AnalyticsBase extends Model { protected $connection = 'analytics'; }
class NullTraitUser extends AnalyticsBase { use NullConn; }
class EmptyTraitUser extends AnalyticsBase { use EmptyConn; }
class ConflictingTraitUser extends AnalyticsBase { use NullConn, AnalyticsConn; }
`),
      'app/Models/ConnUsers.php',
    )!;
    const caller = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use App\\Models\\NullTraitUser;
use App\\Models\\EmptyTraitUser;
use App\\Models\\ConflictingTraitUser;
class C {
  function x() {
    NullTraitUser::find(1);
    EmptyTraitUser::find(1);
    ConflictingTraitUser::find(1);
  }
}
`),
      'app/Http/C.php',
    )!;
    const resolved = resolvePhpOrmQueries([traits, models, caller], ROOT);
    expect(resolved.map((r) => r.model)).toEqual(['null_trait_users', 'empty_trait_users']);
  });

  it('blocks model when a used trait is ambiguous', () => {
    const t1 = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Traits;
trait DupTrait { public function scopeActive($q) { return $q; } }
`),
      'app/Traits/A.php',
    )!;
    const t2 = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Traits;
trait DupTrait { public function scopeActive($q) { return $q; } }
`),
      'app/Traits/B.php',
    )!;
    const model = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Models;
use App\\Traits\\DupTrait;
use Illuminate\\Database\\Eloquent\\Model;
class User extends Model { use DupTrait; }
`),
      'app/Models/User.php',
    )!;
    const caller = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use App\\Models\\User;
class C { function x() { User::find(1); } }
`),
      'app/Http/C.php',
    )!;
    expect(resolvePhpOrmQueries([t1, t2, model, caller], ROOT)).toHaveLength(0);
  });

  it('suppresses global DB::table when global DB extends Illuminate DB facade and overrides table()', () => {
    const globalDb = extractPhpOrmFileFacts(
      parse(`<?php
class DB extends \\Illuminate\\Support\\Facades\\DB {
  public static function table($name) { return $name; }
}
`),
      'app/Support/DB.php',
    )!;
    const globalCaller = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
DB::table('events');
\\DB::table('events');
`),
      'app/Http/Controller.php',
    )!;
    const facadeCaller = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
use Illuminate\\Support\\Facades\\DB;
DB::table('facade_events');
`),
      'app/Http/FacadeController.php',
    )!;
    const resolved = resolvePhpOrmQueries([globalDb, globalCaller, facadeCaller], ROOT);
    expect(resolved.map((r) => ({ file: r.filePath, model: r.model }))).toEqual([
      { file: 'app/Http/FacadeController.php', model: 'facade_events' },
    ]);
  });

  it('still resolves global DB::table when global DB extends Illuminate DB facade without overriding table()', () => {
    const globalDb = extractPhpOrmFileFacts(
      parse(`<?php
class DB extends \\Illuminate\\Support\\Facades\\DB {
  public static function customHelper() { return true; }
}
`),
      'app/Support/DB.php',
    )!;
    const caller = extractPhpOrmFileFacts(
      parse(`<?php
namespace App\\Http;
\\DB::table('events');
`),
      'app/Http/Controller.php',
    )!;
    const resolved = resolvePhpOrmQueries([globalDb, caller], ROOT);
    expect(resolved.map((r) => r.model)).toEqual(['events']);
  });
});
