import { SupportedLanguages } from 'gitnexus-shared';
import { normalizeRouterAliases } from './go/route-config.js';

// The CLI reads config before analysis. Register only option descriptors and
// validators here so reading .gitnexusrc does not load parsers or providers.
export const providerAnalyzeConfig = {
  goRouterAliases: { target: 'routeFrameworkAliases', normalize: normalizeRouterAliases },
  goHandlerWrappers: { target: 'routeHandlerWrappers', kind: 'string-array' },
} as const;

/** The no-op probe uses the same source inventory as the workspace pass. */
export interface ResolutionInputScan {
  readonly files: readonly string[];
  readonly providers: readonly SupportedLanguages[];
}

export interface ResolutionInputReader {
  readonly providers: readonly SupportedLanguages[];
  read(
    root: string,
    loaded?: unknown,
    scan?: ResolutionInputScan,
  ): Promise<{
    readonly configFiles: readonly string[];
    readonly settings: Iterable<unknown>;
    /** Extend the family snapshot only for providers consuming extra settings. */
    readonly settingsFor?: (provider: SupportedLanguages) => Iterable<unknown>;
  }>;
}

/** Load one snapshot per language family without initializing resolvers at CLI startup. */
export const resolutionInputReaders: readonly ResolutionInputReader[] = [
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
    async read(root, loaded, scan) {
      const { readJsResolutionInputs } = await import('./typescript/resolution-config-files.js');
      return readJsResolutionInputs(root, loaded, scan);
    },
  },
  {
    providers: [SupportedLanguages.PHP],
    async read(root: string, loaded?: unknown) {
      const { readPhpResolutionInputs } = await import('./php/resolution-config-files.js');
      return readPhpResolutionInputs(root, loaded);
    },
  },
];
