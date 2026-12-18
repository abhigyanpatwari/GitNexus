import { SupportedLanguages, type GraphNode } from 'gitnexus-shared';
import { asciiLowerCase, phpTypeFqn, type PhpNameContext } from './qualified-function.js';
import {
  isProviderMatch,
  type DiInjectionMatch,
  type DiProviderMatch,
  type DiResolver,
} from '../../di-extractors/types.js';
import { normalizeQualifiedName } from '../../utils/qualified-name.js';

export const SYMFONY_DI_PROVIDER_PROPERTY = 'symfonyDiProvider';
export const SYMFONY_DI_CONSTRUCTOR_ENABLED_PROPERTY = 'symfonyDiConstructorEnabled';

/** PHP scalar / special types that are never container-injected services. */
const PHP_NON_SERVICE_TYPES: ReadonlySet<string> = new Set([
  'string',
  'int',
  'integer',
  'float',
  'double',
  'bool',
  'boolean',
  'array',
  'iterable',
  'object',
  'mixed',
  'void',
  'null',
  'callable',
  'true',
  'false',
  'self',
  'static',
  'parent',
  'never',
]);

/**
 * Normalize a PHP parameter type into a DI target name.
 * Peels `?T` / `T|null`, accepts `\` or `.` FQCNs, returns graph-canonical dots.
 */
export function normalizeSymfonyInjectionType(
  raw: string,
  context?: PhpNameContext,
): string | null {
  let type = raw.replace(/\s+/g, '');
  if (type.length === 0) return null;
  if (type.includes('&')) return null;
  if (type.includes('|')) {
    const parts = type.split('|').filter((p) => p.length > 0 && p.toLowerCase() !== 'null');
    if (parts.length !== 1) return null;
    type = parts[0];
  }
  if (type.startsWith('?')) type = type.slice(1);
  const normalized = normalizeQualifiedName(type);
  if (normalized.length === 0) return null;
  const simple = normalized.includes('.')
    ? normalized.slice(normalized.lastIndexOf('.') + 1)
    : normalized;
  if (PHP_NON_SERVICE_TYPES.has(simple.toLowerCase())) return null;
  if (!/^[A-Za-z_\u0080-\u{10ffff}][A-Za-z0-9_.\u0080-\u{10ffff}]*$/u.test(normalized)) return null;
  if (context === undefined) return normalized;
  const qualified = phpTypeFqn(type, context);
  return qualified ? normalizeQualifiedName(qualified) : null;
}

/**
 * Build injection matches from a PHP `__construct` Method node's parameterTypes.
 */
export function matchSymfonyConstructorInjections(node: GraphNode): readonly DiInjectionMatch[] {
  if (node.label !== 'Method') return [];
  if (node.properties.name.toLowerCase() !== '__construct') return [];
  const parameterTypes = node.properties.symfonyParameterTypes ?? node.properties.parameterTypes;
  if (!Array.isArray(parameterTypes) || parameterTypes.length === 0) return [];

  const matches: DiInjectionMatch[] = [];
  for (const raw of parameterTypes) {
    if (typeof raw !== 'string') continue;
    const targetTypeName = normalizeSymfonyInjectionType(raw);
    if (targetTypeName === null) continue;
    matches.push({
      targetTypeName,
      cardinality: 'single',
      edgeSource: 'owner-class',
      reason: `Symfony DI: constructor autowire ${targetTypeName}`,
    });
  }
  return matches;
}

/** Default provider metadata for a concrete PHP class. */
export function defaultSymfonyProvider(node: GraphNode): DiProviderMatch | null {
  if (node.label !== 'Class') return null;
  if (node.properties.isAbstract === true) return null;
  const name = node.properties.name;
  if (typeof name !== 'string' || name.length === 0) return null;
  const names = new Set<string>([name]);
  const qualifiedName = node.properties.qualifiedName;
  let providedTypeName = name;
  if (typeof qualifiedName === 'string' && qualifiedName.length > 0) {
    names.add(qualifiedName);
    const normalized = normalizeQualifiedName(qualifiedName);
    if (normalized.length > 0) {
      names.add(normalized);
      providedTypeName = normalized;
    } else {
      providedTypeName = qualifiedName;
    }
  }
  return {
    names: [...names],
    providedTypeName,
    declaredByNodeId: node.id,
  };
}

export const symfonyDiResolver: DiResolver & { readonly language: SupportedLanguages } = {
  language: SupportedLanguages.PHP,
  typeNameKey: (name) => asciiLowerCase(normalizeQualifiedName(name)),
  matchInjectionSites(node): readonly DiInjectionMatch[] {
    if (node.properties[SYMFONY_DI_CONSTRUCTOR_ENABLED_PROPERTY] !== true) return [];
    return matchSymfonyConstructorInjections(node);
  },

  matchProvider(node): DiProviderMatch | null {
    const attached = node.properties[SYMFONY_DI_PROVIDER_PROPERTY];
    return isProviderMatch(attached) ? attached : null;
  },
};
