/** Read and change the outermost const, volatile and & of a written type. */
import { combineCppCv, type CppImplicitObject } from './implicit-object.js';

type Cv = CppImplicitObject['cv'];

const LEADING_CV = /^(const|volatile)(?!\p{XID_Continue})\s*/u;
const TRAILING_CV = /(?<!\p{XID_Continue})(const|volatile)$/u;

/** Split "const Dog" and "Dog volatile", but also "Dog*const". The const in
 * "const Dog*" belongs to the pointee and stays in the type. */
export function splitCppObjectCv(written: string): { readonly type: string; readonly cv: Cv } {
  let type = written.trim();
  let cv: Cv = 'none';
  for (let last = TRAILING_CV.exec(type); last; last = TRAILING_CV.exec(type)) {
    cv = combineCppCv(cv, last[1] as Cv);
    type = type.slice(0, last.index).trimEnd();
  }
  // The same holds for the result of a function, as in "const Dog* (*)()".
  if (/[*)]$/.test(type)) return { type, cv };
  for (let first = LEADING_CV.exec(type); first; first = LEADING_CV.exec(type)) {
    cv = combineCppCv(cv, first[1] as Cv);
    type = type.slice(first[0].length);
  }
  return { type, cv };
}

export function withCppObjectCv(type: string, cv: Cv): string {
  if (cv === 'none') return type;
  return type.endsWith('*') ? `${type} ${cv}` : `${cv} ${type}`;
}

export const withoutCppObjectCv = (type: string) => splitCppObjectCv(type).type;

export const isCppReference = (type: string) => type.trimEnd().endsWith('&');

export function withoutCppReference(type: string): string {
  let object = type.trimEnd();
  while (object.endsWith('&')) object = object.slice(0, -1);
  return object.trimEnd();
}

/** An array of Dog becomes a Dog*, as it does when it is passed by value. */
export function decayedCppType(type: string): string {
  const object = withoutCppReference(type);
  const bound = object.indexOf('[');
  const isArray = bound > 0 && object.endsWith(']') && bound === object.lastIndexOf('[');
  return isArray ? object.slice(0, bound).trimEnd() + '*' : withoutCppObjectCv(object);
}
