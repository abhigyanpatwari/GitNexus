import Java from 'tree-sitter-java';
import { possibleJavaTypeNames } from '../../../ingestion/languages/java/spring-routes.js';
import { parseJavaRouteOperands } from '../../../ingestion/route-extractors/java-const-resolver.js';
import {
  annotationHasRouteMember,
  annotationName,
  CONTROLLER_ANNOTATIONS,
  declarationAnnotations,
  directMethods,
  hasSpringAnnotation,
  implementedInterfaceNames,
  isRouteMemberKey,
  mappingHttpMethods,
  nonClassOwnerServes,
  springMethodOwner,
  springTypeMappings,
  typeRequestMethods,
} from '../../../ingestion/languages/java/spring-route-prefix.js';
import {
  declaredName,
  javaAnnotationFacts,
  javaAnnotationPackage,
  memberKeyName,
  mayDefineJavaAnnotationMember,
  springAnnotationBinder,
} from '../../../ingestion/languages/java/spring-annotation-scope.js';
import {
  kotlinAnnotationBinder,
  kotlinAnnotationFacts,
  kotlinAnnotationPackage,
} from '../../../ingestion/languages/kotlin/spring-annotation-scope.js';

/** Pair the HTTP scanner's grammar with the provider that reads its declaration nodes. */
export const springRouteSyntax = {
  language: Java,
  parseRouteOperands: parseJavaRouteOperands,
  annotationHasRouteMember,
  annotationName,
  controllerAnnotations: CONTROLLER_ANNOTATIONS,
  memberKeyName,
  declarationAnnotations,
  declaredName,
  directMethods,
  hasSpringAnnotation,
  implementedInterfaceNames,
  isRouteMemberKey,
  mappingHttpMethods,
  nonClassOwnerServes,
  springAnnotationBinder,
  springMethodOwner,
  springTypeMappings,
  typeRequestMethods,
};

/** The annotation-name binder of each JVM language the HTTP scanners read, as its provider binds names. */
export const springAnnotationBinders = {
  java: springAnnotationBinder,
  kotlin: kotlinAnnotationBinder,
};

/** The project declarations and package identity used by both route readers. */
export const springProjectSources = {
  java: {
    isSource: (file: string) => file.endsWith('.java'),
    possibleTypeNames: possibleJavaTypeNames,
    facts: javaAnnotationFacts,
    packageOf: javaAnnotationPackage,
    mayDefine: mayDefineJavaAnnotationMember,
  },
  kotlin: { facts: kotlinAnnotationFacts, packageOf: kotlinAnnotationPackage },
};
