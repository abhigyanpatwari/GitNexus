import * as matrixApi from '../../../support/fixtures.js';
import {
  registerGenericFields,
  type Case,
} from '../../../../../test/helpers/generic-field-receiver.js';
const CASES: readonly Case[] = [
  {
    name: 'go',
    file: 'a.go',
    source: `package main

type User struct{}

type Repo[T any] interface{ Save(x T) }

type UserRepo struct{}

func (r UserRepo) Save(x User) {}

type Plain interface{ Save(x User) }

type PlainRepo struct{}

func (r PlainRepo) Save(x User) {}

type GenericSvc struct{ repo Repo[User] }

func (s GenericSvc) RunGeneric(u User) { s.repo.Save(u) }

type ControlSvc struct{ plain Plain }

func (s ControlSvc) RunControl(u User) { s.plain.Save(u) }
`,
    rows: [
      {
        caller: 'RunControl',
        targets: [
          'Method:a.go:Plain.Save#1',
          'Method:a.go:PlainRepo.Save#1',
          'Method:a.go:UserRepo.Save#1',
        ],
        note: 'control: Go structural satisfaction fans out to both value-receiver impls (#2829)',
      },
      {
        caller: 'RunGeneric',
        targets: [
          'Method:a.go:PlainRepo.Save#1',
          'Method:a.go:Repo.Save#1',
          'Method:a.go:UserRepo.Save#1',
        ],
        note: 'the bracket spelling always typed the receiver; what it lacked was structural satisfaction against a GENERIC interface. `Repo[User]` now instantiates to `interface{ Save(x User) }`, which both value-receiver impls satisfy — so Go finally matches its own control instead of stopping at the declaration.',
        // Go was EXCLUDED from this sweep while its generic field stopped at
        // the declaration and its control fanned out — an exclusion that was
        // the taxonomy quietly admitting a bug rather than describing a
        // language. Generic-interface instantiation closed it, so Go is now an
        // ordinary pair.
        pairsWith: 'RunControl',
      },
    ],
  },
  // ── Go: substitution, not erasure ─────────────────────────────────────────
  // The `go` case above pins the fan-out an instantiation SHOULD produce. This
  // one pins that it is positional: an implementor whose method takes the wrong
  // type argument is not an implementor of that instantiation.
  {
    name: 'go-instantiation-mismatch',
    file: 'a.go',
    source: `package main

type User struct{}

type Order struct{}

type Repo[T any] interface{ Save(x T) }

type UserRepo struct{}

func (r UserRepo) Save(x User) {}

type Plain interface{ Ping() }

type Pinger struct{}

func (p Pinger) Ping() {}

type GenericSvc struct{ repo Repo[Order] }

func (s GenericSvc) RunOrderRepo(o Order) { s.repo.Save(o) }

type ControlSvc struct{ plain Plain }

func (s ControlSvc) RunPlainControl() { s.plain.Ping() }
`,
    rows: [
      {
        caller: 'RunPlainControl',
        targets: ['Method:a.go:Pinger.Ping#0', 'Method:a.go:Plain.Ping#0'],
        note: 'ANTI-VACUITY CONTROL: an ordinary non-generic interface field in the same file DOES fan out to its implementor, so the single target below is a refusal and not a dead fixture',
      },
      {
        caller: 'RunOrderRepo',
        targets: ['Method:a.go:Repo.Save#1'],
        note: 'NEGATIVE: `Repo[Order]` substitutes to `interface{ Save(x Order) }`, which `UserRepo.Save(x User)` does not satisfy — so the declaration is the only target and there is no fan-out. `Repo[Order]` is the ONLY instantiation written in this repo, deliberately: GitNexus holds one node per generic DECLARATION, so a repo that also wrote `Repo[User]` would union both method sets onto it and this row could not distinguish substitution from erasure.',
        // PINNED NON-MATCH, and a DELIBERATE one: `Repo[Order]` must NOT fan out
        // to an implementor of `Save(x User)`, while the non-generic control
        // interface does fan out to its own. Substitution is positional; a match
        // here would mean erasure had crept back in (see the row notes).
        pairsWith: 'RunPlainControl',
        matchesControl: false,
      },
    ],
  },
];

const { it } = matrixApi;
registerGenericFields({ ...matrixApi, register: ({ title, run }) => it(title, run) }, CASES);
