import { Service, imported } from './services';

function selected(value: number) { return value; }
function decoy(value: number) { return value + 1; }
const registry = { run: selected };
const other = { run: decoy };
const operations = { execute(value: number) { return value; } };
const duplicate = { execute(value: number) { return value + 1; } };

export function aliased() {
  const execute = registry.run;
  const second = other['run'];
  execute(1);
  second(2);
}

export function lexical() {
  function selected() { return -1; }
  const execute = registry.run;
  execute(1);
  selected();
}

export function objectMethods() {
  const execute = operations.execute;
  const second = duplicate.execute.bind(duplicate);
  execute(3);
  second(4);
}

export function bound(service: Service) {
  const one = selected.bind(undefined);
  const two = registry.run.bind(registry);
  const three = imported.bind(undefined);
  const four = service.perform.bind(service);
  one(1);
  two(2);
  three(3);
  four(4);
}

export function constructed() {
  const service = new Service();
  const run = service.perform.bind(service);
  run(5);
}

export function dynamic(obj: any, key: string) {
  const p = obj[key];
  p.run();
}

export function shadowParameter(service: any) {
  const f = service.perform.bind(service);
  f(1);
}
export function typedReceiver(map: Record<string, Service>, key: string) {
  const value: Service = map[key];
  value.perform(1);
}

export function copied(service: Service, plugin: Plugin) {
  const execute = service.perform;
  const maybe = plugin.perform;
  execute(1);
  if (maybe) maybe(2);
}

interface Plugin {
  perform?(value: number): number;
}
