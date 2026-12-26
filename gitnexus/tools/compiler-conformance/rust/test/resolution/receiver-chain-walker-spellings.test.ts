import * as matrixApi from '../../../support/fixtures.js';
import {
  registerReceiverChains,
  type LanguageCase,
} from '../../../../../test/helpers/receiver-chain-spellings.js';
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';
const RUST_MODELS = `pub struct Address;

impl Address {
    pub fn save(&self) {}
}

pub struct User {
    pub address: Address,
}

impl User {
    pub fn save(&self) {}
}

pub struct Service;

impl Service {
    pub fn get_typed<T>(&self) -> User {
        User { address: Address }
    }
}
`;

const CASES: readonly LanguageCase[] = [
  {
    language: SupportedLanguages.Rust,
    files: {
      'models.rs': RUST_MODELS,
      'main.rs': `mod models;
use models::{Address, Service, User};

fn explicit_type_args(svc: &Service) {
    svc.get_typed::<User>().save();
}

fn explicit_type_args_then_field(svc: &Service) {
    svc.get_typed::<User>().address.save();
}
`,
    },
    rows: [
      {
        language: 'rust',
        source: 'explicit_type_args',
        member: 'save',
        targets: ['Function:models.rs:User.save#0'],
        drops: [],
      },
      {
        language: 'rust',
        source: 'explicit_type_args_then_field',
        member: 'save',
        targets: ['Function:models.rs:Address.save#0'],
        drops: [],
      },
    ],
  },
];

const { it } = matrixApi;
registerReceiverChains(
  { ...matrixApi, register: ({ title, run }) => it(title, run) },
  CASES,
  isLanguageAvailable,
);
