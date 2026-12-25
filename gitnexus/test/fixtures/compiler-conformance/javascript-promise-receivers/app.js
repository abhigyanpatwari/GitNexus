import { load, Api } from './server.js';
class Service { run() {} }
/** @param {Api} api */
export async function consume(api) {
  (await load()).run();
  const result = await load();
  result.run();
  (await api.request()).run();
  const assigned = await api.request();
  assigned.run();
  const pending = load();
  (await pending).run();
  const settled = await pending;
  settled.run();
}
