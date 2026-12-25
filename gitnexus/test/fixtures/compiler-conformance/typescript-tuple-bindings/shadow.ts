import type { Pair as Imported } from './owners.js';

class Blue {
  save() {}
}

export function aliasOwner([, second]: Imported, local: Blue) {
  second.save();
  local.save();
}

export function localAliasOwner(pair: Imported, local: Blue) {
  const [, second] = pair;
  second.save();
  local.save();
}
