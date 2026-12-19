import { describe, it } from '../../../support/fixtures.js';
import { checkConfigChanges, type ConfigCase } from '../../../support/incremental.js';
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';

const manifest = (path: string) => `// swift-tools-version:5.9
import PackageDescription
let package = Package(name: "Example", targets: [
    .target(name: "Lib", path: "${path}"),
    .target(name: "Client", dependencies: ["Lib"], path: "app")
])
`;

const cases: ConfigCase[] = [
  {
    name: 'Package.swift target directory',
    files: {
      'Package.swift': manifest('libA'),
      'libA/Helper.swift': 'public enum Worker { public static func work() -> Int { 1 } }\n',
      'libB/Helper.swift': 'public enum Worker { public static func work() -> Int { 2 } }\n',
      'app/main.swift': 'import Lib\nfunc main() -> Int { Worker.work() }\n',
    },
    edit: { 'Package.swift': manifest('libB') },
    relation: 'IMPORTS',
    caller: 'File:app/main.swift',
    before: ['File:libA/Helper.swift'],
    after: ['File:libB/Helper.swift'],
  },
];

describe.skipIf(!isLanguageAvailable(SupportedLanguages.Swift))(
  'Swift configuration changes',
  () => {
    it.each(cases)('$name matches a cold rebuild', checkConfigChanges, 180_000);
  },
);
