import {
  rangesOverlap,
  type IndexOperand,
  type NameClaimResult,
  type Scope,
  type ScopeId,
  type SourcePosition,
  type TypeRef,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import {
  hasRejectedIndexOperand,
  indexBindingDigest,
  type DecodedReceiverChain,
} from '../../utils/receiver-chain-codec.js';
import type { ElementAccessRoute } from '../contract/scope-resolver.js';
import { bindsTypeParameter, lookupNameClaim, namesAtScope } from '../scope/walkers.js';

/** One receiver attempt owns this flag across all its index steps. */
export class IndexOperandCheck {
  rejected: boolean;
  private memberlessElement = false;
  private readonly finalOperand?: IndexOperand;

  get blocksMemberLookup(): boolean {
    return this.rejected || this.memberlessElement;
  }

  markMemberlessElement = (): void => {
    this.memberlessElement = true;
  };

  private constructor(
    readonly chain: DecodedReceiverChain,
    private readonly memberName?: string,
  ) {
    this.rejected = hasRejectedIndexOperand(chain);
    const last = chain.steps.at(-1);
    if (last?.kind === 'index') this.finalOperand = last.operand;
  }

  static forChain(
    chain?: DecodedReceiverChain,
    memberName?: string,
  ): IndexOperandCheck | undefined {
    // Even a computed key with no operand fact can index a shadowing type.
    if (chain?.steps.some((step) => step.kind === 'index'))
      return new IndexOperandCheck(chain, memberName);
  }

  /** The validation walk visits the decoded steps in order. Only the final step
   * supplies the receiver of the selected member, even if two keys spell alike. */
  memberAfter(operand?: IndexOperand): string | undefined {
    if (operand && operand === this.finalOperand) return this.memberName;
  }

  rejectOperand: (() => undefined) | undefined = () => {
    this.rejected = true;
    return undefined;
  };

  /** After an independent validation walk, a heuristic element spelling used
   * to find a candidate cannot prove that the source subscript was invalid. */
  finishValidation(): void {
    this.rejectOperand = undefined;
  }
}

interface LookupSite {
  readonly inScope: ScopeId;
  readonly atRange?: SourcePosition;
}

interface DeclarationAnchor {
  readonly declaredAtScope?: ScopeId;
  readonly lookupPosition?: SourcePosition;
}

function declaresName(
  name: string,
  scope: ScopeId,
  position: SourcePosition | undefined,
  scopes: ScopeResolutionIndexes,
  matches?: (claim: NameClaimResult) => boolean,
): boolean {
  if (bindsTypeParameter(scope, name, scopes)) return true;
  return (['type', 'value'] as const).some((purpose) => {
    const claim = lookupNameClaim(scope, name, scopes, { purpose, position });
    if (claim.status === 'absent' && claim.typeBinding === undefined) return false;
    return matches?.(claim) ?? true;
  });
}

function writtenAnnotation(binding?: TypeRef): TypeRef | undefined {
  if (binding?.source !== 'parameter-annotation' && binding?.source !== 'annotation')
    return undefined;
  const { lookupPosition, bindingRange } = binding;
  // Propagation can copy the callee's annotation onto the assigned name. The
  // assignment has its own binding range but retains the callee's lookup position.
  if (
    lookupPosition &&
    bindingRange &&
    (lookupPosition.startLine !== bindingRange.startLine ||
      lookupPosition.startCol !== bindingRange.startCol)
  ) {
    return undefined;
  }
  return binding;
}

function declaredOperandType(claim: NameClaimResult): TypeRef | undefined {
  const annotation = writtenAnnotation(claim.typeBinding);
  if (claim.status !== 'resolved' || !claim.scope || claim.bindings.length !== 1) return annotation;
  const { def, origin } = claim.bindings[0];
  if (origin !== 'local' || def.filePath !== claim.scope.filePath) return annotation;
  if (def.type !== 'Variable' && def.type !== 'Const') return annotation;
  if (
    annotation?.declaredAtScope === claim.scope.id &&
    annotation.bindingRange &&
    def.declarationRange &&
    rangesOverlap(annotation.bindingRange, def.declarationRange)
  )
    return annotation;
  if (!def.declaredType) return undefined;
  // An initializer can supply receiver inference even on a variable with an
  // explicit type. Its declaration remains the operand's type at this site.
  return {
    rawName: def.declaredType,
    declaredAtScope: claim.scope.id,
    lookupPosition: def.nameRange,
    source: 'annotation',
  };
}

// A digest is needed only for a name that cannot go on the wire literally.
// Index the names in each scope when such a use first visits it.
const namesByScope = new WeakMap<ScopeResolutionIndexes, Map<ScopeId, Map<string, string>>>();

function bindingNamesByDigest(scope: Scope, indexes: ScopeResolutionIndexes): Map<string, string> {
  let scopes = namesByScope.get(indexes);
  if (!scopes) {
    scopes = new Map();
    namesByScope.set(indexes, scopes);
  }
  const known = scopes.get(scope.id);
  if (known) return known;
  const names = new Map<string, string>();
  for (const name of new Set([...scope.typeBindings.keys(), ...namesAtScope(scope.id, indexes)])) {
    const digest = indexBindingDigest(name);
    if (digest) names.set(digest, name);
  }
  scopes.set(scope.id, names);
  return names;
}

function operandBindingName(
  operand: Exclude<IndexOperand, { kind: 'rejected' }>,
  inScope: ScopeId,
  indexes: ScopeResolutionIndexes,
): string | undefined {
  if (operand.kind !== 'binding-digest') return operand.value;
  const tree = indexes.scopeTree;
  for (let scope = tree.getScope(inScope); scope; scope = tree.getParent(scope.id)) {
    const name = bindingNamesByDigest(scope, indexes).get(operand.value);
    if (name !== undefined) return name;
  }
}

function indexOperandDeclaration(
  operand: IndexOperand | undefined,
  site: LookupSite,
  scopes: ScopeResolutionIndexes,
): TypeRef | undefined {
  if (!operand || (operand.kind !== 'binding' && operand.kind !== 'binding-digest'))
    return undefined;
  const name = operandBindingName(operand, site.inScope, scopes);
  if (name === undefined) return undefined;
  return declaredOperandType(
    lookupNameClaim(site.inScope, name, scopes, { position: site.atRange, purpose: 'value' }),
  );
}

/** Bind the operand at the subscript, even when the container was declared in
 * another scope. Inferred names may denote calls or assignments, so only a
 * declaration supplies type evidence. */
export function indexAccessRoute(
  operand: IndexOperand | undefined,
  site: LookupSite,
  scopes: ScopeResolutionIndexes,
  container: DeclarationAnchor,
  check?: IndexOperandCheck,
  includeUnknownContext = false,
): Extract<ElementAccessRoute, { kind: 'index' }> {
  const binding = indexOperandDeclaration(operand, site, scopes);
  let evidence: Extract<ElementAccessRoute, { kind: 'index' }>['operand'];
  if (operand?.kind === 'literal') evidence = { kind: 'literal', value: operand.value };
  else if (binding) evidence = { kind: 'type', value: binding.declaredSpelling ?? binding.rawName };
  const untypedBinding =
    !evidence && (operand?.kind === 'binding' || operand?.kind === 'binding-digest')
      ? () => {
          const name = operandBindingName(operand, site.inScope, scopes);
          if (name !== undefined)
            return {
              name,
              route: indexAccessRoute(undefined, site, scopes, container, check, true),
            };
        }
      : undefined;
  // The container's lexical binding is independent of whether the operand
  // could be classified. Never lose a workspace type on a computed key.
  return {
    kind: 'index',
    operand: evidence,
    elementResult: {},
    selectedMember: check?.memberAfter(operand),
    untypedBinding,
    rejectOperand: check?.rejectOperand,
    markMemberlessElement:
      includeUnknownContext && check?.rejectOperand ? check.markMemberlessElement : undefined,
    operandChecked: check && check.rejectOperand === undefined,
    declarationContext: {
      scope: container.declaredAtScope ?? site.inScope,
      position: container.lookupPosition ?? site.atRange,
      indexes: scopes,
      operandBinding: binding,
      useSite: site,
    },
    hasDeclaration: (name, matches) =>
      declaresName(name, site.inScope, site.atRange, scopes, matches) ||
      [binding, container].some(
        (anchor) =>
          anchor?.declaredAtScope !== undefined &&
          declaresName(name, anchor.declaredAtScope, anchor.lookupPosition, scopes, matches),
      ),
  };
}
