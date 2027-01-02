export class Service {
  perform(value: number) { return value; }
}
export class Shadow {
  perform(value: number) { return value + 1; }
}
export function imported(value: number) { return value; }
