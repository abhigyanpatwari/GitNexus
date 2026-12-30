/**
 * TypeScript and JavaScript language providers.
 *
 * Both languages share the same type extraction config (typescriptConfig)
 * and export checker (tsExportChecker). They differ in file extensions, tree-sitter
 * queries (TypeScript grammar has interface/type nodes), and language ID.
 */

import { findTypeScriptEndpoints } from './typescript/socketio.js';
import { SupportedLanguages } from 'gitnexus-shared';
import { shebangClassifier } from '../utils/shebang.js';
import { isBuiltin } from 'node:module';
import type Parser from 'tree-sitter';
import { callableKinds } from './typescript/default-factory.js';
import { emitJsScopeCaptures, extractJsParameters } from './javascript/captures.js';
import {
  blockCallableIdentity,
  groupedCallableOwner,
  pairKeyName,
  unboundCallableName,
} from './typescript/unbound-callables.js';
import {
  canonicalTypeScriptName,
  isSymbolShadowed,
  literalMethodName,
  methodPropertyName,
  unwrapLiteral,
} from './typescript/identifiers.js';
import { declaredSymbolKey } from './typescript/index-values.js';
import { closureFieldInitializer, isClassField } from './typescript/callable-fields.js';
import { linkMiniProgramCalls } from './typescript/mini-program.js';
import type { CaptureMatch, NodeLabel, ParsedFile } from 'gitnexus-shared';
import { defineLanguage } from '../language-provider.js';
import type {
  AstFrameworkPatternConfig,
  CaptureMap,
  LanguageProvider,
} from '../language-provider.js';
import {
  typescriptClassConfig,
  javascriptClassConfig,
  resolveTsJsEnclosingTypeOwner,
  createTsJsClassExtractor,
} from '../class-extractors/configs/typescript-javascript.js';
import type { SyntaxNode } from '../utils/ast-helpers.js';
import { positionQualifiedCallableName } from '../workers/callable-id.js';
import {
  CLASS_CONTAINER_TYPES,
  LOCAL_SCOPE_BODY_NODE_TYPES,
  createLeadingDocDescriptionExtractor,
  findAncestorBeforeBoundary,
  isCjsDefaultExportAssignment,
  isPrototypeMemberAssignmentNode,
  outerParenthesizedExpression,
} from '../utils/ast-helpers.js';
import {
  cjsExportedNameFor,
  isModuleLevelThisAssignment,
  isModuleLevelThisExport,
  isShadowedCjsExportAssignmentNode,
} from './typescript/cjs-export-assignment.js';
import { collectCommonJsModuleKind, withCommonJsModuleKind } from './typescript/module-kind.js';

const rootOf = (node: SyntaxNode): SyntaxNode | undefined =>
  (node as { tree?: { rootNode?: SyntaxNode } }).tree?.rootNode;

/** `exports.X = fn` where the module already declares `X` — see #2723. */
const isShadowedCjsExportNode = (node: SyntaxNode): boolean => {
  const root = rootOf(node);
  return root !== undefined && isShadowedCjsExportAssignmentNode(node, root);
};

/**
 * Label for a `<receiver>.<member> = <function>` capture (#2723 follow-up).
 *
 * The member-assignment queries match ANY identifier receiver, because an
 * `exports` alias (`const e = exports; e.foo = fn`) cannot be pinned in the
 * query. Everything that is not a recognised shape is dropped HERE — without
 * that, every `obj.handler = function () {}` in every JS/TS file would emit a
 * spurious top-level `Function` named `handler`.
 *
 * Recognised: a CJS export (direct, `module.exports`, or via a module-scope
 * alias) stays a Function; a prototype or `this` member becomes a Method; a
 * CJS export shadowing a name the module already declares emits nothing.
 */
const memberAssignmentLabel = (node: SyntaxNode): NodeLabel | null => {
  const root = rootOf(node);

  // Module-level `this.X = fn` in CommonJS IS `module.exports.X = fn`, so it
  // is an exported Function, not an instance member. Checked before the
  // Method branch, which would otherwise claim every `this` receiver.
  if (root !== undefined && isModuleLevelThisExport(node, root)) return 'Function';
  // `module.exports = fn` — the module itself is the callable.
  if (isCjsDefaultExportAssignment(node)) return 'Function';
  // A module-level `this` member in ESM or a no-signal file is neither an
  // export (top-level `this` is undefined) nor an instance member. Emitting a
  // Method there minted an ownerless node (#2729 review F13).
  if (isModuleLevelThisAssignment(node)) return null;
  if (isPrototypeMemberAssignmentNode(node, canonicalTypeScriptName)) return 'Method';
  if (isShadowedCjsExportNode(node)) return null;

  const value = node.childForFieldName('right');
  if (root === undefined || value === null) return null;

  return cjsExportedNameFor(value, root) !== null ? 'Function' : null;
};
import { createTypeScriptCfgVisitor } from '../cfg/visitors/typescript.js';
import { typeConfig as typescriptConfig } from '../type-extractors/typescript.js';
import { tsExportChecker } from '../export-detection.js';
import { browserRequest } from './typescript/browser-request.js';
import {
  TYPESCRIPT_QUERIES,
  TYPESCRIPT_QUERIES_WITHOUT_WRAPPED_CALLABLES,
  JAVASCRIPT_QUERIES,
} from '../tree-sitter-queries.js';
import { canSkipWrappedCallables } from './typescript/query.js';
import { typescriptFieldExtractor } from '../field-extractors/typescript.js';
import { createFieldExtractor } from '../field-extractors/generic.js';
import { javascriptConfig } from '../field-extractors/configs/typescript-javascript.js';
import { createMethodExtractor } from '../method-extractors/generic.js';
import { withMergedInterfaceMethodIds } from './typescript/interface-method-ids.js';
import { overloadImplementation } from './typescript/overload-implementation.js';
import {
  typescriptMethodConfig,
  javascriptMethodConfig,
} from '../method-extractors/configs/typescript-javascript.js';
import { createVariableExtractor } from '../variable-extractors/generic.js';
import {
  typescriptVariableConfig,
  javascriptVariableConfig,
} from '../variable-extractors/configs/typescript-javascript.js';
import { createCallExtractor } from '../call-extractors/generic.js';
import {
  typescriptCallConfig,
  javascriptCallConfig,
} from '../call-extractors/configs/typescript-javascript.js';
import {
  ARRAY_METHOD_HOC_BLOCKLIST_SET,
  DEFAULT_EXPORT_IDENTIFIER_BLOCKLIST_SET,
  deriveDefaultExportHocName,
  isBlockedCallbackRegistrationCall,
  isComponentHelper,
  isHelperOnlyWrapper,
  isRegistrationHandle,
  isDetachedCallback,
} from '../ts-js-hoc-utils.js';
import {
  emitTsScopeCaptures,
  interpretTsImport,
  interpretTsTypeBinding,
  tsBindingScopeFor,
  tsImportOwningScope,
  tsReceiverBinding,
  typescriptMergeBindings,
  typescriptArityCompatibility,
  resolveTsImportTarget,
} from './typescript/index.js';
import {
  interpretJsImport,
  interpretJsTypeBinding,
  jsBindingScopeFor,
  jsImportOwningScope,
  jsReceiverBinding,
  jsMergeBindings,
  jsArityCompatibility,
} from './javascript/index.js';
import { extractDispatchGuardRoutes } from '../route-extractors/dispatch-guard.js';
import { tsElementType } from './typescript/index-operand.js';
import { jsArrayElementType } from './javascript/jsdoc-arrays.js';
import { synthesizeDocMembers } from './javascript/jsdoc-typedefs.js';
import { extractDataRouteTableRoutes } from '../route-extractors/data-route-table.js';
import {
  extractNestInheritanceFacts,
  extractNestRoutes,
  isNestDecoratorRoute,
} from './typescript/nest.js';
import { fetchMountBase, fetchRequestMethod } from './typescript/fetch-base.js';
import { resolveNestGlobalPrefixes } from '../route-extractors/nest-global-prefix.js';
import {
  NestClassLookup,
  resolveNestInheritedRoutes,
  type NestInheritanceFacts,
} from '../route-extractors/nest-inherited-routes.js';
import {
  createFetchWrapperContext,
  snapshotDependencies,
  type FetchWrapperContext,
} from './typescript/fetch-wrapper.js';
import { importsExpressFour } from './typescript/workspace-packages.js';
import { extractFrameworkRouteFacts } from './typescript/framework-constant-paths.js';
import type { RequestLocations } from '../route-extractors/request-site.js';
import { resolveProjectFrameworkRouteFacts } from '../route-extractors/framework-route-paths.js';
import { extractTrpcRoutes, shouldScanForTrpcRoutes } from '../route-extractors/trpc.js';
import { extractConvexEndpointProperties } from './typescript/convex-endpoint-metadata.js';
import { extractToolDefinitions } from './typescript/tool-definitions.js';
import { typescriptRenameProvider } from './typescript/rename.js';
import { recoverJsTsSyntax } from './typescript/syntax-recovery.js';
import {
  isJsResolutionConfigFile,
  jsResolutionConfigFilesRead,
} from './typescript/resolution-config-files.js';

const extractJsTsRoutes = (...args: Parameters<typeof extractDispatchGuardRoutes>) => [
  ...extractDispatchGuardRoutes(...args),
  ...extractDataRouteTableRoutes(...args),
  ...extractNestRoutes(...args),
];

/**
 * Routes only all files together establish: framework mounts, and the NestJS
 * handlers a controller inherits from a base class in another file. Both
 * providers share this one function, which is what groups their facts.
 */
const resolveJsTsRouteFacts: NonNullable<LanguageProvider['resolveRouteFacts']> = (
  files,
  context,
) => {
  if (context.graph) linkMiniProgramCalls(context.graph, files);
  const nest = nestProject(files, context.resolveImportTargets);
  return [
    ...resolveProjectFrameworkRouteFacts(files, context, (file) =>
      importsExpressFour(file, context.resolutionConfigFor?.(file)),
    ),
    ...resolveNestInheritedRoutes(nest.files, context.resolveImportTargets, nest.lookup),
  ];
};

/** Where the NestJS applications of the project serve the routes above. */
const resolveJsTsRouteMounts: NonNullable<LanguageProvider['resolveRouteMounts']> = (
  files,
  { resolveImportTargets },
) => {
  const nest = nestProject(files, resolveImportTargets);
  return resolveNestGlobalPrefixes(
    nest.files,
    nest.lookup,
    resolveImportTargets,
    isNestDecoratorRoute,
  );
};

type RouteFactFiles = Parameters<NonNullable<LanguageProvider['resolveRouteFacts']>>[0];
interface NestProject {
  readonly files: { filePath: string; facts: NestInheritanceFacts }[];
  readonly lookup: NestClassLookup;
}
// Both hooks receive one `files` array per run. Keyed by it, the NestJS facts
// and their class lookup are built once, so a barrel either pass goes through
// is indexed once for both.
const nestProjects = new WeakMap<RouteFactFiles, NestProject>();
function nestProject(
  files: RouteFactFiles,
  resolveImportTargets: (fromFile: string, moduleSpecifier: string) => readonly string[],
): NestProject {
  let project = nestProjects.get(files);
  if (!project) {
    const nestFiles = files.flatMap(({ filePath, facts }) => {
      const nest = (facts as { nest?: NestInheritanceFacts }).nest;
      return nest === undefined ? [] : [{ filePath, facts: nest }];
    });
    const lookup = new NestClassLookup(
      new Map(nestFiles.map((file) => [file.filePath, file.facts])),
      resolveImportTargets,
    );
    project = { files: nestFiles, lookup };
    nestProjects.set(files, project);
  }
  return project;
}

const extractJsTsTextRoutes = (path: string, content: string) =>
  shouldScanForTrpcRoutes(path) ? extractTrpcRoutes(path, content) : [];

// An immediate function's private name can match a sibling or a module
// declaration. Nested callables already get their position from the worker.
function unboundIdentity(node: SyntaxNode, name: string) {
  if (name === 'default') return;
  if (!node.childForFieldName('name')) return null;
  const owner = groupedCallableOwner(node);
  if (
    isDetachedCallback(node) ||
    owner?.type === 'decorator' ||
    (owner?.type === 'call_expression' &&
      !findAncestorBeforeBoundary(node, LOCAL_SCOPE_BODY_NODE_TYPES, CLASS_CONTAINER_TYPES))
  )
    return positionQualifiedCallableName(name, node.startPosition);
}

// Publish the written alias, but qualify the graph ID with its proven key.
// A string named "[key]" must retain a separate ID on the same owner.
function literalMethod(node: SyntaxNode, filePath?: string) {
  const label = 'Method' as const;
  if (node.type === 'assignment_expression') {
    const left = node.childForFieldName('left');
    if (!left || !isPrototypeMemberAssignmentNode(node, canonicalTypeScriptName)) return null;
    const property = left.childForFieldName('property');
    const funcName = property
      ? pairKeyName(property)
      : methodPropertyName(left.childForFieldName('index'), filePath);
    // An inherited __proto__ setter can change the prototype instead of installing a method.
    return funcName && funcName !== '__proto__' ? { funcName, label } : null;
  }
  const key = node.childForFieldName('name') ?? node.childForFieldName('property');
  const identityName = declaredSymbolKey(key);
  if (identityName !== undefined && key) return { funcName: key.text, identityName, label };
  const funcName = methodPropertyName(key, filePath);
  return funcName === undefined ? null : { funcName, label };
}

/**
 * TypeScript/JavaScript: arrow_function and function_expression are
 * anonymous AST nodes — they take their name from the surrounding
 * declarative context.
 *
 * Recognised contexts:
 *   - `const foo = () => {}` (variable_declarator) → "foo"
 *   - `{ addItem: (item) => ... }` (pair / property_assignment) → "addItem"
 *     Covers Zustand stores, TanStack Query factories, React Context
 *     providers, and most other HOF-heavy idioms (issue #1166).
 *   - `const X = HOC((args) => { ... })` (arguments → call_expression →
 *     variable_declarator) → "X". Covers `React.forwardRef`, `memo`,
 *     `useCallback`, `useMemo`, `observer`, `debounce`, and other HOC
 *     factories that wrap their behaviour-defining arrow. Without this
 *     branch, every shadcn/Radix UI component (`const Button =
 *     React.forwardRef(...)`) registered as an anonymous arrow with
 *     calls inside falling back to File-level attribution. The same
 *     applied to all `useCallback` / `useMemo` callbacks bound to a
 *     const — the sole way to give them a named caller anchor.
 *
 * Bare expression-statement callbacks and returned function expressions get
 * their own name or a position name. This includes functions returned directly
 * as an arrow body. For contexts without a static name, such as computed keys,
 * returning null lets findEnclosingFunctionId continue to the next named
 * ancestor or the file.
 */
const tsExtractFunctionName = (
  node: SyntaxNode,
  filePath?: string,
): { funcName: string | null; label: NodeLabel; identityName?: string | null } | null => {
  if (
    node.type === 'assignment_expression' ||
    node.type === 'method_definition' ||
    node.type === 'method_signature' ||
    node.type === 'abstract_method_signature' ||
    closureFieldInitializer(node)
  ) {
    return literalMethod(node, filePath);
  }
  if (
    node.type === 'function_declaration' ||
    node.type === 'generator_function_declaration' ||
    node.type === 'function_signature'
  ) {
    const funcName = node.childForFieldName('name')?.text;
    const identityName = funcName && blockCallableIdentity(node, funcName);
    return identityName ? { funcName, identityName, label: 'Function' } : null;
  }
  if (!callableKinds.has(node.type)) return null;

  const unboundName = unboundCallableName(node);
  if (unboundName !== undefined)
    return {
      funcName: unboundName,
      label: 'Function',
      identityName: unboundIdentity(node, unboundName),
    };

  const parent = node.parent;
  if (!parent) return null;

  if (parent.type === 'variable_declarator') {
    let nameNode = parent.childForFieldName?.('name');
    if (!nameNode) {
      for (let i = 0; i < parent.childCount; i++) {
        const c = parent.child(i);
        if (c?.type === 'identifier') {
          nameNode = c;
          break;
        }
      }
    }
    const funcName = nameNode?.text ?? null;
    const identityName = funcName ? blockCallableIdentity(parent, funcName) : undefined;
    return { funcName, label: 'Function', ...(identityName && { identityName }) };
  }

  // Object property pair: `{ addItem: (item) => ... }`.
  // tree-sitter-typescript uses `pair`; tree-sitter-javascript also exposes
  // `pair`. (Older grammars used `property_assignment`; we accept both.)
  const owner = outerParenthesizedExpression(node).parent;
  if (owner?.type === 'pair' || owner?.type === 'property_assignment') {
    // computed_property_name (`[ACTION_KEY]`) and other dynamic keys have
    // no static name — pairKeyName returns null and we stay anonymous.
    return { funcName: pairKeyName(owner.childForFieldName?.('key')), label: 'Function' };
  }

  // HOC-wrapped variable declarations: `const Button = forwardRef((p, r) => { ... })`,
  // `const handleClick = useCallback(() => doStuff(), [deps])`,
  // `const Card = React.memo((props) => { ... })`. The arrow's `parent` is
  // `arguments`, grandparent is `call_expression`, great-grandparent is
  // `variable_declarator`. Walk the chain up and take the variable's name
  // — the meaningful identifier the developer wrote on the LHS. Mirrors
  // the four registry-primary patterns in `typescript/query.ts`.
  //
  // NOTE: Excludes common array methods (map, filter, reduce, etc.) to avoid
  // false positives like `const x = arr.map(a => ...)` being classified as
  // Function when it's actually a Const holding an array.
  if (parent.type === 'arguments') {
    const callExpr = parent.parent;
    if (callExpr?.type !== 'call_expression' || isComponentHelper(node)) {
      return { funcName: null, label: 'Function' };
    }

    // Check if callee is a member_expression calling an array method
    const callee = callExpr.childForFieldName?.('function');
    if (callee?.type === 'member_expression') {
      const property = callee.childForFieldName?.('property');
      if (
        property?.type === 'property_identifier' &&
        ARRAY_METHOD_HOC_BLOCKLIST_SET.has(property.text)
      ) {
        return { funcName: null, label: 'Function' };
      }
    }

    const declarator = callExpr.parent;

    // Existing path: const X = HOC(arrow)
    if (declarator?.type === 'variable_declarator') {
      if (isRegistrationHandle(declarator)) return { funcName: null, label: 'Function' };
      const nameNode = declarator.childForFieldName?.('name');
      if (nameNode?.type === 'identifier') {
        const funcName = nameNode.text;
        const identityName = blockCallableIdentity(declarator, funcName);
        return { funcName, label: 'Function', ...(identityName && { identityName }) };
      }
      return { funcName: null, label: 'Function' };
    }

    // export default HOC(arrow) — name it from the file, not the wrapper.
    // This keeps route handlers and wrapped defaults navigable without
    // collapsing every file onto names like `memo` or `defineEventHandler`.
    if (declarator?.type === 'export_statement') {
      if (callee?.type === 'identifier') {
        if (DEFAULT_EXPORT_IDENTIFIER_BLOCKLIST_SET.has(callee.text)) {
          return { funcName: null, label: 'Function' };
        }
        return {
          funcName: filePath ? deriveDefaultExportHocName(filePath) : null,
          label: 'Function',
        };
      }
      // Member-expression callees like React.memo keep the same file-derived
      // name, with array-like helpers excluded above.
      if (callee?.type === 'member_expression') {
        return {
          funcName: filePath ? deriveDefaultExportHocName(filePath) : null,
          label: 'Function',
        };
      }
      return { funcName: null, label: 'Function' };
    }

    // HOC-wrapped pair: `create: procedure.mutation(async ({ input }) => { ... })`.
    // tRPC and similar frameworks wrap callbacks inside .mutation()/.query() calls
    // that are themselves pair values. The arrow's parent is `arguments`,
    // grandparent is `call_expression`, great-grandparent is `pair`.
    if (declarator?.type === 'pair' || declarator?.type === 'property_assignment') {
      if (isBlockedCallbackRegistrationCall(callExpr)) {
        return { funcName: null, label: 'Function' };
      }
      return { funcName: pairKeyName(declarator.childForFieldName?.('key')), label: 'Function' };
    }

    return { funcName: null, label: 'Function' };
  }

  return { funcName: null, label: 'Function' };
};

function skipWrapperDefinition(captures: CaptureMap) {
  const declaration = captures.name?.parent;
  if (isRegistrationHandle(declaration)) return true;
  const input = captures['wrapper.argument'];
  if (input) return !isDetachedCallback(input);
  if (captures.callable)
    return isComponentHelper(captures.callable) || isDetachedCallback(captures.callable);
  const owner =
    declaration?.type === 'variable_declarator' ? declaration : captures['definition.function'];
  const kind = captures['hoc.arrow'] ? 'arrow_function' : 'function_expression';
  return isHelperOnlyWrapper(
    owner?.childForFieldName('value'),
    !!captures['hoc.nested'],
    owner?.type === 'pair' ? kind : undefined,
  );
}

// The worker compares raw capture names during its pre-scan. A callable
// with a decoded or inferred key can otherwise leave a second Property.
const skipDuplicateDefinition: NonNullable<LanguageProvider['shouldSkipDefinitionCapture']> = (
  captures,
  label,
) => {
  if (overloadImplementation(captures['definition.method'] ?? captures['definition.function']))
    return true;
  if (label === 'Function') return skipWrapperDefinition(captures);
  if (label !== 'Property') return false;
  const property = captures['definition.property'];
  if (property?.type !== 'pair')
    return !!captures['name.literal'] && !!closureFieldInitializer(property);
  const literal = captures['name.literal'];
  if (literal && literalMethodName(literal) === undefined) return true;
  const value = property.childForFieldName('value');
  if (value?.type === 'parenthesized_expression') {
    const fn = unwrapLiteral(value);
    return (
      !!fn &&
      callableKinds.has(fn.type) &&
      (fn.type === 'function_expression' || !fn.childForFieldName('name')) &&
      !!pairKeyName(property.childForFieldName('key'))
    );
  }
  return (
    !!captures.name?.text.includes('\\') &&
    (value?.type === 'arrow_function' || value?.type === 'function_expression')
  );
};

// Methods of an inline type keep their lexical qualifier. They are
// members of the annotated value, never of the surrounding class.
function inlineTypeQualifier(node: SyntaxNode) {
  if (node.type !== 'object_type') return;
  let annotation = false;
  let binding: SyntaxNode | null = null;
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.type === 'type_annotation') annotation = true;
    if (
      parent.type === 'type_parameter' ||
      parent.type === 'property_signature' ||
      isClassField(parent)
    )
      binding ??= parent.childForFieldName('name');
    if (!CLASS_CONTAINER_TYPES.has(parent.type)) continue;
    // A field or type parameter may declare a member with the same name
    // as a real method. Keep the binding's declaration as its qualifier.
    if (binding) return positionQualifiedCallableName(binding.text, binding.startPosition);
    if (!annotation) return;
    const owner = resolveTsJsEnclosingTypeOwner(parent);
    return owner ? owner.name : undefined;
  }
}

export const BUILT_INS: ReadonlySet<string> = new Set([
  'console',
  'log',
  'warn',
  'error',
  'info',
  'debug',
  'setTimeout',
  'setInterval',
  'clearTimeout',
  'clearInterval',
  'parseInt',
  'parseFloat',
  'isNaN',
  'isFinite',
  'encodeURI',
  'decodeURI',
  'encodeURIComponent',
  'decodeURIComponent',
  'JSON',
  'parse',
  'stringify',
  'Object',
  'Array',
  'String',
  'Number',
  'Boolean',
  'Symbol',
  'BigInt',
  'Map',
  'Set',
  'WeakMap',
  'WeakSet',
  'Promise',
  'resolve',
  'reject',
  'then',
  'catch',
  'finally',
  'Math',
  'Date',
  'RegExp',
  'Error',
  'require',
  'import',
  'export',
  'fetch',
  'Response',
  'Request',
  'useState',
  'useEffect',
  'useCallback',
  'useMemo',
  'useRef',
  'useContext',
  'useReducer',
  'useLayoutEffect',
  'useImperativeHandle',
  'useDebugValue',
  'createElement',
  'createContext',
  'createRef',
  'forwardRef',
  'memo',
  'lazy',
  'map',
  'filter',
  'reduce',
  'forEach',
  'find',
  'findIndex',
  'some',
  'every',
  'includes',
  'indexOf',
  'slice',
  'splice',
  'concat',
  'join',
  'split',
  'push',
  'pop',
  'shift',
  'unshift',
  'sort',
  'reverse',
  'keys',
  'values',
  'entries',
  'assign',
  'freeze',
  'seal',
  'hasOwnProperty',
  'toString',
  'valueOf',
]);

/**
 * Runtime globals used to classify receiver chains and guard property
 * dispatch. An unshadowed `Promise.all` belongs to the runtime even when
 * a program function is registered under `all`.
 *
 * Keep callee names such as `useState`, `memo` and `forEach` in `BUILT_INS`
 * alone. Common application names like `location` and `history` are covered
 * when reached through `window`.
 */
export const EXTERNAL_RECEIVER_NAMES: ReadonlySet<string> = new Set([
  // Browser host.
  'window',
  'document',
  'navigator',
  'localStorage',
  'sessionStorage',
  // Node host.
  'process',
  'Buffer',
  // ECMAScript. `Reflect` is a receiver only: kept out of `BUILT_INS` so a
  // program callable named `Reflect` still gets its call-result type.
  'Reflect',
  // A qualified host result can be opaque even when other host methods
  // return their original arguments.
  'Reflect.get',
  'Proxy',
  'eval',
  'Object',
  'Array',
  'ReadonlyArray',
  'ReadonlyMap',
  'ReadonlySet',
  'String',
  'Number',
  'Boolean',
  'Symbol',
  'BigInt',
  'Map',
  'Set',
  'WeakMap',
  'WeakSet',
  'Promise',
  'Math',
  'Date',
  'RegExp',
  'Error',
  'JSON',
  // The console every browser and Node supplies.
  'console',
]);

/**
 * Non-arrow functions own `this` (#2701). An object method also has its own
 * home object for `super`, even when nested inside a derived class method.
 */
const TS_OWNED_RECEIVERS: ReadonlySet<string> = new Set(['this']);
const OBJECT_METHOD_RECEIVERS: ReadonlySet<string> = new Set(['this', 'super']);

const tsScopeOwnsReceivers = (match: CaptureMatch): ReadonlySet<string> | undefined => {
  if (match['@receiver-owner.super']) return OBJECT_METHOD_RECEIVERS;
  return match['@receiver-owner.this'] === undefined ? undefined : TS_OWNED_RECEIVERS;
};

// Keyed by tree, not ParsedFile: workers retain ParsedFiles for the whole chunk,
// while a file's tree, and with it this AST-holding context, is released per file.
const httpContexts = new WeakMap<
  Parser.Tree,
  { parsedFile: ParsedFile; lineOffset: number; context: FetchWrapperContext }
>();
function httpContext(
  tree: Parser.Tree,
  parsedFile: ParsedFile,
  lineOffset: number,
): FetchWrapperContext {
  const cached = httpContexts.get(tree);
  if (cached?.parsedFile === parsedFile && cached.lineOffset === lineOffset) return cached.context;
  const context = createFetchWrapperContext(tree, parsedFile, lineOffset, {
    base: fetchMountBase,
    method: fetchRequestMethod,
  });
  httpContexts.set(tree, { parsedFile, lineOffset, context });
  return context;
}
const httpExtraction = {
  snapshotDependencies,
  extractTransportRequest: (
    tree: Parser.Tree,
    parsed: ParsedFile,
    lineOffset: number,
    root: Parser.SyntaxNode,
    argument?: Parser.SyntaxNode,
  ) => browserRequest(root, argument, httpContext(tree, parsed, lineOffset).bindings),
  fetchMountEvidence: (
    tree: Parser.Tree,
    parsed: ParsedFile,
    lineOffset: number,
    call: Parser.SyntaxNode,
    argument: Parser.SyntaxNode,
  ) => httpContext(tree, parsed, lineOffset).requestEvidence(call, argument),
  extractRouteFacts: (
    tree: Parser.Tree,
    parsedFile: ParsedFile,
    lineOffset: number,
    locations?: RequestLocations,
  ) => {
    const http = httpContext(tree, parsedFile, lineOffset);
    const facts = extractFrameworkRouteFacts(
      tree,
      parsedFile,
      lineOffset,
      http.bindings,
      locations,
    );
    const nest = extractNestInheritanceFacts(
      tree,
      parsedFile.filePath,
      parsedFile.parsedImports,
      lineOffset,
      http.bindings,
    );
    // One payload per file, so JS, TS and TSX stay one fact family.
    const mini = http.miniProgram();
    return !mini && !nest ? facts : { ...facts, ...(nest && { nest }), ...(mini && { mini }) };
  },
  extractFetchWrapperCalls: (tree: Parser.Tree, parsedFile: ParsedFile, lineOffset: number) =>
    httpContext(tree, parsedFile, lineOffset).calls(),
  extractFetchWrapperReexports: (tree: Parser.Tree, parsedFile: ParsedFile, lineOffset: number) =>
    httpContext(tree, parsedFile, lineOffset).reexports(true),
  extractFetchUrlBase: (url: Parser.SyntaxNode, parsedFile: ParsedFile, lineOffset: number) =>
    httpContext(url.tree, parsedFile, lineOffset).urlBase(url, true),
  extractFetchUrlConstants: (tree: Parser.Tree, parsedFile: ParsedFile, lineOffset: number) =>
    httpContext(tree, parsedFile, lineOffset).urlConstants(true),
  extractFetchWrapperFacts: (
    definition: Parser.SyntaxNode,
    name: Parser.SyntaxNode | undefined,
    parsedFile: ParsedFile,
    lineOffset: number,
  ) => httpContext(definition.tree, parsedFile, lineOffset).facts(definition, name),
};

export const typescriptProvider = defineLanguage({
  isAssignmentOwnerShadowed: isSymbolShadowed,
  socketIoEndpoints: findTypeScriptEndpoints,
  id: SupportedLanguages.TypeScript,
  recoverParseTree: recoverJsTsSyntax,
  rename: typescriptRenameProvider,
  extensions: ['.ts', '.tsx', '.mts', '.cts'],
  isResolutionConfigFile: isJsResolutionConfigFile,
  readResolutionConfigFiles: jsResolutionConfigFilesRead,
  ...shebangClassifier(/^(ts-node|tsx)$/),
  entryPointPatterns: [/^use[A-Z]/],
  astFrameworkPatterns: [
    {
      framework: 'nestjs',
      entryPointMultiplier: 3.2,
      reason: 'nestjs-decorator',
      patterns: ['@Controller', '@Get', '@Post', '@Put', '@Delete', '@Patch'],
    },
    {
      framework: 'expo-router',
      entryPointMultiplier: 2.5,
      reason: 'expo-router-navigation',
      patterns: [
        'router.push',
        'router.replace',
        'router.navigate',
        'useRouter',
        'useLocalSearchParams',
        'useSegments',
        'expo-router',
      ],
    },
    {
      framework: 'trpc',
      entryPointMultiplier: 3.0,
      reason: 'trpc-procedure',
      patterns: ['initTRPC', 'createTRPCRouter', '@trpc/server', '@trpc/client'],
    },
  ] satisfies AstFrameworkPatternConfig[],
  treeSitterQueries: TYPESCRIPT_QUERIES,
  compactTreeSitterQuery: {
    source: TYPESCRIPT_QUERIES_WITHOUT_WRAPPED_CALLABLES,
    appliesTo: canSkipWrappedCallables,
  },
  mroStrategy: 'depth-first',
  implementsIsContractOnly: true,
  separateStaticAndInstanceMethods: true,
  typeConfig: typescriptConfig,
  scopeOwnsReceivers: tsScopeOwnsReceivers,
  exportChecker: tsExportChecker,
  callExtractor: createCallExtractor(typescriptCallConfig),
  fieldExtractor: typescriptFieldExtractor,
  methodExtractor: withMergedInterfaceMethodIds(
    createMethodExtractor({
      ...typescriptMethodConfig,
      extractFunctionName: tsExtractFunctionName,
    }),
  ),
  variableExtractor: createVariableExtractor(typescriptVariableConfig),
  shouldSkipDefinitionCapture: skipDuplicateDefinition,
  definitionPropertiesExtractor: extractConvexEndpointProperties,
  classExtractor: createTsJsClassExtractor(typescriptClassConfig),
  resolveContainerTypeOwner: resolveTsJsEnclosingTypeOwner,
  resolveDetachedOwnerName: inlineTypeQualifier,
  // ── JSDoc → description (issue #2270). An exported decl is captured as the
  //    inner declaration; its JSDoc precedes the wrapping `export_statement`. ──
  descriptionExtractor: createLeadingDocDescriptionExtractor({
    wrapperNodeTypes: ['export_statement'],
  }),
  builtInNames: BUILT_INS,
  externalReceiverNames: EXTERNAL_RECEIVER_NAMES,
  isExternalModuleSpecifier: isBuiltin,

  // Member-assignment shapes are not free functions (#2723 follow-up). The
  // capture arrives anchored on the assignment, so the shape is decided from
  // the left-hand side:
  //   - `Foo.prototype.bar = fn` / `this.bar = fn` -> a Method
  //   - a CJS export shadowing a name the module already declares -> no node
  //     at all, since the scope declaration that would reach it is suppressed
  //     too (an orphan `Function` twin beside `class Dup {}` otherwise).
  // Every other `definition.function` capture keeps its default label.
  labelOverride: (functionNode, defaultLabel) =>
    defaultLabel !== 'Function'
      ? defaultLabel
      : functionNode.type === 'assignment_expression'
        ? memberAssignmentLabel(functionNode)
        : defaultLabel,

  // ── RFC #909 Ring 3: scope-based resolution hooks (RFC §5) ──────────
  // TypeScript is the third migration after Python and C#. See
  // ./typescript/index.ts for the full per-hook rationale and the
  // canonical capture vocabulary in ./typescript/query.ts
  // (TYPESCRIPT_SCOPE_QUERY constant).
  emitScopeCaptures: withCommonJsModuleKind(emitTsScopeCaptures),
  collectCaptureSideChannel: collectCommonJsModuleKind,
  // CFG/PDG substrate (#2081 M1) — runs in the worker on a --pdg run.
  cfgVisitor: createTypeScriptCfgVisitor(),
  interpretImport: interpretTsImport,
  interpretTypeBinding: interpretTsTypeBinding,
  elementTypeOf: tsElementType,
  bindingScopeFor: tsBindingScopeFor,
  importOwningScope: tsImportOwningScope,
  // Merge precedence is decided from BindingRef origin + declaration
  // space only. The central finalizer already calls this per (scope,
  // name), so the Scope object itself intentionally does not affect
  // TypeScript declaration merging.
  mergeBindings: (_scope, bindings) => typescriptMergeBindings(bindings),
  receiverBinding: tsReceiverBinding,
  arityCompatibility: typescriptArityCompatibility,
  resolveImportTarget: resolveTsImportTarget,
  // A raw `node:http` server declares its routes by comparing the request path
  // to a literal; nothing else in this pipeline can see that shape. TS and JS
  // share the grammar, so they share the extractor.
  extractDecoratorRoutes: extractJsTsRoutes,
  ...httpExtraction,
  resolveRouteFacts: resolveJsTsRouteFacts,
  resolveRouteMounts: resolveJsTsRouteMounts,
  // Content-based (not AST): tRPC procedure routers are scanned from source text.
  // Path-gate lives here (language provider), not in the shared parse worker.
  extractTextRoutes: extractJsTsTextRoutes,
  extractToolDefinitions,
});

export const javascriptProvider = defineLanguage({
  isAssignmentOwnerShadowed: isSymbolShadowed,
  synthesizeStructureMembers: synthesizeDocMembers,
  socketIoEndpoints: findTypeScriptEndpoints,
  id: SupportedLanguages.JavaScript,
  recoverParseTree: recoverJsTsSyntax,
  rename: typescriptRenameProvider,
  extensions: ['.js', '.jsx', '.mjs', '.cjs'],
  isResolutionConfigFile: isJsResolutionConfigFile,
  readResolutionConfigFiles: jsResolutionConfigFilesRead,
  ...shebangClassifier(/^(node|nodejs)$/),
  entryPointPatterns: [/^use[A-Z]/],
  astFrameworkPatterns: [
    {
      framework: 'nestjs',
      entryPointMultiplier: 3.2,
      reason: 'nestjs-decorator',
      patterns: ['@Controller', '@Get', '@Post', '@Put', '@Delete', '@Patch'],
    },
    {
      framework: 'trpc',
      entryPointMultiplier: 3.0,
      reason: 'trpc-procedure',
      patterns: ['initTRPC', 'createTRPCRouter', '@trpc/server', '@trpc/client'],
    },
    {
      framework: 'expo-router',
      entryPointMultiplier: 2.5,
      reason: 'expo-router-navigation',
      patterns: [
        'router.push',
        'router.replace',
        'router.navigate',
        'useRouter',
        'useLocalSearchParams',
        'useSegments',
        'expo-router',
      ],
    },
  ] satisfies AstFrameworkPatternConfig[],
  treeSitterQueries: JAVASCRIPT_QUERIES,
  separateStaticAndInstanceMethods: true,
  typeConfig: typescriptConfig,
  scopeOwnsReceivers: tsScopeOwnsReceivers,
  exportChecker: tsExportChecker,
  callExtractor: createCallExtractor(javascriptCallConfig),
  fieldExtractor: Object.assign(createFieldExtractor(javascriptConfig), {
    extractLiteralName: typescriptFieldExtractor.extractLiteralName,
  }),
  methodExtractor: withMergedInterfaceMethodIds(
    createMethodExtractor({
      ...javascriptMethodConfig,
      extractParameters: extractJsParameters,
      extractFunctionName: tsExtractFunctionName,
    }),
  ),
  variableExtractor: createVariableExtractor(javascriptVariableConfig),
  shouldSkipDefinitionCapture: skipDuplicateDefinition,
  definitionPropertiesExtractor: extractConvexEndpointProperties,
  classExtractor: createTsJsClassExtractor(javascriptClassConfig),
  resolveContainerTypeOwner: resolveTsJsEnclosingTypeOwner,
  // ── JSDoc → description (issue #2270). An exported decl is captured as the
  //    inner declaration; its JSDoc precedes the wrapping `export_statement`. ──
  descriptionExtractor: createLeadingDocDescriptionExtractor({
    wrapperNodeTypes: ['export_statement'],
  }),
  builtInNames: BUILT_INS,
  externalReceiverNames: EXTERNAL_RECEIVER_NAMES,
  isExternalModuleSpecifier: isBuiltin,

  // Member-assignment shapes — see the TypeScript provider above.
  labelOverride: (functionNode, defaultLabel) =>
    defaultLabel !== 'Function'
      ? defaultLabel
      : functionNode.type === 'assignment_expression'
        ? memberAssignmentLabel(functionNode)
        : defaultLabel,

  // ── RFC #909 Ring 3: scope-based resolution hooks (RFC §5) ──────────
  // JavaScript is the fourth migration after Python, C#, and TypeScript.
  // Hooks are thin wrappers over the TypeScript implementations where
  // semantics are identical; JS-specific additions (CJS require(),
  // JSDoc type bindings) live in ./javascript/captures.ts.
  // See ./javascript/index.ts for the full per-module rationale.
  emitScopeCaptures: withCommonJsModuleKind(emitJsScopeCaptures),
  collectCaptureSideChannel: collectCommonJsModuleKind,
  // CFG/PDG substrate (#2081 M1) — TS and JS share the same grammar family.
  cfgVisitor: createTypeScriptCfgVisitor(),
  interpretImport: interpretJsImport,
  interpretTypeBinding: interpretJsTypeBinding,
  elementTypeOf: jsArrayElementType,
  bindingScopeFor: jsBindingScopeFor,
  importOwningScope: jsImportOwningScope,
  mergeBindings: (_scope, bindings) => jsMergeBindings(bindings),
  receiverBinding: jsReceiverBinding,
  arityCompatibility: jsArityCompatibility,
  // See the TypeScript provider above.
  extractDecoratorRoutes: extractJsTsRoutes,
  ...httpExtraction,
  resolveRouteFacts: resolveJsTsRouteFacts,
  resolveRouteMounts: resolveJsTsRouteMounts,
  // Content-based (not AST): tRPC procedure routers are scanned from source text.
  extractTextRoutes: extractJsTsTextRoutes,
  extractToolDefinitions,
});
