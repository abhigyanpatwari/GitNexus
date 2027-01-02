// gitnexus/src/core/ingestion/method-types.ts

import type { ParameterTypeClass, SupportedLanguages } from 'gitnexus-shared';
import type { FieldVisibility } from './field-types.js';
import type { SyntaxNode } from './utils/ast-helpers.js';

// Reuse FieldVisibility — same set of language visibility levels
export type MethodVisibility = FieldVisibility;

export interface ParameterInfo {
  name: string;
  type: string | null;
  /** Full type text including generic/template args (e.g. 'vector<int>', 'List<String>').
   *  Used by typeTagForId for overload disambiguation where generic args matter.
   *  Falls back to `type` when not set. */
  rawType?: string | null;
  typeClass?: ParameterTypeClass;
  isOptional: boolean;
  isVariadic: boolean;
}

export interface MethodInfo {
  name: string;
  /** Provider-supplied graph ID suffix for declarations whose ordinary IDs collide. */
  graphIdSuffix?: string;
  receiverType: string | null;
  returnType: string | null;
  /** Written parameters still determine source identity when the public signature is unknown. */
  parameters: readonly Readonly<ParameterInfo>[];
  signatureUnknown?: true;
  visibility: MethodVisibility;
  isStatic: boolean;
  isAbstract: boolean;
  isFinal: boolean;
  isVirtual?: boolean;
  isOverride?: boolean;
  isAsync?: boolean;
  isPartial?: boolean;
  isConst?: boolean;
  isDeleted?: boolean;
  annotations: string[];
  sourceFile: string;
  line: number;
  /**
   * 0-based `startPosition.column` of the node `line` was derived from.
   *
   * `line` alone does NOT identify a callable. A callable that is SYNTHESIZED
   * at a position that is not its own declaration shares its owner's line: a
   * Java record's implicit component accessor is minted at the COMPONENT, and a
   * C# 12 primary constructor at the owner's `parameter_list`. So both
   * `record P(int x, int y) { int x(int s) {…} }` and
   * `class Point(int x, int y) { public Point(int x) : this(x, 0) {} }` give two
   * different callables the same (name, line) (#2936).
   *
   * Required, not optional: the per-class map in parse-worker keys on it, and
   * an absent column would key an entry no lookup could ever reach — a silent,
   * whole-language loss of method enrichment rather than a compile error.
   */
  column: number;
}

export interface MethodExtractorContext {
  filePath: string;
  language: SupportedLanguages;
}

export interface ExtractedMethods {
  ownerName: string;
  methods: MethodInfo[];
}

export interface MethodExtractor {
  language: SupportedLanguages;
  extract(node: SyntaxNode, context: MethodExtractorContext): ExtractedMethods | null;
  isTypeDeclaration(node: SyntaxNode): boolean;
  /** Extract method info from a standalone method node (e.g. Go top-level method_declaration). */
  extractFromNode?(node: SyntaxNode, context: MethodExtractorContext): MethodInfo | null;
  /** Extract function name + label from an AST node during parent-walk.
   *  Languages with non-standard AST structures (e.g. C/C++ declarator
   *  unwrapping, Swift init/deinit, Rust impl_item) provide this hook
   *  to replace the generic name-field lookup.
   *  Return null to fall through to the generic extractor. */
  extractFunctionName?(
    node: SyntaxNode,
    filePath?: string,
  ): {
    funcName: string | null;
    label: import('gitnexus-shared').NodeLabel;
    /** Source identity name; null preserves anonymous positional identity when funcName is synthetic. */
    identityName?: string | null;
  } | null;
}

export interface MethodExtractionConfig {
  language: SupportedLanguages;
  typeDeclarationNodes: string[];
  methodNodeTypes: string[];
  bodyNodeTypes: string[];
  extractName: (node: SyntaxNode) => string | undefined;
  /** A decoded literal key may be empty. Undefined falls back to the ordinary name. */
  extractLiteralName?: (node: SyntaxNode, filePath?: string) => string | undefined;
  /** Select the public signature. Undefined from this hook means the declaration
   * can be indexed, but its implementation does not establish its call contract. */
  signatureNode?: (node: SyntaxNode) => SyntaxNode | undefined;
  extractReturnType: (node: SyntaxNode, signature?: SyntaxNode) => string | undefined;
  /** The optional `filePath` (the extractor context's) is passed to
   *  `extractParameters`, `isStatic` and `extractReceiverType` for languages
   *  whose receiver rule depends on the file — Zig's file-struct, whose type
   *  name is the file stem, so `fn incr(counter: *Counter)` in `Counter.zig`
   *  is a method only when the file is known. Same optional-trailing-argument
   *  shape as `extractOwnerName`; every other config ignores it. */
  extractParameters: (node: SyntaxNode, filePath?: string) => readonly Readonly<ParameterInfo>[];
  /** Distinguish declarations that share an owner, name and arity. */
  extractGraphIdSuffix?: (node: SyntaxNode, arity: number) => string | undefined;
  extractVisibility: (node: SyntaxNode) => MethodVisibility;
  isStatic: (node: SyntaxNode, filePath?: string) => boolean;
  isAbstract: (node: SyntaxNode, ownerNode: SyntaxNode) => boolean;
  isFinal: (node: SyntaxNode) => boolean;
  extractAnnotations?: (node: SyntaxNode) => string[];
  extractReceiverType?: (node: SyntaxNode, filePath?: string) => string | undefined;
  isVirtual?: (node: SyntaxNode) => boolean;
  isOverride?: (node: SyntaxNode) => boolean;
  isAsync?: (node: SyntaxNode) => boolean;
  isPartial?: (node: SyntaxNode) => boolean;
  isConst?: (node: SyntaxNode) => boolean;
  isDeleted?: (node: SyntaxNode) => boolean;
  /** Owner node types where member functions are effectively static (e.g.
   *  Ruby singleton_class, Kotlin companion_object / object_declaration).
   *  When the ownerNode matches one of these types, isStatic is forced true. */
  staticOwnerTypes?: ReadonlySet<string>;
  /** Resolve the owner name from a standalone method node (e.g. Go receiver type). */
  extractOwnerName?: (node: SyntaxNode, filePath?: string) => string | undefined;
  /** Extract a primary constructor from the owner node itself (e.g. C# 12 class Point(int x, int y)). */
  extractPrimaryConstructor?: (
    ownerNode: SyntaxNode,
    context: MethodExtractorContext,
  ) => MethodInfo | null;
  /** Extract function name + label from an AST node during parent-walk.
   *  Passed through to the MethodExtractor by createMethodExtractor. */
  extractFunctionName?: (
    node: SyntaxNode,
    filePath?: string,
  ) => {
    funcName: string | null;
    label: import('gitnexus-shared').NodeLabel;
    identityName?: string | null;
  } | null;
}
