export class Service {
  check() { return 'actual'; }
}
export type Table = Map<string, Service>;
export type Reversed<V, K> = Map<K, V>;
export type Reader<V> = ReadonlyMap<string, V>;
export class Box {
  table!: ReadonlyMap<string, Service>;
}
