import {
  nameClaimsFor,
  rangesOverlap,
  type ParsedFile,
  type ReferenceSite,
  type SymbolDefinition,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { findExportedDef, lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import { decodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import { canonicalTypeScriptName } from './identifiers.js';
import { hasCommonJsWrapper } from './module-exports.js';

const installed = new WeakMap<ScopeResolutionIndexes, WeakMap<ReferenceSite, SymbolDefinition>>();

export const resolveCommonJsMember: NonNullable<ScopeResolver['resolveExternalReceiverMember']> = (
  site,
  scopes,
) => installed.get(scopes)?.get(site);

/** Keep the exact export selected for both immediate reads and closure calls. */
export function recordCommonJsMember(
  scopes: ScopeResolutionIndexes,
  site: ReferenceSite,
  def: SymbolDefinition,
) {
  let targets = installed.get(scopes);
  if (!targets) {
    targets = new WeakMap();
    installed.set(scopes, targets);
  }
  targets.set(site, def);
}

/**
 * True when `site` writes a member of `module.exports` and `module` is the
 * CommonJS module object.
 *
 * `module` must resolve to NOTHING in scope. The canonical UMD wrapper and any
 * `function wrap(module) { … }` take it as a parameter, and a write through that
 * local is a write to a value the resolver cannot type — a real drop, not a
 * declaration. Same rule `cjs-export-assignment.ts` applies to `exports` on the
 * capture side, asked here of the resolved scope chain instead of the AST.
 */
export function isCommonJsExportAssignment(
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  parsed: ParsedFile,
): boolean {
  if (!hasCommonJsWrapper(parsed)) return false;
  if (site.kind !== 'write') return false;
  if (!isModuleExportsReceiver(site)) return false;
  const claim = lookupNameClaim(site.inScope, 'module', scopes, {
    position: site.atRange,
    purpose: 'value',
  });
  return claim.status === 'absent';
}

/** A live CommonJS export belongs to the same module even inside a nested
 * function. The implicit wrapper bindings disappear under lexical shadowing. */
export const createCommonJsReceiverNamespaceResolver: NonNullable<
  ScopeResolver['createReceiverNamespaceResolver']
> = (scopes, index) => (site, parsed) => {
  if (site.kind !== 'call') return;
  const name = site.explicitReceiver?.name;
  if (name !== 'exports' && name !== 'module.exports') return;
  if (!hasCommonJsWrapper(parsed) || resolveCommonJsMember(site, scopes)) return;
  const target = findExportedDef(parsed.filePath, site.name, index);
  if (target?.type !== 'Function' || !target.namedExports?.includes(site.name)) return;
  // Direct property assignments have no lexical declaration. A local
  // published by an object replacement cannot be read through the old alias.
  const at = target.nameRange;
  if (name === 'exports' && at) {
    const scope = scopes.scopeTree.getScope(parsed.moduleScope);
    if (
      !scope ||
      nameClaimsFor(scope, canonicalTypeScriptName(target.qualifiedName)).some((claim) =>
        rangesOverlap(claim.range, at),
      )
    )
      return;
  }
  const root = name === 'exports' ? name : 'module';
  const claim = lookupNameClaim(site.inScope, root, scopes, {
    position: site.atRange,
    purpose: 'value',
  });
  if (claim.status !== 'absent') return;
  recordCommonJsMember(scopes, site, target);
  return {
    targetFiles: [parsed.filePath],
    callResultOrigin: { name: root, inScope: site.inScope },
  };
};

function isModuleExportsReceiver(site: ReferenceSite): boolean {
  const chain = decodeReceiverChain(site.receiverChain);
  if (chain === undefined) return site.explicitReceiver?.name === 'module.exports';
  const [step] = chain.steps;
  return (
    chain.baseReceiverName === 'module' &&
    !chain.truncated &&
    chain.steps.length === 1 &&
    step?.kind === 'field' &&
    step.name === 'exports'
  );
}
