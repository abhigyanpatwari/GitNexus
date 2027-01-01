import { cppLayeredReturnType, cppTypedefName, declaredCppMethodObject } from './cpp/captures.js';
import { cppReceiverQualifier } from './cpp/implicit-object.js';
import { cppNamespaceFunctionSuffix } from './cpp/namespace-function.js';
import { cppPointerReturns } from './cpp/query.js';
import { isCppMemberTemplate } from './cpp/template-parameters.js';
import {
  cppClassOwnerKey,
  cppDeclarationOf,
  findCppFunctionDeclarator,
  resolveCppDetachedOwnerName,
  unwrapCppQualifiedNameNode,
  conversionDeclaratorName,
} from './cpp/detached-member-owner.js';
import { cppRenameProvider } from './cpp/rename.js';
import { cRenameProvider } from './c/rename.js';
import { isCFamilyResolutionConfigFile } from './c/resolution-config.js';
/**
 * C and C++ language providers.
 *
 * Both languages use wildcard import semantics (headers expose all symbols
 * via #include). Neither language has named binding extraction.
 *
 * C uses 'first-wins' MRO (no inheritance). C++ uses 'leftmost-base' MRO
 * for its left-to-right multiple inheritance resolution order.
 */

import { SupportedLanguages } from 'gitnexus-shared';
import { createClassExtractor } from '../class-extractors/generic.js';
import {
  cClassConfig,
  cppClassConfig,
  cppTypedefOwner,
} from '../class-extractors/configs/c-cpp.js';
import { defineLanguage } from '../language-provider.js';
import type { AstFrameworkPatternConfig } from '../language-provider.js';
import { typeConfig as cCppConfig } from '../type-extractors/c-cpp.js';
import { cCppExportChecker } from '../export-detection.js';
import { C_QUERIES, CPP_QUERIES } from '../tree-sitter-queries.js';

/**
 * Node types for standard function declarations that need C/C++ declarator handling.
 * Used by cCppExtractFunctionName to determine how to extract the function name.
 */
const FUNCTION_DECLARATION_TYPES = new Set([
  'function_declaration',
  'function_definition',
  'async_function_declaration',
  'generator_function_declaration',
  'function_item',
]);
import type { SyntaxNode } from '../utils/ast-helpers.js';
import { createLeadingDocDescriptionExtractor } from '../utils/ast-helpers.js';
import type { NodeLabel } from 'gitnexus-shared';
import type { LanguageProvider } from '../language-provider.js';
import { createFieldExtractor } from '../field-extractors/generic.js';
import {
  cConfig as cFieldConfig,
  cppConfig as cppFieldConfig,
} from '../field-extractors/configs/c-cpp.js';
import { createMethodExtractor } from '../method-extractors/generic.js';
import { cMethodConfig, cppMethodConfig } from '../method-extractors/configs/c-cpp.js';
import { createVariableExtractor } from '../variable-extractors/generic.js';
import { cVariableConfig, cppVariableConfig } from '../variable-extractors/configs/c-cpp.js';
import { createCallExtractor } from '../call-extractors/generic.js';
import { cCallConfig, cppCallConfig } from '../call-extractors/configs/c-cpp.js';
import { stripUeMacros } from '../cpp-ue-preprocessor.js';
import { recoverCppMacroPragmas } from './cpp/pragma-recovery.js';
import {
  emitCScopeCaptures,
  interpretCImport,
  interpretCTypeBinding,
  cArityCompatibility,
  cBindingScopeFor,
  cImportOwningScope,
  cReceiverBinding,
  collectCStaticLinkageSideChannel,
} from './c/index.js';
import {
  emitCppScopeCaptures,
  interpretCppImport,
  interpretCppTypeBinding,
  cppArityCompatibility,
  cppBindingScopeFor,
  cppImportOwningScope,
  cppReceiverBinding,
  collectCppCaptureSideChannel,
} from './cpp/index.js';
import {
  extractCppTemplateConstraints,
  type CppConstraintPayload,
} from './cpp/constraint-extractor.js';
import { assertCloneable } from '../workers/clone-safety.js';
import { createCCfgVisitor, createCppCfgVisitor } from '../cfg/visitors/c-cpp.js';

const C_BUILT_INS: ReadonlySet<string> = new Set([
  'printf',
  'fprintf',
  'sprintf',
  'snprintf',
  'vprintf',
  'vfprintf',
  'vsprintf',
  'vsnprintf',
  'scanf',
  'fscanf',
  'sscanf',
  'malloc',
  'calloc',
  'realloc',
  'free',
  'memcpy',
  'memmove',
  'memset',
  'memcmp',
  'strlen',
  'strcpy',
  'strncpy',
  'strcat',
  'strncat',
  'strcmp',
  'strncmp',
  'strstr',
  'strchr',
  'strrchr',
  'atoi',
  'atol',
  'atof',
  'strtol',
  'strtoul',
  'strtoll',
  'strtoull',
  'strtod',
  'sizeof',
  'offsetof',
  'typeof',
  'assert',
  'abort',
  'exit',
  '_exit',
  'fopen',
  'fclose',
  'fread',
  'fwrite',
  'fseek',
  'ftell',
  'rewind',
  'fflush',
  'fgets',
  'fputs',
  'likely',
  'unlikely',
  'BUG',
  'BUG_ON',
  'WARN',
  'WARN_ON',
  'WARN_ONCE',
  'IS_ERR',
  'PTR_ERR',
  'ERR_PTR',
  'IS_ERR_OR_NULL',
  'ARRAY_SIZE',
  'container_of',
  'list_for_each_entry',
  'list_for_each_entry_safe',
  'min',
  'max',
  'clamp',
  'abs',
  'swap',
  'pr_info',
  'pr_warn',
  'pr_err',
  'pr_debug',
  'pr_notice',
  'pr_crit',
  'pr_emerg',
  'printk',
  'dev_info',
  'dev_warn',
  'dev_err',
  'dev_dbg',
  'GFP_KERNEL',
  'GFP_ATOMIC',
  'spin_lock',
  'spin_unlock',
  'spin_lock_irqsave',
  'spin_unlock_irqrestore',
  'mutex_lock',
  'mutex_unlock',
  'mutex_init',
  'kfree',
  'kmalloc',
  'kzalloc',
  'kcalloc',
  'krealloc',
  'kvmalloc',
  'kvfree',
  'get',
  'put',
]);

const cClassExtractor = createClassExtractor(cClassConfig);

const cppClassExtractor = createClassExtractor(cppClassConfig);

/**
 * C/C++ function name extraction — unwraps pointer_declarator / reference_declarator /
 * function_declarator / qualified_identifier chains to find the actual function name.
 * Handles field_identifier (method inside class body) and parenthesized_declarator.
 */
const cCppExtractFunctionName = (
  node: SyntaxNode,
): { funcName: string | null; label: NodeLabel } | null => {
  if (!FUNCTION_DECLARATION_TYPES.has(node.type)) return null;

  let funcName: string | null = null;
  let label: NodeLabel = 'Function';

  // C/C++: function_definition -> [pointer_declarator ->] function_declarator -> qualified_identifier/identifier
  const declarator = findCppFunctionDeclarator(node);
  if (declarator) {
    let innerDeclarator = declarator.childForFieldName?.('declarator');
    if (!innerDeclarator) {
      for (let i = 0; i < declarator.childCount; i++) {
        const c = declarator.child(i);
        if (
          c?.type === 'qualified_identifier' ||
          c?.type === 'identifier' ||
          c?.type === 'field_identifier' ||
          c?.type === 'operator_name' ||
          c?.type === 'parenthesized_declarator'
        ) {
          innerDeclarator = c;
          break;
        }
      }
    }

    if (innerDeclarator?.type === 'qualified_identifier') {
      const nameNode = unwrapCppQualifiedNameNode(innerDeclarator);
      if (nameNode?.text) {
        funcName = nameNode.text;
        label = 'Method';
      }
    } else if (
      innerDeclarator?.type === 'identifier' ||
      innerDeclarator?.type === 'field_identifier' ||
      innerDeclarator?.type === 'operator_name'
    ) {
      // field_identifier is used for method names inside C++ class bodies
      funcName = innerDeclarator.text;
      if (innerDeclarator.type === 'field_identifier') label = 'Method';
    } else if (innerDeclarator?.type === 'parenthesized_declarator') {
      let nestedId: SyntaxNode | null = null;
      for (let i = 0; i < innerDeclarator.childCount; i++) {
        const c = innerDeclarator.child(i);
        if (c?.type === 'qualified_identifier' || c?.type === 'identifier') {
          nestedId = c;
          break;
        }
      }
      if (nestedId?.type === 'qualified_identifier') {
        const nameNode = unwrapCppQualifiedNameNode(nestedId);
        if (nameNode?.text) {
          funcName = nameNode.text;
          label = 'Method';
        }
      } else if (nestedId?.type === 'identifier') {
        funcName = nestedId.text;
      }
    }
  }

  // Fallback for other node types in FUNCTION_DECLARATION_TYPES (e.g. function_item for Rust in C++ tree)
  if (!funcName) {
    let nameNode = node.childForFieldName?.('name');
    if (!nameNode) {
      for (let i = 0; i < node.childCount; i++) {
        const c = node.child(i);
        if (
          c?.type === 'identifier' ||
          c?.type === 'property_identifier' ||
          c?.type === 'simple_identifier'
        ) {
          nameNode = c;
          break;
        }
      }
    }
    funcName = nameNode?.text ?? null;
  }

  return { funcName, label };
};

/** Check if a C/C++ function_definition is inside a class or struct body
 *  (and NOT a friend declaration).
 *  Used by cppLabelOverride to skip duplicate function captures
 *  that are already covered by definition.method queries.
 *  Friend functions are free functions defined inside class bodies —
 *  they must NOT be skipped (ISO C++ hidden-friend idiom). */
function isCppInsideClassOrStruct(functionNode: SyntaxNode): boolean {
  let ancestor: SyntaxNode | null = functionNode?.parent ?? null;
  while (ancestor) {
    // Friend declarations: the function_definition is wrapped in
    // `friend_declaration` → `field_declaration_list` → class_specifier.
    // These are free functions, not methods — don't skip them.
    if (ancestor.type === 'friend_declaration') return false;
    if (ancestor.type === 'class_specifier' || ancestor.type === 'struct_specifier') return true;
    ancestor = ancestor.parent;
  }
  return false;
}

/** Label override shared by C and C++: skip function_definition captures inside class/struct
 *  bodies (they're duplicates of definition.method captures). */
const cppLabelOverride: NonNullable<LanguageProvider['labelOverride']> = (
  functionNode,
  defaultLabel,
) => {
  if (defaultLabel !== 'Function') return defaultLabel;
  // Unlike a direct inline method, the declarator of a member template is
  // captured as an identifier under template_declaration. There is no sibling
  // method capture to keep. A friend declaration has a different parent.
  const template = functionNode.parent;
  if (template && isCppMemberTemplate(template)) return 'Method';
  return isCppInsideClassOrStruct(functionNode) ? null : defaultLabel;
};

export const cProvider = defineLanguage({
  rename: cRenameProvider,
  id: SupportedLanguages.C,
  isResolutionConfigFile: isCFamilyResolutionConfigFile,
  extensions: ['.c'],
  entryPointPatterns: [
    /^main$/,
    /^init_/,
    /_init$/,
    /^start_/,
    /_start$/,
    /^run_/,
    /_run$/,
    /^stop_/,
    /_stop$/,
    /^open_/,
    /_open$/,
    /^close_/,
    /_close$/,
    /^create_/,
    /_create$/,
    /^destroy_/,
    /_destroy$/,
    /^handle_/,
    /_handler$/,
    /_callback$/,
    /^cmd_/,
    /^server_/,
    /^client_/,
    /^session_/,
    /^window_/,
    /^key_/,
    /^input_/,
    /^output_/,
    /^notify_/,
    /^control_/,
  ],
  // C field definitions must carry graph identities as well as scope captures.
  treeSitterQueries: `${C_QUERIES}
    (field_declaration declarator: (field_identifier) @name) @definition.property
    (field_declaration declarator: (pointer_declarator declarator: (field_identifier) @name)) @definition.property
    (field_declaration declarator: (array_declarator declarator: (field_identifier) @name)) @definition.property
  `,
  typeConfig: cCppConfig,
  exportChecker: cCppExportChecker,
  callExtractor: createCallExtractor(cCallConfig),
  fieldExtractor: createFieldExtractor(cFieldConfig),
  methodExtractor: createMethodExtractor({
    ...cMethodConfig,
    extractFunctionName: cCppExtractFunctionName,
  }),
  variableExtractor: createVariableExtractor(cVariableConfig),
  classExtractor: cClassExtractor,
  // ── Doxygen doc comment → description (issue #2270) ──
  descriptionExtractor: createLeadingDocDescriptionExtractor(),
  labelOverride: cppLabelOverride,
  builtInNames: C_BUILT_INS,

  // ── RFC #909 Ring 3: scope-based resolution hooks (RFC §5) ──────────
  emitScopeCaptures: emitCScopeCaptures,
  cfgVisitor: createCCfgVisitor(),
  // Worker-side: snapshot the module-level `static`-linkage marks
  // `emitCScopeCaptures` just populated for this file (`markStaticName` →
  // `staticNames`) into plain data on `ParsedFile.captureSideChannel`, so the
  // main thread can restore them via `applyCaptureSideChannel` WITHOUT a
  // re-parse (#1983 — the worker is the sole parse path). Without this, C
  // `static` functions look non-file-local on the main thread and leak into
  // cross-file global free-call resolution / wildcard imports. See
  // `c/capture-side-channel.ts`.
  // `assertCloneable` is a runtime identity; it makes a future non-serializable
  // value in the side-channel payload a compile error here, at the source, rather
  // than a DataCloneError at the worker boundary (#2143).
  collectCaptureSideChannel: (filePath) =>
    assertCloneable(collectCStaticLinkageSideChannel(filePath)),
  interpretImport: interpretCImport,
  // `#include` is a preprocessor directive, not a statement that runs. The
  // header text is spliced in before the program starts, wherever the directive
  // sits — and C allows it inside a function body. Without this the central
  // Pass-3 position rule would mark such an include `runsOnlyWhenCalled` and
  // `check --cycles` would silently drop an include cycle that is entirely
  // real. See `LanguageProvider.importsExecuteWhereWritten`.
  importsExecuteWhereWritten: false,
  interpretTypeBinding: interpretCTypeBinding,
  bindingScopeFor: cBindingScopeFor,
  importOwningScope: cImportOwningScope,
  receiverBinding: cReceiverBinding,
  arityCompatibility: cArityCompatibility,
  // mergeBindings + resolveImportTarget live on ScopeResolver (see c/scope-resolver.ts).
});

export const cppProvider = defineLanguage({
  overloadsFreeFunctions: true,
  receiverQualifier: (node) => cppReceiverQualifier(declaredCppMethodObject(node)),
  rename: cppRenameProvider,
  id: SupportedLanguages.CPlusPlus,
  isResolutionConfigFile: isCFamilyResolutionConfigFile,
  // CUDA files route through tree-sitter-cpp as a conservative C++-subset parser:
  // definitions still extract, but CUDA launch syntax (`<<< >>>`) is not modeled as calls.
  extensions: ['.cpp', '.cc', '.cxx', '.h', '.hpp', '.hxx', '.hh', '.cu', '.cuh'],
  entryPointPatterns: [
    /^main$/,
    /^init_/,
    /_init$/,
    /^Create[A-Z]/,
    /^create_/,
    /^Run$/,
    /^run$/,
    /^Start$/,
    /^start$/,
    /^handle_/,
    /_handler$/,
    /_callback$/,
    /^OnEvent/,
    /^on_/,
    /::Run$/,
    /::Start$/,
    /::Init$/,
    /::Execute$/,
  ],
  astFrameworkPatterns: [
    {
      framework: 'qt',
      entryPointMultiplier: 2.8,
      reason: 'qt-macro',
      patterns: [
        'Q_OBJECT',
        'Q_INVOKABLE',
        'Q_PROPERTY',
        'Q_SIGNALS',
        'Q_SLOTS',
        'Q_SIGNAL',
        'Q_SLOT',
        'QWidget',
        'QApplication',
      ],
    },
  ] satisfies AstFrameworkPatternConfig[],
  treeSitterQueries: `${CPP_QUERIES}
    ;; Each declarator owns its own parameter list, even when several
    ;; prototypes share the declaration's type specifier.
    (declaration declarator: ${cppPointerReturns('@name')} @definition.function)
    (declaration
      "," declarator: [
        (function_declarator declarator: [(identifier) (operator_name)] @name)
        (pointer_declarator declarator: (function_declarator declarator: (identifier) @name))
        (pointer_declarator declarator:
          (reference_declarator (function_declarator declarator: (identifier) @name)))
        (reference_declarator
          (function_declarator declarator: [(identifier) (operator_name)] @name))
      ] @definition.function)
    ;; CPP_QUERIES already covers definitions with one or two stars.
    (function_definition declarator: ${cppPointerReturns('@name', 3)}) @definition.function
    (type_definition
      type: [
        (union_specifier !name body: (field_declaration_list)) @definition.union
        (class_specifier !name body: (field_declaration_list)) @definition.class
      ]
      declarator: (type_identifier) @name)
    (type_definition
      declarator: [
        (pointer_declarator)
        (reference_declarator)
        (function_declarator)
        (array_declarator)
      ] @name.declarator) @definition.typedef
  `,
  declaratorName(declarator) {
    if (declarator.parent?.type === 'type_definition') return cppTypedefName(declarator);
    if (declarator.parent?.type !== 'function_declarator')
      return conversionDeclaratorName(declarator);
    const name = unwrapCppQualifiedNameNode(declarator);
    return name && ['identifier', 'operator_name', 'destructor_name'].includes(name.type)
      ? name
      : null;
  },
  preprocessSource: stripUeMacros,
  recoverParseTree: recoverCppMacroPragmas,
  typeConfig: cCppConfig,
  exportChecker: cCppExportChecker,
  mroStrategy: 'leftmost-base',
  callExtractor: createCallExtractor(cppCallConfig),
  fieldExtractor: createFieldExtractor(cppFieldConfig),
  methodExtractor: createMethodExtractor({
    ...cppMethodConfig,
    methodNodeTypes: [
      ...cppMethodConfig.methodNodeTypes,
      'function_declarator',
      'pointer_declarator',
      'reference_declarator',
    ],
    isStatic: (node, filePath) => cppMethodConfig.isStatic(cppDeclarationOf(node), filePath),
    extractReturnType(node) {
      return (
        cppLayeredReturnType(node, findCppFunctionDeclarator(node)) ??
        cppMethodConfig.extractReturnType(cppDeclarationOf(node))
      );
    },
    extractGraphIdSuffix: (node) =>
      cppNamespaceFunctionSuffix(node, cppClassExtractor.qualifyScopeName),
    // Use the class extractor's owner for the overload group too.
    extractOwnerName: (node) => cppTypedefOwner(node)?.text,
    extractFunctionName: cCppExtractFunctionName,
  }),
  resolveDetachedOwnerName: resolveCppDetachedOwnerName,
  classOwnerKey: cppClassOwnerKey,
  shouldSkipDefinitionCapture(captures, label) {
    const prototype = captures['definition.function'];
    if (prototype?.type === 'declaration') {
      // Initialised variables (including lambdas) have no per-prototype match.
      if (captures.name?.parent?.type === 'init_declarator') return false;
      // Every later function declarator has its own parameter list.
      const first = prototype.childForFieldName('declarator');
      return !!first && !!captures.name && captures.name.startIndex >= first.endIndex;
    }
    if (
      label !== 'Union' &&
      label !== 'Class' &&
      label !== 'Struct' &&
      label !== 'Enum' &&
      label !== 'Typedef'
    )
      return false;
    const definition =
      captures['definition.typedef'] ??
      captures['definition.struct'] ??
      captures['definition.enum'];
    const specifier =
      captures['definition.union'] ??
      captures['definition.class'] ??
      definition?.childForFieldName('type');
    // A named body already emits its own tag. Only a different typedef
    // name needs a second symbol, and that symbol is an alias.
    const tag = specifier?.childForFieldName('name');
    if (tag && definition?.type === 'type_definition' && specifier?.childForFieldName('body')) {
      return label !== 'Typedef' || tag.text === captures.name?.text;
    }
    const owner = cppTypedefOwner(specifier);
    if (!owner) return false;
    // The owner is a concrete type. Further declarators only name aliases.
    const primary = owner.id === captures.name?.id;
    return label === 'Typedef' ? primary : !primary;
  },
  resolveContainerTypeOwner(node, filePath) {
    if (!cppTypedefOwner(node)) return null;
    const owner = cppClassExtractor.extract(node, { filePath });
    return owner ? { name: owner.qualifiedName ?? owner.name, label: owner.type } : null;
  },
  variableExtractor: createVariableExtractor(cppVariableConfig),
  classExtractor: cppClassExtractor,
  // ── Doxygen doc comment → description (issue #2270) ──
  descriptionExtractor: createLeadingDocDescriptionExtractor(),
  labelOverride: cppLabelOverride,
  builtInNames: C_BUILT_INS,
  extractTemplateConstraints: extractCppTemplateConstraintsForProvider,

  // ── RFC #909 Ring 3: scope-based resolution hooks (RFC §5) ──────────
  emitScopeCaptures: emitCppScopeCaptures,
  cfgVisitor: createCppCfgVisitor(),
  // Worker-side: snapshot the module-level capture marks `emitCppScopeCaptures`
  // just populated for this file into plain data on `ParsedFile.captureSideChannel`,
  // so the main thread can restore them via `applyCaptureSideChannel` WITHOUT a
  // re-parse (#1983). See `cpp/capture-side-channel.ts`.
  collectCaptureSideChannel: (filePath) => assertCloneable(collectCppCaptureSideChannel(filePath)),
  interpretImport: interpretCppImport,
  // Same as C — `cpp/query.ts` emits `@import.statement` for `preproc_include`
  // too. It holds for C++'s whole import surface: the only other form Pass 3
  // sees is `@import.using-decl` (`using ns::name` / `using namespace ns`),
  // which is a compile-time name-lookup declaration and executes no more than
  // an `#include` does. See the note on `cProvider`.
  importsExecuteWhereWritten: false,
  interpretTypeBinding: interpretCppTypeBinding,
  bindingScopeFor: cppBindingScopeFor,
  importOwningScope: cppImportOwningScope,
  receiverBinding: cppReceiverBinding,
  arityCompatibility: cppArityCompatibility,
  // mergeBindings + resolveImportTarget live on ScopeResolver (see cpp/scope-resolver.ts).
});

/**
 * LanguageProvider hook: walk from a function definition node up to its
 * enclosing `template_declaration` and extract the SFINAE / `requires`-
 * clause constraint payload. Used by `parsing-processor` to fingerprint
 * the graph node ID so two SFINAE overloads with identical
 * `parameterTypes` get distinct nodes (issue #1579).
 *
 * Returns `undefined` for non-templated functions and for templated
 * functions whose constraints the extractor can't model — both cases
 * result in no constraint suffix on the node ID.
 */
function extractCppTemplateConstraintsForProvider(
  definitionNode: SyntaxNode,
): CppConstraintPayload | undefined {
  // Walk up to the enclosing template_declaration. Bound the walk so we
  // can't accidentally land on a far-ancestor template_declaration that
  // wraps an unrelated function.
  let cur: SyntaxNode | null = definitionNode.parent;
  let hops = 8;
  let templateDecl: SyntaxNode | null = null;
  while (cur !== null && hops-- > 0) {
    if (cur.type === 'template_declaration') {
      templateDecl = cur;
      break;
    }
    if (cur.type === 'translation_unit') break;
    cur = cur.parent;
  }
  if (templateDecl === null) return undefined;

  // Find the function_declarator inside the function definition so the
  // extractor can map template params to function-argument indices.
  let declarator: SyntaxNode | null = definitionNode.childForFieldName('declarator');
  let walk = 8;
  while (declarator !== null && walk-- > 0) {
    if (declarator.type === 'function_declarator') break;
    if (declarator.type === 'pointer_declarator' || declarator.type === 'reference_declarator') {
      declarator = declarator.childForFieldName('declarator');
      continue;
    }
    break;
  }
  // Guard the boundary at the source: a future non-cloneable member of the
  // constraint payload becomes a compile error here, not a runtime
  // DataCloneError at the worker post (#2143).
  return assertCloneable(extractCppTemplateConstraints(templateDecl, declarator));
}
