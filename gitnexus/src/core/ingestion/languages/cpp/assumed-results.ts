import type { ScopeId, TypeRef } from 'gitnexus-shared';
import { withoutTypeComments } from '../../utils/type-parameters.js';
import { normalizeCppTypeName } from './interpret.js';
import { baseArguments } from './template-parameters.js';

const TRANSFORMATION = /^(?:typename\s+)?(?:(?:::\s*)?std\s*::\s*)?([a-z_]+)\s*</;
// A copy of the result drops the qualifiers and the reference either way.
const KEEPS_CLASS =
  /^(?:decay|remove_(?:cvref|cv|const|volatile|reference)|add_(?:const|lvalue_reference|rvalue_reference)|type_identity)$/;

/** T in a return type such as enable_if_t<P, T> or "typename decay<T>::type". */
export function cppTransformedType(returnType: string): string | undefined {
  const text = withoutTypeComments(returnType).trim();
  const written = TRANSFORMATION.exec(text)?.[1];
  if (!written) return;
  const isMember = /::\s*type$/.test(text);
  if (isMember === written.endsWith('_t')) return;
  const list = isMember ? text.slice(0, text.lastIndexOf('::')).trimEnd() : text;
  const args = list.endsWith('>') ? baseArguments(list) : undefined;
  const name = isMember ? written : written.slice(0, -2);
  if (name === 'enable_if') return args?.[1];
  if (args?.length !== 1) return;
  return KEEPS_CLASS.test(name) ? args[0] : undefined;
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
  if (star) return result(written);
  if (RETURNS_POINTER.test(name)) return result(`${written}*`);
  // Without a purpose and a spelling, both "." and "->" reach the class.
  const { rawName, source } = result(className);
  return { rawName, declaredAtScope, lookupPosition, source };
}
