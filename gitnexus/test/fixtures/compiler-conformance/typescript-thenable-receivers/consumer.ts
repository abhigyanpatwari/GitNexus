import { Remote } from './wrappers.js'
class Promise<T> { run() {} }
class Real { run() {} }
export async function consume(first: Remote) {
  (await first.request()).run();
  const x = await first.request();
  x.run();
  first.request().run();
}
