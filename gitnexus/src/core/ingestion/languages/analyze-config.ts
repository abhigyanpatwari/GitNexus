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
  /** Suppress generated companions only after both paths survive scan policy. */
  excludedCompanions?(
    root: string,
    files: ReadonlySet<string>,
    loaded: readonly unknown[],
  ): Promise<ReadonlySet<string>>;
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

/** Snapshot the exact config the resolver consumed. Only the no-op probe
 * loads it from disk, including when the previous load found nothing. */
async function readSettings<T>(
  root: string,
  loaded: unknown,
  load: (root: string) => T | Promise<T>,
  settings: (config: NonNullable<T>) => Iterable<unknown>,
) {
  const config = loaded === undefined ? await load(root) : (loaded as T);
  return {
    configFiles: [],
    settings: config === null || config === undefined ? [] : settings(config),
  };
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
    async excludedCompanions(root, files, loaded) {
      const { ignoredCompanions } = await import('./typescript/declaration-companions.js');
      return ignoredCompanions(root, files, loaded);
    },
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
  {
    providers: [SupportedLanguages.Ruby],
    async read(root, loaded) {
      const { loadRubyResolutionConfig, rubyResolutionSettings } =
        await import('./ruby/resolution-config.js');
      return readSettings(root, loaded, loadRubyResolutionConfig, rubyResolutionSettings);
    },
  },
  {
    providers: [SupportedLanguages.Swift],
    async read(root, loaded) {
      const { loadSwiftWorkspaceConfig, swiftResolutionSettings } =
        await import('./swift/workspace-config.js');
      return readSettings(root, loaded, loadSwiftWorkspaceConfig, swiftResolutionSettings);
    },
  },
  {
    providers: [SupportedLanguages.CSharp],
    async read(root, loaded) {
      const { loadCsharpResolutionConfig, csharpResolutionSettings } =
        await import('./csharp/resolution-config.js');
      return readSettings(root, loaded, loadCsharpResolutionConfig, csharpResolutionSettings);
    },
  },
  {
    providers: [SupportedLanguages.Rust],
    async read(root, loaded) {
      const { loadRustManifestConfig, rustResolutionSettings } =
        await import('./rust/cargo-targets.js');
      return readSettings(root, loaded, loadRustManifestConfig, rustResolutionSettings);
    },
  },
];
