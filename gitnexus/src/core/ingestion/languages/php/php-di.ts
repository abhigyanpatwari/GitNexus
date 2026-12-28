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
    const byKey = new Map<string, DiInjectionMatch>();
    for (const match of laravelResolverHooks.matchLaravelInjectionSites(node)) {
      byKey.set(this.typeNameKey!(match.targetTypeName), match);
    }
    const merged: DiInjectionMatch[] = [];
    const seen = new Set<string>();
    for (const match of symfonyResolverHooks.matchSymfonyInjectionSites(node)) {
      const key = this.typeNameKey!(match.targetTypeName);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(byKey.get(key) ?? match);
    }
    for (const [key, match] of byKey) {
      if (!seen.has(key)) merged.push(match);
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
