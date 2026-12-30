import * as matrixApi from '../../../support/fixtures.js';
import {
  registerReceiverChains,
  type LanguageCase,
} from '../../../../../test/helpers/receiver-chain-spellings.js';
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';
const RUBY_MODELS = `class Address
  def save; end
end

class User
  attr_reader :address
  def initialize
    @address = Address.new
  end
  def save; end
end
`;

const CASES: readonly LanguageCase[] = [
  {
    language: SupportedLanguages.Ruby,
    files: {
      'models.rb': RUBY_MODELS,
      'main.rb': `require_relative 'models'

def index_element(repos)
  repos[0].save
end
`,
    },
    rows: [
      {
        // KNOWN GAP. `repos` is untyped, so there is nothing to fold; the
        // `3|repos|i` chain makes the miss visible instead of silent.
        language: 'ruby',
        source: 'index_element',
        member: 'save',
        targets: [],
        drops: ['main.rb:4'],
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
