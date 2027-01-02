import { draw as plain } from './shape.js';
import { draw as es } from './shape.mjs';
import { draw as common } from './shape.cjs';
import { draw as publish } from '#draw';

export function render() {
  return plain() + es() + common() + publish();
}
