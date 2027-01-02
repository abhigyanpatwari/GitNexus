import { it } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

for (const file of ['owner.ts', 'owner.js']) {
  const method = (name: string) => 'Method:' + file + ':' + name + '#0';
  const fn = (name: string) => 'Function:' + file + ':' + name;

  it('keeps object method receivers inside the literal in ' + file, async () => {
    // ECMA-262 §15.4.4 sets the home object. The body can use its own
    // prototype through super, but cannot see Child's base through super.
    await assertCachedCalls(
      {
        [file]: `class Base { run() {} }
export class Child extends Base {
  run() {}
  build() {
    const local = {
      run() {},
      work() { this.run(); },
      viaBase() { super.run?.(); },
      viaArrow() { return () => super.run?.(); },
      parent: () => this.run(),
      parentBase: () => super.run(),
    };
    return local;
  }
  detached() { return function () { this.run(); }; }
  attached() { return () => super.run(); }
}`,
      },
      [
        method('Child.build.work@6:6') + ' -> ' + method('Child.build.run@5:6'),
        fn('Child.build.parent@9:6') + ' -> ' + method('Child.run'),
        fn('Child.build.parentBase@10:6') + ' -> ' + method('Base.run'),
        fn('Child.attached.fn@15:22') + ' -> ' + method('Base.run'),
      ],
    );
  });

  it('evaluates method keys and class heritage outside the new receiver in ' + file, async () => {
    // TS2465 rejects this in a computed class key. JavaScript evaluates it
    // with the outer receiver before the class's methods exist.
    const thisKey = file.endsWith('.js') ? '[this.own()]() {}' : '';
    await assertCachedCalls(
      {
        [file]: `class Base {
  key() { return 'a'; }
  root() { return class {}; }
}
export class Child extends Base {
  own() { return 'b'; }
  object() {
    return { [super.key()]() {}, [this.own()]() {} };
  }
  child() {
    return class Inner extends super.root() {
      [super.key()]() {}
      ${thisKey}
      own() {}
      use() { this.own(); }
    };
  }
}`,
      },
      [
        method('Child.object') + ' -> ' + method('Base.key'),
        method('Child.object') + ' -> ' + method('Child.own'),
        method('Child.child') + ' -> ' + method('Base.root'),
        method('Child.child') + ' -> ' + method('Base.key'),
        ...(thisKey ? [method('Child.child') + ' -> ' + method('Child.own')] : []),
        method('Child.Inner@10:11.use') + ' -> ' + method('Child.Inner@10:11.own'),
      ],
    );
  });
}
