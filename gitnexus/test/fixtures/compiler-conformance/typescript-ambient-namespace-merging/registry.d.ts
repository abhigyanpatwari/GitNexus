export namespace Library {
  interface Data { value: number; }
  namespace Child { interface Inner { first: number; } }
}
export namespace Library {
  interface Data { second: number; }
  namespace Child { interface Inner { last: number; } }
}
