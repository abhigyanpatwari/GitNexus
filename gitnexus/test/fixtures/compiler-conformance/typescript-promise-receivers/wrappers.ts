export class Real { run() {} }
export class Promise<T> { run() {} }
export class Remote {
  request(): Promise<Real> { return new Promise(); }
}
export class Another {
  request(): Promise<Real> { return new Promise(); }
}
export async function resolve(first: Remote, second: Another) {
  (await first.request()).run();
  first.request().run();
  (await second.request()).run();
  second.request().run();
}
