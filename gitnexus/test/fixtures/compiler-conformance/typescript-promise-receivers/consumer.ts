import { Remote, Another } from './wrappers.js'
class Promise<T> { run() {} }
class Real { run() {} }
export async function consume(first: Remote, other: Another) {
  (await first.request()).run();
  first.request().run();
  (await other.request()).run();
  other.request().run();
  const x = await first.request();
  x.run();
  const task = first.request();
  task.run();
}
