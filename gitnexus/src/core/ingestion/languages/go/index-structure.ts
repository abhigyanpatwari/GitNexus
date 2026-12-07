import type { ScopeId, SourcePosition } from 'gitnexus-shared';
import { matchingGoDelimiter } from './generic-type-parameters.js';
import type { GoIndexType } from './index-scalar.js';

export interface GoTypeSite {
  readonly scope: ScopeId;
  readonly position?: SourcePosition;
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
  readonly size?: string;
  readonly element?: string;
  readonly direction?: 'send' | 'receive' | 'both';
  readonly needsMethod?: boolean;
}

function sequenceType(name: string): GoStructure | undefined {
  const end = matchingGoDelimiter(name, 0);
  if (end < 0) return undefined;
  const bound = name.slice(1, end).trim();
  const element = name.slice(end + 1).trim();
  if (!bound) return { kind: 'slice', element };
  // Symbolic dimensions can be equal even when they are written differently.
  const size = /^(?:0|[1-9]\d*)$/.test(bound) ? bound : undefined;
  return { kind: 'array', size, element };
}

function structure(name: string): GoStructure | undefined {
  if (name.startsWith('[')) return sequenceType(name);
  if (name.startsWith('*')) return { kind: 'pointer', element: name.slice(1).trim() };
  if (/^struct\s*\{/.test(name)) return { kind: 'struct' };
  if (/^map\s*\[/.test(name)) return { kind: 'map' };
  if (/^func\s*\(/.test(name)) return { kind: 'function' };
  if (/^interface\s*\{/.test(name)) {
    // Only a written method proves a requirement; embedded interface types can be empty.
    const needsMethod = /^interface\s*\{\s*[\p{L}_][\p{L}\p{Nd}_]*\s*\(/u.test(name);
    return { kind: 'interface', needsMethod };
  }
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
): GoStructure | undefined {
  const shape = structure(name);
  return shape && { ...shape, identity, site };
}

type ElementType = (shape: GoStructure) => GoIndexType | undefined;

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

function compatibleGoElements(
  source: GoStructure,
  target: GoStructure,
  elementType: ElementType,
  depth: number,
): boolean {
  if (source.size && target.size && source.size !== target.size) return false;
  // A bidirectional channel can narrow direction on assignment when one side is unnamed.
  if (source.direction !== target.direction && (depth > 0 || source.direction !== 'both'))
    return false;
  if (!source.element || !target.element || depth >= 8) return true;
  const left = elementType(source);
  const right = elementType(target);
  return !left || !right || compatibleGoTypes(left, right, elementType, depth + 1);
}
