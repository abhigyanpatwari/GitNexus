import { getLanguageFromFilename, SupportedLanguages } from 'gitnexus-shared';
import type { AnalysisFeatureDescriptor } from '../../../analysis-features.js';

/** Durable completeness contract for qualified C++ member and out-of-line method node IDs (#2874). */
export const CPP_MEMBER_SCOPE_IDENTITY_FEATURE: AnalysisFeatureDescriptor = {
  id: 'cpp.member-scope-identity',
  version: 1,
  appliesTo: (filePaths) =>
    filePaths.some(
      (filePath) =>
        getLanguageFromFilename(filePath.replaceAll('\\', '/')) === SupportedLanguages.CPlusPlus,
    ),
};
