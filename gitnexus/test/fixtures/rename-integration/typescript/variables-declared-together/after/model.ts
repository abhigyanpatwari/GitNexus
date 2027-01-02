export let breadth = 1,
  height = 2;

export function area(): number {
  const [left, right] = [breadth, height];
  return left * right;
}
