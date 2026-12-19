import { memberCalls, declinesAt } from '../../../../../test/helpers/resolution-graph.js';
import { describe, expect, it, useFixture } from '../../../support/fixtures.js';

const UNTYPED = 'receiver-type-unresolved untyped-binder';

// The PHP rows also check which binding owns the name before a later assignment.
describe('PHP receiver visibility before and after a parameter assignment', () => {
  const run = useFixture('dart11-php', {
    'models.php': `<?php
class Address { public function savePhp() {} }
class Other { public function savePhp() {} }
class Address2 { public function savePhp() {} }
class User { public function savePhp() {} }
class AuditLog { public function savePhp() {} }
class Query { public function savePhp() {} public function wherePhp() { return $this; } }
class FormatOwner { public function formatCoal() {} }
class OnlyFormat { public function formatOnly() {} }
`,
    'php_closure.php': `<?php
require_once 'models.php';

function f_php(Address $cs, $items) {
  $items->each(function ($cs) {
    $cs->savePhp();
  });
  $cs->savePhp();
}
`,
    'php_module.php': `<?php
require_once 'models.php';
$cs = new Address2();
function g_php($cs) {
  $cs->savePhp();
}
`,
    'php_routes.php': `<?php
require_once 'models.php';

function before_then_rebind($account) {
  $account->savePhp();
  $account = new AuditLog();
}

function render_date_default($date = null) {
  $date = $date ?? new FormatOwner();
  $date->formatCoal();
}

function rebind_query($query) {
  $query->savePhp();
  $query = $query->wherePhp();
}

function only_fallback($date) {
  $date->formatOnly();
}

function typed_format(FormatOwner $date) {
  $date->formatCoal();
}
`,
  });

  it('resolves the typed outer call and declines untyped receivers before their next assignment', () => {
    expect(memberCalls(run(), 'savePhp')).toEqual([
      'Function:php_closure.php:f_php -> Method:models.php:Address.savePhp#0 @8:2',
    ]);
  });

  it('preserves the independent unique-name fallback and records each untyped receiver', () => {
    expect(memberCalls(run(), 'formatCoal')).toEqual([
      'Function:php_routes.php:typed_format -> Method:models.php:FormatOwner.formatCoal#0 @24:2',
    ]);
    expect(memberCalls(run(), 'formatOnly')).toEqual([
      'Function:php_routes.php:only_fallback -> Method:models.php:OnlyFormat.formatOnly#0 @-',
    ]);
    expect(declinesAt(run(), 'php_closure.php', 6, 4, 'savePhp')).toEqual([
      `${UNTYPED} scope:php_closure.php#5:15-7:3:Function`,
    ]);
    expect(declinesAt(run(), 'php_module.php', 5, 2, 'savePhp')).toEqual([
      `${UNTYPED} scope:php_module.php#4:0-6:1:Function`,
    ]);
    for (const [line, name, scope] of [
      [5, 'savePhp', '4:0-7:1'],
      [11, 'formatCoal', '9:0-12:1'],
      [15, 'savePhp', '14:0-17:1'],
    ] as const) {
      expect(declinesAt(run(), 'php_routes.php', line, 2, name)).toEqual([
        `${UNTYPED} scope:php_routes.php#${scope}:Function`,
      ]);
    }
    for (const [file, line, col, name] of [
      ['php_closure.php', 8, 2, 'savePhp'],
      ['php_routes.php', 20, 2, 'formatOnly'],
      ['php_routes.php', 24, 2, 'formatCoal'],
    ] as const) {
      expect(declinesAt(run(), file, line, col, name)).toEqual([]);
    }
  });
});
