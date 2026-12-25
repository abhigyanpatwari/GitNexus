import { it } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

it('selects a single public signature and rejects arguments accepted only by the implementation', async () => {
  await assertCachedCalls(
    {
      'service.ts': `class Entry { save() {} }
class Snapshot { save() {} }
export class Service {
  use(id: number): Entry;
  use(id?: number) { return new Entry(); }
  blank(): Entry;
  blank(id?: number) { return new Entry(); }
  static use(label: string): Snapshot;
  static use(label?: string) { return new Snapshot(); }
  restricted(this: Derived, id: number): Entry;
  restricted(id?: number) { return new Entry(); }
  constrained<T extends string>(id: number): Entry;
  constrained(id?: number) { return new Entry(); }
}
export class Derived extends Service { flag = true; }`,
      'caller.ts': `import { Service as Factory, Derived } from './service.js';
export function direct(s: Factory) {
  const item = s.use(1);
  item.save();
}
export function inherited(s: Derived) {
  const item = s.blank();
  item.save();
}
export function snapshot() {
  const item = Factory.use('one');
  item.save();
}
export function allowed(s: Derived) {
  const item = s.restricted(1);
  item.save();
}
export function invalid(s: Factory) {
  s.use();
  s.use('one');
  s.blank(1);
  Factory.use(1);
  Factory.use();
  s.restricted(1);
  s.constrained<number>(1);
}`,
    },
    [
      'Function:caller.ts:direct -> Method:service.ts:Service.use#1@5:2',
      'Function:caller.ts:direct -> Method:service.ts:Entry.save#0',
      'Function:caller.ts:inherited -> Method:service.ts:Service.blank#0',
      'Function:caller.ts:inherited -> Method:service.ts:Entry.save#0',
      'Function:caller.ts:snapshot -> Method:service.ts:Service.use#1@9:2',
      'Function:caller.ts:snapshot -> Method:service.ts:Snapshot.save#0',
      'Function:caller.ts:allowed -> Method:service.ts:Service.restricted#1',
      'Function:caller.ts:allowed -> Method:service.ts:Entry.save#0',
      'Method:service.ts:Service.use#1@5:2 -> Class:service.ts:Entry',
      'Method:service.ts:Service.blank#1 -> Class:service.ts:Entry',
      'Method:service.ts:Service.use#1@9:2 -> Class:service.ts:Snapshot',
      'Method:service.ts:Service.restricted#1 -> Class:service.ts:Entry',
      'Method:service.ts:Service.constrained#1 -> Class:service.ts:Entry',
    ],
  );
});
