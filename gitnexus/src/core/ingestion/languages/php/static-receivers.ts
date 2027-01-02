import type { ParsedFile, ReferenceSite } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import {
  findClassBindingInScope,
  findReceiverTypeBinding,
} from '../../scope-resolution/scope/walkers.js';
import { resolvePhpClassName } from './qualified-function.js';
import { PHP_OWN_CLASS_NAMES } from './receiver-binding.js';

/**
 * Type the class of `\Lib\Kid::make()`, `Lib\Kid::make()` and `kid::make()`.
 * The shared lookup compares a class name as written, so it misses a leading
 * `\`, a path read from the file's own namespace, and another letter case.
 */
function typedStaticCall(
  site: ReferenceSite,
  filePath: string,
  indexes: ScopeResolutionIndexes,
): ReferenceSite {
  const receiver = site.explicitReceiver;
  if (site.kind !== 'call' || receiver === undefined) return site;
  if (receiver.name.startsWith('$') || receiver.name === 'parent') return site;
  // No binding: an anonymous class. The registry would use the class around it.
  if (PHP_OWN_CLASS_NAMES.includes(receiver.name))
    return findReceiverTypeBinding(site.inScope, receiver.name, indexes) === undefined
      ? { ...site, explicitReceiver: { ...receiver, typeId: null } }
      : site;
  const owner = resolvePhpClassName(receiver.name, filePath, indexes);
  if (owner === undefined) return site;
  // A bare name that no class matches may still be one the shared lookup knows.
  if (owner === null && !receiver.name.includes('\\')) return site;
  if (owner !== null && findClassBindingInScope(site.inScope, receiver.name, indexes) === owner)
    return site;
  return { ...site, explicitReceiver: { ...receiver, typeId: owner?.nodeId ?? null } };
}

/** `ScopeResolver.resolveDependentReferences`: the files whose static calls change. */
export function resolvePhpStaticReceivers(
  files: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
): ReadonlyMap<string, readonly ReferenceSite[]> {
  const changed = new Map<string, readonly ReferenceSite[]>();
  for (const file of files) {
    const sites = file.referenceSites.map((site) => typedStaticCall(site, file.filePath, indexes));
    if (sites.some((site, index) => site !== file.referenceSites[index]))
      changed.set(file.filePath, sites);
  }
  return changed;
}
