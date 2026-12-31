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
