export class Left {
  run() {}
}
export class Right {
  run() {}
}
export interface State {
  left: Left;
  right: Right;
}
export type ReadRight = State['right'];
export type Extended = State & { extra: number };
export type ObjectState = { left: Left; right: Right };
export type RightOnly = Pick<State, 'right'>;
export type Table<T> = { [P in keyof T]: T[P] };
export type Decide<T> = T extends number ? Left : Right;

// An unrelated declaration with the same name as the mapped parameter.
export class P {}
export type KeepP = P;
export type Keys = 'left' | 'right';
export type ByKey = { [P in Keys]: State[P] };
export class U {}
export type Unwrap<T> = T extends Promise<infer U> ? U : U;
