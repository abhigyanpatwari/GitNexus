import * as api from './barrel.js';
import * as service from './bridge.js';

class Item { close() {} }

export function nested(value: api.lib.State.Item, other: service.tools.lib.Other.Item) {
  value.close();
  other.close();
  new api.lib.State.Item().close();
  new service.tools.lib.Other.Item().close();
}
