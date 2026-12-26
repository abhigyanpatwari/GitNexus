import type { ScopeId, SourcePosition, SymbolDefinition, TypeRef } from 'gitnexus-shared';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { computeGoDeclarationArity, type GoArityMetadata } from './arity-metadata.js';
import { differentGoInterfaces, differentGoSignatures } from './index-signatures.js';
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
  readonly declaringPackage?: string;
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
  readonly fieldPackage?: string;
  readonly element?: string;
  readonly mapKey?: string;
  readonly signature?: GoArityMetadata;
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

export function writtenGoType(name: string, kind: string) {
  const tree = parseSourceSafe(getGoParser(), 'package p\ntype K ' + name);
  const node = tree.rootNode.lastNamedChild?.firstNamedChild?.childForFieldName('type');
  if (node?.type === kind && !node.hasError) return node;
}

function interfaceStructure(name: string): GoStructure {
  if (/^interface\s*\{\s*\}$/.test(name)) return { kind: 'interface', needsMethod: false };
  // Only direct method elements contribute methods. In particular a method inside
  // the signature of an embedded type is not a method on this interface.
  const node = writtenGoType(name, 'interface_type');
  if (!node) return { kind: 'interface' };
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
  const type = writtenGoType(name, 'struct_type');
  if (type) return goStructFields(type);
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
  if (/^map\s*\[/.test(name)) {
    const node = writtenGoType(name, 'map_type');
    return {
      kind: 'map',
      mapKey: node?.childForFieldName('key')?.text,
      element: node?.childForFieldName('value')?.text,
    };
  }
  if (/^func\s*\(/.test(name)) {
    const node = writtenGoType(name, 'function_type');
    return { kind: 'function', signature: node && computeGoDeclarationArity(node) };
  }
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

export function knownGoTypesDiffer(
  left: GoElementSpelling,
  right: GoElementSpelling,
  resolve: ElementType,
  depth: number,
): boolean {
  const a = resolve(left),
    b = resolve(right);
  return a !== undefined && b !== undefined && !compatibleGoTypes(a, b, resolve, depth);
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
    if (
      !/^\p{Lu}/u.test(field.name) &&
      source.fieldPackage &&
      target.fieldPackage &&
      source.fieldPackage !== target.fieldPackage
    )
      return false;
    if (field.tag !== undefined && other.tag !== undefined && field.tag !== other.tag) return false;
    return !knownGoTypesDiffer(
      { site: source.site, element: field.type },
      { site: target.site, element: other.type },
      elementType,
      depth + 1,
    );
  });
}

function compatibleCompositeTypes(
  source: GoStructure,
  target: GoStructure,
  elementType: ElementType,
  depth: number,
): boolean {
  const different = (left: GoElementSpelling, right: GoElementSpelling) =>
    knownGoTypesDiffer(left, right, elementType, depth + 1);
  if (source.kind === 'struct') return compatibleStructFields(source, target, elementType, depth);
  if (source.kind === 'interface')
    return !differentGoInterfaces(source, target, elementType, different);
  if (source.kind === 'map')
    return !different(
      { site: source.site, element: source.mapKey },
      { site: target.site, element: target.mapKey },
    );
  if (source.signature && target.signature)
    return !differentGoSignatures(
      { signature: source.signature, site: source.site },
      { signature: target.signature, site: target.site },
      different,
    );
  return true;
}

function compatibleGoElements(
  source: GoStructure,
  target: GoStructure,
  elementType: ElementType,
  depth: number,
): boolean {
  if (depth < 8 && !compatibleCompositeTypes(source, target, elementType, depth)) return false;
  if (source.size && target.size && source.size !== target.size) return false;
  // A bidirectional channel can narrow direction on assignment when one side is unnamed.
  if (source.direction !== target.direction && (depth > 0 || source.direction !== 'both'))
    return false;
  if (!source.element || !target.element || depth >= 8) return true;
  return !knownGoTypesDiffer(source, target, elementType, depth + 1);
}
