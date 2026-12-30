import * as matrixApi from '../../../support/fixtures.js';
import {
  registerGenericFields,
  type Case,
} from '../../../../../test/helpers/generic-field-receiver.js';
const CASES: readonly Case[] = [
  {
    name: 'php-typed-property',
    file: 'a.php',
    source: `<?php
class User {}
class Repo { public function save(User $x) {} }
class Plain { public function save(User $x) {} }
class GenericSvc {
    private Repo $repo;
    public function runGeneric(User $u) { $this->repo->save($u); }
}
class ControlSvc {
    private Plain $plain;
    public function runControl(User $u) { $this->plain->save($u); }
}
`,
    rows: [
      {
        caller: 'runControl',
        targets: ['Method:a.php:Plain.save#1'],
        note: 'control',
      },
      {
        caller: 'runGeneric',
        targets: ['Method:a.php:Repo.save#1'],
        note: 'PHP has no generic type syntax — `private Repo<User> $repo;` is a parse error — so a NATIVE typed property is the closest analogue and is pinned so neither the shared change nor the new docblock pass can regress it. The docblock spelling PHP actually uses for generics is a separate capture path with its own case below; this row must keep passing whatever that one does.',
        // Newly swept: this case always had a control and a generic row in one
        // fixture and was simply absent from the hand-maintained list the sweep
        // used to be — which is the failure mode deriving it from the rows
        // removes.
        pairsWith: 'runControl',
      },
    ],
  },
  {
    name: 'php-docblock-property',
    file: 'a.php',
    source: `<?php
class User {}
class Repo { public function save(User $x) {} }
class Plain { public function save(User $x) {} }
class DocSvc {
    /** @var Repo<User> */
    private $repo;
    /** @var Plain */
    private $plain;
    /** @var Repo[] */
    private $many;
    /** @var list<User> */
    private $listed;
    /** @var Repo|Plain */
    private $united;
    public function runPhpDocGeneric(User $u) { $this->repo->save($u); }
    public function runPhpDocControl(User $u) { $this->plain->save($u); }
    public function runPhpDocArray(User $u) { $this->many->save($u); }
    public function runPhpDocList(User $u) { $this->listed->save($u); }
    public function runPhpDocUnion(User $u) { $this->united->save($u); }
}
`,
    rows: [
      {
        caller: 'runPhpDocControl',
        targets: ['Method:a.php:Plain.save#1'],
        note: 'control: a NON-generic `@var Plain` on an untyped property bound nothing either, which is what makes the row below a docblock gap rather than a generics one',
      },
      {
        caller: 'runPhpDocGeneric',
        targets: ['Method:a.php:Repo.save#1'],
        note: '`@var Repo<User>` — the only spelling PHP has for a generic field, and the reason the arguments are erased in the PHP capture rather than left to the shared lookup: `normalizePhpType` reduces `X<Y>` to `Y` for the foreach/element convention, so passing the spelling through bound the field to `User` and emitted `User::save`. A WRONG edge, so the erasure happens before that rule can read it.',
        pairsWith: 'runPhpDocControl',
      },
      {
        caller: 'runPhpDocArray',
        targets: [],
        note: 'DECLINE, pinned: `@var Repo[]` types an ARRAY. Binding it to `Repo` would claim `$this->many->find(...)` for a repository class, so the array spelling emits no field binding at all — `extractPropertyElementType` reads the same annotation for `foreach`, and the two readings must not collide.',
      },
      {
        caller: 'runPhpDocList',
        targets: [],
        note: 'DECLINE, pinned: `@var list<User>` erases to `list`, which PHP has no type for — so the only class it could ever bind is a workspace class that happens to be called `list`, i.e. exactly the wrong-edge direction. Compared case-folded rather than by listing spellings.',
      },
      {
        caller: 'runPhpDocUnion',
        targets: [],
        note: 'DECLINE, pinned, and NOT by a rule of the docblock pass: `Repo|Plain` reaches the same `normalizePhpType` a native `private Repo|Plain $x;` goes through and is rejected there. The row is here because "delegated" is a claim about behaviour, and this is the measurement of it.',
      },
    ],
  },
];

const { it } = matrixApi;
registerGenericFields({ ...matrixApi, register: ({ title, run }) => it(title, run) }, CASES);
