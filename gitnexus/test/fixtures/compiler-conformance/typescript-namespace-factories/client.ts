import { State as Imported, Other } from './library.js';
import * as api from './library.js';
import { State as Status, create as build } from './merged.js';
import * as merged from './merged.js';

class Item { close() {} }
class Local { start(): Item { return new Item(); } }

export function use() {
  Imported.start().close();
  const result = Other.start();
  result.close();
  new Imported.Item().close();
  new Other.Item().close();
}

export function shadow(Imported: Local) {
  Imported.start().close();
}

export function qualified(first: api.State.Item, second: api.Other.Item) {
  first.close();
  second.close();
  api.State.start().close();
}

export function augmented() {
  Status.run();
  Status.begin();
  merged.State.run();
  merged.State.begin();
  return build() + build.inspect();
}
