/**
 * Language Provider Registry — compile-time exhaustive provider table.
 *
 * To add a new language:
 * 1. Add enum member to SupportedLanguages
 * 2. Create `languages/<lang>.ts` exporting a LanguageProvider
 * 3. Add one line to the `providers` table below
 * 4. Run `tsc --noEmit` to verify
 */

import {
  SupportedLanguages,
  getLanguageFromFilename,
  isBladeTemplateFilename,
} from 'gitnexus-shared';
import type { LanguageProvider, WorkspaceFormat } from '../language-provider.js';

import { typescriptProvider, javascriptProvider } from './typescript.js';
import { pythonProvider } from './python.js';
import { javaProvider } from './java.js';
import { kotlinProvider } from './kotlin.js';
import { goProvider } from './go.js';
import { parseGoModulePath } from './go/workspace-config.js';
import { rustProvider } from './rust.js';
import { csharpProvider } from './csharp.js';
import { cProvider, cppProvider } from './c-cpp.js';
import { objectiveCProvider } from './objective-c.js';
import { phpProvider } from './php.js';
import { rubyProvider } from './ruby.js';
import { swiftProvider } from './swift.js';
import { dartProvider } from './dart.js';
import { vueProvider } from './vue.js';
import { rProvider } from './r.js';
import { cobolProvider } from './cobol.js';
import { zigProvider } from './zig.js';

// Register framework-specific DI without exposing provider paths to the pipeline.
export { symfonyDiResolver } from './php/symfony.js';
export { symfonyConfigPhase, type SymfonyConfigOutput } from './php/symfony-config.js';
export { createQuotedIncludePaths } from './c/import-target.js';

export const providers = {
  [SupportedLanguages.JavaScript]: javascriptProvider,
  [SupportedLanguages.TypeScript]: typescriptProvider,
  [SupportedLanguages.Python]: pythonProvider,
  [SupportedLanguages.Java]: javaProvider,
  [SupportedLanguages.Kotlin]: kotlinProvider,
  [SupportedLanguages.Go]: goProvider,
  [SupportedLanguages.Rust]: rustProvider,
  [SupportedLanguages.CSharp]: csharpProvider,
  [SupportedLanguages.C]: cProvider,
  [SupportedLanguages.CPlusPlus]: cppProvider,
  [SupportedLanguages.ObjectiveC]: objectiveCProvider,
  [SupportedLanguages.PHP]: phpProvider,
  [SupportedLanguages.Ruby]: rubyProvider,
  [SupportedLanguages.Swift]: swiftProvider,
  [SupportedLanguages.Dart]: dartProvider,
  [SupportedLanguages.Vue]: vueProvider,
  [SupportedLanguages.R]: rProvider,
  [SupportedLanguages.Cobol]: cobolProvider,
  [SupportedLanguages.Zig]: zigProvider,
} satisfies Record<SupportedLanguages, LanguageProvider>;

/** Get provider by language enum (always succeeds for SupportedLanguages). */
export function getProvider(language: SupportedLanguages): LanguageProvider {
  return providers[language];
}

/** Pre-built extension → provider lookup (built once at module load). */
const extensionMap = new Map<string, LanguageProvider>();
for (const provider of Object.values(providers)) {
  for (const ext of provider.extensions) {
    extensionMap.set(ext, provider);
  }
}

/** Look up a language provider from a file path by extension.
 *  Returns null if the file extension is not recognized. */
export function getProviderForFile(filePath: string): LanguageProvider | null {
  if (isBladeTemplateFilename(filePath)) return null;

  const lastDot = filePath.lastIndexOf('.');
  const ext = lastDot >= 0 ? filePath.slice(lastDot).toLowerCase() : '';
  const basename = filePath.slice(filePath.lastIndexOf('/') + 1);
  return extensionMap.get(ext) ?? extensionMap.get(basename) ?? null;
}

/** Module identity comes from the workspace manifest, even before discovering source files. */
export const workspaceModulePathReaders = {
  gomod: parseGoModulePath,
} satisfies Partial<Record<WorkspaceFormat, (manifest: string) => string | null>>;

export type WorkspaceModuleResolver = NonNullable<LanguageProvider['workspaceModuleResolver']>;

/** Resolve package entry points and re-exports using the importing file's provider. */
export function getWorkspaceModuleResolver(filePath: string): WorkspaceModuleResolver | null {
  return getProviderForFile(filePath)?.workspaceModuleResolver ?? null;
}

/** Return the provider whose content classifier confidently claims this file. */
export function getProviderForFileContent(
  filePath: string,
  content: string,
): LanguageProvider | null {
  if (isBladeTemplateFilename(filePath)) return null;

  for (const provider of Object.values(providers)) {
    if (provider.classifyFileContent?.(filePath, content) === true) return provider;
  }
  const byExtension = getProviderForFile(filePath);
  if (byExtension) return byExtension;
  // Filename-only languages (Rakefile, Gemfile, …) live in
  // getLanguageFromFilename, not provider.extensions.
  const filenameLang = getLanguageFromFilename(filePath);
  return filenameLang === null ? null : providers[filenameLang];
}

/** True when at least one provider wants source text before language bucketing. */
export function needsContentLanguageClassification(filePath: string): boolean {
  if (isBladeTemplateFilename(filePath)) return false;
  return Object.values(providers).some(
    (provider) =>
      provider.classifyFileContent !== undefined &&
      provider.shouldClassifyFileContent?.(filePath) === true,
  );
}

/** Return the effective language for a file, optionally using source content. */
export function getLanguageForFileContent(
  filePath: string,
  content: string,
): SupportedLanguages | null {
  return getProviderForFileContent(filePath, content)?.id ?? null;
}
