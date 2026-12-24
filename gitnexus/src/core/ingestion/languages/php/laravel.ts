import type { GraphNode } from 'gitnexus-shared';
import {
  isProviderMatch,
  type DiInjectionMatch,
  type DiProviderMatch,
} from '../../di-extractors/types.js';
import {
  SYMFONY_DI_CONSTRUCTOR_ENABLED_PROPERTY,
  SYMFONY_DI_PROVIDER_PROPERTY,
  matchSymfonyConstructorInjections,
  defaultSymfonyProvider,
  normalizeSymfonyInjectionType,
} from './symfony.js';
import { asciiLowerCase } from './qualified-function.js';

export const LARAVEL_DI_PROVIDER_PROPERTY = 'laravelDiProvider';
export const LARAVEL_DI_CONSTRUCTOR_ENABLED_PROPERTY = 'laravelDiConstructorEnabled';
export const LARAVEL_DI_BOUND_TYPES_PROPERTY = 'laravelDiBoundTypes';

export function matchLaravelConstructorInjections(node: GraphNode): readonly DiInjectionMatch[] {
  if (node.properties[LARAVEL_DI_CONSTRUCTOR_ENABLED_PROPERTY] !== true) return [];
  const bound = node.properties[LARAVEL_DI_BOUND_TYPES_PROPERTY];
  if (!Array.isArray(bound) || bound.length === 0) return [];
  const allowed = new Set(
    bound
      .filter((name): name is string => typeof name === 'string')
      .map((name) => asciiLowerCase(name)),
  );
  return matchSymfonyConstructorInjections(node)
    .filter((match) => allowed.has(asciiLowerCase(match.targetTypeName)))
    .map((match) => ({
      ...match,
      reason: `Laravel DI: constructor autowire ${match.targetTypeName}`,
    }));
}

export function defaultLaravelProvider(node: GraphNode, base: DiProviderMatch): DiProviderMatch {
  return base;
}

export const symfonyResolverHooks = {
  matchSymfonyInjectionSites(node: GraphNode): readonly DiInjectionMatch[] {
    if (node.properties[SYMFONY_DI_CONSTRUCTOR_ENABLED_PROPERTY] !== true) return [];
    return matchSymfonyConstructorInjections(node);
  },
  matchSymfonyProvider(node: GraphNode): DiProviderMatch | null {
    const attached = node.properties[SYMFONY_DI_PROVIDER_PROPERTY];
    return isProviderMatch(attached) ? attached : null;
  },
};

export const laravelResolverHooks = {
  matchLaravelInjectionSites(node: GraphNode): readonly DiInjectionMatch[] {
    return matchLaravelConstructorInjections(node);
  },
  matchLaravelProvider(node: GraphNode): DiProviderMatch | null {
    const attached = node.properties[LARAVEL_DI_PROVIDER_PROPERTY];
    return isProviderMatch(attached) ? attached : null;
  },
};

function bindingPreferenceReason(method: string, abstractFqn: string): string {
  return `Laravel container ${method} ${abstractFqn}`;
}

function setOwnStringProperty(target: Record<string, string>, key: string, value: string): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

export function mergePhpBindingProviderAlias(
  existing: DiProviderMatch,
  abstractFqn: string,
  method: string,
): DiProviderMatch {
  const reason = bindingPreferenceReason(method, abstractFqn);
  const aliasSet = new Set([...(existing.providedTypeAliases ?? []), abstractFqn]);
  const preferenceByType: Record<string, string> = { ...existing.preferenceByType };
  setOwnStringProperty(preferenceByType, abstractFqn, reason);
  setOwnStringProperty(
    preferenceByType,
    normalizeSymfonyInjectionType(abstractFqn) ?? abstractFqn,
    reason,
  );
  return {
    ...existing,
    providedTypeAliases: [...aliasSet],
    preferenceByType,
  };
}

export function createPhpBindingProvider(
  node: GraphNode,
  abstractFqn: string,
  method: string,
): DiProviderMatch | null {
  const base = defaultSymfonyProvider(node);
  if (!base) return null;
  return mergePhpBindingProviderAlias(base, abstractFqn, method);
}
