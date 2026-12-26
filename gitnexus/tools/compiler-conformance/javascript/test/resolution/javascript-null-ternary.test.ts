import * as matrixApi from '../../../support/fixtures.js';
import { registerNullTernaryCases } from '../../../../../test/helpers/null-ternary.js';

const JS_CLASSES = `export class Svc {
  ping() {}
}
export class Other {
  ping() {}
}
`;

const JS_USE = `import { Svc, Other } from './svc.js';

function makeSvc() { return new Svc(); }

export function ctorOrNull(c) { const s = c ? new Svc() : null; s.ping(); }
export function nullOrCtor(c) { const s = c ? null : new Svc(); s.ping(); }
export function identOrNull(c) { const x = new Svc(); let s = c ? x : null; s.ping(); }
export function callOrNull(c) { const s = c ? makeSvc() : null; s.ping(); }
export function nullOrMemberCall(c, x) { const s = c ? null : x.next(); s.ping(); }

export function ctorOrUndefined(c) { const s = c ? new Svc() : undefined; s.ping(); }
export function shadowedUndefined(c, undefined) {
  const s = c ? new Svc() : undefined;
  s.ping();
}
export function twoValueArms(c) { const s = c ? new Svc() : new Other(); s.ping(); }
`;

const { it } = matrixApi;
registerNullTernaryCases(
  { ...matrixApi, register: ({ title, run }) => it(title, run) },
  'JavaScript',
  { 'svc.js': JS_CLASSES, 'use.js': JS_USE },
);
