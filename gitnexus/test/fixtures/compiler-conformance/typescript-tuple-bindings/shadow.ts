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

export function annotatedRest(row: [Blue]) {
  const [...[first]]: [Blue] = row;
  first.save();
}

export function nestedRest([head, ...[, ...[[first, ...[second]], ...tail]]]: [Blue, Blue, Imported, Blue]) {
  head.save();
  first.save();
  second.save();
  tail[0].save();
}

export function defaultRest([.../* rest */ [first = new Blue()]]: [Blue?]) {
  first.save();
}

export function opaqueRest([, ...[first]]: [Blue, any]) {
  first.save();
}
