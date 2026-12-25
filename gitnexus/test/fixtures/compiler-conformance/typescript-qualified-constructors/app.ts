import * as Models from './barrel.js';

class Product { run() {} }
class Item { run() {} }

export function direct() {
  new Models.Product().run();
  new Models.Item().run();
}
export function assigned() {
  const first = new Models /* alias */ . Product();
  first.run();
  const second = new Models.Item();
  second.run();
}
export function masked(Product: number) {
  new Models.Product().run();
}
export function nested() {
  new Models.nested.Product().run();
}
export function plain() {
  new Product().run();
  new Item().run();
}
export function shadow(Models: any) {
  new Models.Product();
}
