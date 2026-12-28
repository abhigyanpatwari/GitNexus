import { SupportedLanguages, type GraphNode } from 'gitnexus-shared';
import { asciiLowerCase } from './qualified-function.js';
import type { DiInjectionMatch, DiProviderMatch, DiResolver } from '../../di-extractors/types.js';
import { normalizeQualifiedName } from '../../utils/qualified-name.js';
import { isProviderMatch } from '../../di-extractors/types.js';
import { laravelResolverHooks, symfonyResolverHooks } from './laravel.js';
import { SYMFONY_DI_PROVIDER_PROPERTY } from './symfony.js';
import { LARAVEL_DI_PROVIDER_PROPERTY } from './laravel.js';

function mergeProviders(
  symfony: DiProviderMatch | null,
  laravel: DiProviderMatch | null,
): DiProviderMatch | null {
  if (symfony === null) return laravel;
  if (laravel === null) return symfony;
  return {
    names: [...new Set([...symfony.names, ...laravel.names])],
    providedTypeName: symfony.providedTypeName ?? laravel.providedTypeName,
    providedTypeAliases: [
      ...new Set([...(symfony.providedTypeAliases ?? []), ...(laravel.providedTypeAliases ?? [])]),
    ],
    declaredByNodeId: symfony.declaredByNodeId ?? laravel.declaredByNodeId,
    preferenceReason: symfony.preferenceReason ?? laravel.preferenceReason,
    preferenceByType: { ...symfony.preferenceByType, ...laravel.preferenceByType },
  };
}

/** Single PHP registry entry composing Symfony and Laravel DI metadata. */
export const phpDiResolver: DiResolver & { readonly language: SupportedLanguages } = {
  language: SupportedLanguages.PHP,
  typeNameKey: (name) => asciiLowerCase(normalizeQualifiedName(name)),
  matchInjectionSites(node): readonly DiInjectionMatch[] {
    const symfony = symfonyResolverHooks.matchSymfonyInjectionSites(node);
    const laravel = laravelResolverHooks.matchLaravelInjectionSites(node);
    if (symfony.length === 0) return laravel;
    if (laravel.length === 0) return symfony;
    const keyOf = this.typeNameKey!;
    const laravelByKey = new Map<string, DiInjectionMatch[]>();
    for (const match of laravel) {
      const key = keyOf(match.targetTypeName);
      const list = laravelByKey.get(key) ?? [];
      list.push(match);
      laravelByKey.set(key, list);
    }
    const merged: DiInjectionMatch[] = [];
    for (const match of symfony) {
      const queue = laravelByKey.get(keyOf(match.targetTypeName));
      merged.push(queue && queue.length > 0 ? queue.shift()! : match);
    }
    for (const remaining of laravelByKey.values()) {
      merged.push(...remaining);
    }
    return merged;
  },
  matchProvider(node): DiProviderMatch | null {
    const symfony = symfonyResolverHooks.matchSymfonyProvider(node);
    const laravel = laravelResolverHooks.matchLaravelProvider(node);
    return mergeProviders(symfony, laravel);
  },
};

export const symfonyDiResolver = phpDiResolver;

export function nodeCarriesPhpDiProvider(node: GraphNode): boolean {
  return (
    isProviderMatch(node.properties[SYMFONY_DI_PROVIDER_PROPERTY]) ||
    isProviderMatch(node.properties[LARAVEL_DI_PROVIDER_PROPERTY])
  );
}
