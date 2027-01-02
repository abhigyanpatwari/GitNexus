/** Read and change the outermost const, volatile and & of a written type. */
import { combineCppCv, type CppImplicitObject } from './implicit-object.js';

type Cv = CppImplicitObject['cv'];

/** "Dog (&)[2][3]" has the head Dog, the group & and the tail [2][3]. */
interface Declarator {
  readonly head: string;
  /** What the parentheses apply to an array or a function. */
  readonly group?: string;
  /** The array bounds or the function parameters. */
  readonly tail: string;
  /** The bounds without the outermost one. */
  readonly innerBounds?: string;
}

const LEADING_CV = /^(const|volatile)(?!\p{XID_Continue})\s*/u;
const TRAILING_CV = /(?<!\p{XID_Continue})(const|volatile)$/u;
const GROUP = /\(([^()*&]*[*&][^()]*)\)\s*(?=[[(])/;

/** The start of the brackets that end a type. */
function lastGroupStart(text: string): number {
  const close = text.at(-1);
  const open = close === ']' ? '[' : '(';
  let depth = 0;
  for (let i = text.length - 1; i >= 0; i--) {
    if (text[i] === close) depth++;
    else if (text[i] === open && --depth === 0) return i;
  }
  return 0;
}

function readDeclarator(written: string): Declarator {
  const type = written.trim();
  const group = GROUP.exec(type);
  const before = type.slice(0, group?.index).trimEnd();
  // In "Box<Dog (&)[3]>" only the argument has such a group.
  if (group && before.split('<').length === before.split('>').length) {
    const tail = type.slice(group.index + group[0].length);
    return { head: before, group: group[1].trim(), tail };
  }
  let head = type;
  let innerBounds = '';
  while (head.endsWith(']')) {
    innerBounds = type.slice(head.length);
    head = head.slice(0, lastGroupStart(head)).trimEnd();
  }
  if (head !== type) return { head, tail: type.slice(head.length).trim(), innerBounds };
  const result = type.endsWith(')') ? type.slice(0, lastGroupStart(type)).trimEnd() : '';
  return result && !/\bdecltype$/.test(result)
    ? { head: result, tail: type.slice(result.length).trim() }
    : { head: type, tail: '' };
}

const writeDeclarator = ({ head, group, tail }: Declarator) =>
  (group ? `${head} (${group})` : head) + tail;

const isFunction = ({ group, tail }: Declarator) => !group && tail.startsWith('(');

function splitTrailingCv(written: string) {
  let type = written;
  let cv: Cv = 'none';
  for (let last = TRAILING_CV.exec(type); last; last = TRAILING_CV.exec(type)) {
    cv = combineCppCv(cv, last[1] as Cv);
    type = type.slice(0, last.index).trimEnd();
  }
  return { type, cv };
}

/** Split "const Dog" and "Dog volatile", but also "Dog*const". The const in "const Dog*"
 * belongs to the pointee and stays in the type. An array is as const as its elements. */
export function splitCppObjectCv(written: string): { readonly type: string; readonly cv: Cv } {
  const declarator = readDeclarator(written);
  if (isFunction(declarator)) return { type: written.trim(), cv: 'none' };
  if (declarator.group) {
    const { type: group, cv } = splitTrailingCv(declarator.group);
    return { type: writeDeclarator({ ...declarator, group }), cv };
  }
  let { type: head, cv } = splitTrailingCv(declarator.head);
  for (let first = LEADING_CV.exec(head); first && !head.endsWith('*'); ) {
    cv = combineCppCv(cv, first[1] as Cv);
    head = head.slice(first[0].length);
    first = LEADING_CV.exec(head);
  }
  return { type: head + declarator.tail, cv };
}

export function withCppObjectCv(type: string, cv: Cv): string {
  const declarator = readDeclarator(type);
  // A function type has no qualifiers.
  if (cv === 'none' || isFunction(declarator)) return type;
  const { head, group, tail } = declarator;
  if (group) return writeDeclarator({ ...declarator, group: `${group} ${cv}` });
  return (head.endsWith('*') ? `${head} ${cv}` : `${cv} ${head}`) + tail;
}

export const withoutCppObjectCv = (type: string) => splitCppObjectCv(type).type;

export function isCppReference(type: string): boolean {
  const { head, group, tail } = readDeclarator(type);
  return (group ?? (tail ? '' : head)).endsWith('&');
}

export function withoutCppReference(type: string): string {
  if (!isCppReference(type)) return type.trim();
  const { head, group, tail } = readDeclarator(type);
  const object = (group ?? head).replace(/&&?$/, '').trimEnd();
  return group === undefined ? object : writeDeclarator({ head, group: object, tail });
}

/** A reference to the type, such as "Dog&" or "Dog (&)[3]". */
export function withCppReference(type: string, reference: '&' | '&&'): string {
  const { head, group, tail } = readDeclarator(type);
  return tail
    ? writeDeclarator({ head, group: (group ?? '') + reference, tail })
    : head + reference;
}

/** An array of Dog becomes a Dog*, as it does when it is passed by value, and a function
 * becomes a pointer to it. */
export function decayedCppType(type: string): string {
  const object = withoutCppReference(type);
  const declarator = readDeclarator(object);
  const { head, group, tail, innerBounds } = declarator;
  if (group || !tail) return withoutCppObjectCv(object);
  if (innerBounds === '') return head + '*';
  return writeDeclarator({ head, group: '*', tail: innerBounds ?? tail });
}
