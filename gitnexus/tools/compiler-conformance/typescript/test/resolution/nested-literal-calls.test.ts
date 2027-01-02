import assert from 'node:assert/strict';
import { assertCachedCalls, assertCallAt } from '../../../support/cached-calls.js';
import { it } from '../../../support/fixtures.js';

it('retains the initial method when a later call uses a data callback', async () => {
  const source = `function first(){return 1}
function other(){return 2}
export function passive(){
  const old={go:first,reset(){return first}};
  old.reset();
  return old.go()
}
export function copied(){
  let box={go:first,reset(){return first}};
  const old=box;
  old.reset();
  box={go:old.go,reset(){return other}};
  return old.go()
}
export function read(){
  const old={go:first,reset(){return this.go}};
  old.reset();
  return old.go()
}
export function getter(flag=false){
  const old={go:first,get reset(){return flag?first:other}};
  return old.reset()
}
export function maybe(flag=false){
  const old={go:first,reset(){return 1}};
  const next={go:other,reset(){return 2}};
  const selected=flag?old:next;
  return selected.reset()
}`;
  // A stable getter supplies both callback bodies at the call. The
  // choice of two different receivers still has no unique reset method.
  await assertLiteralSites({ 'one.ts': source, 'two.js': source }, [
    ['passive', 'reset@3:22#0', '5:2:5:13'],
    ['passive', 'go@3:13', '6:9:6:17', 'Property'],
    ['passive', 'first', '6:9:6:17'],
    ['copied', 'reset@8:20#0', '11:2:11:13'],
    ['copied', 'first', '13:9:13:17'],
    ['read', 'reset@15:22#0', '17:2:17:13'],
    ['read', 'first', '18:9:18:17'],
    ['getter', 'first', '22:9:22:20'],
    ['getter', 'other', '22:9:22:20'],
  ]);
});

it('tracks a callback stored through a local name for this without changing its method owner', async () => {
  const source = `function first(){return 1}
function save(){return 2}
function other(){return 3}
export function setup(){
  const button={go:first,apply(){const self=this;self.go=save}};
  button.apply();
  return button.go()
}
export function holding(){
  const button={go:first,apply(){const self=this;self.go ||= other}};
  button.apply();
  return button.go()
}
export function select(){
  const button={go:first,apply(){const self=this;self.go ??= save}};
  button.apply();
  return button.go()
}
export function same(){
  const button={go:first,apply(){const self=this;self.go=self.go}};
  button.apply();
  return button.go()
}
export function saved(){
  const peer={go:save};
  const button={go:first,apply(){const self=this;self.go=peer.go}};
  button.apply();
  const fn=button.go;
  return fn()
}
export function indirect(flag=false){
  const button={go:first,apply(){const self=this;if(flag)self.go=other}};
  button.apply();
  return button.go()
}
export function revised(flag=false){
  const peer={go:save,reset(){if(flag)this.go=other}};
  const button={go:first,apply(){const self=this;self.go=peer.go}};
  peer.reset(); button.apply();
  return button.go()
}
export function derived(){
  const button={go:first,apply(){const self=this,key="go";self[key]=save}};
  button.apply();
  return button.go()
}
export function shadow(){
  const button={go:first,apply(){const self=this;const save=other;self.go=save}};
  button.apply();
  return button.go()
}
export function uncertain(flag=false){
  const button={go:first,apply(){const self=this;const save=flag?first:other;self.go=save}};
  button.apply();
  return button.go()
}
export function keyed(){
  const button={go:first,apply(){const self=this,key="go";self[key] &&= save}};
  button.apply();
  return button.go()
}
export function override(){
  const button={go:first,apply(){const self=this;self.go &&= save}};
  button.apply();
  return button.go()
}
export function before(){
  const button={go:first,apply(){const self=this;self.go ??= save}};
  button.go=other;
  button.apply();
  return button.go()
}
export function kept(){
  const button={go:first,apply(){const self=this;const copy=self;copy.go=save}};
  const old=button;
  old.apply();
  return old.go()
}
export function tail(){
  const button={go:first,apply(){const self=this;self.go=save;return self}};
  button.apply();
  return button.go()
}
export function moved(flag=false){
  const button={go:first,apply(){const self=this;self.go &&= save}};
  if(flag)button.apply();
  return button.go()
}`;
  // The declared signature of go still comes from first. The body that runs
  // depends on the store. A branch can leave two bodies but one exact method.
  await assertLiteralSites({ 'one.ts': source, 'two.js': source }, [
    ['setup', 'apply@4:25#0', '6:2:6:16'],
    ['setup', 'save', '7:9:7:20'],
    ['holding', 'apply@9:25#0', '11:2:11:16'],
    ['holding', 'first', '12:9:12:20'],
    ['select', 'apply@14:25#0', '16:2:16:16'],
    ['select', 'first', '17:9:17:20'],
    ['same', 'apply@19:25#0', '21:2:21:16'],
    ['same', 'first', '22:9:22:20'],
    ['saved', 'apply@25:25#0', '27:2:27:16'],
    ['saved', 'save', '29:9:29:13'],
    ['indirect', 'apply@31:25#0', '33:2:33:16'],
    ['revised', 'reset@36:22#0', '39:2:39:14'],
    ['revised', 'apply@37:25#0', '39:16:39:30'],
    ['derived', 'apply@42:25#0', '44:2:44:16'],
    ['derived', 'save', '45:9:45:20'],
    ['shadow', 'apply@47:25#0', '49:2:49:16'],
    ['shadow', 'other', '50:9:50:20'],
    ['uncertain', 'apply@52:25#0', '54:2:54:16'],
    ['keyed', 'apply@57:25#0', '59:2:59:16'],
    ['keyed', 'save', '60:9:60:20'],
    ['override', 'apply@62:25#0', '64:2:64:16'],
    ['override', 'save', '65:9:65:20'],
    ['before', 'apply@67:25#0', '70:2:70:16'],
    ['before', 'other', '71:9:71:20'],
    ['kept', 'apply@73:25#0', '76:2:76:13'],
    ['kept', 'save', '77:9:77:17'],
    ['tail', 'apply@79:25#0', '81:2:81:16'],
    ['tail', 'save', '82:9:82:20'],
    ['moved', 'apply@84:25#0', '86:10:86:24'],
  ]);
});

it('selects the nested object method without giving it to the outer literal', async () => {
  const source = `export function first() {
  const lib = { Tools: { open() {} }, Other: { open() {} }, open() {} };
  lib.Tools.open();
  lib.Other.open();
}
export function scoped() {
  const lib = { Tools: { open() {} } };
  { const lib = { Tools: { open() {} } }; lib.Tools.open(); }
  lib.Tools.open();
}
export function changed(flag = false) {
  const lib = { Tools: { open() {} } };
  if (flag) lib.Tools.open = () => {};
  lib.Tools.open();
}
export function replaced(flag = false) {
  const lib = { Tools: { open() {} } };
  if (flag) lib.Tools = { open() {} };
  lib.Tools.open();
}
export function saved(flag = false) {
  const lib = { Tools: { open() {} } };
  const alias = lib.Tools;
  if (flag) alias.open = () => {};
  lib.Tools.open();
}
export function computed(key = 'open') {
  const lib = { Tools: { open() {}, [key]() {} } };
  lib.Tools.open();
}
export function spread(extra = {}) {
  const lib = { Tools: { open() {}, ...extra } };
  lib.Tools.open();
}
export function shadowField() {
  const lib = { Tools: { open() {} }, open() {} };
  lib.Tools.open();
}`;
  const files = { 'app.ts': source, 'inner.js': source };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    const method = ' -> Method:' + file + ':';
    return [
      fn + 'first' + method + 'first.open@1:25#0',
      fn + 'first' + method + 'first.open@1:47#0',
      fn + 'scoped' + method + 'scoped.open@7:27#0',
      fn + 'scoped' + method + 'scoped.open@6:25#0',
      fn + 'shadowField' + method + 'shadowField.open@35:25#0',
    ];
  });
  const nested = new Set(expected.map((edge) => edge.split(' -> ')[1]));
  await assertCachedCalls(files, expected, ({ graph }) => {
    for (const edge of graph.iterRelationshipsByType('HAS_METHOD'))
      assert.equal(nested.has(edge.targetId), false);
  });
});

it('keeps declared TS and JSDoc receivers ahead of a nested literal initializer', async () => {
  await assertCachedCalls(
    {
      'app.ts': `interface Tools { open(): void }
interface Root { Tools: Tools }
export function typed() {
  const lib: Root = { Tools: { open() {} } };
  lib.Tools.open();
}
class Target { open() {} }
class Holder { Tools!: Target }
export function classField() {
  const lib: Holder = { Tools: { open() {} } };
  lib.Tools.open();
}`,
      'inner.js': `class Target { open() {} }
class Holder { Tools = new Target(); }
export function typed() {
  /** @type {Holder} */
  const lib = { Tools: { open() {} } };
  lib.Tools.open();
}`,
    },
    [
      'Function:app.ts:typed -> Method:app.ts:Tools.open#0',
      'Function:app.ts:classField -> Method:app.ts:Target.open#0',
      'Function:inner.js:typed -> Method:inner.js:Target.open#0',
      'Class:inner.js:Holder -> Class:inner.js:Target',
    ],
  );
});

it('stops copying the original callback after a method writes through this', async () => {
  const box = 'const box = { run: first, replace() { this.run = next; } };';
  const save = 'const saved = box.run; return saved();';
  const source = `function first() { return 1; }
function next() { return 2; }
function third() { return 3; }
export function changed() { ${box} box.replace(); ${save} }
export function earlier() { ${box} box.run = third; box.replace(); ${save} }
export function overwritten() { ${box} box.replace(); box.run = third; ${save} }
export function dynamic(flag = true) { const key = flag ? 'replace' : 'run'; ${box} box[key](); ${save} }
export function delegated() {
  const box = { run: first, replace() { this.run = next }, reset() { this.replace() } };
  box.reset(); ${save}
}
export function delegatedRead() {
  const box = { run: first, replace() { this.run = next }, read() { return this.run }, check() { this.read() } };
  box.check(); ${save}
}
export function grouped() { ${box} (box.replace)(); ${save} }
export function between() {
  ${box} box.replace(); box.run = third;
  const saved = box.run;
  box.replace();
  return saved();
}
export function bound() { ${box} box.replace(); const saved = box.run.bind(box); return saved(); }
export function unused() { ${box} ${save} }
export function future() {
  ${box} box.replace();
  const saved = box.run;
  box.run = third;
  return saved();
}
export function before() {
  ${box}
  const saved = box.run;
  box.replace();
  return saved();
}
export function separate() {
  ${box}
  const other = { run: first, replace() { this.run = next; } };
  other.replace();
  ${save}
}
export function independent() {
  const box = { run: first, value: 0, change() { this.value = 2; } };
  box.change();
  ${save}
}
export function hoisted() {
  function invoke() { box.replace() }
  ${box}
  invoke();
  ${save}
}
export function reassigned() {
  let f = next;
  const box = {run:first, replace(){this.run = f}};
  f = third;
  box.replace();
  ${save}
}`;
  const files = { 'one.ts': source, 'two.js': source };
  const expected = Object.keys(files).flatMap((file) => [
    ...['before', 'unused', 'separate', 'independent', 'delegatedRead'].map(
      (name) => 'Function:' + file + ':' + name + ' -> Function:' + file + ':first',
    ),
    `Method:${file}:delegated.reset@8:59#0 -> Method:${file}:delegated.replace@8:28#0`,
    `Function:${file}:delegatedRead -> Method:${file}:delegatedRead.check@12:87#0`,
    `Method:${file}:delegatedRead.check@12:87#0 -> Method:${file}:delegatedRead.read@12:59#0`,
    `Function:${file}:hoisted -> Function:${file}:hoisted.invoke@48:2`,
    `Function:${file}:hoisted.invoke@48:2 -> Method:${file}:hoisted.replace@49:28#0`,
    `Function:${file}:bound -> Method:${file}:bound.replace@22:52#0`,
    `Function:${file}:hoisted -> Function:${file}:next`,
    `Function:${file}:changed -> Method:${file}:changed.replace@3:54#0`,
    `Function:${file}:delegated -> Method:${file}:delegated.reset@8:59#0`,
    `Function:${file}:before -> Method:${file}:before.replace@31:28#0`,
    `Function:${file}:earlier -> Method:${file}:earlier.replace@4:54#0`,
    `Function:${file}:overwritten -> Method:${file}:overwritten.replace@5:58#0`,
    `Function:${file}:between -> Method:${file}:between.replace@17:28#0`,
    `Function:${file}:between -> Method:${file}:between.replace@17:28#0`,
    `Function:${file}:future -> Method:${file}:future.replace@25:28#0`,
    `Function:${file}:earlier -> Function:${file}:next`,
    `Function:${file}:future -> Function:${file}:next`,
    `Function:${file}:reassigned -> Method:${file}:reassigned.replace@55:26#0`,
    `Function:${file}:grouped -> Method:${file}:grouped.replace@15:54#0`,
    `Function:${file}:separate -> Method:${file}:separate.replace@38:30#0`,
    `Function:${file}:independent -> Method:${file}:independent.change@43:38#0`,
    `Function:${file}:changed -> Function:${file}:next`,
    `Function:${file}:grouped -> Function:${file}:next`,
    `Function:${file}:bound -> Function:${file}:next`,
    'Function:' + file + ':between -> Function:' + file + ':third',
    'Function:' + file + ':overwritten -> Function:' + file + ':third',
  ]);
  await assertCachedCalls(files, expected, ({ graph }) => {
    for (const file of Object.keys(files)) {
      for (const [caller, method, span, owner = caller] of [
        ['bound', 'replace@22:52#0', '23:86:23:99'],
        ['hoisted.invoke@48:2', 'replace@49:28#0', '49:22:49:35', 'hoisted'],
        ['changed', 'replace@3:54#0', '4:88:4:101'],
        ['delegated', 'reset@8:59#0', '10:2:10:13'],
        ['delegatedRead', 'check@12:87#0', '14:2:14:13'],
        ['before', 'replace@31:28#0', '34:2:34:15'],
        ['earlier', 'replace@4:54#0', '5:105:5:118'],
        ['overwritten', 'replace@5:58#0', '6:92:6:105'],
        ['between', 'replace@17:28#0', '18:62:18:75'],
        ['between', 'replace@17:28#0', '20:2:20:15'],
        ['future', 'replace@25:28#0', '26:62:26:75'],
        ['reassigned', 'replace@55:26#0', '58:2:58:15'],
        ['grouped', 'replace@15:54#0', '16:88:16:103'],
        ['separate', 'replace@38:30#0', '40:2:40:17'],
        ['independent', 'change@43:38#0', '45:2:45:14'],
      ]) {
        const id = `rel:CALLS:Function:${file}:${caller}->Method:${file}:${owner}.${method}:${span}`;
        assert.ok(graph.getRelationship(id), id);
      }
      for (const [caller, span] of [
        ['earlier', '5:150:5:157'],
        ['future', '29:9:29:16'],
        ['hoisted', '52:32:52:39'],
      ]) {
        const id = `rel:CALLS:Function:${file}:${caller}->Function:${file}:next:${span}`;
        assert.ok(graph.getRelationship(id), id);
      }
    }
  });
});

it('does not run a literal method body after another setter or an escape replaced it', async () => {
  const swapping = 'const box={run:first,put(){this.run=next},swap(){this.put=stop}};';
  const mutable = 'const box={run:first,put(){this.run=next}};';
  const source = `function first(){return 1}
function next(){return 2}
function last(){return 3}
function stop(){}
export function displaced() {
  ${swapping}
  box.swap(); box.put(); return box.run();
}
export function saved() {
  ${swapping}
  box.swap(); box.put(); const value=box.run; return value();
}
export function changed() {
  ${swapping}
  box.put(); box.run=last; box.swap(); box.put(); return box.run();
}
export function separate() {
  const box={run:first,put(){this.run=next},swap(){this.run=last}};
  box.put(); box.swap(); box.put(); return box.run();
}
export function unused() {
  ${swapping}
  box.put(); box.put(); const value=box.run; return value();
}
export function assign() {
  ${mutable}
  box.put(); Object.assign(box,{put:alter}); box.put(); const value=box.run; return value();
}
export function reflect() {
  ${mutable}
  box.put(); Reflect.set(box,'put',alter); box.put(); const value=box.run; return value();
}
export function descriptor() {
  ${mutable}
  box.put(); Object.defineProperty(box,'put',{value:alter}); box.put(); const value=box.run; return value();
}
export function retained() {
  ${swapping}
  box.put(); box.swap(); box.put(); return box.run();
}
export function disabled() {
  const box={run:first,put(){this.run=next},swap(){this.put=stop},disable(){this.swap=stop}};
  box.disable(); box.swap(); box.put(); return box.run();
}`;
  const files = {
    'one.ts': source + '\nfunction alter(this:{run:()=>number}){this.run=last}',
    'two.js': source + '\n/** @this {{run:()=>number}} */ function alter(){this.run=last}',
  };
  await assertLiteralSites(files, [
    ['displaced', 'swap@5:44#0', '7:2:7:12'],
    ['displaced', 'stop', '7:14:7:23'],
    ['displaced', 'first', '7:32:7:41'],
    ['saved', 'first', '11:53:11:60'],
    ['saved', 'swap@9:44#0', '11:2:11:12'],
    ['saved', 'stop', '11:14:11:23'],
    ['changed', 'put@13:23#0', '15:2:15:11'],
    ['changed', 'swap@13:44#0', '15:27:15:37'],
    ['changed', 'stop', '15:39:15:48'],
    ['changed', 'last', '15:57:15:66'],
    ['separate', 'put@17:23#0', '19:2:19:11'],
    ['separate', 'swap@17:44#0', '19:13:19:23'],
    ['separate', 'put@17:23#0', '19:25:19:34'],
    ['separate', 'next', '19:43:19:52'],
    ['unused', 'put@21:23#0', '23:2:23:11'],
    ['unused', 'put@21:23#0', '23:13:23:22'],
    ['unused', 'next', '23:52:23:59'],
    ['assign', 'put@25:23#0', '27:2:27:11'],
    ['assign', 'alter', '27:45:27:54'],
    ['reflect', 'put@29:23#0', '31:2:31:11'],
    ['descriptor', 'put@33:23#0', '35:2:35:11'],
    ['retained', 'put@37:23#0', '39:2:39:11'],
    ['retained', 'swap@37:44#0', '39:13:39:23'],
    ['retained', 'stop', '39:25:39:34'],
    ['retained', 'next', '39:43:39:52'],
    ['disabled', 'disable@41:66#0', '43:2:43:15'],
    ['disabled', 'stop', '43:17:43:27'],
    ['disabled', 'put@41:23#0', '43:29:43:38'],
    ['disabled', 'next', '43:47:43:56'],
  ]);
});

it('lets a later unconditional setter supersede a guarded assignment on the same object', async () => {
  const source = `function first() { return 1; }
function next() { return 2; }
function third() { return 3; }
export function direct(flag = false) {
  const box = { run: first, put() { this.run = next }, disable() { this.put = third } };
  if (flag) box.run = third;
  box.put();
  return box.run();
}
export function snapshot(flag = false) {
  const box = { run: first, put() { this.run = next }, disable() { this.put = third } };
  box.put();
  if (flag) box.run = third;
  box.put();
  const saved = box.run;
  box.disable();
  return saved();
}
export function alias(flag = false) {
  const box = { run: first, put() { this.run = next } };
  const other = box;
  if (flag) other.run = third;
  box.put();
  return box.run();
}
export function after(flag = false) {
  const box = { run: first, put() { this.run = next } };
  box.put();
  if (flag) box.run = third;
  return box.run();
}
export function conditional(flag = false) {
  const box = { run: first, put() { this.run = next } };
  if (flag) box.run = third;
  if (!flag) box.put();
  const saved = box.run;
  return saved();
}
export function prior(flag = false) {
  const box = { run: first, put() { this.run = next } };
  if (flag) box.run = third;
  const saved = box.run;
  box.put();
  return saved();
}`;
  await assertLiteralSites({ 'one.ts': source, 'two.js': source }, [
    ['direct', 'put@4:28#0', '7:2:7:11'],
    ['direct', 'next', '8:9:8:18'],
    ['snapshot', 'put@10:28#0', '12:2:12:11'],
    ['snapshot', 'put@10:28#0', '14:2:14:11'],
    ['snapshot', 'disable@10:55#0', '16:2:16:15'],
    ['snapshot', 'next', '17:9:17:16'],
    ['alias', 'put@19:28#0', '23:2:23:11'],
    ['alias', 'next', '24:9:24:18'],
    // These setters have an exact target. The saved or final callback varies by branch.
    ['after', 'put@26:28#0', '28:2:28:11'],
    ['conditional', 'put@32:28#0', '35:13:35:22'],
    ['prior', 'put@39:28#0', '43:2:43:11'],
  ]);
});

it('preserves the last active writer across repeated method replacements', async () => {
  const source = `function first(){return 1}
function next(){return 2}
function last(){return 3}
function stop(){}
export function repeated() {
  const box={run:first,put(){this.run=next},swap(){this.put=stop}};
  box.put(); box.swap(); box.put(); box.put(); return box.run();
}
export function idempotent() {
  const box={run:first,put(){this.run=next},swap(){this.put=stop}};
  box.swap(); box.swap(); box.put(); const saved=box.run; return saved();
}
export function alternate(flag=false) {
  const box={run:first,put(){this.run=next},swap(){this.put=stop}};
  if (flag) box.swap();
  box.put(); box.put(); return box.run();
}
export function both() {
  const box={run:first,put(){this.run=next},swap(){this.put=stop},reset(){this.run=last}};
  box.put(); box.swap(); box.reset(); box.put(); return box.run();
}`;
  await assertLiteralSites({ 'one.ts': source, 'two.js': source }, [
    ['repeated', 'put@5:23#0', '7:2:7:11'],
    ['repeated', 'swap@5:44#0', '7:13:7:23'],
    ['repeated', 'stop', '7:25:7:34'],
    ['repeated', 'stop', '7:36:7:45'],
    ['repeated', 'next', '7:54:7:63'],
    ['idempotent', 'swap@9:44#0', '11:2:11:12'],
    ['idempotent', 'swap@9:44#0', '11:14:11:24'],
    ['idempotent', 'stop', '11:26:11:35'],
    ['idempotent', 'first', '11:65:11:72'],
    ['alternate', 'swap@13:44#0', '15:12:15:22'],
    ['both', 'put@18:23#0', '20:2:20:11'],
    ['both', 'swap@18:44#0', '20:13:20:23'],
    ['both', 'reset@18:66#0', '20:25:20:36'],
    ['both', 'stop', '20:38:20:47'],
    ['both', 'last', '20:56:20:65'],
  ]);
});

it('copies the value installed by the active method after repeated updates', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
export function twice() {
  let box={go:first,install,patch,revert}; const old=box;
  old.install(); old.install(); old.patch();
  box={go:old.go,install,patch,revert}; return box.go();
}
export function switched() {
  let box={go:first,install,patch,revert}; const old=box;
  old.install(); old.revert(); old.patch();
  box={go:old.go,install,patch,revert}; return box.go();
}
export function before() {
  let box={go:first,install,patch,revert}; const old=box;
  old.install(); old.patch(); old.revert();
  box={go:old.go,install,patch,revert}; return box.go();
}
export function direct() {
  let box={go:first,install,patch,revert}; const old=box;
  old.patch=installed; old.revert(); old.patch();
  box={go:old.go,install,patch,revert}; return box.go();
}
export function saved() {
  let box={go:first,install,patch,revert}; const old=box;
  old.install(); old.patch(); old.patch=patch;
  box={go:old.go,install,patch,revert}; old.go=spare; return box.go();
}
export function conditional(flag=false) {
  let box={go:first,install,patch,revert}; const old=box;
  old.install(); if(flag)old.revert(); old.patch();
  box={go:old.go,install,patch,revert}; return box.go();
}
export function ambiguous(flag=false) {
  let box={go:first,install,patch,revert}; const old=box;
  old.install(); old.install(); if(flag)old.patch=patch; old.patch();
  box={go:old.go,install,patch,revert}; return box.go();
}
export function mixed() {
  let box={go:first,install,patch,revert}; const old=box;
  old.install(); update(); old.patch();
  box={go:old.go,install,patch,revert};
  function update(){old.install()}
  return box.go();
}
export function repeated() {
  let box={go:first,install,patch,revert}; const old=box;
  update(); old.patch(); update();
  box={go:old.go,install,patch,revert};
  function update(){old.install()}
  return box.go();
}
export function guarded(flag=false) {
  let box={go:first,install,patch,revert}; const old=box;
  if(flag)update(); old.patch(); if(flag)update();
  box={go:old.go,install,patch,revert};
  function update(){old.install()}
  return box.go();
}
export function across(flag=false) {
  let box={go:first,install,patch,revert}; const old=box;
  if(flag)update(); old.patch();
  box={go:old.go,install,patch,revert}; update();
  function update(){old.install()}
  return box.go();
}`;
  // The compiler identifies the signatures. The stored function depends on
  // which setter ran. A conditional update cannot establish a unique value.
  await assertLiteralSites(
    {
      'typed.ts':
        source +
        `\nfunction installed(this:{go:typeof first}){this.go=actual}
function patch(this:{go:typeof first}){this.go=spare}
function install(this:{patch:typeof patch}){this.patch=installed}
function revert(this:{patch:typeof patch}){this.patch=patch}`,
      'plain.js':
        source +
        `\n/** @this {{go:typeof first}} */ function installed(){this.go=actual}
/** @this {{go:typeof first}} */ function patch(){this.go=spare}
/** @this {{patch:typeof patch}} */ function install(){this.patch=installed}
/** @this {{patch:typeof patch}} */ function revert(){this.patch=patch}`,
    },
    [
      ['twice', 'install', '6:2:6:15'],
      ['twice', 'install', '6:17:6:30'],
      ['twice', 'installed', '6:32:6:43'],
      ['twice', 'actual', '7:47:7:55'],
      ['switched', 'install', '11:2:11:15'],
      ['switched', 'revert', '11:17:11:29'],
      ['switched', 'patch', '11:31:11:42'],
      ['switched', 'spare', '12:47:12:55'],
      ['before', 'install', '16:2:16:15'],
      ['before', 'installed', '16:17:16:28'],
      ['before', 'revert', '16:30:16:42'],
      ['before', 'actual', '17:47:17:55'],
      ['direct', 'revert', '21:23:21:35'],
      ['direct', 'patch', '21:37:21:48'],
      ['direct', 'spare', '22:47:22:55'],
      ['saved', 'install', '26:2:26:15'],
      ['saved', 'installed', '26:17:26:28'],
      ['saved', 'actual', '27:61:27:69'],
      ['conditional', 'install', '31:2:31:15'],
      ['conditional', 'revert', '31:25:31:37'],
      ['ambiguous', 'install', '36:2:36:15'],
      ['ambiguous', 'install', '36:17:36:30'],
      ['mixed', 'install', '41:2:41:15'],
      ['mixed', 'mixed.update@42:2', 'local-call'],
      ['mixed', 'installed', '41:27:41:38'],
      ['mixed.update@42:2', 'install', '43:20:43:33'],
      ['mixed', 'actual', '44:9:44:17'],
      ['repeated', 'repeated.update@49:2', 'local-call'],
      ['repeated', 'installed', '48:12:48:23'],
      ['repeated.update@49:2', 'install', '50:20:50:33'],
      ['repeated', 'actual', '51:9:51:17'],
      ['guarded', 'guarded.update@56:2', 'local-call'],
      ['guarded.update@56:2', 'install', '57:20:57:33'],
      ['across', 'across.update@63:2', 'local-call'],
      ['across.update@63:2', 'install', '64:20:64:33'],
    ],
  );
});

it('keeps the original data callback when a captured setter is displaced', async () => {
  const source = `function first(){return 1}
function last(){return 3}
function stop(){}
export function disabled() {
  const box={run:first,set(){box.run=last},off(){this.set=stop}};
  box.off(); box.set(); return box.run();
}
export function again() {
  const box={run:first,set(){box.run=last},off(){this.set=stop}};
  box.off(); box.off(); box.set(); box.set(); return box.run();
}
export function held() {
  const box={run:first,set(){box.run=last},off(){this.set=stop}};
  box.off(); box.set(); const saved=box.run; return saved();
}
export function live() {
  const box={run:first,set(){box.run=last},off(){this.set=stop}};
  box.set(); box.off(); box.set(); return box.run();
}
export function conditional(flag=false) {
  const box={run:first,set(){box.run=last},off(){this.set=stop}};
  if (flag) box.set(); return box.run();
}
export function uncertain(flag=false) {
  const box={run:first,set(){box.run=last},off(){this.set=stop}};
  if (flag) box.off(); box.set(); return box.run();
}
export function shorthand() {
  const box={first,set(){box.first=last},off(){this.set=stop}};
  box.off(); box.set(); return box.first();
}
export function idle() {
  const run=first;
  const box={run,set(){box.run=last},off(){this.set=stop}};
  return box.run();
}
export function mutable(flag=false) {
  let selected=first;
  if (flag) selected=last;
  const run=selected;
  const box={run,set(){box.run=last},off(){this.set=stop}};
  return box.run();
}`;
  await assertLiteralSites({ 'one.ts': source, 'two.js': source }, [
    ['disabled', 'off@4:43#0', '6:2:6:11'],
    ['disabled', 'stop', '6:13:6:22'],
    ['disabled', 'first', '6:31:6:40'],
    ['disabled', 'run@4:13', '6:31:6:40', 'Property'],
    ['again', 'off@8:43#0', '10:2:10:11'],
    ['again', 'off@8:43#0', '10:13:10:22'],
    ['again', 'stop', '10:24:10:33'],
    ['again', 'stop', '10:35:10:44'],
    ['again', 'first', '10:53:10:62'],
    ['again', 'run@8:13', '10:53:10:62', 'Property'],
    ['held', 'off@12:43#0', '14:2:14:11'],
    ['held', 'stop', '14:13:14:22'],
    ['held', 'first', '14:52:14:59'],
    ['live', 'set@16:23#0', '18:2:18:11'],
    ['live', 'off@16:43#0', '18:13:18:22'],
    ['live', 'stop', '18:24:18:33'],
    ['live', 'last', '18:42:18:51'],
    ['live', 'run@16:13', '18:42:18:51', 'Property'],
    ['conditional', 'set@20:23#0', '22:12:22:21'],
    ['uncertain', 'off@24:43#0', '26:12:26:21'],
    ['shorthand', 'off@28:41#0', '30:2:30:11'],
    ['shorthand', 'stop', '30:13:30:22'],
    ['shorthand', 'first', '30:31:30:42'],
    ['shorthand', 'first@28:13', '30:31:30:42', 'Property'],
    ['idle', 'first', '35:9:35:18'],
    ['idle', 'run@33:13', '35:9:35:18', 'Property'],
  ]);
});

it('resolves retained callbacks at the assignment that copied their value', async () => {
  const source = (choice: string, last: string) => `function first(){return 1}
function next(){return "two"}
${last}
export function copied() {
  ${choice}
  const run=selected;
  const box={run,set(){box.run=last}};
  selected=next;
  return box.run();
}
export function earlier() {
  ${choice}
  selected=next;
  const run=selected;
  const box={run,set(){box.run=last}};
  return box.run();
}
export function between() {
  ${choice}
  const run=selected;
  selected=next;
  const box={run,set(){box.run=last}};
  return box.run();
}
export function mutable(flag=false) {
  ${choice}
  let run=selected;
  if (flag) run=last;
  const box={run,set(){box.run=last}};
  selected=last;
  return box.run();
}
export function shadowed(flag=false) {
  ${choice}
  if (flag) selected=next;
  const run=selected;
  {
    const selected=last;
    const box={run,set(){box.run=selected}};
    return box.run();
  }
}`;
  await assertLiteralSites(
    {
      'one.ts': source(
        'let selected: typeof first | typeof next = first;',
        'function last(): never {throw 3}',
      ),
      'two.js': source(
        '/** @type {typeof first | typeof next} */ let selected=first;',
        '/** @returns {never} */ function last(){throw 3}',
      ),
    },
    [
      ['copied', 'first', '9:9:9:18'],
      ['copied', 'run@6:13', '9:9:9:18', 'Property'],
      ['earlier', 'next', '16:9:16:18'],
      ['earlier', 'run@14:13', '16:9:16:18', 'Property'],
      ['between', 'first', '23:9:23:18'],
      ['between', 'run@21:13', '23:9:23:18', 'Property'],
    ],
  );
});

it('orders captured setter calls and direct writes on private literals', async () => {
  const source = `function first(){return 1}
function next(){return 2}
function last(){return 3}
export function idle() {
  const run=first;
  const box={run,set(){box.run=next}};
  box.run=last; return box.run();
}
export function before() {
  const box={run:first,set(){box.run=next}};
  box.run=last; box.set(); return box.run();
}
export function after() {
  const run=first;
  const box={run,set(){box.run=next}};
  box.set(); box.run=last; return box.run();
}
export function guarded(flag=false) {
  const box={run:first,set(){box.run=next}};
  box.set(); if (flag) box.run=last; return box.run();
}
export function overwritten(flag=false) {
  const box={run:first,set(){box.run=next}};
  if (flag) box.run=last; box.set(); return box.run();
}
export function disjoint() {
  const run=first;
  const box={run,other:first,set(){box.run=next}};
  box.other=last; return box.run();
}
export function shadowed(flag=false) {
  const box={run:first,set(){box.run=next}};
  if (flag) { const next=last; box.run=next }
  return box.run();
}
export function saved() {
  const box={run:first,set(){box.run=next}};
  box.run=last; const read=box.run; box.set(); return read();
}`;
  await assertLiteralSites({ 'one.ts': source, 'two.js': source }, [
    ['idle', 'last', '7:23:7:32'],
    ['idle', 'run@5:13', '7:23:7:32', 'Property'],
    ['before', 'set@9:23#0', '11:16:11:25'],
    ['before', 'next', '11:34:11:43'],
    ['before', 'run@9:13', '11:34:11:43', 'Property'],
    ['after', 'set@14:17#0', '16:2:16:11'],
    ['after', 'last', '16:34:16:43'],
    ['after', 'run@14:13', '16:34:16:43', 'Property'],
    ['guarded', 'set@18:23#0', '20:2:20:11'],
    ['overwritten', 'set@22:23#0', '24:26:24:35'],
    ['overwritten', 'next', '24:44:24:53'],
    ['disjoint', 'first', '29:25:29:34'],
    ['disjoint', 'run@27:13', '29:25:29:34', 'Property'],
    ['saved', 'set@36:23#0', '38:36:38:45'],
    ['saved', 'last', '38:54:38:60'],
  ]);
});

it('looks up computed method names where a private literal is initialized', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
const outerKey='apply';
export function local() {
  const key='apply';
  const box={run:first,[key](){const self=this; self.run=actual}};
  box.apply(); return box.run();
}
export function grouped() {
  const key='apply';
  const box={run:first,[(key)](){this.run=actual}};
  box.apply(); return box.run();
}
export function captured() {
  const box={run:first,[outerKey](){this.run=actual}};
  box.apply(); return /* installed */ box.run();
}
export function shadowed() {
  const outerKey='other';
  const box={run:first,[outerKey](){this.run=actual},apply(){}};
  box.apply(); return box.run();
}
export function guarded(flag=false) {
  let value=actual; if(flag) value=spare;
  const key='apply';
  const box={run:first,[key](){this.run=value}};
  box.apply(); return box.run();
}
export function saved() {
  const key='apply';
  const box={run:first,[key](){this.run=actual}};
  const before=box.run; box.apply(); return before();
}`;
  // TS identifies each method and the declared signature of run. Only
  // calls after a definite store use the newly installed implementation.
  await assertLiteralSites({ 'one.ts': source, 'two.js': source }, [
    ['local', 'apply@6:23#0', '8:2:8:13'],
    ['local', 'actual', '8:22:8:31'],
    ['grouped', 'apply@11:23#0', '13:2:13:13'],
    ['grouped', 'actual', '13:22:13:31'],
    ['captured', 'apply@15:23#0', '17:2:17:13'],
    ['captured', 'actual', '17:38:17:47'],
    ['shadowed', 'apply@20:53#0', '22:2:22:13'],
    ['shadowed', 'first', '22:22:22:31'],
    ['guarded', 'apply@26:23#0', '28:2:28:13'],
    ['saved', 'apply@31:23#0', '33:24:33:35'],
    ['saved', 'first', '33:44:33:52'],
  ]);
});

it('freezes a computed name at initialization and rejects conflicting unknown writers', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
export function mutable() {
  let key='apply';
  const box={run:first,[key](){const self=this; self.run=actual}};
  key='other'; box.apply(); return box.run();
}
export function grouped() {
  let key='apply';
  const box={run:first,[(key)](){this.run=actual}};
  box.apply(); return box.run();
}
export function shadowed() {
  const key='apply';
  {
    let key='other';
    const box={run:first,[key](){this.run=actual},apply(){this.run=spare}};
    box.apply(); return box.run();
  }
}
export function uncertain(flag=false) {
  let key='apply'; if(flag) key='other';
  const box={run:first,apply(){},[key](){this.run=actual}};
  box.apply(); return box.run();
}
export function copy(flag=false) {
  const key=flag?'apply':'other';
  const box={run:first,apply(){},[key](){this.run=actual}};
  const alias=box; box.apply(); return alias.run();
}
export function uncertainField(flag=false) {
  const key=flag?'run':'other';
  const box={run:first,[key]:actual};
  return box.run();
}
export function data() {
  let key='run';
  const box={[key]:actual,other:first};
  key='other'; return box.run();
}
export function groupedData() {
  let key='run';
  const box={[(key)]:first,other:actual};
  return box.run();
}
export function changedCopy() {
  let key='run';
  const box={[key]:first,other:actual};
  const alias=box; box.run=spare; return alias.run();
}`;
  await assertLiteralSites({ 'one.ts': source, 'two.js': source }, [
    ['mutable', 'apply@5:23#0', '7:15:7:26'],
    ['mutable', 'actual', '7:35:7:44'],
    ['grouped', 'apply@10:23#0', '12:2:12:13'],
    ['grouped', 'actual', '12:22:12:31'],
    ['shadowed', 'apply@17:50#0', '19:4:19:15'],
    ['shadowed', 'spare', '19:24:19:33'],
    ['data', 'actual', '40:22:40:31'],
    ['groupedData', 'first', '45:9:45:18'],
    ['changedCopy', 'spare', '50:41:50:52'],
  ]);
});

it('tracks private method calls on stable let and var receivers', async () => {
  // TypeScript keeps the declared callback signature after the assignment.
  // The executable target changes at the method invocation, including when
  // a local closure makes that invocation.
  const source = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
export function mutable(){
  let box={go:first,apply(){this.go=actual}};
  box.apply();return box.go();
}
export function hoisted(flag=false){
  var box={go:first,apply(){this.go=actual}};
  box.apply();return box.go();
}
export function earlier(){
  var box={go:first,apply(){this.go=actual}};
  box.go=spare;box.apply();return box.go();
}
export function later(){
  let box={go:first,apply(){this.go=actual}};
  box.apply();box.go=spare;return box.go();
}
export function dormant(){
  let box={go:first,apply(){this.go=actual}};
  const run=()=>box.apply();
  return box.go();
}
export function active(){
  var box={go:first,apply(){this.go=actual}};
  const run=()=>box.apply();
  run();return box.go();
}
export function ambiguous(flag=false){
  let box={go:first,apply(){this.go=actual}};
  if(flag)box.apply();return box.go();
}
export function isolated(){
  let box={go:first,apply(){this.go=actual}};
  {const box={go:spare,apply(){}};box.apply()}
  box.apply();return box.go();
}
export function uncalled(){
  var box={go:first,apply(){this.go=actual}};
  if(false){box.apply()}
  return box.go();
}
export function disabled(){
  let box={go:first,apply(){this.go=actual}};
  box.apply=()=>{};box.apply();return box.go();
}
export function copied(){
  var box={go:first,apply(){this.go=actual}};
  const original=box;original.apply();return box.go();
}
export function replaced(flag=false){
  let box={go:first,apply(){this.go=actual}};
  box.apply=function(){this.go=flag?actual:spare};
  const run=()=>box.apply();
  run();return box.go();
}
function noop(){}
export function named(){
  var box={go:first,apply(){this.go=actual}};
  box.apply=noop;box.apply();return box.go();
}
export function stores(){
  let box={go:first,apply(){this.go=actual}};
  const key='apply';
  box.go=spare;box[key]=()=>{};box.apply();return box.go();
}
export function privateCopy(){
  var box={go:first,apply(){this.go=actual}};
  const copy=box;copy.apply=()=>{};box.apply();return box.go();
}
export function pending(flag=false){
  const box={go:first,apply(){this.go=actual}};
  const run=()=>box.apply();
  if(flag)box.apply=()=>{};
  run();return box.go();
}`;
  await assertLiteralSites({ 'one.ts': source, 'two.js': source }, [
    ['mutable', 'apply@4:20#0', '6:2:6:13'],
    ['mutable', 'actual', '6:21:6:29'],
    ['hoisted', 'apply@8:20#0', '10:2:10:13'],
    ['hoisted', 'actual', '10:21:10:29'],
    ['earlier', 'apply@12:20#0', '14:15:14:26'],
    ['earlier', 'actual', '14:34:14:42'],
    ['later', 'apply@16:20#0', '18:2:18:13'],
    ['later', 'spare', '18:34:18:42'],
    ['dormant.run@21:2', 'apply@20:20#0', '22:16:22:27', 'Method', 'dormant'],
    ['dormant', 'first', '23:9:23:17'],
    ['active.run@26:2', 'apply@25:20#0', '27:16:27:27', 'Method', 'active'],
    ['active', 'run@26:2', '28:2:28:7', 'Function'],
    ['active', 'actual', '28:15:28:23'],
    ['ambiguous', 'apply@30:20#0', '32:10:32:21'],
    ['isolated', 'apply@35:23#0', '36:34:36:45'],
    ['isolated', 'apply@34:20#0', '37:2:37:13'],
    ['isolated', 'actual', '37:21:37:29'],
    ['uncalled', 'first', '42:9:42:17'],
    ['disabled', 'first', '46:38:46:46'],
    ['copied', 'apply@48:20#0', '50:21:50:37'],
    ['copied', 'actual', '50:45:50:53'],
    ['replaced', 'run@54:2', '56:2:56:7', 'Function'],
    ['named', 'noop', '61:17:61:28'],
    ['named', 'first', '61:36:61:44'],
    ['stores', 'spare', '66:50:66:58'],
    ['privateCopy', 'first', '70:54:70:62'],
    ['pending', 'run@73:2', '76:2:76:7', 'Function'],
  ]);
});

it('preserves the initial method identity for a fresh alias called by a closure', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
export function initial(){
  let box={go:first,apply(){const self=this;self.go=spare;self.go=actual}};
  const old=box;
  function run(){old.apply()}
  run();
  box={go:old.go,apply(){this.go=spare}};
  return box.go
}
export function uncertain(flag=false){
  let box={go:first,apply(){const self=this;self.go=spare;self.go=actual}};
  const old=box;
  function run(){old.apply()}
  if(flag)old.apply=()=>{};
  run();
  box={go:old.go,apply(){this.go=spare}};
  return box.go
}
export function repeated(){
  let box={go:first,apply(){this.apply=()=>{};this.go=actual}};
  const old=box;
  function run(){old.apply()}
  run();run();
  box={go:old.go,apply(){this.go=spare}};
  return box.go
}`;
  await assertLiteralSites({ 'one.ts': source, 'two.js': source }, [
    ['initial.run@6:2', 'apply@4:20#0', '7:17:7:28', 'Method', 'initial'],
    ['initial', 'initial.run@6:2', 'local-call'],
    ['uncertain', 'uncertain.run@14:2', 'local-call'],
    ['repeated', 'repeated.run@23:2', 'local-call'],
  ]);
});

it('uses the assigned method for a private receiver and keeps prior callback copies', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
export function direct(){
  let old={go:first,apply(){this.go=actual}};
  old.apply=function(){this.go=spare};
  old.apply();return old.go();
}
export function replaced(){
  const old={go:first,apply(){this.go=actual}};
  old.apply();
  old.apply=function(){this.go=spare};
  old.apply();return old.go();
}
export function closure(){
  var old={go:first,apply(){this.go=actual}};
  const run=()=>old.apply();
  old.apply=function(){this.go=spare};
  run();return old.go();
}
export function saved(){
  let old={go:first,apply(){this.go=actual}};
  const run=()=>old.apply();
  old.apply();const saved=old.go;
  old.apply=function(){this.go=spare};
  run();return saved();
}
export function inert(){
  let old={go:first,apply(){this.go=actual}};
  old.apply();old.apply=()=>{};
  old.apply();return old.go();
}
export function guarded(flag=false){
  let old={go:first,apply(){this.go=actual}};
  if(flag)old.apply=function(){this.go=spare};
  old.apply();return old.go();
}
export function mutable(flag=false){
  let old={go:first,apply(){this.go=actual}};
  let next=spare;
  old.apply=function(){this.go=next};
  if(flag)next=actual;
  old.apply();return old.go();
}`;
  // The type of old.go still names its initializer. The active method
  // determines its value, while an earlier copy keeps the previous one.
  await assertLiteralSites({ 'one.ts': source, 'two.js': source }, [
    ['direct', 'spare', '7:21:7:29'],
    ['replaced', 'apply@9:22#0', '11:2:11:13'],
    ['replaced', 'spare', '13:21:13:29'],
    ['closure', 'run@16:2', '19:2:19:7', 'Function'],
    ['closure', 'spare', '19:15:19:23'],
    ['saved', 'apply@21:20#0', '24:2:24:13'],
    ['saved', 'run@22:2', '26:2:26:7', 'Function'],
    ['saved', 'actual', '26:15:26:22'],
    ['inert', 'apply@28:20#0', '30:2:30:13'],
    ['inert', 'actual', '31:21:31:29'],
  ]);
});

it('keeps earlier reads and drops stale callbacks when a local object escapes', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
export function early(){
  let box={go:first,apply(){this.go=actual}};
  const saved=box.go;
  Object.assign(box,{go:actual});
  return saved();
}
export function guarded(flag=false){
  var box={go:first,apply(){this.go=actual}};
  if(flag)Object.assign(box,{go:actual});
  return box.go();
}
export function defined(flag=false){
  let box={go:first,apply(){this.go=actual}};
  if(flag)Object.defineProperty(box,'go',{value:spare});
  return box.go();
}
export function explicit(flag=false){
  let box={go:first,apply(){this.go=actual}};
  if(flag)box.apply.call(box);
  return box.go();
}
export function detached(flag=false){
  var box={go:first,apply(){this.go=actual}};
  const fn=box.apply;
  if(flag)fn.call(box);
  return box.go();
}
export function bound(flag=false){
  let box={go:first,apply(){this.go=actual}};
  const activate=box.apply.bind(box);
  if(flag)activate();
  return box.go();
}
export function captured(){
  var box={go:first,apply(){this.go=actual}};
  const saved=box.go;
  box.apply=function(){this.go=spare};
  box.apply();Object.assign(box,{go:spare});
  return saved();
}
export function prior(flag=false){
  let box={go:first,apply(){this.go=actual}};
  box.apply();
  if(flag)Object.assign(box,{go:spare});
  return box.go();
}`;
  await assertLiteralSites({ 'one.ts': source, 'two.js': source }, [
    ['early', 'first', '8:9:8:16'],
    ['bound', 'apply@31:20#0', '34:10:34:20'],
    ['captured', 'first', '42:9:42:16'],
    ['prior', 'apply@44:20#0', '46:2:46:13'],
  ]);
});

it('isolates captured receiver calls without unrelated method or computed-key evidence', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
export function isolated(){
  const old={reset:first};
  function run(x=first){return old.reset()}
  const result=run(old.reset=actual);
  old.reset=spare;
  return result;
}`;
  await assertLiteralSites({ 'one.ts': source, 'two.js': source }, [
    ['isolated', 'isolated.run@5:2', 'local-call'],
    ['isolated.run@5:2', 'actual', '6:31:6:42'],
  ]);
});

it('orders direct receiver assignments before, during and after a single closure call', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
export function before(){
  const old={reset:first};
  function run(x=first){return old.reset()}
  old.reset=spare;
  return run(old.reset=actual);
}
export function written(){
  let old={reset:first};
  function run(x=first){return old.reset()}
  old.reset=actual;
  const result=run(first);
  old.reset=spare;
  return result;
}
export function body(){
  const old={reset:first};
  function run(x=first){old.reset=spare;return old.reset()}
  return run(old.reset=actual);
}
export function blocked(){
  const old={reset:first};
  function run(x=first){const old={reset:spare};return old.reset()}
  return run(old.reset=actual);
}
export function grouped(){
  const old={reset:first};
  const run=(x=first)=>old.reset();
  old.reset=spare;
  return run(old.reset=actual);
}`;
  await assertLiteralSites({ 'one.ts': source, 'two.js': source }, [
    ['before', 'before.run@5:2', 'local-call'],
    ['before.run@5:2', 'actual', '6:31:6:42'],
    ['written', 'written.run@11:2', 'local-call'],
    ['written.run@11:2', 'actual', '12:31:12:42'],
    ['body', 'body.run@19:2', 'local-call'],
    ['body.run@19:2', 'spare', '20:47:20:58'],
    ['blocked', 'blocked.run@24:2', 'local-call'],
    ['blocked.run@24:2', 'reset@24:35', '25:55:25:66', 'Property'],
    ['blocked.run@24:2', 'spare', '25:55:25:66'],
    ['grouped', 'run@29:2', '32:9:32:30', 'Function'],
    ['grouped.run@29:2', 'actual', '30:23:30:34'],
  ]);
});

it('keeps only callable targets shared by all feasible argument branches', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
export function uncertain(flag=false){
  const old={reset:first};
  function run(x=first){return old.reset()}
  const value=run(flag?(old.reset=actual):first);old.reset=spare;return value;
}
export function equal(flag=false){
  const old={reset:first};
  function run(x=first){return old.reset()}
  const value=run(flag?(old.reset=actual):(old.reset=actual));old.reset=spare;return value;
}
export function unchanged(flag=false){
  const old={reset:first};
  function run(x=first){return old.reset()}
  const value=run(flag?(old.reset=first):actual);old.reset=spare;return value;
}
export function override(flag=false){
  const old={reset:first};
  function run(x=first){old.reset=spare;return old.reset()}
  return run(flag?(old.reset=actual):first);
}
export function sibling(flag=false){
  const old={reset(){return 1},go:first};
  function run(x=first){return old.reset()}
  const value=run(flag?(old.go=actual):first);old.reset=spare;return value;
}
export function inactive(){
  const old={reset:first};
  function run(x=first){return old.reset()}
  const value=run(false?(old.reset=actual):first);old.reset=spare;return value;
}
export function named(){
  const flag=true;const old={reset:first};
  function run(x=first){return old.reset()}
  const value=run(flag?(old.reset=actual):first);old.reset=spare;return value;
}
export function separate(flag=false){
  const old={reset:first,go:first};
  function run(x=first){return old.reset()}
  const value=run(!flag?first:spare);old.go=spare;return value;
}
export function scalar(flag=false){
  const old={reset(){return 1}};
  function run(x=0){return old.reset()}
  const value=run(flag?0:1);old.reset=spare;return value;
}
export function parameter(flag=false){
  const old={reset:first};
  function run(x=first){old.reset=x;return old.reset()}
  const value=run(flag?(old.reset=actual):first);old.reset=spare;return value;
}
export function effect(flag=false){
  const old={reset:first};
  function run(x=first){return old.reset()}
  const value=run(flag?change():first);old.reset=spare;return value;
  function change(){old.reset=actual;return first}
}`;
  await assertLiteralSites({ 'one.ts': source, 'two.js': source }, [
    ['uncertain', 'uncertain.run@5:2', 'local-call'],
    ['equal', 'equal.run@10:2', 'local-call'],
    ['equal.run@10:2', 'actual', '11:31:11:42'],
    ['unchanged', 'unchanged.run@15:2', 'local-call'],
    ['unchanged.run@15:2', 'first', '16:31:16:42'],
    ['override', 'override.run@20:2', 'local-call'],
    ['override.run@20:2', 'spare', '21:47:21:58'],
    ['sibling', 'sibling.run@25:2', 'local-call'],
    ['sibling.run@25:2', 'reset@24:13#0', '26:31:26:42', 'Method', 'sibling'],
    ['inactive', 'inactive.run@30:2', 'local-call'],
    ['inactive.run@30:2', 'first', '31:31:31:42'],
    ['named', 'named.run@35:2', 'local-call'],
    ['named.run@35:2', 'actual', '36:31:36:42'],
    ['separate', 'separate.run@40:2', 'local-call'],
    ['separate.run@40:2', 'first', '41:31:41:42'],
    ['scalar', 'scalar.run@45:2', 'local-call'],
    ['scalar.run@45:2', 'reset@44:13#0', '46:27:46:38', 'Method', 'scalar'],
    ['parameter', 'parameter.run@50:2', 'local-call'],
    ['effect', 'effect.run@55:2', 'local-call'],
    ['effect', 'effect.change@57:2', 'local-call'],
  ]);
});

it('resolves captured calls across an immutable receiver or function alias', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
export function retained(){
  const old={reset:first};
  function run(x=first){return old.reset()}
  const alias=old;
  const out=run(old.reset=actual);old.reset=spare;return out;
}
export function unchanged(){
  const old={reset:first};
  function run(x=first){return old.reset()}
  const callback=spare;
  const out=run(first);old.reset=spare;return out;
}
export function uncertain(flag=false){
  const old={reset:first};
  function run(x=first){return old.reset()}
  const alias=old;
  const out=run(flag?(old.reset=actual):first);old.reset=spare;return out;
}
export function shadowed(flag=false){
  const old={reset:first};
  function run(x=first){return old.reset()}
  const actual=spare;
  const out=run(flag?(old.reset=actual):first);old.reset=spare;return out;
}
export function assigned(){
  const old={reset:first};
  function run(x=first){return old.reset()}
  const actual=spare;
  const out=run(old.reset=actual);old.reset=first;return out;
}
export function changed(flag=false){
  const old={reset:first};
  function run(x=first){return old.reset()}
  const alias=change();
  const out=run(first);old.reset=spare;return out;
  function change(){old.reset=flag?actual:first;return old}
}
export function saved(){
  const old={reset:first};
  const alias=old;
  function run(x=first){return old.reset()}
  const out=run(old.reset=actual);old.reset=spare;return out;
}`;
  await assertLiteralSites({ 'one.ts': source, 'two.js': source }, [
    ['retained', 'retained.run@5:2', 'local-call'],
    ['retained.run@5:2', 'actual', '6:31:6:42'],
    ['unchanged', 'unchanged.run@11:2', 'local-call'],
    ['unchanged.run@11:2', 'first', '12:31:12:42'],
    ['uncertain', 'uncertain.run@17:2', 'local-call'],
    ['shadowed', 'shadowed.run@23:2', 'local-call'],
    ['assigned', 'assigned.run@29:2', 'local-call'],
    ['assigned.run@29:2', 'spare', '30:31:30:42'],
    ['changed', 'changed.run@35:2', 'local-call'],
    ['changed', 'changed.change@38:2', 'local-call'],
    ['saved', 'saved.run@43:2', 'local-call'],
    ['saved.run@43:2', 'actual', '44:31:44:42'],
  ]);
});

it('applies an argument assignment through the verified receiver copy', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
export function direct(){
  const old={reset:first};
  function run(alias=first){return old.reset()}
  const alias=old;
  const out=run(((alias['reset']=actual)));old.reset=spare;return out;
}
export function same(flag=false){
  const old={reset:first};
  function run(x=first){return old.reset()}
  const alias=old;
  const out=run(flag?(old.reset=actual):(alias.reset=actual));old.reset=spare;return out;
}
export function sibling(){
  const old={reset(){return 1},go:first};
  function run(x=first){return old.reset()}
  const alias=old;
  const out=run(alias.go=actual);old.reset=spare;return out;
}
export function override(){
  const old={reset:first};
  function run(x=first){old.reset=first;return old.reset()}
  const alias=old;
  const out=run(alias.reset=actual);old.reset=spare;return out;
}
export function different(flag=false){
  const old={reset:first};
  function run(x=first){return old.reset()}
  const alias=old;
  const out=run(flag?(alias.reset=actual):first);old.reset=spare;return out;
}
export function arrow(){
  const old={reset:first};
  const alias=old;
  const run=(x=first)=>old.reset();
  const out=run(alias.reset=actual);old.reset=spare;return out;
}
export function unusedDefault(){
  const old={reset:first};
  function run(x=(alias.reset=actual)){return old.reset()}
  const alias=old;
  const out=run(first);old.reset=spare;return out;
}`;
  await assertLiteralSites({ 'one.ts': source, 'two.js': source }, [
    ['direct', 'direct.run@5:2', 'local-call'],
    ['direct.run@5:2', 'actual', '6:35:6:46'],
    ['same', 'same.run@11:2', 'local-call'],
    ['same.run@11:2', 'actual', '12:31:12:42'],
    ['sibling', 'sibling.run@17:2', 'local-call'],
    ['sibling.run@17:2', 'reset@16:13#0', '18:31:18:42', 'Method', 'sibling'],
    ['override', 'override.run@23:2', 'local-call'],
    ['override.run@23:2', 'first', '24:47:24:58'],
    ['different', 'different.run@29:2', 'local-call'],
    ['arrow', 'run@36:2', '38:12:38:35', 'Function'],
    ['arrow.run@36:2', 'actual', '37:23:37:34'],
    ['unusedDefault', 'unusedDefault.run@41:2', 'local-call'],
    ['unusedDefault.run@41:2', 'first', '42:46:42:57'],
  ]);
});

it('uses ordered writes and caller bindings at a captured receiver invocation', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
export function ordered(){
  const old={reset:first,go:first};
  function run(x=first){return old.reset()}
  const alias=old;
  const out=run((old.reset=spare,alias.reset=actual,alias.go=spare));
  old.reset=first;return out;
}
export function prior(){
  const old={reset(){return 1}};
  function run(x=first){return old.reset()}
  const alias=old;
  alias.reset=actual;
  const out=run(first);old.reset=spare;return out;
}
export function forwarded(){
  const old={reset:first};
  function run(x=first){alias.reset=x;return old.reset()}
  const alias=old;
  const out=run((alias.reset=spare,actual));old.reset=first;return out;
}
export function shadowed(){
  const old={reset:first};
  function run(actual=first){return old.reset()}
  const target=actual;
  const out=run(old.reset=target);old.reset=spare;return out;
}
export function stored(){
  const old={reset:first};
  function run(x=first){old.reset=target;return old.reset()}
  const target=actual;
  const out=run(first);old.reset=spare;return out;
}
export function stable(){
  const old={reset:first};
  function run(x=first){return old.reset()}
  let target=actual;
  const out=run(old.reset=target);old.reset=spare;return out;
}
export function unknown(flag=false){
  const old={reset:first};
  function run(x=first){return old.reset()}
  const target=flag?actual:spare;
  const out=run(old.reset=target);old.reset=spare;return out;
}
export function uncertain(flag=false){
  const old={reset:first,go:first};
  function run(x=first){return old.reset()}
  const alias=old;
  const out=run((alias.reset=actual,old[flag?'reset':'go']=first));
  old.reset=spare;return out;
}`;
  await assertLiteralSites({ 'one.ts': source, 'two.js': source }, [
    ['ordered', 'ordered.run@5:2', 'local-call'],
    ['ordered.run@5:2', 'actual', '6:31:6:42'],
    ['prior', 'prior.run@12:2', 'local-call'],
    ['prior.run@12:2', 'actual', '13:31:13:42'],
    ['forwarded', 'forwarded.run@19:2', 'local-call'],
    ['forwarded.run@19:2', 'actual', '20:45:20:56'],
    ['shadowed', 'shadowed.run@25:2', 'local-call'],
    ['shadowed.run@25:2', 'actual', '26:36:26:47'],
    ['stored', 'stored.run@31:2', 'local-call'],
    ['stored.run@31:2', 'actual', '32:48:32:59'],
    ['stable', 'stable.run@37:2', 'local-call'],
    ['stable.run@37:2', 'actual', '38:31:38:42'],
    ['unknown', 'unknown.run@43:2', 'local-call'],
    ['uncertain', 'uncertain.run@49:2', 'local-call'],
  ]);
});

it('uses private data fields and static keys in captured argument stores', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
export function copied(){
  const old={reset:first,go:actual};
  function run(x=first){return old.reset()}
  const alias=old;
  return run(alias.reset=old.go);
}
export function prior(){
  const old={reset:first,go:spare};
  function run(x=first){return old.reset()}
  old.go=actual;
  return run(old.reset=old.go);
}
export function key(){
  const key='reset';
  const old={reset:first};
  function run(x=first){return old.reset()}
  return run(old[key]=actual);
}
export function sibling(){
  const key='go';
  const old={reset(){return 1},go:spare};
  function run(x=first){return old.reset()}
  return run(old[key]=actual);
}
export function forwarded(flag=false){
  const old={reset:first};
  function run(x=first){old.reset=x;return old.reset()}
  return run(old.reset=(flag?actual:actual));
}
export function unknown(flag=false){
  const old={reset:first};
  function run(x=first){return old.reset()}
  return run(old.reset=flag?actual:spare);
}
export function dynamic(flag=false){
  const old={reset:first,go:spare};
  function run(x=first){return old.reset()}
  return run(old[flag?'go':'reset']=actual);
}
export function overridden(flag=false){
  const old={reset:first,go:actual};
  function run(x=first){old.reset=spare;return old.reset()}
  return run(old[flag?'go':'reset']=actual);
}
export function supplied(flag=false){
  const old={reset:first,go:spare};
  function run(x=first){old.reset=x;return old.reset()}
  return run(old[flag?'go':'reset']=actual);
}`;
  await assertLiteralSites({ 'one.ts': source, 'two.js': source }, [
    ['copied', 'copied.run@5:2', 'local-call'],
    ['copied.run@5:2', 'actual', '6:31:6:42'],
    ['prior', 'prior.run@11:2', 'local-call'],
    ['prior.run@11:2', 'actual', '12:31:12:42'],
    ['key', 'key.run@18:2', 'local-call'],
    ['key.run@18:2', 'actual', '19:31:19:42'],
    ['sibling', 'sibling.run@24:2', 'local-call'],
    ['sibling.run@24:2', 'reset@23:13#0', '25:31:25:42', 'Method', 'sibling'],
    ['forwarded', 'forwarded.run@29:2', 'local-call'],
    ['forwarded.run@29:2', 'actual', '30:43:30:54'],
    ['unknown', 'unknown.run@34:2', 'local-call'],
    ['dynamic', 'dynamic.run@39:2', 'local-call'],
    ['overridden', 'overridden.run@44:2', 'local-call'],
    ['overridden.run@44:2', 'spare', '45:47:45:58'],
    ['supplied', 'supplied.run@49:2', 'local-call'],
    ['supplied.run@49:2', 'actual', '50:43:50:54'],
  ]);
});

it('orders later parameter defaults before a captured receiver call', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
export function defaulted(){
  const old={reset:first};
  function run(x=first,y=(old.reset=spare)){return old.reset()}
  return run(old.reset=actual);
}
export function omitted(){
  const old={reset(){return 1}};
  function run(x=(old.reset=actual),y=(old.reset=spare)){return old.reset()}
  return run();
}
export function copied(){
  const old={reset:first};
  function run(x=first,y=(alias.reset=spare)){return old.reset()}
  const alias=old;
  return run(old.reset=actual);
}
export function sibling(){
  const old={reset:first,go:first};
  function run(x=first,y=(old.reset=spare),z=(old.go=actual)){return old.reset()}
  return run(old.reset=first);
}
export function shadowed(){
  const old={reset:first};
  function run(spare=first,/*later*/y=(old.reset=spare)){return old.reset()}
  return run(actual);
}
export function earlier(){
  const old={reset:first};
  function run(x=first,y=actual,z=(old.reset=y)){return old.reset()}
  return run(old.reset=spare);
}
export function overridden(){
  const old={reset:first};
  function run(x=first,y=(old.reset=spare)){old.reset=x;return old.reset()}
  return run(old.reset=actual);
}
export function uncertain(flag=false){
  const old={reset:first};
  function run(x=first,y=(old.reset=flag?spare:actual)){return old.reset()}
  return run(old.reset=first);
}
export function dynamic(flag=false){
  const old={reset:first,go:first};
  function run(x=first,y=(old[flag?'go':'reset']=spare)){return old.reset()}
  return run(old.reset=actual);
}`;
  await assertLiteralSites({ 'one.ts': source, 'two.js': source }, [
    ['defaulted', 'defaulted.run@5:2', 'local-call'],
    ['defaulted.run@5:2', 'spare', '6:51:6:62'],
    ['omitted', 'omitted.run@10:2', 'local-call'],
    ['omitted.run@10:2', 'spare', '11:64:11:75'],
    ['copied', 'copied.run@15:2', 'local-call'],
    ['copied.run@15:2', 'spare', '16:53:16:64'],
    ['sibling', 'sibling.run@21:2', 'local-call'],
    ['sibling.run@21:2', 'spare', '22:69:22:80'],
    ['shadowed', 'shadowed.run@26:2', 'local-call'],
    ['shadowed.run@26:2', 'actual', '27:64:27:75'],
    ['earlier', 'earlier.run@31:2', 'local-call'],
    ['earlier.run@31:2', 'actual', '32:56:32:67'],
    ['overridden', 'overridden.run@36:2', 'local-call'],
    ['overridden.run@36:2', 'actual', '37:63:37:74'],
    ['uncertain', 'uncertain.run@41:2', 'local-call'],
    ['dynamic', 'dynamic.run@46:2', 'local-call'],
  ]);
});

it('preserves the installed writer across a closure that discards its return value', async () => {
  const source = (receiver: string) => `function first(){return 1}
function spare(){return 2}
export function through(){
/** @this {{go:typeof first}} */
function apply(${receiver}){this.go=spare;return this}
let box={go:first,apply};const old=box;function run(){old.apply()}run();box={go:old.go,apply};return box.go()}`;
  await assertLiteralSites(
    { 'typed.ts': source('this:{go:typeof first}'), 'plain.js': source('') },
    [
      ['through', 'through.run@5:39', 'local-call'],
      ['through.run@5:39', 'apply@4:0', '6:54:6:65', 'Function', 'through'],
      ['through', 'spare', '6:101:6:109'],
    ],
  );
});

it('withholds a single saved action when a method can change receivers', async () => {
  const source = (receiver: string) => `function save(){return 1}
function print(){return 2}
function action(){return 3}
export function active(){
  const button={active:true,click:save,setup(){const self=this;const action=self.click;if(self.active)return action();return 0}};
  return button.setup()
}
export function copy(){
  const button={active:false,click:save,setup(){const self=this;const action=self.click;if(self.active)return action();return 0}};
  button.setup();
  return {active:true,click:print,setup:button.setup}
}
export function spread(){
  const button={click:save,setup(){const self=this;const action=self.click;return action()}};
  button.setup();
  return {...button,click:print}
}
export function explicit(){
  const button={active:false,click:save,setup(){const self=this;const action=self.click;if(self.active)return action();return 0}};
  button.setup();
  return button.setup.call({active:true,click:print})
}
export function dynamic(flag=false){
  const button={click:save,setup(){const self=this;const action=self.click;return action()}};
  button.setup();
  return button[flag?'click':'setup']
}
export function named(){
  /** @this {{click:typeof save}} */ function setup(${receiver}){
    const self=this;
    const action=self.click;
    return action()
  }
  const button={click:save,setup};
  button.setup();
  return setup.call({click:print})
}`;
  // A copied method still has the same declaration. Its action comes
  // from the receiver at each invocation. Only active has a single use.
  const files = { 'typed.ts': source('this:{click:typeof save}'), 'plain.js': source('') };
  const sites = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    const method = 'Method:' + file + ':';
    return [
      [fn + 'active', method + 'active.setup@4:39#0', '6:9:6:23'],
      [method + 'active.setup@4:39#0', fn + 'save', '5:109:5:117'],
      [fn + 'copy', method + 'copy.setup@8:40#0', '10:2:10:16'],
      [fn + 'spread', method + 'spread.setup@13:27#0', '15:2:15:16'],
      [fn + 'explicit', method + 'explicit.setup@18:40#0', '20:2:20:16'],
      [fn + 'dynamic', method + 'dynamic.setup@23:27#0', '25:2:25:16'],
      [fn + 'named', fn + 'named.setup@28:37', '35:2:35:16'],
      [fn + 'named', 'Property:' + file + ':named.setup@33:27', '35:2:35:16'],
    ] as const;
  });
  await assertCachedCalls(
    files,
    sites.map(([caller, target]) => caller + ' -> ' + target),
    ({ graph }) => {
      for (const [caller, target, span] of sites) assertCallAt(graph, caller, target, span);
    },
  );
});

it('keeps calls inside a copied method on the receiver used by its helper', async () => {
  const source = `function save(){return 1}
function print(){return 2}
function action(){return 3}
export function copied(){
  let button={click:save,setup(){const self=this;const action=self.click;return action()}};
  const old=button;
  function run(){old.setup()}
  run();
  button={click:old.click,setup(){const self=this;const action=self.click;return action()}};
  return button.click()
}
export function retained(){
  let button={click:print,setup(){const self=this;const action=self.click;return action()}};
  const old=button;
  old.setup();
  const selected=old.click;
  return selected()
}
export function unknown(flag=false){
  const button={get click(){return flag?save:print},setup(){const self=this;const action=self.click;return action()}};
  return button.setup()
}`;
  // No other property is assigned in this file. Rebinding button must not
  // transfer the original method's invocation to its uncalled replacement.
  const files = { 'typed.ts': source, 'plain.js': source };
  const sites = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    const method = 'Method:' + file + ':';
    return [
      [fn + 'copied', fn + 'copied.run@6:2', 'local-call'],
      [fn + 'copied.run@6:2', method + 'copied.setup@4:25#0', '7:17:7:28'],
      [method + 'copied.setup@4:25#0', fn + 'save', '5:80:5:88'],
      [fn + 'copied', fn + 'save', '10:9:10:23'],
      [fn + 'retained', method + 'retained.setup@12:26#0', '15:2:15:13'],
      [method + 'retained.setup@12:26#0', fn + 'print', '13:81:13:89'],
      [fn + 'retained', fn + 'print', '17:9:17:19'],
      [fn + 'unknown', method + 'unknown.setup@19:52#0', '21:9:21:23'],
    ] as const;
  });
  await assertCachedCalls(
    files,
    sites.map(([caller, target]) => caller + ' -> ' + target),
    ({ graph }) => {
      for (const [caller, target, span] of sites) {
        if (span === 'local-call')
          assert.equal(graph.getRelationship('rel:CALLS:' + caller + '->' + target)?.reason, span);
        else assertCallAt(graph, caller, target, span);
      }
    },
  );
});

it('preserves a captured writer that can only change a different member', async () => {
  const source = `function first(){return 1}
function save(){return 2}
function print(){return 3}
export function kept(){
  const button={click:first,set(){this.click=save;return 1}};
  function run(action=first){return button.set()}
  return run(save)
}
export function shadow(){
  var button={click:first,set(){this.click=save;return 1}};
  function run(action=first){return button.set()}
  {const button={set:print};return run(button.set=save)}
}
export function changed(){
  const button={click:first,set(){this.click=save;return 1}};
  function run(action=first){return button.set()}
  return run(button.set=print)
}
export function uncertain(flag=false){
  const button={click:first,set(){this.click=save;return 1}};
  function run(action=first){return button.set()}
  const result=run(flag?(button.set=save):first);
  button.set=print;
  return result
}
export function later(flag=false){
  const button={click:first};
  function run(action=first){return button.click()}
  const result=run(flag?(button.click=save):first);
  button.click=print;
  return result
}
export function opaque(flag=false){
  const button={click:first,set(){this.click=save;return 1}};
  function run(action=first){return button.set()}
  button[flag?'set':'click']=print;
  return run(save)
}`;
  // The two conditional arguments have two possible implementations each.
  // Neither the original member nor a store after the call proves a target.
  await assertLiteralSites({ 'typed.ts': source, 'plain.js': source }, [
    ['kept', 'kept.run@5:2', 'local-call'],
    ['kept.run@5:2', 'set@4:28#0', '6:36:6:48', 'Method', 'kept'],
    ['shadow', 'shadow.run@10:2', 'local-call'],
    ['shadow.run@10:2', 'set@9:26#0', '11:36:11:48', 'Method', 'shadow'],
    ['changed', 'changed.run@15:2', 'local-call'],
    ['changed.run@15:2', 'print', '16:36:16:48'],
    ['uncertain', 'uncertain.run@20:2', 'local-call'],
    ['later', 'later.run@27:2', 'local-call'],
    ['opaque', 'opaque.run@34:2', 'local-call'],
  ]);
});

it('resolves callbacks assigned by the caller through the original imports', async () => {
  const source = `import { accept as save, print } from './ops.js';
function first(){return 1}
function accept(){return 13}
export function dispatch(){
  const button={click:first};
  function run(print=first){return button.click()}
  run(button.click=save);
  return run(button.click=print)
}`;
  const files = {
    'typed.ts': source,
    'plain.js': source,
    'ops.ts': `export function accept(){return 2}
export function print(){return 3}
export function first(){return 4}`,
  };
  const callers = ['typed.ts', 'plain.js'].map((file) => 'Function:' + file + ':dispatch');
  await assertCachedCalls(
    files,
    callers.flatMap((caller) => [
      caller + ' -> ' + caller + '.run@5:2',
      caller + '.run@5:2 -> Function:ops.ts:accept',
      caller + '.run@5:2 -> Function:ops.ts:print',
    ]),
    ({ graph }) => {
      for (const caller of callers) {
        for (const target of ['accept', 'print'])
          assertCallAt(graph, caller + '.run@5:2', 'Function:ops.ts:' + target, '6:35:6:49');
      }
    },
  );
});

it('orders explicit closure arguments before defaults and preserves their caller bindings', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
export function supplied(){
  const old={reset:first};
  function run(x=first,y=(old.reset=spare)){return old.reset()}
  return run(old.reset=actual,first);
}
export function later(){
  const old={reset:first};
  function run(x=first,y=(old.reset=spare)){return old.reset()}
  return run(old.reset=actual,undefined);
}
export function pair(){
  const old={reset(){return 1}};
  function run(x=first,y=(old.reset=first)){return old.reset()}
  return run(old.reset=actual,old.reset=spare);
}
export function before(){
  const old={reset:first};
  function run(x=(old.reset=spare),y=(old.reset=first)){return old.reset()}
  return run(undefined,old.reset=actual);
}
export function aliased(){
  const old={reset:first};
  function run(x=first,y=(old.reset=first)){return old.reset()}
  const alias=old;
  return run(old.reset=spare,alias.reset=actual);
}
export function shadowed(){
  const old={reset:first};
  function run(actual=first,y=spare){old.reset=y;return old.reset()}
  return run(old.reset=first,actual);
}
export function ordered(){
  const old={reset:first};
  function run(x=first,y=first){old.reset=x;return old.reset()}
  return run(old.reset=actual,old.reset=spare);
}
export function spread(){
  const old={reset:()=>1};
  function run(x=first,y=(old.reset=spare)){return old.reset()}
  return run(...[old.reset=actual,first]);
}
export function shared(){
  const old={reset:first};
  function run(x=first,y=spare,z=(old.reset=y)){return old.reset()}
  return run(old.reset=first,actual);
}
export function uncertain(flag=false){
  const old={reset:first};
  function run(x=first,y=(old.reset=spare)){return old.reset()}
  return run(old.reset=actual,flag?first:undefined);
}
export function computed(flag=false){
  const old={reset:first,go:first};
  function run(x=first,y=(old.reset=first)){return old.reset()}
  return run(old.reset=actual,old[flag?'go':'reset']=spare);
}`;
  await assertLiteralSites({ 'one.ts': source, 'two.js': source }, [
    ['supplied', 'supplied.run@5:2', 'local-call'],
    ['supplied.run@5:2', 'actual', '6:51:6:62'],
    ['later', 'later.run@10:2', 'local-call'],
    ['later.run@10:2', 'spare', '11:51:11:62'],
    ['pair', 'pair.run@15:2', 'local-call'],
    ['pair.run@15:2', 'spare', '16:51:16:62'],
    ['before', 'before.run@20:2', 'local-call'],
    ['before.run@20:2', 'spare', '21:63:21:74'],
    ['aliased', 'aliased.run@25:2', 'local-call'],
    ['aliased.run@25:2', 'actual', '26:51:26:62'],
    ['shadowed', 'shadowed.run@31:2', 'local-call'],
    ['shadowed.run@31:2', 'actual', '32:56:32:67'],
    ['ordered', 'ordered.run@36:2', 'local-call'],
    ['ordered.run@36:2', 'actual', '37:51:37:62'],
    ['spread', 'spread.run@41:2', 'local-call'],
    ['spread.run@41:2', 'actual', '42:51:42:62'],
    ['shared', 'shared.run@46:2', 'local-call'],
    ['shared.run@46:2', 'actual', '47:55:47:66'],
    ['uncertain', 'uncertain.run@51:2', 'local-call'],
    ['computed', 'computed.run@56:2', 'local-call'],
  ]);
});

it('checks saved spread elements at the closure invocation and holds mutable defaults', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
export function saved(){
  const old={reset:first};
  function run(x=first,y=(old.reset=spare)){return old.reset()}
  const args=[first];
  return run(old.reset=actual,...args);
}
export function earlier(){
  const old={reset:first};
  function run(x=first,y=(old.reset=spare)){return old.reset()}
  const args=[first];
  const result=run(old.reset=actual,...args);
  args.pop();
  return result;
}
export function used(){
  const old={reset(){return 1}};
  function run(x=first,y=(old.reset=spare)){old.reset=y;return old.reset()}
  let args=[actual];
  return run(old.reset=first,...args);
}
export function omitted(){
  const old={reset:first};
  function run(x=first,y=(old.reset=spare)){return old.reset()}
  const args=[undefined];
  return run(old.reset=actual,...args);
}
export function leading(){
  const old={reset:()=>1};
  function run(x=first,y=(old.reset=spare)){return old.reset()}
  const args=[first,old.reset=actual];
  return run(...args);
}
export function body(){
  const old={reset:first};
  function run(x=first,y=(old.reset=spare)){old.reset=x;return old.reset()}
  const args=[old.reset=actual,old.reset=spare];
  return run(...args);
}
export function shortened(flag=false){
  const old={reset:first};
  function run(x=first,y=(old.reset=spare)){return old.reset()}
  const args=[first];
  if(flag)args.pop();
  return run(old.reset=actual,...args);
}
export function changed(flag=false){
  const old={reset:first};
  function run(x=first,y=(old.reset=spare)){return old.reset()}
  const args=[first];
  return run(old.reset=take(),...args);
  function take(){if(flag)args.pop();return actual}
}
export function conditional(flag=false){
  const old={reset:first};
  function run(x=first,y=(old.reset=spare)){return old.reset()}
  const args=[flag?first:undefined];
  return run(old.reset=actual,...args);
}`;
  await assertLiteralSites({ 'one.ts': source, 'two.js': source }, [
    ['saved', 'saved.run@5:2', 'local-call'],
    ['saved.run@5:2', 'actual', '6:51:6:62'],
    ['earlier', 'earlier.run@11:2', 'local-call'],
    ['earlier.run@11:2', 'actual', '12:51:12:62'],
    ['used', 'used.run@19:2', 'local-call'],
    ['used.run@19:2', 'actual', '20:63:20:74'],
    ['omitted', 'omitted.run@25:2', 'local-call'],
    ['omitted.run@25:2', 'spare', '26:51:26:62'],
    ['leading', 'leading.run@31:2', 'local-call'],
    ['leading.run@31:2', 'actual', '32:51:32:62'],
    ['body', 'body.run@37:2', 'local-call'],
    ['body.run@37:2', 'actual', '38:63:38:74'],
    ['shortened', 'shortened.run@43:2', 'local-call'],
    ['changed', 'changed.run@50:2', 'local-call'],
    ['changed', 'changed.take@53:2', 'local-call'],
    ['conditional', 'conditional.run@57:2', 'local-call'],
  ]);
});

it('keeps a pre-spread assignment only when no competing write can reach the call', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
export function stable(flag=false){
  const old={reset:first};
  function run(x=first,y=(old.reset=actual)){return old.reset()}
  const args=[first];
  if(flag)args.pop();
  return run(old.reset=actual,...args);
}
export function sibling(){
  const old={reset:first,go:first};
  function run(x=first,y=(old.go=spare)){return old.reset()}
  const args=[first];
  args.pop();
  return run(old.reset=actual,...args);
}
export function supplied(){
  const old={reset:first};
  function run(x=first,y=(old.reset=spare),z=first){return old.reset()}
  const args=[first];
  args.pop();
  return run(old.reset=actual,first,...args);
}
export function ordered(){
  const old={reset:first};
  function run(x=first,y=first,z=first){return old.reset()}
  const args=[first];
  args.pop();
  return run(old.reset=actual,old.reset=spare,...args);
}
export function changed(flag=false){
  const old={reset:first};
  function run(x=first,y=first){return old.reset()}
  const args=[first];
  Object.defineProperty(args,0,{get(){if(flag)old.reset=spare;return first}});
  return run(old.reset=actual,...args);
}
export function overridden(){
  const old={reset:first};
  function run(x=first,y=first){old.reset=spare;return old.reset()}
  const args=[first];
  args.pop();
  return run(old.reset=actual,...args);
}
export function shadowed(flag=false){
  const old={reset:first};
  function run(x=first,actual=first,z=(old.reset=actual)){return old.reset()}
  const args=[first];
  if(flag)args.pop();
  return run(old.reset=actual,first,...args);
}
export function conditional(flag=false){
  const old={reset:first};
  function run(x=first,y=first){return old.reset()}
  const args=[first];
  args.pop();
  return run(old.reset=flag?actual:spare,...args);
}`;
  await assertLiteralSites({ 'one.ts': source, 'two.js': source }, [
    ['stable', 'stable.run@5:2', 'local-call'],
    ['stable.run@5:2', 'actual', '6:52:6:63'],
    ['sibling', 'sibling.run@12:2', 'local-call'],
    ['sibling.run@12:2', 'actual', '13:48:13:59'],
    ['supplied', 'supplied.run@19:2', 'local-call'],
    ['supplied.run@19:2', 'actual', '20:59:20:70'],
    ['ordered', 'ordered.run@26:2', 'local-call'],
    ['ordered.run@26:2', 'spare', '27:47:27:58'],
    ['changed', 'changed.run@33:2', 'local-call'],
    ['overridden', 'overridden.run@40:2', 'local-call'],
    ['overridden.run@40:2', 'spare', '41:55:41:66'],
    ['shadowed', 'shadowed.run@47:2', 'local-call'],
    ['conditional', 'conditional.run@54:2', 'local-call'],
  ]);
});

it('applies a receiver assignment in a call argument before reading it in the closure', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
export function immediate(){
  let old={go:first,reset(){this.go=actual;return 1}};
  function run(x=first){return old.reset()}
  const result=run(old.reset=actual);
  old.reset=spare;
  return result;
}
export function delayed(){
  const old={reset:first};
  const result=run(old['reset']=actual);
  old.reset=spare;
  return result;
  function run(x=first){return old.reset()}
}
export function shadow(){
  const old={reset(){return 1}};
  function run(x=first){return old.reset()}
  {const old={reset:spare};return run(old.reset=actual)}
}
export function inside(){
  const old={go:first,reset(){this.go=actual;return 1}};
  function run(x=first){old.reset=spare;return old.reset()}
  return run(old.reset=actual);
}
export function arrow(){
  const old={reset:first};
  const run=(x=first)=>old.reset();
  const result=run(old.reset=actual);
  old.reset=spare;
  return result;
}
export function implicit(){
  let old={reset:first};
  function run(x=(old.reset=actual)){return old.reset()}
  const result=run();
  old.reset=spare;
  return result;
}
export function missing(){
  let old={reset:first};
  function run(x=(old.reset=actual)){return old.reset()}
  const result=run(undefined);
  old.reset=spare;
  return result;
}
export function passed(){
  var old={reset:first};
  function run(x=(old.reset=actual)){return old.reset()}
  const result=run(first);
  old.reset=spare;
  return result;
}
export function sibling(){
  const old={go:spare,reset(){return 1}};
  function run(x=first){return old.reset()}
  const result=run(old.go=actual);
  old.reset=spare;
  return result;
}`;
  await assertLiteralSites({ 'one.ts': source, 'two.js': source }, [
    ['immediate', 'immediate.run@5:2', 'local-call'],
    ['immediate.run@5:2', 'actual', '6:31:6:42'],
    ['delayed', 'delayed.run@15:2', 'local-call'],
    ['delayed.run@15:2', 'actual', '16:31:16:42'],
    ['shadow', 'shadow.run@19:2', 'local-call'],
    ['shadow.run@19:2', 'reset@18:13#0', '20:31:20:42', 'Method', 'shadow'],
    ['inside', 'inside.run@24:2', 'local-call'],
    ['inside.run@24:2', 'spare', '25:47:25:58'],
    ['arrow', 'run@29:2', '31:15:31:36', 'Function'],
    ['arrow.run@29:2', 'actual', '30:23:30:34'],
    ['implicit', 'implicit.run@36:2', 'local-call'],
    ['implicit.run@36:2', 'actual', '37:44:37:55'],
    ['missing', 'missing.run@43:2', 'local-call'],
    ['missing.run@43:2', 'actual', '44:44:44:55'],
    ['passed', 'passed.run@50:2', 'local-call'],
    ['passed.run@50:2', 'first', '51:44:51:55'],
    ['sibling', 'sibling.run@57:2', 'local-call'],
    ['sibling.run@57:2', 'reset@56:22#0', '58:31:58:42', 'Method', 'sibling'],
  ]);
});

it('keeps an immediate registration after an array or closure saves the receiver', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
function spare(){return 3}
export function list(){
  var old={reset:first};
  const values=[old];
  old.reset=actual;
  return old.reset();
}
export function deferred(){
  const old={reset:first};
  const saved=()=>old;
  old['reset']=actual;
  const result=old.reset();
  return result;
}
export function uncertain(flag=false){
  let old={reset:first};
  const values=[old];
  old.reset=actual;
  if(flag) values[0].reset=spare;
  return old.reset();
}
export function before(flag=false){
  let old={reset:first};
  const saved=()=>old;
  if(flag) old.reset=actual;
  return old.reset();
}`;
  await assertLiteralSites({ 'one.ts': source, 'two.js': source }, [
    ['list', 'actual', '8:9:8:20'],
    ['deferred', 'actual', '14:15:14:26'],
  ]);
});

it('calls the original inline function before a later assignment to the same object key', async () => {
  const source = `function first(){return 9}
function other(){return 2}
export function decoy(){
  const box={reset:first};
  return box.reset();
}
export function arrow(){
  const old={reset:()=>1};
  return old.reset();
  old.reset=other;
}
export function expression(){
  const old={reset:function(){return 1}};
  return old.reset();
  old.reset=other;
}
export function recorded(){
  let old={reset:function next(){return 1}};
  const previous=old.reset();
  old.reset=other;
  return previous;
}
export function copied(){
  var old={reset:()=>1};
  const copy=old;
  return copy.reset();
  old.reset=other;
}
export function shadow(){
  const old={reset:()=>1};
  {const old={reset:other};old.reset()}
  return old.reset();
  old.reset=other;
}
export function captured(){
  const old={reset:()=>1};
  function read(){return old.reset()}
  const result=read();
  old.reset=other;
  return result;
}
export function exposed(){
  let old={reset:()=>1};
  const result=old.reset();
  Object.assign(old,{reset:other});
  return result;
}
export function later(){
  let old={reset:()=>1};
  old.reset=other;
  return old.reset();
}
export function retained(){
  const old={reset:()=>1};
  function invoke(){return old.reset()}
  const result=invoke();
  Object.assign(old,{reset:other});
  return result;
}
export function uncertain(flag=false){
  const old={reset:()=>1};
  function invoke(){return old.reset()}
  if(flag) old.reset=other;
  const result=invoke();
  Object.assign(old,{reset:first});
  return result;
}`;
  await assertLiteralSites({ 'one.ts': source, 'two.js': source }, [
    ['decoy', 'reset@3:13', '5:9:5:20', 'Property'],
    ['decoy', 'first', '5:9:5:20'],
    ['arrow', 'reset@7:13', '9:9:9:20', 'Function'],
    ['expression', 'reset@12:13', '14:9:14:20', 'Function'],
    ['recorded', 'reset@17:11', '19:17:19:28', 'Function'],
    ['copied', 'reset@23:11', '26:9:26:21', 'Function'],
    ['shadow', 'reset@30:14', '31:27:31:38', 'Property'],
    ['shadow', 'other', '31:27:31:38'],
    ['shadow', 'reset@29:13', '32:9:32:20', 'Function'],
    ['captured.read@36:2', 'reset@35:13', '37:25:37:36', 'Function', 'captured'],
    ['captured', 'captured.read@36:2', 'local-call'],
    ['exposed', 'reset@42:11', '44:15:44:26', 'Function'],
    ['later', 'other', '51:9:51:20'],
    ['retained.invoke@54:2', 'reset@53:13', '55:27:55:38', 'Function', 'retained'],
    ['retained', 'retained.invoke@54:2', 'local-call'],
    ['uncertain', 'uncertain.invoke@61:2', 'local-call'],
  ]);
});

async function assertLiteralSites(
  files: Record<string, string>,
  sites: readonly (readonly [
    string,
    string,
    string,
    ('Method' | 'Property' | 'Function')?,
    string?,
  ])[],
) {
  const edges = Object.keys(files).flatMap((file) =>
    sites.map(([from, to, span, kind = 'Method', owner = from]) => {
      const caller = 'Function:' + file + ':' + from;
      // Direct calls to a local function share one edge per declaration pair.
      const local = span === 'local-call';
      const target =
        !local && to.includes('@')
          ? kind + ':' + file + ':' + owner + '.' + to
          : 'Function:' + file + ':' + to;
      return {
        pair: caller + ' -> ' + target,
        site: 'rel:CALLS:' + caller + '->' + target + (local ? '' : ':' + span),
        local,
      };
    }),
  );
  await assertCachedCalls(
    files,
    edges.map(({ pair }) => pair),
    ({ graph }) => {
      for (const { site, local } of edges) {
        const edge = graph.getRelationship(site);
        assert.ok(edge, site);
        if (local) assert.equal(edge.reason, 'local-call', site);
      }
    },
  );
}

it('orders a private receiver write at the lexical method or closure call', async () => {
  const source = `function first(){return 1}
function next(){return 2}
function last(){return 3}
export function before() {
  const box={run:first,put(){this.run=next},swap(){box.put=alter}};
  box.put(); return box.run();
}
export function installed() {
  const box={run:first,put(){this.run=next},swap(){box.put=alter}};
  box.put(); box.swap(); box.put(); return box.run();
}
export function copied() {
  const box={run:first,put(){this.run=next},swap(){box.put=alter}};
  box.put(); box.swap(); box.put(); const value=box.run; return value();
}
export function lexical() {
  const box={run:first,put(){this.run=next},swap(){box.run=last}};
  box.put(); box.swap(); return box.run();
}
export function held() {
  const box={run:first,put(){this.run=next},swap(){box.run=last}};
  box.swap(); const value=box.run; box.put(); return value();
}
export function closure() {
  const box={run:first,put(){this.run=next}};
  function set(){box.run=last}
  box.put(); set(); return box.run();
}
export function ordered() {
  const box={run:first,put(){this.run=next}};
  function set(){box.run=last}
  set(); box.run=next; return box.run();
}
export function detached() {
  const box={run:first,put(){this.run=next},swap(){box.run=last}};
  const swap=box.swap; swap(); return box.run();
}
export function nested() {
  function idle(){(()=>{box.run=last})()}
  const box={run:first,put(){this.run=next},swap(){this.put=idle},undo(){this.put=alter}};
  box.put(); box.swap(); box.put(); return box.run();
}
export function dormant() {
  const box={run:first,put(){this.run=next},swap(){box.run=last}};
  return box.run();
}
export function separate() {
  const box={run:first,put(){this.run=next},swap(){box.put=alter}};
  const detached=box.swap; return box.run();
}
export function grouped() {
  const box={run:first,put(){this.run=next}};
  function set(){box.run=last}
  box.run=first; set(); box.run=next; return box.run();
}`;
  const files = {
    'one.ts': source + '\nfunction alter(this:{run:()=>number}){this.run=last}',
    'two.js': source + '\n/** @this {{run:()=>number}} */ function alter(){this.run=last}',
  };
  const sites = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    const method = 'Method:' + file + ':';
    const property = 'Property:' + file + ':';
    return [
      [fn + 'before', method + 'before.put@4:23#0', '6:2:6:11'],
      [fn + 'before', fn + 'next', '6:20:6:29'],
      [fn + 'installed', method + 'installed.put@8:23#0', '10:2:10:11'],
      [fn + 'installed', method + 'installed.swap@8:44#0', '10:13:10:23'],
      [fn + 'installed', fn + 'alter', '10:25:10:34'],
      [fn + 'copied', method + 'copied.put@12:23#0', '14:2:14:11'],
      [fn + 'copied', method + 'copied.swap@12:44#0', '14:13:14:23'],
      [fn + 'copied', fn + 'alter', '14:25:14:34'],
      [fn + 'lexical', method + 'lexical.put@16:23#0', '18:2:18:11'],
      [fn + 'lexical', method + 'lexical.swap@16:44#0', '18:13:18:23'],
      [fn + 'lexical', fn + 'last', '18:32:18:41'],
      [fn + 'lexical', property + 'lexical.run@16:13', '18:32:18:41'],
      [fn + 'held', method + 'held.swap@20:44#0', '22:2:22:12'],
      [fn + 'held', method + 'held.put@20:23#0', '22:35:22:44'],
      [fn + 'held', fn + 'last', '22:53:22:60'],
      [fn + 'closure', method + 'closure.put@24:23#0', '27:2:27:11'],
      [fn + 'closure', fn + 'closure.set@25:2'],
      [fn + 'closure', fn + 'last', '27:27:27:36'],
      [fn + 'ordered', fn + 'ordered.set@30:2'],
      [fn + 'ordered', fn + 'next', '32:30:32:39'],
      [fn + 'detached', method + 'detached.swap@34:44#0', '36:23:36:29'],
      [fn + 'nested', method + 'nested.put@39:23#0', '41:2:41:11'],
      [fn + 'nested', method + 'nested.swap@39:44#0', '41:13:41:23'],
      [fn + 'nested', fn + 'nested.idle@38:2', '41:25:41:34'],
      [fn + 'nested.idle@38:2', fn + 'nested.idle@38:2.fn@38:19', '39:18:39:40'],
      [fn + 'dormant', fn + 'first', '45:9:45:18'],
      [fn + 'dormant', property + 'dormant.run@43:13', '45:9:45:18'],
      [fn + 'separate', fn + 'first', '49:34:49:43'],
      [fn + 'grouped', fn + 'grouped.set@52:2'],
      [fn + 'grouped', fn + 'next', '54:45:54:54'],
    ];
  });
  await assertCachedCalls(
    files,
    sites.map(([from, to]) => from + ' -> ' + to),
    ({ graph }) => {
      for (const [from, to, span] of sites) {
        const id = 'rel:CALLS:' + from + '->' + to + (span ? ':' + span : '');
        assert.ok(graph.getRelationship(id), id);
      }
    },
  );
});

it('orders named receiver writes through grouped calls and local initializers', async () => {
  const rows = [
    'function first(){return 1}',
    'function actual(){return 2}',
    'function spare(){return 3}',
    'const key="install";',
  ];
  const sites: [string, string, string, 'Function'?][] = [];
  const cases = [
    ['stored', 'const value=old.install()', 'actual', true],
    ['grouped', '((old.install()))', 'actual'],
    ['discarded', 'void old.install()', 'actual'],
    ['tested', 'const value=typeof old.install()', 'actual'],
    ['before', 'old.go=spare;const value=old.install()', 'actual'],
    ['after', 'const value=old.install();old.go=spare', 'spare'],
    ['closure', 'const act=()=>old.install();const value=act()', 'actual', true],
    ['wrapped', 'const act=()=>((old.install()));void act()', 'actual'],
    ['body', 'const act=()=>{const value=old.install()};act()', 'actual'],
    ['indexed', 'const act=()=>((old[key]()));act()', 'actual'],
    ['conditional', 'const value=flag&&old.install()'],
    ['branch', 'if(flag){const value=old.install()}'],
    ['conditionalBody', 'const act=()=>flag&&old.install();act()'],
    ['conditionalCall', 'const act=()=>old.install();const value=flag&&act()'],
  ] as const;
  for (const [name, body, target, saved] of cases) {
    const result = saved
      ? 'const fn=old.go;box={go:old.go,install};return fn()'
      : 'box={go:old.go,install};return box.go()';
    const row =
      `export function ${name}(flag=false){let box={go:first,install};const old=box;` +
      `${body};${result}}`;
    rows.push(row);
    function span(text: string) {
      const start = row.indexOf(text);
      assert.notEqual(start, -1);
      return [rows.length, start, rows.length, start + text.length].join(':');
    }
    const offset = row.indexOf('const act=');
    let writer: string = name;
    if (offset >= 0) {
      const closure = `act@${rows.length - 1}:${offset}`;
      sites.push([name, closure, span('act()'), 'Function']);
      writer = `${name}.${closure}`;
    }
    sites.push([writer, 'install', span(name === 'indexed' ? 'old[key]()' : 'old.install()')]);
    if (target) sites.push([name, target, span(saved ? 'fn()' : 'box.go()')]);
  }
  const source = rows.join('\n');
  await assertLiteralSites(
    {
      'typed.ts': source + '\nfunction install(this:{go:typeof first}){this.go=actual}',
      'plain.js': source + '\n/** @this {{go:typeof first}} */ function install(){this.go=actual}',
    },
    sites,
  );
});

it('resolves a captured writer on the allocation present at each reset', async () => {
  const rows = [
    'function first(){return 1}',
    'function actual(){return 2}',
    'function spare(){return 3}',
  ];
  const sites: [string, string, string, 'Function'?][] = [];
  const reset = 'box={go:first,install:patch,patch}';
  const cases = [
    ['reader', 'old', 'box={go:first};act()', 'old.go()', 'first', 'first'],
    ['held', 'old', `act();${reset}`, 'old.go()', 'install', 'actual'],
    ['saved', 'old', `act();const fn=old.go;${reset}`, 'fn()', 'install', 'actual'],
    ['retained', 'old', `${reset};act()`, 'old.go()', 'install', 'actual'],
    ['disjoint', 'old', `${reset};act()`, 'box.go()', 'install', 'first'],
    ['prior', 'box', `act();${reset}`, 'old.go()', 'install', 'actual'],
    ['current', 'box', `${reset};act()`, 'box.go()', 'patch', 'spare'],
    ['copied', 'box', `${reset};act();const fn=box.go`, 'fn()', 'patch', 'spare'],
    ['uncertain', 'box', `${reset};if(flag)box.install=install;act()`, 'box.go()'],
    ['mixed', 'box', `act();${reset};if(flag)act()`, 'box.go()'],
  ] as const;
  for (const [name, receiver, body, read, method, target] of cases) {
    const write = receiver + (name === 'reader' ? '.go()' : '.install()');
    const initial = name === 'reader' ? '{go:first}' : '{go:first,install,patch}';
    const row =
      `export function ${name}(flag=false){let box=${initial};const old=box;` +
      `const act=()=>${write};${body};return ${read}}`;
    rows.push(row);
    const closure = `act@${rows.length - 1}:${row.indexOf('const act=')}`;
    const span = (start: number, text: string) =>
      [rows.length, start, rows.length, start + text.length].join(':');
    for (const use of row.matchAll(/act\(\)/g))
      sites.push([name, closure, span(use.index, use[0]), 'Function']);
    if (method) sites.push([name + '.' + closure, method, span(row.indexOf(write), write)]);
    if (target) sites.push([name, target, span(row.lastIndexOf(read), read)]);
  }
  const source = rows.join('\n');
  await assertLiteralSites(
    {
      'typed.ts':
        source +
        '\nfunction install(this:{go:typeof first}){this.go=actual}' +
        '\nfunction patch(this:{go:typeof first}){this.go=spare}',
      'plain.js':
        source +
        '\n/** @this {{go:typeof first}} */ function install(){this.go=actual}' +
        '\n/** @this {{go:typeof first}} */ function patch(){this.go=spare}',
    },
    sites,
  );
});
it('keeps sibling reads after private named methods with no receiver changes', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
const peer={go:first}
export function afterRead(){
  let box={go:first,read};const old=box;
  old.read();box={go:old.go,read};return box.go()
}
export function afterSave(){
  const box={go:first,read};const old=box;
  old.read();const fn=old.go;return fn()
}
export function afterPeer(){
  let box={go:first,other};const old=box;
  const act=()=>old.other();act();box={go:old.go,other};return box.go()
}
export function afterShadow(){
  const box={go:first,shadow};const old=box;
  old.shadow();const fn=old.go;return fn()
}
export function afterLocal(){
  let box={go:first,local};const old=box;
  old.local();box={go:old.go,local};return box.go()
  function local(){const self=peer;self.go=actual}
}
export function afterWrite(){
  let box={go:first,write};const old=box;
  old.write();box={go:old.go,write};return box.go()
}
export function afterEscape(){
  const box={go:first,escape};const old=box;
  old.escape();const fn=old.go;return fn()
}
export function afterBranch(){
  let box={go:first,branch};const old=box;
  old.branch();box={go:old.go,branch};return box.go()
}`;
  const callbacks = `function read(){const self=this;return self.go}
function other(){const self=this;peer.go=actual}
function shadow(){const self=this;{const self={go:first};self.go=actual}}
function write(){const self=this;self.go=actual}
function escape(){const self=this;return self}
function branch(){const self=this;if(peer.go===actual)self.go=actual}`;
  await assertLiteralSites(
    {
      'typed.ts': source + '\n' + callbacks.replaceAll('()', '(this:{go:typeof first})'),
      'plain.js':
        source +
        '\n' +
        callbacks.replaceAll('function ', '/** @this {{go:typeof first}} */ function '),
    },
    [
      ['afterRead', 'read', '6:2:6:12'],
      ['afterRead', 'first', '6:41:6:49'],
      ['afterSave', 'read', '10:2:10:12'],
      ['afterSave', 'read@8:22', '10:2:10:12', 'Property'],
      ['afterSave', 'first', '10:36:10:40'],
      ['afterPeer', 'act@13:2', '14:28:14:33', 'Function'],
      ['afterPeer.act@13:2', 'other', '14:16:14:27'],
      ['afterPeer', 'first', '14:63:14:71'],
      ['afterShadow', 'shadow', '18:2:18:14'],
      ['afterShadow', 'shadow@16:22', '18:2:18:14', 'Property'],
      ['afterShadow', 'first', '18:38:18:42'],
      ['afterLocal', 'local@22:2', '22:2:22:13', 'Function'],
      ['afterLocal', 'first', '22:43:22:51'],
      ['afterWrite', 'write', '27:2:27:13'],
      ['afterWrite', 'actual', '27:43:27:51'],
      ['afterEscape', 'escape', '31:2:31:14'],
      ['afterEscape', 'escape@29:22', '31:2:31:14', 'Property'],
      ['afterBranch', 'branch', '35:2:35:14'],
    ],
  );
});
it('orders lexical stores through a named writer installed on one private literal', async () => {
  const lines = [
    'function first(){return 1}',
    'function actual(){return 2}',
    'function spare(){return 3}',
  ];
  const sites: [string, string, string, ('Property' | 'Function')?, string?][] = [];
  const pair = 'old.go=spare;old.go=actual';
  const declarations: Partial<Record<string, string>> = {
    maybePair: 'let box={go:first,apply}',
    otherKey: 'const box={go:first,x:first,apply}',
  };
  const cases = [
    ['unused', 'old.go=actual', '', 'first'],
    ['viaAlias', 'old.go=actual', 'old.apply();', 'actual'],
    ['viaSource', 'box.go=actual', 'old.apply();', 'actual'],
    ['viaIndex', "old['go']=actual", 'box.apply();', 'actual'],
    ['saved', 'box.go=actual', 'old.apply();const fn=old.go;', 'actual'],
    ['before', 'old.go=actual', 'old.go=spare;old.apply();', 'actual'],
    ['after', 'old.go=actual', 'old.apply();old.go=spare;', 'spare'],
    ['guarded', 'old.go=actual', 'if(flag)old.apply();', 'first', 'actual'],
    ['dead', 'old.go=actual', 'if(false)old.apply();', 'first'],
    ['selected', 'old.go=actual', "const key=flag?'go':'apply';old[key]();", 'first', 'actual'],
    ['closure', 'old.go=actual', 'const act=()=>old.apply();act();', 'actual'],
    ['dormant', 'old.go=actual', 'const act=()=>old.apply();', 'first'],
    ['maybe', 'old.go=actual', 'const act=()=>old.apply();if(flag)act();', 'first', 'actual'],
    ['unusedPair', pair, '', 'first'],
    ['activePair', pair, 'old.apply();', 'actual'],
    ['priorAlias', 'box.go=spare;box.go=actual', 'old.apply();', 'actual'],
    ['indexedPair', "old['go']=spare;old.go=actual", 'box.apply();', 'actual'],
    ['multiple', 'old.go=spare;old.go=first;old.go=actual', 'old.apply();', 'actual'],
    ['savedPair', pair, 'old.apply();const fn=old.go;', 'actual'],
    ['maybePair', pair, 'if(flag)old.apply();', 'first', 'actual'],
    ['otherKey', 'old.go=spare;old.x=actual', 'if(flag)old.apply();', 'first', 'spare'],
  ] as const;
  for (const [name, store, body, ...targets] of cases) {
    const read = body.includes('const fn=') ? 'fn()' : 'old.go()';
    const box = declarations[name] ?? 'const box={go:first,apply}';
    const row =
      `export function ${name}(flag=false){function apply(){${store}}` +
      `${box};const old=box;${body}return ${read}}`;
    const line = lines.push(row);
    const declaration = (key: string) => `${line - 1}:${row.indexOf(key)}`;
    const site = (use: string) => {
      const column = row.lastIndexOf(use);
      assert.notEqual(column, -1);
      return [line, column, line, column + use.length].join(':');
    };
    const invoke = body.match(/(?:old|box)\.apply\(\)/)?.[0];
    const setter = 'apply@' + declaration('function apply');
    if (body.includes('const act=')) {
      const closure = 'act@' + declaration('const act=');
      if (body.includes('act()')) sites.push([name, closure, site('act()'), 'Function']);
      sites.push([name + '.' + closure, setter, site('old.apply()'), 'Function', name]);
    } else if (invoke) sites.push([name, setter, site(invoke), 'Function']);
    for (const target of targets) sites.push([name, target, site(read)]);
    if (read === 'old.go()' && targets.length === 1)
      sites.push([name, 'go@' + declaration('go:first'), site(read), 'Property']);
  }
  const source = lines.join('\n');
  await assertLiteralSites({ 'lexical.ts': source, 'lexical.js': source }, sites);
});

it('preserves an installed setter across calls to passive callbacks', async () => {
  const source = `function first(){return 1}
function spare(){return 2}
function actual(){return 3}
export function before(){
  function apply(){old.go=spare;old.go=actual}
  const box={go:first,apply};
  const old=box;
  old.go();
  old.apply();
  return old.go();
}
export function maybeBefore(flag=false){
  function apply(){old.go=spare;old.go=actual}
  const box={go:first,apply};
  const old=box;
  const run=old.apply;
  if(flag)run();
  old.go();
  old.apply();
  return old.go();
}`;
  await assertLiteralSites({ 'before.ts': source, 'before.js': source }, [
    ['before', 'go@5:13', '8:2:8:10', 'Property'],
    ['before', 'first', '8:2:8:10'],
    ['before', 'apply@4:2', '9:2:9:13', 'Function'],
    ['before', 'go@5:13', '10:9:10:17', 'Property'],
    ['before', 'actual', '10:9:10:17'],
    ['maybeBefore', 'apply@12:2', '17:10:17:15', 'Function'],
    // Either callback may run at line 18. Neither can replace the setter.
    ['maybeBefore', 'apply@12:2', '19:2:19:13', 'Function'],
    ['maybeBefore', 'actual', '20:9:20:17'],
  ]);
});

it('keeps each possible implementation after a conditional change to a local method', async () => {
  // Branches select different implementations even when their results agree.
  // The parameter in hidden is unrelated to the module function named other.
  const source = `function other(){return 2}
function last(){return 3}
export function simple(enabled=false){
  const button={click(){return 1}};
  if(enabled)button.click=other;
  return button.click();
}
export function twice(enabled=false){
  const button={click:()=>1};
  if(enabled){button.click=other;button.click=last};
  return button.click();
}
export function grouped(enabled=false){
  const button={click:function(){return 1}};
  if(!enabled)button.click=(other);
  return button.click();
}
export function distinct(enabled=false){
  const button={click(){return 2}};
  if(enabled)button.click=other;
  return button.click();
}
export function hidden(other=()=>9,enabled=false){
  const button={click(){return 1}};
  if(enabled)button.click=other;
  return button.click();
}
export function always(enabled=false){
  const button={click(){return 1}};
  if(enabled)button.click=other;else button.click=last;
  return button.click();
}
export function retest(enabled=false){
  const button={click(){return 1}};
  if(enabled)button.click=other;
  enabled=!enabled;
  if(!enabled)button.click=last;
  return button.click();
}
export function separate(enabled=false){
  const button={click(){return 1}, cancel(){return 0}};
  if(enabled)button.click=other;
  return button.cancel();
}`;
  await assertLiteralSites({ 'one.ts': source, 'two.js': source }, [
    ['simple', 'click@3:16#0', '6:9:6:23'],
    ['simple', 'other', '6:9:6:23'],
    ['twice', 'click@8:16', '11:9:11:23', 'Function'],
    ['twice', 'last', '11:9:11:23'],
    ['grouped', 'click@13:16', '16:9:16:23', 'Function'],
    ['grouped', 'other', '16:9:16:23'],
    ['distinct', 'click@18:16#0', '21:9:21:23'],
    ['distinct', 'other', '21:9:21:23'],
    ['hidden', 'click@23:16#0', '26:9:26:23'],
    ['always', 'other', '31:9:31:23'],
    ['always', 'last', '31:9:31:23'],
    ['retest', 'click@33:16#0', '38:9:38:23'],
    ['retest', 'last', '38:9:38:23'],
    ['separate', 'cancel@40:35#0', '43:9:43:24'],
  ]);
});

it('keeps stored property ownership through aliases of local let and var objects', async () => {
  const source = `function first(){return 1}
function actual(){return 2}
export function liveLet(){
  const peer={go:first};
  function apply(){old.go=actual}
  let box={go:first,apply};
  const old=box;
  old.apply();
  return old.go();
}
export function liveVar(){
  function apply(){old.go=actual}
  var box={go:first,apply};
  const old=box;
  old.apply();
  return old.go();
}
export function idleLet(){
  function apply(){old.go=actual}
  let box={go:first,apply};
  const old=box;
  return old.go();
}
export function idleVar(){
  function apply(){old.go=actual}
  var box={go:first,apply};
  const old=box;
  return old.go();
}
export function guarded(flag=false){
  function apply(){old.go=actual}
  var box={go:first,apply};
  const old=box;
  if(flag)old.apply();
  return old.go();
}`;
  await assertLiteralSites({ 'stored.ts': source, 'stored.js': source }, [
    ['liveLet', 'apply@4:2', '8:2:8:13', 'Function'],
    ['liveLet', 'go@5:11', '9:9:9:17', 'Property'],
    ['liveLet', 'actual', '9:9:9:17'],
    ['liveVar', 'apply@11:2', '15:2:15:13', 'Function'],
    ['liveVar', 'go@12:11', '16:9:16:17', 'Property'],
    ['liveVar', 'actual', '16:9:16:17'],
    ['idleLet', 'go@19:11', '22:9:22:17', 'Property'],
    ['idleLet', 'first', '22:9:22:17'],
    ['idleVar', 'go@25:11', '28:9:28:17', 'Property'],
    ['idleVar', 'first', '28:9:28:17'],
    ['guarded', 'apply@30:2', '34:10:34:21', 'Function'],
    ['guarded', 'first', '35:9:35:17'],
    ['guarded', 'actual', '35:9:35:17'],
  ]);
});

it('follows the selected branch through local aliases, short circuits and data reads', async () => {
  const lines = ['function other(){return 2}', 'function third(){return 3}'];
  // Index the two possible results of each switch separately from the
  // signature of the original method. Both declarations can be live.
  const cases: [string, string, string[]][] = [
    ['alias', 'if(flag){const value=other;box.reset=value}', ['initial', 'other']],
    [
      'inner',
      'if(flag){box.reset=other; const flag=false; if(flag)box.reset=third}',
      ['initial', 'other'],
    ],
    ['and', 'flag && (box.reset=other)', ['initial', 'other']],
    ['or', 'flag || (box.reset=other)', ['initial', 'other']],
    ['read', 'if(flag)box.reset=other;else void box.side', ['initial', 'other']],
    ['same', 'if(flag)box.reset=other;else box.reset=box.reset', ['initial', 'other']],
    ['after', 'if(flag){box.reset=other;box.reset=box.reset}', ['initial', 'other']],
    ['both', 'if(flag)box.reset=other;flag || (box.reset=third)', ['other', 'third']],
    ['inverted', 'if(!flag)box.reset=other;flag && (box.reset=third)', ['other', 'third']],
    [
      'replaced',
      'if(flag){box.reset=other;const flag=false;if(!flag)box.reset=third}',
      ['initial', 'third'],
    ],
    ['unrelated', 'if(flag){const box={reset:third};box.reset=other}', ['initial']],
    ['shadowed', 'if(flag){const other=third;box.reset=other}', ['initial', 'third']],
    ['copy', 'const alias=box;if(flag)alias.reset=other', ['initial', 'other']],
    [
      'overwrite',
      'const alias=box;if(flag){alias.reset=other;box.reset=third}',
      ['initial', 'third'],
    ],
    [
      'reverse',
      'const alias=box;if(flag){box.reset=other;alias.reset=third}',
      ['initial', 'third'],
    ],
    ['split', 'const alias=box;if(flag)box.reset=other;else alias.reset=third', ['other', 'third']],
    ['key', 'const key="reset";if(flag){box.reset=third;box[key]=other}', ['initial', 'other']],
    ['decoy', 'const alias={reset:third};if(flag)alias.reset=other', ['initial']],
    [
      'different',
      'const spare={reset:other};if(flag){box.reset=other;spare.reset=third}',
      ['initial', 'other'],
    ],
    [
      'distinct',
      'const spare={reset:other};if(flag)box.reset=other;if(flag)spare.reset=third',
      ['initial', 'other'],
    ],
    [
      'hidden',
      'const alias=box;if(flag){const alias={reset:third};alias.reset=other}',
      ['initial'],
    ],
  ];
  const sites: [string, string, string][] = [];
  for (const [caller, body, targets] of cases) {
    const field = lines.length + 1;
    lines.push(
      `export function ${caller}(flag=false){`,
      '  const box={reset(){return 1},side:third};',
      '  ' + body + ';',
      '  return box.reset();',
      '}',
    );
    const line = lines.length - 1;
    for (const target of targets) {
      sites.push([
        caller,
        target === 'initial' ? 'reset@' + field + ':13#0' : target,
        `${line}:9:${line}:20`,
      ]);
    }
  }
  const source = lines.join('\n');
  await assertLiteralSites({ 'switch.ts': source, 'switch.js': source }, sites);
});

it('uses writes in evaluated initializers without taking skipped operands', async () => {
  const cases: [string, string, string[], boolean?][] = [
    ['direct', 'const saved=(old.reset=third)', ['third']],
    ['menu', 'const menu={reset:(old.reset=third)}', ['third']],
    [
      'fromMenu',
      'const menu={reset:(old.reset=third)};if(flag)old.reset=other',
      ['other', 'third'],
    ],
    ['series', 'const ops=[(old.reset=other),(old.reset=third)]', ['third']],
    ['nested', 'const menus=[{item:{run:(old.reset=third)}}]', ['third']],
    ['copied', 'const copy={run:first};copy.run=(old.reset=third)', ['third']],
    ['index', 'const list=[other];const item=list[(old.reset=third).length]', ['third']],
    ['conditional', 'const copy={go:flag?(old.reset=third):first}', ['first', 'third']],
    ['dead', 'const saved=false?(old.reset=third):first', ['first']],
    ['shortCircuit', 'const saved=true||(old.reset=third)', ['first']],
    ['skipNested', 'const saved=false?[(old.reset=third)]:[]', ['first']],
    ['skipKey', 'const saved=false?(old["reset"]=third):first', ['first']],
    [
      'skipThenWrite',
      'const saved=false?(old.reset=third):first;if(flag)old.reset=other',
      ['first', 'other'],
    ],
    [
      'maybeIndex',
      'const list=flag?[first]:undefined;const item=list?.[(old.reset=third).length]',
      ['first', 'third'],
    ],
    [
      'deepIndex',
      'const data=flag?{list:[first]}:undefined;const item=data?.list[(old.reset=third).length]',
      ['first', 'third'],
    ],
    [
      'replaceMethod',
      'const menu={run:(old.reset=third)};if(flag)old.reset=other',
      ['other', 'third'],
      true,
    ],
    ['replaceNested', 'const menu={items:[{run:(old.reset=other)}]}', ['other'], true],
    ['twoProperties', 'const menu={go:(old.reset=other),run:(old.reset=third)}', ['third'], true],
  ];
  const lines = [
    'function first(){return 1}',
    'function other(){return 2}',
    'function third(){return 3}',
  ];
  const sites: [string, string, string][] = [];
  for (const [caller, body, targets, method] of cases) {
    lines.push(
      `export function ${caller}(flag=false){`,
      method ? 'const old={reset(){return 1}};' : 'const old={reset:first};',
      body + ';',
      'return old.reset()',
      '}',
    );
    const line = lines.length - 1;
    for (const target of targets) sites.push([caller, target, `${line}:7:${line}:18`]);
  }
  const source = lines.join('\n');
  await assertLiteralSites({ 'eager.ts': source, 'eager.js': source }, sites);
});

it('resolves a choice between known property keys at the next call', async () => {
  const cases: [string, string, string[], boolean?, string?, string?][] = [
    ['choice', 'const key=flag?"reset":"side";old[key]=other', ['first', 'other']],
    ['inline', 'old[!flag?"side":"reset"]=other', ['first', 'other']],
    [
      'saved',
      'const key=flag?"side":"reset";old[key]=other;const f=old.reset',
      ['first', 'other'],
      false,
      '',
      'f',
    ],
    ['picked', 'const key=flag?"reset":"side";old[key]=other', ['other'], false, 'flag=true;'],
    ['spared', 'const key=flag?"reset":"side";old[key]=other', ['first'], false, 'flag=false;'],
    ['unique', 'const key=flag?"reset":"reset";old[key]=other', ['other']],
    ['unrelated', 'const key=flag?"side":"side";old[key]=other', ['first']],
    ['method', 'const key=flag?"reset":"side";old[key]=other', ['initial', 'other'], true],
    ['grouped', 'const key=flag?"reset":"side";(old[key])=(other)', ['initial', 'other'], true],
    ['keep', 'const key=flag?"reset":"side";old[key] ||= other', ['initial'], true],
    ['coalesce', 'old[flag?"reset":"side"] ??= other', ['first']],
    ['conjoin', 'old[flag?"reset":"side"] &&= other', ['first', 'other']],
    [
      'shadow',
      'const key=flag?"reset":"side";{const old={reset:decoy,side:decoy};old[key]=other}',
      ['first', 'property'],
    ],
    [
      'different',
      'const peer={reset:decoy,side:decoy};const key=flag?"reset":"side";peer[key]=other',
      ['first', 'property'],
    ],
    ['after', 'const key=flag?"reset":"side";old[key]=decoy;old.reset=other', ['other']],
    [
      'spread',
      'if(flag)old.reset=other',
      ['initial', 'other'],
      true,
      'const noise={...{reset:decoy}};',
    ],
    [
      'delayed',
      'const key=flag?"reset":"side";old[key]=other;old.reset=decoy;const f=old.reset',
      ['decoy'],
      false,
      '',
      'f',
    ],
    [
      'savedSide',
      'const key=flag?"reset":"side";old[key]=other;const f=old.side',
      ['decoy', 'other'],
      false,
      '',
      'f',
    ],
    [
      'reversed',
      'const key=flag?"reset":"side";old[key]=other',
      ['decoy', 'other'],
      false,
      '',
      'old.side',
    ],
    [
      'skipKnown',
      'const key=flag?"reset":"side";old[key] &&= other',
      ['first'],
      false,
      'flag=false;',
    ],
    ['groupedLogical', 'const key=flag?"reset":"side";old[key] &&= (other)', ['first', 'other']],
    ['throughPeer', 'const peer=old;peer[flag?"reset":"side"]=other', ['initial', 'other'], true],
    [
      'readPeer',
      'const peer=old;old[flag?"reset":"side"]=other',
      ['initial', 'other'],
      true,
      '',
      'peer.reset',
    ],
    [
      'savedPeer',
      'const key=flag?"reset":"side";const peer=old;peer[key]=other;const f=old.reset',
      ['initial', 'other'],
      true,
      '',
      'f',
    ],
    [
      'aliasFirst',
      'const peer=old;const key=flag?"reset":"side";peer[key] &&= other',
      ['initial', 'other'],
      true,
    ],
    ['retained', 'const peer=old;peer[flag?"reset":"side"] ||= other', ['first']],
    [
      'previous',
      'old.reset=decoy;const key=flag?"reset":"side";old[key]=other',
      ['decoy', 'other'],
      true,
    ],
    ['always', 'old.reset=decoy;old[flag?"reset":"reset"]=other', ['other'], true],
    ['previousLogical', 'old.reset=decoy;old[flag?"reset":"side"] ??= other', ['decoy'], true],
    [
      'guarded',
      'const key=flag?"reset":"side";if(flag)old.reset=decoy;old[key]=other',
      ['initial', 'other'],
      true,
    ],
    [
      'inverted',
      'const key=!flag?"side":"reset";if(flag)old.reset=decoy;old[key]=other',
      ['initial', 'other'],
      true,
    ],
  ];
  const lines = [
    'function first(){return 1}',
    'function other(){return 2}',
    'function decoy(){return 3}',
  ];
  const sites: Parameters<typeof assertLiteralSites>[1][number][] = [];
  for (const [name, body, expected, method, prefix = '', read = 'old.reset'] of cases) {
    const field = lines.length + 1;
    const key = method ? 'reset(){return 1}' : 'reset:first';
    lines.push(
      `export function ${name}(flag=false){${prefix}`,
      `const old={${key},side:decoy};`,
      body + ';',
      `return ${read}()`,
      '}',
    );
    const line = lines.length - 1,
      span = `${line}:7:${line}:${9 + read.length}`;
    for (const target of expected) {
      if (target === 'property') sites.push([name, `reset@${field}:11`, span, 'Property']);
      else sites.push([name, target === 'initial' ? `reset@${field}:11#0` : target, span]);
    }
  }
  const source = lines.join('\n');
  await assertLiteralSites({ 'keys.ts': source, 'keys.js': source }, sites);
});
