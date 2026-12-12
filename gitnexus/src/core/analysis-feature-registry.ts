import { CLASS_FRAMEWORK_ANNOTATIONS_FEATURE } from './analysis-features.js';
import {
  SPRING_AOP_FEATURE,
  SPRING_BEAN_INVENTORY_FEATURE,
  SPRING_CONDITIONALS_FEATURE,
  SPRING_NON_HTTP_HANDLERS_FEATURE,
  SPRING_ROUTE_BINDINGS_FEATURE,
} from './ingestion/frameworks/spring/analysis-features.js';
import {
  JAVA_ENUM_INTERFACE_HERITAGE_FEATURE,
  JAVA_RECORD_COMPONENT_ACCESSORS_FEATURE,
  SPRING_CONFIG_BINDINGS_FEATURE,
} from './ingestion/languages/java/analysis-features.js';
import { CPP_MEMBER_SCOPE_IDENTITY_FEATURE } from './ingestion/languages/cpp/analysis-features.js';
import { OBJECTIVE_C_PROVIDER_FEATURE } from './ingestion/languages/objective-c/analysis-features.js';
import { RUBY_MEMBER_SCOPE_IDENTITY_FEATURE } from './ingestion/languages/ruby/analysis-features.js';

/** Production registry of independently versioned analysis capabilities. */
export const ANALYSIS_FEATURES = [
  CLASS_FRAMEWORK_ANNOTATIONS_FEATURE,
  CPP_MEMBER_SCOPE_IDENTITY_FEATURE,
  RUBY_MEMBER_SCOPE_IDENTITY_FEATURE,
  SPRING_AOP_FEATURE,
  SPRING_BEAN_INVENTORY_FEATURE,
  SPRING_CONDITIONALS_FEATURE,
  SPRING_NON_HTTP_HANDLERS_FEATURE,
  SPRING_ROUTE_BINDINGS_FEATURE,
  SPRING_CONFIG_BINDINGS_FEATURE,
  JAVA_ENUM_INTERFACE_HERITAGE_FEATURE,
  JAVA_RECORD_COMPONENT_ACCESSORS_FEATURE,
  OBJECTIVE_C_PROVIDER_FEATURE,
] as const;

/** Digest of the built-in taint models, stamped into `--pdg` metadata. Composed
 * here so shared analysis code does not import a language model directly. */
export { taintModelVersion } from './ingestion/taint/typescript-model.js';
