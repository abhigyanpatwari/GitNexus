import { type Box, StaticOnly } from './api.js';

class Item { run() {} }
class Inherited extends StaticOnly {}
class Delivery {
  then(resolve: (value: Inherited) => void) {}
}

export async function delivered(box: Box<StaticOnly>, pending: Delivery) {
  (await box).run();
  (await pending).run();
  const result = await pending;
  result.run();
}
