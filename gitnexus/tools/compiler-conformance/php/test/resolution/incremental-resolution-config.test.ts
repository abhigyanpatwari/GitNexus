import { it } from '../../../support/fixtures.js';
import { checkConfigChanges, type ConfigCase } from '../../../support/incremental.js';

function composerCase(kind: 'tracked' | 'ignored' | 'oversized' | 'untracked'): ConfigCase {
  const manifest = (directory: string) =>
    JSON.stringify({
      autoload: { 'psr-4': { 'Lib\\': directory + '/' } },
      ...(kind === 'oversized' ? { description: 'x'.repeat(2_400_000) } : {}),
    }) + '\n';
  return {
    name: `composer PSR-4 map (${kind})`,
    files: {
      ...(kind === 'ignored' ? { '.gitnexusignore': 'composer.json\n' } : {}),
      ...(kind === 'untracked' ? { '.gitignore': '.gitnexus/\ncomposer.json\n' } : {}),
      'composer.json': manifest('libA'),
      'libA/Helper.php':
        '<?php\nnamespace Lib;\nclass Helper { public static function go() { return 1; } }\n',
      'libB/Helper.php':
        '<?php\nnamespace Lib;\nclass Helper { public static function go() { return 2; } }\n',
      'app/Client.php':
        '<?php\nnamespace App;\nuse Lib\\Helper;\n' +
        'class Client { public function run() { return Helper::go(); } }\n',
    },
    edit: { 'composer.json': manifest('libB') },
    sameHead: kind === 'untracked',
    importsFrom: 'app/Client.php',
    caller: 'Method:app/Client.php:Client.run#0',
    before: ['Method:libA/Helper.php:Helper.go#0'],
    after: ['Method:libB/Helper.php:Helper.go#0'],
  };
}

const cases: ConfigCase[] = [
  composerCase('tracked'),
  composerCase('ignored'),
  composerCase('oversized'),
  composerCase('untracked'),
];

it.each(cases)('$name matches a cold rebuild', checkConfigChanges, 180_000);
