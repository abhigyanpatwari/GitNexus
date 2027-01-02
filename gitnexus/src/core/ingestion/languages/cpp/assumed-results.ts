import type { ReferenceSite, TypeRef } from 'gitnexus-shared';
import { withoutTypeComments } from '../../utils/type-parameters.js';
import { combineCppCv } from './implicit-object.js';
import { CPP_FUNDAMENTAL_POINTEE, normalizeCppTypeName } from './interpret.js';
import { baseArguments } from './template-parameters.js';
import {
  decayedCppType,
  isCppReference,
  splitCppObjectCv,
  withCppObjectCv,
  withCppReference,
  withoutCppObjectCv,
  withoutCppReference,
} from './type-qualifiers.js';
import { cppRedefinesEnableIf, cppRedefinesTransformation } from './workspace-types.js';

type Transformation = (type: string) => string;

/** A reference has no qualifiers of its own, so these traits keep it as it is. */
const unlessReference =
  (change: Transformation): Transformation =>
  (type) =>
    isCppReference(type) ? type : change(type);

/** Keep only one of the two qualifiers of the object. */
const withOnly = (kept: 'const' | 'volatile') =>
  unlessReference((written) => {
    const { type, cv } = splitCppObjectCv(written);
    return withCppObjectCv(type, cv.includes(kept) ? kept : 'none');
  });

const withConst = unlessReference((written) => {
  const { type, cv } = splitCppObjectCv(written);
  return withCppObjectCv(type, combineCppCv(cv, 'const'));
});

const TRANSFORMATIONS = new Map<string, Transformation>([
  ['decay', decayedCppType],
  ['remove_cvref', (type) => withoutCppObjectCv(withoutCppReference(type))],
  ['remove_cv', unlessReference(withoutCppObjectCv)],
  ['remove_const', withOnly('volatile')],
  ['remove_volatile', withOnly('const')],
  ['remove_reference', withoutCppReference],
  ['add_const', withConst],
  ['add_lvalue_reference', (type) => withCppReference(withoutCppReference(type), '&')],
  ['add_rvalue_reference', unlessReference((type) => withCppReference(type, '&&'))],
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
  if (!written) return;
  if (!std && (cppRedefinesTransformation(written) || cppRedefinesEnableIf(written))) return;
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
/** The result points into the argument, so it is const if the argument is. */
const POINTS_INTO_ARGUMENT = /^(?:any_cast|get_if|start_lifetime_as)$/;
const RETURNS_ARGUMENT = /^(?:any_cast|bit_cast|clamp|exchange|get|max|min)$/;
const POINTER = /\*(?:\s*const)?$/;
const CLASS_NAME = /^(?:::\s*)?[_\p{XID_Start}][^*&()[\]]*$/u;

type AssumedCall = Pick<ReferenceSite, 'inScope' | 'atRange' | 'argumentTypeClasses'>;

const simpleTypeName = (type: string) =>
  normalizeCppTypeName(type).split('<', 1)[0].split('::').at(-1);

/** In convert<From, To>(from) only To can be the result. The same order is likely if the
 * type of the argument is unknown. Any other choice between two classes is a guess. */
function resultArgument(explicit: readonly string[], { argumentTypeClasses: args }: AssumedCall) {
  if (explicit.length === 1) return explicit[0];
  const given = new Set(args?.map(({ base }) => simpleTypeName(base)));
  const possible = explicit.filter((written) => {
    const type = written.replace(POINTER, '').trim();
    if (!CLASS_NAME.test(type) || /^(?:::\s*)?std\s*::/.test(type)) return false;
    const name = simpleTypeName(type);
    return !CPP_FUNDAMENTAL_POINTEE.test(name) && !given.has(name);
  });
  const isConversion = args?.length === 1 && args[0].base === 'unknown';
  return possible.length === 1 || isConversion ? possible.at(-1) : undefined;
}

/** The qualifiers of the object that the returned pointer points to, or nothing if the
 * call returns no pointer. */
function pointeeCv(name: string, { argumentTypeClasses }: AssumedCall) {
  const { cv = 'unknown', indirection = 'unknown' } = argumentTypeClasses?.[0] ?? {};
  // any_cast<Dog>(&value) returns a pointer, and any_cast<Dog>(value) a Dog.
  const isPointerCast = name === 'any_cast' && indirection === 'pointer';
  if (!isPointerCast && !RETURNS_POINTER.test(name)) return;
  return POINTS_INTO_ARGUMENT.test(name) ? cv : 'none';
}

/** The stored result of ns::cast<Dog>(x) if nothing here declares cast. Most such
 * functions return the type that they name, or a pointer to it. Many names in std
 * are classes, such as std::unique_lock<T>, so only known functions count there. */
export function assumedCppResult(
  namespace: string,
  name: string,
  explicit: readonly string[],
  call: AssumedCall,
): TypeRef | undefined {
  const isShared = name.endsWith('_pointer_cast');
  const isKnown = isShared || RETURNS_ARGUMENT.test(name) || RETURNS_POINTER.test(name);
  if (!isKnown && /^(?:::\s*)?std\b/.test(namespace)) return;
  const argument = isKnown ? explicit[0] : resultArgument(explicit, call);
  if (!argument) return;
  const { inScope: declaredAtScope, atRange: lookupPosition } = call;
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
  const cv = pointeeCv(name, call);
  if (cv && cv !== 'unknown')
    return result(`${cv.includes('const') ? withConst(written) : written}*`);
  // Without the qualifiers of the argument, a Dog** can be a Dog* const*.
  if (star) return cv ? undefined : result(written);
  // Without a purpose and a spelling, both "." and "->" reach the class, and it is
  // open whether the object is const.
  const { rawName } = result(className);
  return { rawName, declaredAtScope, lookupPosition, source: 'return-annotation' };
}
