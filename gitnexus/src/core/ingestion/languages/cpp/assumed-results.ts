import type { ScopeId, TypeRef } from 'gitnexus-shared';
import { withoutTypeComments } from '../../utils/type-parameters.js';
import { normalizeCppTypeName } from './interpret.js';
import { baseArguments } from './template-parameters.js';
import { cppRedefinesTransformation } from './workspace-types.js';

const CV = new Set(['const', 'volatile']);

/** Remove qualifiers of the object itself. The const in "const T*" belongs to the pointee. */
export function withoutCppObjectCv(type: string, removed: ReadonlySet<string> = CV): string {
  const words = type.trim().split(/\s+/);
  let end = words.length;
  while (CV.has(words[end - 1])) end--;
  let start = 0;
  if (!words[end - 1]?.endsWith('*')) while (CV.has(words[start])) start++;
  return words.filter((word, i) => (i >= start && i < end) || !removed.has(word)).join(' ');
}

const isReference = (type: string) => type.trimEnd().endsWith('&');
export function withoutCppReference(type: string): string {
  let object = type.trimEnd();
  while (object.endsWith('&')) object = object.slice(0, -1);
  return object.trimEnd();
}
const withoutCvref = (type: string) => withoutCppObjectCv(withoutCppReference(type));

/** A reference has no qualifiers of its own, so these traits keep it as it is. */
const unlessReference = (change: (type: string) => string) => (type: string) =>
  isReference(type) ? type : change(type);

type Transformation = (type: string) => string;
const TRANSFORMATIONS = new Map<string, Transformation>([
  ['decay', withoutCvref],
  ['remove_cvref', withoutCvref],
  ['remove_cv', unlessReference((type) => withoutCppObjectCv(type))],
  ['remove_const', unlessReference((type) => withoutCppObjectCv(type, new Set(['const'])))],
  ['remove_volatile', unlessReference((type) => withoutCppObjectCv(type, new Set(['volatile'])))],
  ['remove_reference', withoutCppReference],
  [
    'add_const',
    unlessReference((type) => (type.endsWith('*') ? type + ' const' : 'const ' + type)),
  ],
  ['add_lvalue_reference', (type) => withoutCppReference(type) + '&'],
  ['add_rvalue_reference', unlessReference((type) => type + '&&')],
  ['type_identity', (type) => type],
]);

const TRANSFORMATION = /^(?:typename\s+)?((?:::\s*)?std\s*::\s*)?([a-z_]+)\s*</;

/** The T in a return type such as enable_if_t<P, T> or "typename decay<T>::type", and
 * what happens to the type that T stands for. */
export function cppTransformedType(
  returnType: string,
): { readonly type: string; readonly apply?: Transformation } | undefined {
  const text = withoutTypeComments(returnType).trim();
  const [, std, written] = TRANSFORMATION.exec(text) ?? [];
  if (!written || (!std && cppRedefinesTransformation(written))) return;
  const isMember = /::\s*type$/.test(text);
  if (isMember === written.endsWith('_t')) return;
  const list = isMember ? text.slice(0, text.lastIndexOf('::')).trimEnd() : text;
  const args = list.endsWith('>') ? baseArguments(list) : undefined;
  const name = isMember ? written : written.slice(0, -2);
  if (name === 'enable_if') return args?.[1] ? { type: args[1] } : undefined;
  const apply = TRANSFORMATIONS.get(name);
  return apply && args?.length === 1 ? { type: args[0], apply } : undefined;
}

const RETURNS_POINTER = /^(?:get_if|launder|start_lifetime_as)$/;
const RETURNS_ARGUMENT = /^(?:any_cast|bit_cast|clamp|exchange|get|max|min)$/;
const POINTER = /\*(?:\s*const)?$/;
const CLASS_NAME = /^(?:::\s*)?\p{XID_Start}[^*&()[\]]*$/u;

/** The stored result of ns::cast<Dog>(x) if nothing here declares cast. Most such
 * functions return the type that they name, or a pointer to it. Many names in std
 * are classes, such as std::unique_lock<T>, so only known functions count there. */
export function assumedCppResult(
  namespace: string,
  name: string,
  argument: string,
  declaredAtScope: ScopeId,
  lookupPosition: TypeRef['lookupPosition'],
): TypeRef | undefined {
  const isShared = name.endsWith('_pointer_cast');
  const isKnown = isShared || RETURNS_ARGUMENT.test(name) || RETURNS_POINTER.test(name);
  if (!isKnown && /^(?:::\s*)?std\b/.test(namespace)) return;
  const written = withoutTypeComments(argument).trim();
  const star = POINTER.exec(written);
  const className = written
    .slice(0, star?.index)
    .replace(/^const\b/, '')
    .replace(/\bconst\s*$/, '')
    .trim();
  if (!CLASS_NAME.test(className)) return;
  const result = (spelling: string): TypeRef => ({
    rawName: normalizeCppTypeName(spelling, { preserveGlobal: true }),
    declaredSpelling: spelling,
    declaredAtScope,
    lookupPosition,
    lookupPurpose: 'type',
    source: 'return-annotation',
  });
  // A cast of another library returns a pointer that works in the same way.
  if (isShared) return result(`std::shared_ptr<${written}>`);
  if (RETURNS_POINTER.test(name)) return result(`${written}*`);
  if (star) return result(written);
  // Without a purpose and a spelling, both "." and "->" reach the class.
  const { rawName, source } = result(className);
  return { rawName, declaredAtScope, lookupPosition, source };
}
