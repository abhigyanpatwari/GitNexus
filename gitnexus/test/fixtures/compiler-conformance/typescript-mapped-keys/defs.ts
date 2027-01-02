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
export type Prefixed<T> = { [P in keyof T as `use${Capitalize<P & string>}`]: T[P] };
export type Plain<T> = { [P in keyof T as `get${string & P}`]: T[P] };
export type Suffixed<T> = { [P in keyof T as `${Capitalize<string & P>}Ref`]: T[P] };
