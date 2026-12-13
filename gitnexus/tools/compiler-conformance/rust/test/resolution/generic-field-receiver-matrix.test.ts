import * as matrixApi from '../../../support/fixtures.js';
import {
  registerGenericFields,
  type Case,
} from '../../../../../test/helpers/generic-field-receiver.js';
const CASES: readonly Case[] = [
  {
    name: 'rust',
    file: 'a.rs',
    source: `
pub struct User {}
pub struct Repo<T> { pub item: T }
impl<T> Repo<T> { pub fn save(&self, x: &User) {} }
pub struct Plain {}
impl Plain { pub fn save(&self, x: &User) {} }
pub struct GenericSvc { repo: Repo<User> }
impl GenericSvc { pub fn run_generic(&self, u: &User) { self.repo.save(u); } }
pub struct ControlSvc { plain: Plain }
impl ControlSvc { pub fn run_control(&self, u: &User) { self.plain.save(u); } }
`,
    rows: [
      {
        caller: 'run_control',
        targets: ['Function:a.rs:Plain.save#1'],
        note: 'control: concrete receiver, no fan-out',
      },
      {
        caller: 'run_generic',
        targets: ['Function:a.rs:Repo.save#1'],
        note: 'ALREADY CORRECT. Pinned against regression.',
        pairsWith: 'run_control',
      },
    ],
  },
  {
    name: 'rust-nested-generic',
    file: 'a.rs',
    source: `
pub struct User {}
pub struct Repo<T> { pub item: T }
impl<T> Repo<T> { pub fn save(&self, x: &User) {} }
pub struct Svc { repo: Repo<Repo<User>> }
impl Svc { pub fn run_nested(&self, u: &User) { self.repo.save(u); } }
`,
    rows: [
      {
        caller: 'run_nested',
        targets: ['Function:a.rs:Repo.save#1'],
        note: 'nested generic `Repo<Repo<User>>` — the depth-aware scan must not stop at the inner `>`. INTERPRET-TIME PATH: cannot fail on a revert of the shared lookup.',
      },
    ],
    unpaired:
      "one row, adding the nested SPELLING `Repo<Repo<User>>`; Rust's control/generic pair is the `rust` case",
  },
];

const { it } = matrixApi;
registerGenericFields({ ...matrixApi, register: ({ title, run }) => it(title, run) }, CASES);
