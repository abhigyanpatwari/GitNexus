import { test } from 'node:test';
import { assertCachedCalls, assertCallAt } from '../../../support/cached-calls.js';

const writerObject = `  const old = {
    run: initial,
    update() { this.run = initial; },
    second() { this.run = active; },
    install() { this.update = this.second; }
  };`;

for (const file of ['callbacks.js', 'callbacks.ts']) {
  const fn = 'Function:' + file + ':';
  const method = 'Method:' + file + ':';
  const caller = fn + 'run';

  test('keeps calls before a possible helper invocation in ' + file, async () => {
    const source = `function first() {}
function next() {}
export function run(flag = false) {
  const source = { click: next };
  const target = { run: first };
  function store() { target.run = source.click; }
  const before = target.run();
  if (flag) store();
  return [before, target.run()];
}`;
    await assertCachedCalls(
      { [file]: source },
      ['first', 'run.store@5:2'].map((name) => caller + ' -> ' + fn + name),
      ({ graph }) => assertCallAt(graph, caller, fn + 'first', '7:17:7:29'),
    );
  });

  test('keeps the receiver through an inert callback before setup in ' + file, async () => {
    const source = `function initial() { return 0; }
function active() { return 1; }
export function run() {
${writerObject}
  old.install();
  const menu = { ...old };
  const before = menu.run();
  menu.update();
  return [before, menu.run(), old.run()];
}`;
    await assertCachedCalls(
      { [file]: source },
      [
        method + 'run.install@7:4#0',
        fn + 'initial',
        method + 'run.second@6:4#0',
        fn + 'active',
        fn + 'initial',
      ].map((target) => caller + ' -> ' + target),
      ({ graph }) => {
        assertCallAt(graph, caller, fn + 'initial', '12:17:12:27');
        assertCallAt(graph, caller, fn + 'active', '14:18:14:28');
      },
    );
  });

  test('withholds a copied method after the destination escapes in ' + file, async () => {
    const source = `function initial() {}
function active() {}
export function run(consume) {
${writerObject}
  old.install();
  const menu = { ...old };
  consume(menu);
  menu.update();
  return [menu.run(), old.run()];
}`;
    await assertCachedCalls(
      { [file]: source },
      [method + 'run.install@7:4#0', fn + 'initial'].map((target) => caller + ' -> ' + target),
      ({ graph }) => assertCallAt(graph, caller, fn + 'initial', '14:22:14:31'),
    );
  });

  test(
    'keeps the copied property declaration after an ordinary data write in ' + file,
    async () => {
      const source = `function initial() {}
function active() {}
export function run() {
${writerObject}
  old.run = active;
  const held = old;
  const menu = { run: held.run };
  return [menu.run(), old.run()];
}`;
      const property = 'Property:' + file + ':run.run@11:17';
      await assertCachedCalls(
        { [file]: source },
        [property, fn + 'active', fn + 'active'].map((target) => caller + ' -> ' + target),
        ({ graph }) => {
          assertCallAt(graph, caller, fn + 'active', '13:10:13:20');
          assertCallAt(graph, caller, property, '13:10:13:20');
        },
      );
    },
  );

  test('preserves the property copied from a definite method result in ' + file, async () => {
    const source = `function initial() {}
function active() {}
export function run() {
${writerObject}
  old.install();
  old.update();
  const menu = { run: old.run };
  return menu.run();
}`;
    const property = 'Property:' + file + ':run.run@11:17';
    await assertCachedCalls(
      { [file]: source },
      [method + 'run.install@7:4#0', method + 'run.second@6:4#0', property, fn + 'active'].map(
        (target) => caller + ' -> ' + target,
      ),
      ({ graph }) => {
        assertCallAt(graph, caller, property, '13:9:13:19');
        assertCallAt(graph, caller, fn + 'active', '13:9:13:19');
      },
    );
  });

  const restorable = `function initial() {}
function active() {}
function later() {}
export function run(flag = false) {
  const old = {
    run: initial,
    update() { this.run = initial; },
    first() { this.run = active; },
    second() { this.run = later; },
    install() { this.update = this.second; },
    restore() { this.update = this.first; }
  };
  if (flag) old.install();`;

  test('uses a restored method on its original receiver in ' + file, async () => {
    const source = `${restorable}
  old.restore();
  old.update();
  return old.run();
}`;
    await assertCachedCalls(
      { [file]: source },
      [
        method + 'run.install@9:4#0',
        method + 'run.restore@10:4#0',
        method + 'run.first@7:4#0',
        fn + 'active',
      ].map((target) => caller + ' -> ' + target),
      ({ graph }) => {
        assertCallAt(graph, caller, method + 'run.first@7:4#0', '15:2:15:14');
        assertCallAt(graph, caller, fn + 'active', '16:9:16:18');
      },
    );
  });

  for (const [form, copy] of [
    ['field assignment', 'const menu = { run: initial }; menu.run = old.run;'],
    ['saved field', 'const held = old.run; const menu = { run: held };'],
  ]) {
    test('keeps the restored method through a ' + form + ' in ' + file, async () => {
      const source = `${restorable}
  old.restore();
  old.update();
  ${copy}
  old.run = initial;
  return [menu.run(), old.run()];
}`;
      await assertCachedCalls(
        { [file]: source },
        [
          method + 'run.install@9:4#0',
          method + 'run.restore@10:4#0',
          method + 'run.first@7:4#0',
          fn + 'active',
          fn + 'initial',
        ].map((target) => caller + ' -> ' + target),
        ({ graph }) => {
          assertCallAt(graph, caller, method + 'run.first@7:4#0', '15:2:15:14');
          assertCallAt(graph, caller, fn + 'active', '18:10:18:20');
          assertCallAt(graph, caller, fn + 'initial', '18:22:18:31');
        },
      );
    });
  }

  test('withholds a field copied after an uncertain method change in ' + file, async () => {
    const source = `${restorable}
  old.update();
  const menu = { run: initial };
  menu.run = old.run;
  return [menu.run(), old.run()];
}`;
    await assertCachedCalls({ [file]: source }, [caller + ' -> ' + method + 'run.install@9:4#0']);
  });

  test('keeps a local snapshot of the method result across a reset in ' + file, async () => {
    const source = `function initial() {}
function active() {}
export function run() {
${writerObject}
  old.install();
  old.update();
  const saved = old.run;
  old.run = initial;
  const menu = { run: saved };
  return [menu.run(), old.run()];
}`;
    await assertCachedCalls(
      { [file]: source },
      [
        method + 'run.install@7:4#0',
        method + 'run.second@6:4#0',
        fn + 'active',
        fn + 'initial',
      ].map((target) => caller + ' -> ' + target),
      ({ graph }) => {
        assertCallAt(graph, caller, fn + 'active', '15:10:15:20');
        assertCallAt(graph, caller, fn + 'initial', '15:22:15:31');
      },
    );
  });

  test('uses the last method installed by a private helper in ' + file, async () => {
    const source = `function initial() {}
function active() {}
export function run() {
  const old = {
    run: initial,
    update() { this.run = initial; },
    first() { this.run = initial; },
    second() { this.run = active; },
    install() { this.update = this.second; }
  };
  function choose() { old.update = old.first; old.update = old.second; }
  choose();
  old.update();
  const menu = { ...old };
  old.run = initial;
  return [menu.run(), old.run()];
}`;
    await assertCachedCalls(
      { [file]: source },
      [fn + 'run.choose@10:2', method + 'run.second@7:4#0', fn + 'active', fn + 'initial'].map(
        (target) => caller + ' -> ' + target,
      ),
      ({ graph }) => {
        assertCallAt(graph, caller, method + 'run.second@7:4#0', '13:2:13:14');
        assertCallAt(graph, caller, fn + 'active', '16:10:16:20');
        assertCallAt(graph, caller, fn + 'initial', '16:22:16:31');
      },
    );
  });

  for (const [form, copy] of [
    ['assignment', 'const menu = { run: original, update: old.first }; menu.update = old.update;'],
    ['literal', 'const menu = { run: original, update: old.update };'],
    ['spread', 'const menu = { ...old };'],
    ['Object.assign', 'const menu = Object.assign({}, old);'],
  ]) {
    test('runs a method copied by ' + form + ' on its new receiver in ' + file, async () => {
      const source = `function original() {}
function installed() {}
function replacement() {}
export function run() {
  const old = {
    run: original,
    update() { this.run = original; },
    first() { this.run = installed; },
    second() { this.run = replacement; },
    install() { this.update = this.second; },
    restore() { this.update = this.first; }
  };
  old.restore();
  old.update();
  old.install();
  ${copy}
  old.update = old.first;
  menu.update();
  return [menu.run(), old.run()];
}`;
      await assertCachedCalls(
        { [file]: source },
        [
          method + 'run.restore@10:4#0',
          method + 'run.first@7:4#0',
          method + 'run.install@9:4#0',
          method + 'run.second@8:4#0',
          fn + 'replacement',
          fn + 'installed',
        ].map((target) => caller + ' -> ' + target),
        ({ graph }) => {
          assertCallAt(graph, caller, method + 'run.first@7:4#0', '14:2:14:14');
          assertCallAt(graph, caller, method + 'run.second@8:4#0', '18:2:18:15');
          assertCallAt(graph, caller, fn + 'replacement', '19:10:19:20');
          assertCallAt(graph, caller, fn + 'installed', '19:22:19:31');
        },
      );
    });
  }

  test(
    'orders a method installed through one alias and read through another in ' + file,
    async () => {
      const source = `function initial() {}
function active() {}
export function run() {
${writerObject}
  const link = old;
  link.install();
  old.update();
  const held = old;
  const menu = { run: held.run };
  return [menu.run(), old.run()];
}`;
      await assertCachedCalls(
        { [file]: source },
        [
          method + 'run.install@7:4#0',
          method + 'run.second@6:4#0',
          fn + 'active',
          fn + 'active',
        ].map((target) => caller + ' -> ' + target),
        ({ graph }) => {
          assertCallAt(graph, caller, method + 'run.install@7:4#0', '11:2:11:16');
          assertCallAt(graph, caller, method + 'run.second@6:4#0', '12:2:12:14');
          assertCallAt(graph, caller, fn + 'active', '15:10:15:20');
          assertCallAt(graph, caller, fn + 'active', '15:22:15:31');
        },
      );
    },
  );

  test('withholds a copied writer after a conditional installation in ' + file, async () => {
    const source = `function initial() {}
function active() {}
export function run(flag = false) {
${writerObject}
  if (flag) old.install();
  const menu = { run: initial, update: old.update };
  menu.update();
  return menu.run();
}`;
    await assertCachedCalls({ [file]: source }, [caller + ' -> ' + method + 'run.install@7:4#0']);
  });

  test('keeps a definite reset separate from a conditional snapshot in ' + file, async () => {
    const source = `function initial() {}
function active() {}
export function run(flag = false) {
${writerObject}
  if (flag) old.install();
  old.update();
  const menu = { ...old };
  old.run = initial;
  return [menu.run(), old.run()];
}`;
    await assertCachedCalls(
      { [file]: source },
      [method + 'run.install@7:4#0', fn + 'initial'].map((target) => caller + ' -> ' + target),
      ({ graph }) => assertCallAt(graph, caller, fn + 'initial', '14:22:14:31'),
    );
  });

  test('saves a property at the helper call in ' + file, async () => {
    const source = `function initial() {}
function installed() {}
function later() {}
export function run() {
  const target = { run: initial };
  const source = { click: initial };
  const control = { click() {} };
  function store() { target.run = source.click; }
  source.click = installed;
  store();
  source.click = later;
  return [target.run(), source.click(), control.click()];
}`;
    await assertCachedCalls(
      { [file]: source },
      [fn + 'run.store@7:2', fn + 'installed', fn + 'later', method + 'run.click@6:20#0'].map(
        (target) => caller + ' -> ' + target,
      ),
      ({ graph }) => {
        assertCallAt(graph, caller, fn + 'installed', '12:10:12:22');
        assertCallAt(graph, caller, fn + 'later', '12:24:12:38');
        assertCallAt(graph, caller, method + 'run.click@6:20#0', '12:40:12:55');
      },
    );
  });

  test('reads the source alias again at each invocation in ' + file, async () => {
    const source = `function initial() {}
function first() {}
function second() {}
export function run() {
  const source = { click: first };
  const alias = source;
  const target = { run: initial };
  const store = () => { target.run = alias.click; };
  store();
  const before = target.run();
  source.click = second;
  store();
  source.click = initial;
  return [before, target.run(), source.click()];
}`;
    await assertCachedCalls(
      { [file]: source },
      ['run.store@7:2', 'first', 'run.store@7:2', 'second', 'initial'].map(
        (name) => caller + ' -> ' + fn + name,
      ),
      ({ graph }) => {
        assertCallAt(graph, caller, fn + 'first', '10:17:10:29');
        assertCallAt(graph, caller, fn + 'second', '14:18:14:30');
        assertCallAt(graph, caller, fn + 'initial', '14:32:14:46');
      },
    );
  });

  test('withholds the saved value after a conditional source write in ' + file, async () => {
    const source = `function initial() {}
function before() {}
function after() {}
export function run(flag = false) {
  const source = { click: before };
  const target = { run: initial };
  function store() { target.run = source.click; }
  if (flag) source.click = after;
  store();
  return target.run();
}`;
    await assertCachedCalls({ [file]: source }, [caller + ' -> ' + fn + 'run.store@6:2']);
  });

  test(
    'keeps earlier reads when an alias of Object.assign updates the source in ' + file,
    async () => {
      const source = `function original() {}
function installed() {}
function replacement() {}
export function run() {
  const button = { click: original };
  const control = { click() {} };
  button.click = installed;
  const saved = button.click;
  const copy = Object.assign({}, button);
  const spread = { ...button };
  const change = Object.assign;
  change(button, { click: replacement });
  return [saved(), copy.click(), spread.click(), button.click(), control.click()];
}`;
      await assertCachedCalls(
        { [file]: source },
        ['installed', 'installed', 'installed', 'replacement', 'control'].map(
          (name) =>
            caller + ' -> ' + (name === 'control' ? method + 'run.click@5:20#0' : fn + name),
        ),
        ({ graph }) => {
          assertCallAt(graph, caller, fn + 'installed', '13:10:13:17');
          assertCallAt(graph, caller, fn + 'installed', '13:19:13:31');
          assertCallAt(graph, caller, fn + 'installed', '13:33:13:47');
          assertCallAt(graph, caller, fn + 'replacement', '13:49:13:63');
        },
      );
    },
  );

  test(
    'copies the last matching own field and keeps unrelated writes separate in ' + file,
    async () => {
      const source = `function preview() {}
function save() {}
function publish() {}
export function run() {
  const draft = { click: preview };
  const release = { click: publish };
  const other = { click: preview };
  draft.click = save;
  const first = Object.assign({}, draft, release);
  const second = Object.assign({}, release, draft);
  Object.assign(other, { click: publish });
  return [first.click(), second.click(), draft.click(), other.click()];
}`;
      await assertCachedCalls(
        { [file]: source },
        ['publish', 'save', 'save', 'publish'].map((name) => caller + ' -> ' + fn + name),
        ({ graph }) => {
          assertCallAt(graph, caller, fn + 'publish', '12:10:12:23');
          assertCallAt(graph, caller, fn + 'save', '12:25:12:39');
          assertCallAt(graph, caller, fn + 'publish', '12:56:12:69');
        },
      );
    },
  );

  test(
    'orders writes through a local alias and a receiver alias around spreads in ' + file,
    async () => {
      const source = `function preview() {}
function save() {}
function publish() {}
export function run() {
  const button = { click: preview };
  const other = button;
  other.click = save;
  const copy = { ...button };
  other.click = publish;
  const panel = { click: preview, setup() { const self = this; self.click = publish; } };
  const before = { ...panel };
  panel.setup();
  const after = { ...panel };
  return [copy.click(), before.click(), after.click()];
}`;
      await assertCachedCalls(
        { [file]: source },
        [fn + 'save', fn + 'preview', fn + 'publish', method + 'run.setup@9:34#0'].map(
          (target) => caller + ' -> ' + target,
        ),
        ({ graph }) => {
          assertCallAt(graph, caller, fn + 'save', '14:10:14:22');
          assertCallAt(graph, caller, fn + 'preview', '14:24:14:38');
          assertCallAt(graph, caller, fn + 'publish', '14:40:14:53');
        },
      );
    },
  );

  test('reads the latest write through an installed method at the copy in ' + file, async () => {
    const source = `function original() {}
function installed() {}
function replacement() {}
export function run() {
  const old = {
    run: original,
    update() { this.run = original; return 'initial'; },
    second() { this.run = replacement; return 'second'; },
    install() { this.update = this.second; return 'install'; }
  };
  const setup = old.install();
  const first = old.update();
  old.run = installed;
  const again = old.update();
  const menu = { run: original };
  menu.run = old.run;
  return [menu.run(), old.run()];
}`;
    await assertCachedCalls(
      { [file]: source },
      [
        method + 'run.install@8:4#0',
        method + 'run.second@7:4#0',
        method + 'run.second@7:4#0',
        fn + 'replacement',
        fn + 'replacement',
      ].map((target) => caller + ' -> ' + target),
      ({ graph }) => {
        assertCallAt(graph, caller, fn + 'replacement', '17:10:17:20');
        assertCallAt(graph, caller, fn + 'replacement', '17:22:17:31');
      },
    );
  });

  const buttonCopy = `function initial() {}
function active() {}
function later() {}
export function run(flag = false) {
  const button = { click: initial };
  const alias = button;
  button.click = active;
  const copy = { click: initial };
  copy.click = button.click;`;

  test('separates an earlier field copy from a later alias write in ' + file, async () => {
    const source = `${buttonCopy}
  alias.click = later;
  return [copy.click(), button.click(), alias.click()];
}`;
    await assertCachedCalls(
      { [file]: source },
      ['active', 'later', 'later'].map((name) => caller + ' -> ' + fn + name),
      ({ graph }) => {
        assertCallAt(graph, caller, fn + 'active', '11:10:11:22');
        assertCallAt(graph, caller, fn + 'later', '11:24:11:38');
        assertCallAt(graph, caller, fn + 'later', '11:40:11:53');
      },
    );
  });

  test('keeps an unrelated field copy out of live alias calls in ' + file, async () => {
    const source = `function initial() {}
function active() {}
function later() {}
export function run() {
  const button = { click: initial };
  const alias = button;
  const second = button;
  button.click = active;
  const saved = button.click;
  const peer = { click: later };
  peer.click = initial;
  const copy = { click: active };
  copy.click = peer.click;
  alias.click = later;
  return [saved(), copy.click(), button.click(), second.click()];
}`;
    await assertCachedCalls(
      { [file]: source },
      ['active', 'initial', 'later', 'later'].map((name) => caller + ' -> ' + fn + name),
      ({ graph }) => {
        assertCallAt(graph, caller, fn + 'active', '15:10:15:17');
        assertCallAt(graph, caller, fn + 'initial', '15:19:15:31');
        assertCallAt(graph, caller, fn + 'later', '15:33:15:47');
        assertCallAt(graph, caller, fn + 'later', '15:49:15:63');
      },
    );
  });

  test('retains indirect assignments to the same receiver in ' + file, async () => {
    const source = `function initial() {}
function active() {}
function later() {}
export function run() {
  const original = { click: later };
  original.click = active;
  const copy = { click: initial };
  copy.click = later;
  copy.click = original.click;
  return [copy.click(), original.click()];
}`;
    await assertCachedCalls(
      { [file]: source },
      [caller + ' -> ' + fn + 'active', caller + ' -> ' + fn + 'active'],
      ({ graph }) => assertCallAt(graph, caller, fn + 'active', '10:10:10:22'),
    );
  });

  const indirectWrite = `function initial() {}
function active() {}
function later() {}
export function run(flag = false) {
  const source = { click: initial };
  source.click = active;
  const button = { click: initial };
  button.click = later;`;

  for (const value of ['source.click', 'saved']) {
    test(
      'shares an alias write from ' + value + ' without changing earlier reads in ' + file,
      async () => {
        const source = `${indirectWrite}
  const alias = button;
  const peer = alias;
  const saved = source.click;
  const old = button.click;
  alias.click = ${value};
  return [old(), button.click(), alias.click(), peer.click(), source.click()];
}`;
        await assertCachedCalls(
          { [file]: source },
          ['later', 'active', 'active', 'active', 'active'].map(
            (name) => caller + ' -> ' + fn + name,
          ),
          ({ graph }) => {
            assertCallAt(graph, caller, fn + 'later', '14:10:14:15');
            for (const span of ['14:17:14:31', '14:33:14:46', '14:48:14:60', '14:62:14:76'])
              assertCallAt(graph, caller, fn + 'active', span);
          },
        );
      },
    );
  }

  test('keeps a computed alias write through a later self-assignment in ' + file, async () => {
    const source = `${indirectWrite}
  const key = 'click';
  const alias = button;
  const earlier = button.click;
  alias[key] = source.click;
  alias.click = button.click;
  return [earlier(), button.click(), alias.click(), source.click()];
}`;
    await assertCachedCalls(
      { [file]: source },
      ['later', 'active', 'active', 'active'].map((name) => caller + ' -> ' + fn + name),
      ({ graph }) => {
        assertCallAt(graph, caller, fn + 'later', '14:10:14:19');
        for (const span of ['14:21:14:35', '14:37:14:50', '14:52:14:66'])
          assertCallAt(graph, caller, fn + 'active', span);
      },
    );
  });

  test('orders a direct alias write after an indirect assignment in ' + file, async () => {
    const source = `${indirectWrite}
  const alias = button;
  button.click = source.click;
  alias.click = initial;
  return [button.click(), alias.click(), source.click()];
}`;
    await assertCachedCalls(
      { [file]: source },
      ['initial', 'initial', 'active'].map((name) => caller + ' -> ' + fn + name),
      ({ graph }) => {
        assertCallAt(graph, caller, fn + 'initial', '12:10:12:24');
        assertCallAt(graph, caller, fn + 'initial', '12:26:12:39');
        assertCallAt(graph, caller, fn + 'active', '12:41:12:55');
      },
    );
  });

  test('isolates a spread receiver from an indirect write in ' + file, async () => {
    const source = `${indirectWrite}
  const alias = { ...button };
  alias.click = source.click;
  return [button.click(), alias.click(), source.click()];
}`;
    await assertCachedCalls(
      { [file]: source },
      ['later', 'active', 'active'].map((name) => caller + ' -> ' + fn + name),
      ({ graph }) => {
        assertCallAt(graph, caller, fn + 'later', '11:10:11:24');
        assertCallAt(graph, caller, fn + 'active', '11:26:11:39');
        assertCallAt(graph, caller, fn + 'active', '11:41:11:55');
      },
    );
  });

  test(
    'keeps both earlier values when a write through an alias is conditional in ' + file,
    async () => {
      const source = `function initial() {}
function active() {}
function later() {}
export function run(flag = false, replace = false) {
  const button = { click: initial };
  const other = { click: active };
  const alias = button;
  button.click = other.click = flag ? active : initial;
  if (replace) alias.click = later;
  return [button.click(), other.click()];
}`;
      await assertCachedCalls(
        { [file]: source },
        ['initial', 'active', 'later', 'initial', 'active'].map(
          (name) => caller + ' -> ' + fn + name,
        ),
        ({ graph }) => {
          for (const name of ['initial', 'active']) {
            assertCallAt(graph, caller, fn + name, '10:10:10:24');
            assertCallAt(graph, caller, fn + name, '10:26:10:39');
          }
          assertCallAt(graph, caller, fn + 'later', '10:10:10:24');
        },
      );
    },
  );

  test('shares a definite copy after a conditional alias write in ' + file, async () => {
    const source = `${indirectWrite}
  const alias = button;
  const saved = button.click;
  if (flag) alias.click = initial;
  alias.click = source.click;
  return [saved(), button.click(), alias.click(), source.click()];
}`;
    await assertCachedCalls(
      { [file]: source },
      ['later', 'active', 'active', 'active'].map((name) => caller + ' -> ' + fn + name),
      ({ graph }) => {
        assertCallAt(graph, caller, fn + 'later', '13:10:13:17');
        for (const span of ['13:19:13:33', '13:35:13:48', '13:50:13:64'])
          assertCallAt(graph, caller, fn + 'active', span);
      },
    );
  });

  test('keeps both sides of a conditional alias write after a field copy in ' + file, async () => {
    const source = `${buttonCopy}
  if (flag) alias.click = later;
  return [copy.click(), button.click(), alias.click()];
}`;
    await assertCachedCalls(
      { [file]: source },
      ['active', 'active', 'later', 'active', 'later'].map((name) => caller + ' -> ' + fn + name),
      ({ graph }) => {
        assertCallAt(graph, caller, fn + 'active', '11:10:11:22');
        for (const span of ['11:24:11:38', '11:40:11:53']) {
          assertCallAt(graph, caller, fn + 'active', span);
          assertCallAt(graph, caller, fn + 'later', span);
        }
      },
    );
  });

  test('keeps the copy when only the original changes in ' + file, async () => {
    const source = `function initial() {}
function active() {}
function later() {}
export function run() {
  const button = { click: initial };
  button.click = active;
  const alias = button;
  const copy = Object.assign({}, button);
  const menu = Object.assign({}, copy);
  alias.click = later;
  return [menu.click(), copy.click(), button.click(), alias.click()];
}`;
    await assertCachedCalls(
      { [file]: source },
      ['active', 'active', 'later', 'later'].map((name) => caller + ' -> ' + fn + name),
      ({ graph }) => {
        assertCallAt(graph, caller, fn + 'active', '11:10:11:22');
        assertCallAt(graph, caller, fn + 'active', '11:24:11:36');
        assertCallAt(graph, caller, fn + 'later', '11:38:11:52');
        assertCallAt(graph, caller, fn + 'later', '11:54:11:67');
      },
    );
  });

  test('respects a local Object and an overwritten assign in ' + file, async () => {
    const source = `function initial() {}
function active() {}
function other() {}
export function run() {
  const Object = { assign(_target, _source) { return { click: other }; } };
  const button = { click: initial };
  button.click = active;
  const copy = Object.assign({}, button);
  return copy.click();
}
export function replaced() {
  const button = { click: initial };
  Object.assign = () => ({ click: other });
  const change = Object.assign;
  const copy = Object.assign({}, button);
  change(button, { click: active });
  return [copy.click(), button.click()];
}`;
    await assertCachedCalls({ [file]: source }, [caller + ' -> ' + method + 'run.assign@4:19#2']);
  });

  test('keeps an unknown source from falling back to another click in ' + file, async () => {
    const source = `function initial() {}
function active() {}
export function run(extra) {
  const button = { click: initial };
  button.click = active;
  const copy = Object.assign({}, button, extra);
  const control = { click() {} };
  return [copy.click(), control.click()];
}`;
    await assertCachedCalls({ [file]: source }, [caller + ' -> ' + method + 'run.click@6:20#0']);
  });

  test('detects a write through another name for Object in ' + file, async () => {
    const source = `function original() {}
function other() {}
export function run() {
  const button = { click: original };
  const builtin = Object;
  builtin.assign = () => ({ click: other });
  const copy = Object.assign({}, button);
  return copy.click();
}`;
    await assertCachedCalls({ [file]: source }, []);
  });

  test('withholds an earlier callback after an uncertain invocation in ' + file, async () => {
    const source = `function initial() {}
function active() {}
function later() {}
export function run(flag = false) {
  const old = {
    run: initial,
    update() { this.run = initial; },
    second() { this.run = later; },
    install() { this.update = this.second; }
  };
  old.install();
  old.update();
  old.run = active;
  if (flag) old.update();
  const menu = { run: initial };
  menu.run = old.run;
  return [menu.run(), old.run()];
}`;
    await assertCachedCalls(
      { [file]: source },
      ['run.install@8:4#0', 'run.second@7:4#0'].map((name) => caller + ' -> ' + method + name),
      ({ graph }) => assertCallAt(graph, caller, method + 'run.second@7:4#0', '12:2:12:14'),
    );
  });

  test('checks the current callback before copying from its receiver in ' + file, async () => {
    const source = `function initial() {}
export function run() {
  const old = {
    run: initial,
    update() { this.run = initial; },
    second() { this.run = swap; },
    install() { this.update = this.second; }
  };
  function swap() { this.run = initial; }
  old.install();
  old.update();
  old.run();
  const menu = { run: initial };
  menu.run = old.run;
  return [menu.run(), old.run()];
}`;
    await assertCachedCalls(
      { [file]: source },
      [method + 'run.install@6:4#0', method + 'run.second@5:4#0', fn + 'run.swap@8:2'].map(
        (target) => caller + ' -> ' + target,
      ),
      ({ graph }) => assertCallAt(graph, caller, fn + 'run.swap@8:2', '12:2:12:11'),
    );
  });

  test('keeps the explicit property and the method result it copied in ' + file, async () => {
    const source = `function initial() {}
function active() {}
export function run() {
  const panel = {
    click: initial,
    setup() { this.click = active; }
  };
  panel.setup();
  const copy = { run: panel.click };
  panel.click = initial;
  return copy.run();
}`;
    const property = 'Property:' + file + ':run.run@8:17';
    await assertCachedCalls(
      { [file]: source },
      [method + 'run.setup@5:4#0', property, fn + 'active'].map(
        (target) => caller + ' -> ' + target,
      ),
      ({ graph }) => {
        assertCallAt(graph, caller, fn + 'active', '11:9:11:19');
        assertCallAt(graph, caller, property, '11:9:11:19');
      },
    );
  });
}
