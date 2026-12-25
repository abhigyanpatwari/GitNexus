import { load, Api } from './server.js';
class Service { run() {} }
export async function consume(api: Api) {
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
