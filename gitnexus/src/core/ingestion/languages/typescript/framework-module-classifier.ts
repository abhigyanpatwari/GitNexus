import { builtinModules } from 'node:module';
import type { FrameworkModuleClassifier } from '../../route-extractors/framework-route-types.js';
import { projectTsconfigFor, sameResolutionOptions, type TsconfigIndex } from './tsconfig.js';
import type { NodeWorkspacePackages } from './workspace-packages.js';

/** The part of the TypeScript resolution config that says which specifiers can name repo files. */
interface ModuleResolutionConfig {
  readonly tsconfigs?: TsconfigIndex | null;
  readonly nodeWorkspacePackages?: NodeWorkspacePackages | null;
}

/** A JavaScript or TypeScript module, which can import further modules when it runs. */
const SCRIPT_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/i;
const BUILTINS = new Set(builtinModules);

/** `@scope/name/sub` -> `@scope/name`, `name/sub` -> `name`. */
function packageName(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

/** A tsconfig `paths` pattern: an exact name, or one `*` matching any text. */
function matchesPathPattern(pattern: string, specifier: string): boolean {
  const star = pattern.indexOf('*');
  if (star < 0) return pattern === specifier;
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  return (
    specifier.length >= prefix.length + suffix.length &&
    specifier.startsWith(prefix) &&
    specifier.endsWith(suffix)
  );
}

/**
 * Classify modules for cross-file route constants. A specifier that did not resolve may still
 * name a repository file when it is relative or absolute, a package `imports` entry (`#x`), a
 * workspace package, or matches a tsconfig `paths` alias (`@app/*`): its module is then unknown.
 * Node built-ins and other packages are external and cannot load the repository's modules.
 */
export function frameworkModuleClassifier(
  configFor: (importer: string) => unknown,
): FrameworkModuleClassifier {
  return {
    mayBeLocal(importer, specifier) {
      if (/^[./#]/.test(specifier)) return true;
      if (specifier.startsWith('node:') || BUILTINS.has(packageName(specifier))) return false;
      const config = configFor(importer) as ModuleResolutionConfig | undefined;
      if (config?.nodeWorkspacePackages?.byName.has(packageName(specifier))) return true;
      // Only the config that governs the importer, as module resolution picks it: an alias another
      // project declares does not apply here.
      const scope = projectTsconfigFor(config?.tsconfigs ?? null, importer, sameResolutionOptions);
      return !!scope?.paths.some((mapping) => matchesPathPattern(mapping.pattern, specifier));
    },
    runsCode: (filePath) => SCRIPT_FILE.test(filePath),
  };
}
