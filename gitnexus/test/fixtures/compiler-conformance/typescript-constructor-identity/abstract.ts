abstract class Pipeline {}
abstract class Equivalent {}
class Concrete {}
class Accepted { run() {} }
class Other { run() {} }

class Factory {
  accepts(value: typeof Pipeline): Accepted;
  accepts(value: unknown): Other;
  accepts(value: unknown): Accepted | Other { return new Accepted(); }
}

function construct(value: typeof Concrete): Accepted;
function construct(value: unknown): Other;
function construct(value: unknown): Accepted | Other { return new Other(); }

export function compatible(factory: Factory) {
  factory.accepts(Equivalent).run();
  factory.accepts(Concrete).run();
  construct(Equivalent).run();
  construct(Concrete).run();
}

abstract class Task { execute() {} }
abstract class EquivalentTask { execute() { return 1; } }
class OptionalTask { constructor(value?: number) {} execute() {} }
class NeedsArgument { execute(value: number) { return value; } }
class CallableGetter { get execute() { return () => 1; } }
class NeedsInputGetter { get execute() { return (n: number) => n; } }
class ObjectGetter { get execute() { return {}; } }
class QuotedStatic { static 'execute'() {} }
class ComputedStatic { static ['execute']() {} }

class TaskFactory {
  create(value: typeof Task): Accepted;
  create(value: unknown): Other;
  create(value: unknown): Accepted | Other { throw new Error(); }
}

export function tasks(factory: TaskFactory) {
  factory.create(Task).run();
  factory.create(EquivalentTask).run();
  factory.create(OptionalTask).run();
  factory.create(NeedsArgument).run();
  factory.create(CallableGetter).run();
  factory.create(NeedsInputGetter).run();
  factory.create(ObjectGetter).run();
  factory.create(QuotedStatic).run();
  factory.create(ComputedStatic).run();
}
