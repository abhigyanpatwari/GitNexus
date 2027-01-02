export let width = 1,
  height = 2;

export function area(): number {
  const [left, right] = [width, height];
  return left * right;
}
