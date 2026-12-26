import { draw } from '#draw';
import { draw as paint } from 'palette/paint';

export function render() {
  return draw() + paint();
}

export async function load() {
  const mod = await import('#draw');
  return mod.draw();
}
