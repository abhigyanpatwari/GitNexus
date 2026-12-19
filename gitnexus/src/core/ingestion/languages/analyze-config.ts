import { SupportedLanguages } from 'gitnexus-shared';
import { normalizeRouterAliases } from './go/route-config.js';

// The CLI reads config before analysis. Register only option descriptors and
// validators here so reading .gitnexusrc does not load parsers or providers.
export const providerAnalyzeConfig = {
  goRouterAliases: { target: 'routeFrameworkAliases', normalize: normalizeRouterAliases },
  goHandlerWrappers: { target: 'routeHandlerWrappers', kind: 'string-array' },
} as const;

/** Resolution settings that may be read outside the source scan. Keep these
 * descriptors lazy so reading CLI options never initializes a resolver. A
 * language family shares the same loader and effective settings. */
export const resolutionInputReaders = [
  {
    providers: [SupportedLanguages.C, SupportedLanguages.CPlusPlus],
    async read(root: string, loaded?: unknown) {
      const { readCFamilyResolutionInputs } = await import('./c/resolution-config.js');
      return readCFamilyResolutionInputs(root, loaded);
    },
  },
  {
    providers: [
      SupportedLanguages.JavaScript,
      SupportedLanguages.TypeScript,
      SupportedLanguages.Vue,
    ],
    async read(root: string, loaded?: unknown) {
      const { readJsResolutionInputs } = await import('./typescript/resolution-config-files.js');
      return readJsResolutionInputs(root, loaded);
    },
  },
  {
    providers: [SupportedLanguages.PHP],
    async read(root: string, loaded?: unknown) {
      const { readPhpResolutionInputs } = await import('./php/resolution-config-files.js');
      return readPhpResolutionInputs(root, loaded);
    },
  },
] as const;
