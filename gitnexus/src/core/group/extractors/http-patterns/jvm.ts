import Java from 'tree-sitter-java';
import {
  declarationAnnotations,
  directMethods,
  implementedInterfaceNames,
  springMethodOwner,
  springTypeMappings,
} from '../../../ingestion/languages/java/spring-route-prefix.js';

/** Pair the HTTP scanner's grammar with the provider that reads its declaration nodes. */
export const springRouteSyntax = {
  language: Java,
  declarationAnnotations,
  directMethods,
  implementedInterfaceNames,
  springMethodOwner,
  springTypeMappings,
};
