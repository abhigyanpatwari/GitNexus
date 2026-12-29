import type { SymbolDefinition } from 'gitnexus-shared';
import type { ReceiverMemberResolution } from '../../scope-resolution/contract/scope-resolver.js';

/** The enclosing types of the caller and their base types, including partial declarations. */
export interface ConstructorAccess {
  readonly enclosing: ReadonlySet<string>;
  readonly bases: ReadonlySet<string>;
  readonly sameAssembly: boolean;
  readonly baseInitializer: boolean;
  readonly file: string;
}

export function constructorRefusal(
  detail: string,
  definitions: readonly SymbolDefinition[] = [],
  kind: 'inapplicable' | 'unknown' | 'ambiguous' = 'inapplicable',
): Exclude<ReceiverMemberResolution, { kind: 'resolved' }> {
  return {
    kind,
    detail,
    // A known arity mismatch can have no source constructors at all.
    candidateSetComplete:
      kind === 'inapplicable' || (kind === 'ambiguous' && definitions.length > 0),
    candidateIds: definitions.map((def) => def.nodeId),
  };
}

/** Another declaration of a partial type can supply the abstract modifier. */
export function primaryConstructorVisibility(parts: readonly SymbolDefinition[]) {
  return parts.some((part) => part.valueNamespaceRestrictions?.includes('abstract'))
    ? 'protected'
    : 'public';
}

function accessModifiers(
  declarations: readonly SymbolDefinition[],
  declaringType: readonly SymbolDefinition[],
) {
  const modifiers = new Set(declarations.flatMap((part) => part.valueNamespaceRestrictions ?? []));
  if (modifiers.has('partial-primary')) modifiers.add(primaryConstructorVisibility(declaringType));
  return modifiers;
}

/** A nested type is protected through its declaring type. A protected instance
 * constructor can only be used by a derived class through a base initializer. */
export function accessibleDeclaration(
  declarations: readonly SymbolDefinition[],
  declaringType: readonly SymbolDefinition[],
  access: ConstructorAccess,
  instanceConstructor = false,
): boolean {
  const modifiers = accessModifiers(declarations, declaringType);
  if (modifiers.has('public')) return true;
  if (modifiers.has('file')) return declarations.some((part) => part.filePath === access.file);
  if (declaringType.some((part) => access.enclosing.has(part.nodeId))) return true;
  if (modifiers.has('internal') && access.sameAssembly) return true;
  if (modifiers.has('protected')) {
    if (modifiers.has('private') && !access.sameAssembly) return false;
    // The initializer target was bound in the direct base list's declaration scope.
    if (instanceConstructor) return access.baseInitializer;
    return declaringType.some((part) => access.bases.has(part.nodeId));
  }
  if (modifiers.has('private') || modifiers.has('internal')) return false;
  if (declaringType.length === 0) return access.sameAssembly;
  return !instanceConstructor && declaringType.some((part) => part.type === 'Interface');
}

export function nonconstructibleType(
  parts: readonly SymbolDefinition[],
  initializer = false,
): string | undefined {
  if (parts.some((part) => part.type === 'Interface')) return 'interface';
  const modifiers = new Set(parts.flatMap((part) => part.valueNamespaceRestrictions ?? []));
  if (modifiers.has('static')) return 'static type';
  if (!initializer && modifiers.has('abstract')) return 'abstract type';
  return undefined;
}
