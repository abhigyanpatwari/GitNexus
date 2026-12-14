import { memberCalls, declinesAt } from '../../helpers/resolution-graph.js';
import { describe, expect, it } from 'vitest';
import { useFixture } from './helpers.js';

const UNTYPED = 'receiver-type-unresolved untyped-binder';

describe('Python — nested def parameter and untyped parameter (already stopped by name claims)', () => {
  const run = useFixture('dart11-py', {
    'models.py': `class Address:
    def save_py(self):
        pass


class Other:
    def save_py(self):
        pass
`,
    'app.py': `from models import Address


cs: Address = Address()


def f_py(cs: Address):
    def inner(cs):
        cs.save_py()

    cs.save_py()


def g_py(cs):
    cs.save_py()
`,
  });

  it('only the typed outer parameter site resolves', () => {
    expect(memberCalls(run(), 'save_py')).toEqual([
      'Function:app.py:f_py -> Method:models.py:Address.save_py#0 @11:4',
    ]);
  });

  it('records no lexical-binder decline at the stopped sites', () => {
    expect(declinesAt(run(), 'app.py', 9, 8, 'save_py')).toEqual([]);
    expect(declinesAt(run(), 'app.py', 15, 4, 'save_py')).toEqual([]);
  });
});

// ── Ruby and PHP opt into lexical binder names ──────────────────────────
describe('Ruby — a block parameter stops the receiver walk (RUBY-03)', () => {
  const run = useFixture('dart11-rb', {
    'models.rb': `class Address
  def save_rb; end
end

class Other
  def save_rb; end
end
`,
    'app.rb': `require_relative 'models'

def f_rb(items)
  cs = Address.new
  items.each do |cs|
    cs.save_rb
  end
  cs.save_rb
end
`,
  });

  it('records the untyped block binder and preserves the typed outer use', () => {
    expect(memberCalls(run(), 'save_rb')).toEqual([
      'Method:app.rb:f_rb#1 -> Method:models.rb:Address.save_rb#0 @8:2',
    ]);
    expect(declinesAt(run(), 'app.rb', 6, 4, 'save_rb')).toEqual([
      `${UNTYPED} scope:app.rb#5:13-7:5:Block`,
    ]);
  });
});

// PHP functions and closures cannot see outer variables without global or use.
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
