import type { ExtractedFetchCall } from '../workers/parse-worker.js';
import type { FetchUrlArgument, FetchUrlExpression } from './fetch-url-expression.js';

export type CalleeTarget =
  | { kind: 'binding'; bindingId: string }
  | { kind: 'import'; specifier: string; importedName: string }
  | { kind: 'resolved-import'; filePath: string; importedName: string }
  | { kind: 'unresolved' }
  | { kind: 'blocked' }
  | { kind: 'fetch-alias' }
  | { kind: 'member' };

export interface FetchWrapperCall extends ExtractedFetchCall {
  optionsCall?: 'platform' | 'wrapper';
  functionName: string;
  target: CalleeTarget;
  /**
   * Start of the call node in tree coordinates (0-based, before `lineOffset`),
   * so the parse worker can find the node again and record the callable that
   * holds the call (#3644). `lineNumber` stays 1-based as its readers expect.
   */
  callPosition: { row: number; column: number };
}
export interface ForwardedCallee {
  callee: string;
  target: CalleeTarget;
}
export interface FetchWrapperFacts {
  definitionId: string;
  bindingId?: string;
  moduleScope: boolean;
  exportedNames: string[];
  seed: boolean;
  forwardsUrl: boolean;
  forwardsOptions?: boolean;
  /** A fixed method applied by an options wrapper, overriding the caller's method. */
  optionsMethod?: string;
  forwardsTo: ForwardedCallee[];
  /** Proven direct URL operations, retained through worker/cache serialization. */
  urlArguments?: FetchUrlArgument[];
  /** A single returned string expression, for helpers such as getApiUrl(path). */
  urlReturn?: FetchUrlExpression;
}
/** A module export relevant to barrel resolution. */
export interface FetchWrapperReexport {
  filePath: string;
  /** Exported name, or `*` for `export * from`. */
  exportedName: string;
  /** The forwarded export; absent for a local export, which shadows `export *`
   * and makes a star-exported name ambiguous when another module exports it too. */
  from?: { specifier: string; importedName: string };
  /**
   * Set on a forward some CommonJS assignment makes that the module is not
   * shown to end with: one in a branch or a function, one a later assignment
   * replaces. A wrapper is followed through it, as through any assignment of
   * the name; a constant is not, since its value is the one the module ends with.
   */
  loose?: true;
  /** A dependency may execute before the forward is initialized. */
  afterLoad?: true;
}
