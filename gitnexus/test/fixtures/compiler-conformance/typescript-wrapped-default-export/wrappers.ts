// Identity-typed wrappers: the compiler resolves a call through
// `export default memo(Card)` to Card's own declaration (#4151).
export function memo<T>(component: T): T {
  return component;
}
export function forwardRef<T>(render: T): T {
  return render;
}
export function withRouter<T>(component: T): T {
  return component;
}
// Not a component wrapper: the result is a different callable, so neither the
// compiler nor GitNexus selects the argument.
export function createRenderer<T>(component: T): typeof Math.random {
  void component;
  return Math.random;
}
