function run() { return 1; }
const registry = { run };
const tasks = { execute() { return 2; } };
const arrow = { run: () => 6 };
const expression = { run: function () { return 7; } };
const other = { execute() { return 3; } };
class First { perform() { return 4; } }
class Second { perform() { return 5; } }

export function alias() {
  const run = registry.run;
  return run();
}
export function quoted() {
  const run = registry['run'];
  return run();
}
export function boundProperty() {
  const run = registry.run.bind(registry);
  return run();
}
export function method() {
  const execute = tasks.execute;
  return execute();
}
export function boundMethod() {
  const execute = other.execute.bind(other);
  return execute();
}
export function first() {
  const service = new First();
  const perform = service.perform.bind(service);
  return perform();
}
export function second() {
  const service = new Second();
  const perform = service.perform.bind(service);
  return perform();
}

export function byArrow() {
  const fn = arrow.run;
  return fn();
}
export function byExpression() {
  const fn = expression.run;
  return fn();
}
