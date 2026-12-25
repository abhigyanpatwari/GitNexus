import { test } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

for (const ext of ['js', 'ts']) {
  test('static initialization replaces only the written method in .' + ext, async () => {
    const app = 'app.' + ext;
    const models = 'models.' + ext;
    const exported = 'exported.' + ext;
    await assertCachedCalls(
      {
        [exported]: `exports.Child = class Real {
  static run() { return 1; }
  static keep() { return 3; }
  static { this.run = () => 2; }
};`,
        [models]: `export class Pair {
  static run() {return 1}
  run(n) {return n}
  static {this['run'] = () => 2}
}
export class Parent {static run(){return 1}}
export class Derived extends Parent {
  static {this.run=()=>2}
  static base(){return super.run()}
}
export class Relay extends Derived {static next(){return super.run()}}
export class Safe {
  static run(){return 1}
  static {this.run ??= ()=>3; this.run = this.run}
  static {if (false) this.run = () => 4}
  static {Safe.run = () => 5; function Safe(){}}
  static {const same = this.run; this.run = same}
  static {this.run = this.run.bind(this)}
  static later(){this.run=()=>2}
}
export class Override extends Derived { static run(){return 1} }
export class Explicit { static run(){return 1} static {Explicit.run=()=>2; Explicit.run()} }
export class Field {static run(){return 1} static other=(this.run=()=>2)}
export class First {go(){return true}}
export class Chain {static run(){return new First()} static {this.run=globalThis.pick}}
export class Before {static run(){return 1} static {this.run(); this.run=()=>2}}
export class After {static run(){return 1} static {this.run=()=>2; this.run()}}`,
        [app]: `const {Child: Imported} = require('./exported');
import {Pair, Parent, Derived, Safe, Chain, Explicit, Override, Field} from './models';
export function replaced(){return Imported.run()}
export function copied(){const Saved=Imported; return Saved.run()}
export function field(){return Field.run()}
export function untouched(){return Imported.keep()}
export function changed(){return Pair.run()}
export function instance(){return new Pair().run(3)}
export function derived(){return Derived.run()}
export function base(){return Parent.run()}
export function own(){return Override.run()}
export function explicit(){return Explicit.run()}
export function safe(){return Safe.run()}
export function chain(){return Chain.run().go()}`,
      },
      [
        'Function:' + app + ':untouched -> Method:' + exported + ':Real@0:16.keep#0',
        'Function:' + app + ':instance -> Class:' + models + ':Pair',
        'Function:' + app + ':instance -> Method:' + models + ':Pair.run#1',
        'Function:' + app + ':base -> Method:' + models + ':Parent.run#0',
        'Function:' + app + ':own -> Method:' + models + ':Override.run#0',
        'Function:' + app + ':safe -> Method:' + models + ':Safe.run#0',
        'Method:' + models + ':Chain.run#0 -> Class:' + models + ':First',
        'Method:' + models + ':Derived.base#0 -> Method:' + models + ':Parent.run#0',
        'Class:' + models + ':Before -> Method:' + models + ':Before.run#0',
      ],
    );
  });
}
