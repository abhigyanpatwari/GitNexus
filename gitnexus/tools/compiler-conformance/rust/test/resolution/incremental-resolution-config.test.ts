import {
  registerIncrementalCases,
  type ConfigCase,
} from '../../../../../test/helpers/incremental-resolution.js';
import { describe, expect, it, stubEnv, restoreEnv } from '../../../support/fixtures.js';
import { closeLbug } from '../../../../../dist/core/lbug/lbug-adapter.js';
import { runFullAnalysis } from '../../../../../dist/core/run-analyze.js';

// #4544: `cargo-targets.ts` maps a dependency name to a library root from every
// Cargo.toml in the repository. In each case cargo 1.99 runs the `work` of the
// `before` target, and the `after` target once only the manifest is edited.
const manifest = (name: string, rest = '') =>
  `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n${rest}`;
const app = (dependency: string) => manifest('app', `\n[dependencies]\nmylib = ${dependency}\n`);
const work = (label: string) => `pub fn work() -> &'static str { "${label}" }\n`;
const MAIN =
  "use mylib::work;\n\nfn run() -> &'static str {\n    work()\n}\n\n" +
  'fn main() {\n    println!("{}", run());\n}\n';
const CALLER = 'Function:app/src/main.rs:run';

const CASES: ConfigCase[] = [
  {
    name: 'renamed path dependency',
    files: {
      'app/Cargo.toml': app('{ path = "../liba", package = "liba" }'),
      'app/src/main.rs': MAIN,
      'liba/Cargo.toml': manifest('liba'),
      'liba/src/lib.rs': work('liba'),
      'libb/Cargo.toml': manifest('libb'),
      'libb/src/lib.rs': work('libb'),
    },
    edit: { 'app/Cargo.toml': app('{ path = "../libb", package = "libb" }') },
    caller: CALLER,
    before: ['Function:liba/src/lib.rs:work'],
    after: ['Function:libb/src/lib.rs:work'],
  },
  {
    name: 'path dependency to another copy of the package',
    files: {
      'app/Cargo.toml': app('{ path = "../liba" }'),
      'app/src/main.rs': MAIN,
      'liba/Cargo.toml': manifest('mylib'),
      'liba/src/lib.rs': work('liba'),
      'libb/Cargo.toml': manifest('mylib'),
      'libb/src/lib.rs': work('libb'),
    },
    edit: { 'app/Cargo.toml': app('{ path = "../libb" }') },
    caller: CALLER,
    before: ['Function:liba/src/lib.rs:work'],
    after: ['Function:libb/src/lib.rs:work'],
  },
  {
    name: 'workspace dependency in the root manifest',
    files: {
      'Cargo.toml':
        '[workspace]\nmembers = ["app", "liba", "libb"]\nresolver = "2"\n\n' +
        '[workspace.dependencies]\nmylib = { path = "liba", package = "liba" }\n',
      'app/Cargo.toml': app('{ workspace = true }'),
      'app/src/main.rs': MAIN,
      'liba/Cargo.toml': manifest('liba'),
      'liba/src/lib.rs': work('liba'),
      'libb/Cargo.toml': manifest('libb'),
      'libb/src/lib.rs': work('libb'),
    },
    edit: {
      'Cargo.toml':
        '[workspace]\nmembers = ["app", "liba", "libb"]\nresolver = "2"\n\n' +
        '[workspace.dependencies]\nmylib = { path = "libb", package = "libb" }\n',
    },
    caller: CALLER,
    before: ['Function:liba/src/lib.rs:work'],
    after: ['Function:libb/src/lib.rs:work'],
  },
  {
    name: "library path in the dependency's own manifest",
    files: {
      'app/Cargo.toml': app('{ path = "../liba", package = "liba" }'),
      'app/src/main.rs': MAIN,
      'liba/Cargo.toml': manifest('liba', '\n[lib]\npath = "src/a.rs"\n'),
      'liba/src/a.rs': work('liba-a'),
      'liba/src/b.rs': work('liba-b'),
    },
    edit: { 'liba/Cargo.toml': manifest('liba', '\n[lib]\npath = "src/b.rs"\n') },
    caller: CALLER,
    before: ['Function:liba/src/a.rs:work'],
    after: ['Function:liba/src/b.rs:work'],
  },
];

describe('incremental analyze re-resolves unchanged files when build configuration changes', () => {
  it.each(CASES)(
    '$name: a config-only commit matches a cold rebuild',
    registerIncrementalCases({ runFullAnalysis, closeLbug, expect, stubEnv, restoreEnv }),
    180_000,
  );
});
