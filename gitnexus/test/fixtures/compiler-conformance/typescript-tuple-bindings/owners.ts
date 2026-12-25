export class Red {
  save() {}
}

export class Blue {
  save() {}
}

export class Outside {
  save() {}
}

export type Pair = readonly [first: Red, second: Blue];
