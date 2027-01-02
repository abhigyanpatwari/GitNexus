export class Real { run() {} }
export class Promise<T> { run() {}
  then(resolve: (value: T) => void) {}
}
export class Remote {
  request(): Promise<Real> { return new Promise(); }
}
