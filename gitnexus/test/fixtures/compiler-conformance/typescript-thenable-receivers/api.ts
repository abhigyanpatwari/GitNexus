export class Item {
  run() {}
}

export interface Task<T> {
  then(resolve: (value: T) => void): void;
  run(): void;
}

export class Box<T> {
  then(resolve: (value: T) => void) {}
  run() {}
}

export class Fixed<T> {
  then(resolve: (value: Item) => void) {}
  run() {}
}

export class StaticOnly {
  static then(resolve: (value: Item) => void) {}
  run() {}
}
