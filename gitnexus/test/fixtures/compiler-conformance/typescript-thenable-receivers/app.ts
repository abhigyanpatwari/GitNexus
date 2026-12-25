import type { Box, Task, Fixed, StaticOnly } from './api.js';

class Item {
  run() {}
}

class Promise<T> {
  then(resolve: (value: T) => void) {}
  run() {}
}

export async function use(box: Box<Item>, task: Task<Item>, fixed: Fixed<Item>, plain: StaticOnly) {
  (await box).run();
  box.run();
  const value = await box;
  value.run();
  (await fixed).run();
  fixed.run();
  (await task).run();
  task.run();
  (await plain).run();
  plain.run();
}

export async function custom(shadow: Promise<Item>) {
  (await shadow).run();
  shadow.run();
  const result = await shadow;
  result.run();
}
