import { it } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

for (const file of ['control.js', 'control.ts']) {
  it(
    'keeps an opaque local receiver separate from a same-named outer object in ' + file,
    async () => {
      const fn = (name: string) => 'Function:' + file + ':' + name;
      await assertCachedCalls(
        {
          [file]: `function decoy(){}
function selected(){}
export const p={run:decoy};
export function unknown(obj,key){const p=obj[key];p.run()}
export function unknownVariable(obj,key){let p;p=obj[key];p.run()}
export function unknownProxy(obj,key){const p=new Proxy(obj,key);p.run()}
export function unknownEval(code){const p=eval(code);p.run()}
export function unknownReflect(obj,key){const p=Reflect.get(obj,key);p.run()}
export function unknownNested(obj,key){const p=obj[key];const q=p;q.child.run()}
export function unknownArgument(cb){const p=cb();p.child.run()}
export function unknownClass(p){const f=p.run.bind(p);f()}
export function unknownProperty(key){const f=p[key];f()}
export function knownProperty(){const f=p.run;f()}
export function knownBind(){const f=p.run.bind(p);f()}
const local = {run:selected};
export function escaped(local){const f=local.run; f()}
export function caller(){const f=local.run;f()}`,
        },
        [
          fn('knownProperty') + ' -> ' + fn('decoy'),
          fn('knownBind') + ' -> ' + fn('decoy'),
          fn('caller') + ' -> ' + fn('selected'),
        ],
      );
    },
  );
}
