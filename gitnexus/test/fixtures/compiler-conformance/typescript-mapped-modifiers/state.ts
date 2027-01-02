class A { fire() { return 1; } }
class B { fire() { return 2; } }
interface State { left?: A; right: B; }
type RequiredFields<T> = { [K in keyof T]-?: T[K] };
type OptionalFields<T> = { [K in keyof T]+?: T[K] };
type Optional<T> = { [K in keyof T]?: T[K] };
export function use(s: RequiredFields<State>, a: OptionalFields<State>, b: Optional<State>) {
  return s.left.fire() + (a.right?.fire() ?? 0) + (b.left?.fire() ?? 0);
}
