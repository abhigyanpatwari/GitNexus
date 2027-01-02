import { Holder as Store, Child } from './services.js';

class Item { run() {} }
class Instance { run() {} }

export function view(owner: Store) {
  owner.current.run();
  owner.saved.get().run();
  Store.current.run();
  Store.saved.get().run();
  Child.current.run();
  Child.saved.get().run();
}
