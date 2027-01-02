export class Target {
  static make() { return 3; }
  read() { return 4; }
}
export type Indirect = Target;
export type Forward = Indirect;
