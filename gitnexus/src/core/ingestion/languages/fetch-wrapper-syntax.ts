import { getLanguageFromFilename, SupportedLanguages } from 'gitnexus-shared';
import { fetchRequestMethod } from './typescript/fetch-base.js';

const requestMethods: Partial<Record<SupportedLanguages, typeof fetchRequestMethod>> = {
  [SupportedLanguages.JavaScript]: fetchRequestMethod,
  [SupportedLanguages.TypeScript]: fetchRequestMethod,
};

/** Direct wrapper contexts can read methods before the ingestion providers are loaded. */
export function fetchWrapperMethodForFile(filePath: string) {
  const language = getLanguageFromFilename(filePath);
  return language ? requestMethods[language] : undefined;
}
