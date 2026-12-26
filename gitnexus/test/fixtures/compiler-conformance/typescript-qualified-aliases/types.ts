namespace Values {
  export class Task { run() { return 1; } }
  export function run() { return 2; }
  export interface Item { component: Task }
}
import Alias = Values;
import Box = Alias . Task;
import Field = Values.Item;
import handler = Values /* local namespace */ . run;
class Task { run() { return 3; } }
export function use(item: Field, value: Box) {
  const box = new Box();
  return box.run() + value.run() + handler() + item.component.run() + new Task().run();
}
