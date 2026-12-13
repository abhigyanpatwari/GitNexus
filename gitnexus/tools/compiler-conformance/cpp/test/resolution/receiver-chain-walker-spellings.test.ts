import * as matrixApi from '../../../support/fixtures.js';
import {
  registerReceiverChains,
  type LanguageCase,
} from '../../../../../test/helpers/receiver-chain-spellings.js';
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';
const CPP_MODELS = `#pragma once

class Address {
public:
    void save();
};

class User {
public:
    Address addr;
    void save();
};

class Service {
public:
    User* getUser();
    template <typename T>
    T* getTyped();
};
`;

const CASES: readonly LanguageCase[] = [
  {
    language: SupportedLanguages.CPlusPlus,
    files: {
      'models.h': CPP_MODELS,
      'main.cpp': `#include "models.h"

void explicitTypeArgs(Service* svc) {
    svc->getTyped<User>()->save();
}
`,
    },
    rows: [
      {
        // KNOWN GAP. The chain step is now `getTyped`, not `getTyped<User>`, but
        // `template <typename T> T* getTyped()` has no return type until the
        // call's type arguments are substituted for `T`.
        language: 'cpp',
        source: 'explicitTypeArgs',
        member: 'save',
        targets: [],
        drops: ['main.cpp:4'],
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
