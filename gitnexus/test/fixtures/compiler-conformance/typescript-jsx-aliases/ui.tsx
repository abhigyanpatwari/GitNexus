export interface Named { title: string; }
export class Panel {
  read() { return 'panel'; }
}
export function label() { return 'text'; }
export function View<T extends Named>(props: T) { return props.title; }
export function Outer() { return <View title={label()} />; }
