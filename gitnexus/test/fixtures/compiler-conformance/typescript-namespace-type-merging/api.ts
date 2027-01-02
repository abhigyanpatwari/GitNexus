export namespace Box {
  export interface Joined { left: number; }
  export enum Status { Ready = 1 }
  interface Private { left: string; }
}
export namespace Box {
  export interface Joined { right: number; }
  export enum Status { Done = 2 }
  interface Private { right: string; }
}
export function local(value: Box.Joined, status: Box.Status) { return value.left + value.right + status; }
