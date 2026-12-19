import { it, useFixture } from '../../../support/fixtures.js';
import { assertIndexOperands } from '../../../../../test/helpers/assert-index-operands.js';

const source = `<?php
class User { function save() { return 'User.save'; } }
function closed() { /** @var User[] $xs */ $xs=[new User]; return $xs[fn() => 0]->save(); }
function closureKey() { /** @var User[] $xs */ $xs=[new User]; return $xs[function() { return 0; }]->save(); }
function parenArray() { /** @var User[] $xs */ $xs=[new User]; return $xs[([])]->save(); }
function nestedNegative() { $xs=[[new User]]; return $xs[0][[]]->save(); }
function scalar() { /** @var User[] $xs */ $xs=[new User]; return $xs[false]->save(); }
function mapped() { /** @var User[] $xs */ $xs=['0' => new User]; return $xs["0"]->save(); }
`;
const result = useFixture(
  'php-index-expressions',
  { 'Keys.php': source },
  { workerPoolSize: 1, skipGraphPhases: true },
);

it('rejects function objects and nested array offsets on concrete PHP arrays', () => {
  assertIndexOperands(result(), 'Keys.php', source, ['mapped', 'scalar']);
});
