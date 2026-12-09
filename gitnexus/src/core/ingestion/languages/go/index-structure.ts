import type { ScopeId, SourcePosition, SymbolDefinition, TypeRef } from 'gitnexus-shared';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { computeGoDeclarationArity, type GoArityMetadata } from './arity-metadata.js';
import { goStructFields, type GoStructField } from './index-struct-fields.js';
import { getGoParser } from './query.js';
import { evaluateGoArrayLength } from './index-constant.js';
import { matchingGoDelimiter } from './generic-type-parameters.js';
import type { GoIndexType } from './index-scalar.js';

export interface GoTypeSite {
  readonly scope: ScopeId;
  readonly position?: SourcePosition;
}

export interface GoInterfaceMethod extends GoArityMetadata {
  readonly name: string;
}

export interface GoStructure {
  readonly kind:
    | 'array'
    | 'slice'
    | 'map'
    | 'pointer'
    | 'channel'
    | 'struct'
    | 'interface'
    | 'function';
  readonly identity?: string;
  readonly site?: GoTypeSite;
  readonly declaration?: SymbolDefinition;
  readonly methods?: readonly GoInterfaceMethod[];
  readonly size?: string;
  readonly fields?: () => readonly GoStructField[] | undefined;
  readonly element?: string;
  readonly direction?: 'send' | 'receive' | 'both';
  readonly needsMethod?: boolean;
  readonly embedded?: readonly string[];
}

function sequenceType(name: string): GoStructure | undefined {
  const end = matchingGoDelimiter(name, 0);
  if (end < 0) return undefined;
  const bound = name.slice(1, end).trim();
  const element = name.slice(end + 1).trim();
  if (!bound) return { kind: 'slice', element };
  return { kind: 'array', size: bound, element };
}

function interfaceStructure(name: string): GoStructure {
  if (/^interface\s*\{\s*\}$/.test(name)) return { kind: 'interface', needsMethod: false };
  // Only direct method elements contribute methods. In particular a method inside
  // the signature of an embedded type is not a method on this interface.
  const tree = parseSourceSafe(getGoParser(), 'package p\ntype K ' + name);
  const node = tree.rootNode.lastNamedChild?.firstNamedChild?.childForFieldName('type');
  if (node?.type !== 'interface_type' || node.hasError) return { kind: 'interface' };
  const members = node.namedChildren;
  const embedded = members
    .filter((member) => member.type === 'type_elem')
    .map((member) => member.text);
  return {
    kind: 'interface',
    needsMethod: members.some((member) => member.type === 'method_elem'),
    methods: members.flatMap((member) => {
      const method = member.type === 'method_elem' && member.childForFieldName('name');
      return method ? [{ name: method.text, ...computeGoDeclarationArity(member) }] : [];
    }),
    embedded,
  };
}

function anonymousStructFields(name: string): readonly GoStructField[] | undefined {
  const tree = parseSourceSafe(getGoParser(), 'package p\ntype K ' + name);
  const type = tree.rootNode.lastNamedChild?.firstNamedChild?.childForFieldName('type');
  if (type?.type === 'struct_type') return goStructFields(type);
}

const receiverFields = new WeakMap<TypeRef, readonly GoStructField[] | undefined>();

/** Anonymous structs have only their own fields and methods promoted by embedded fields. */
export const suppressMissingGoStructMember: NonNullable<ScopeResolver['suppressReceiverLookup']> = (
  binding,
  { site },
) => {
  const spelling = binding.declaredSpelling ?? binding.rawName;
  if (!/^struct\s*\{/.test(spelling) || site.receiverChain) return false;
  const receiver = site.explicitReceiver?.name;
  if (!receiver || !/^[\p{L}_][\p{L}\p{Nd}_]*$/u.test(receiver)) return false;
  if (!receiverFields.has(binding)) receiverFields.set(binding, anonymousStructFields(spelling));
  return (
    receiverFields.get(binding)?.every((field) => !field.embedded && field.name !== site.name) ===
    true
  );
};

function structure(name: string): GoStructure | undefined {
  if (name.startsWith('[')) return sequenceType(name);
  if (name.startsWith('*')) return { kind: 'pointer', element: name.slice(1).trim() };
  if (/^struct\s*\{/.test(name))
    return { kind: 'struct', fields: () => anonymousStructFields(name) };
  if (/^map\s*\[/.test(name)) return { kind: 'map' };
  if (/^func\s*\(/.test(name)) return { kind: 'function' };
  if (/^interface\s*\{/.test(name)) return interfaceStructure(name);
  const channel = /^(<-\s*)?chan\b\s*(<-)?\s*/.exec(name);
  if (!channel) return undefined;
  let direction: GoStructure['direction'] = 'both';
  if (channel[1]) direction = 'receive';
  if (channel[2]) direction = 'send';
  return { kind: 'channel', direction, element: name.slice(channel[0].length).trim() };
}

export function goStructure(
  name: string,
  site?: GoTypeSite,
  identity?: string,
  sizeOf: (bound: string) => bigint | undefined = evaluateGoArrayLength,
): GoStructure | undefined {
  const shape = structure(name);
  if (!shape) return;
  if (shape.size) return { ...shape, size: sizeOf(shape.size)?.toString(), identity, site };
  return { ...shape, identity, site };
}

export type GoElementSpelling = Pick<GoStructure, 'element' | 'site'>;
type ElementType = (spelling: GoElementSpelling) => GoIndexType | undefined;

/** Go assignment can discard a name at the outermost layer. Array, pointer and channel element types must be identical. */
export function compatibleGoTypes(
  source: GoIndexType,
  target: GoIndexType,
  elementType: ElementType,
  depth = 0,
): boolean {
  if (source.kind !== target.kind) return false;
  if (source.identity && target.identity) return source.identity === target.identity;
  if (depth > 0 && source.identity !== target.identity) return false;
  if (source.kind === 'scalar' || target.kind === 'scalar') return false;
  return compatibleGoElements(source, target, elementType, depth);
}

function compatibleStructFields(
  source: GoStructure,
  target: GoStructure,
  elementType: ElementType,
  depth: number,
): boolean {
  const left = source.fields?.(),
    right = target.fields?.();
  if (!left || !right) return true;
  if (left.length !== right.length) return false;
  return left.every((field, i) => {
    const other = right[i];
    if (field.name !== other.name || field.embedded !== other.embedded) return false;
    if (field.tag !== undefined && other.tag !== undefined && field.tag !== other.tag) return false;
    const a = elementType({ site: source.site, element: field.type });
    const b = elementType({ site: target.site, element: other.type });
    return !a || !b || compatibleGoTypes(a, b, elementType, depth + 1);
  });
}

function compatibleGoElements(
  source: GoStructure,
  target: GoStructure,
  elementType: ElementType,
  depth: number,
): boolean {
  if (source.kind === 'struct' && depth < 8)
    return compatibleStructFields(source, target, elementType, depth);
  if (source.size && target.size && source.size !== target.size) return false;
  // A bidirectional channel can narrow direction on assignment when one side is unnamed.
  if (source.direction !== target.direction && (depth > 0 || source.direction !== 'both'))
    return false;
  if (!source.element || !target.element || depth >= 8) return true;
  const left = elementType(source);
  const right = elementType(target);
  return !left || !right || compatibleGoTypes(left, right, elementType, depth + 1);
}
