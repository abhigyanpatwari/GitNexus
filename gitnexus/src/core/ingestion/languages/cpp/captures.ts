import { cppMethodConfig } from '../../method-extractors/configs/c-cpp.js';
import { integerLiteralValue, splitIntegerLiteral } from './integer-literal.js';
import { characterLiteralType, stringLiteralElementType } from './string-literal.js';
import { hasExplicitSpecifier } from './explicit-specifier.js';
import { isArithmeticType } from './standard-conversions.js';
import {
  findCppOutOfLineQualifiedDeclarator,
  resolveCppDetachedOwnerName,
  unwrapCppQualifiedNameNode,
} from './detached-member-owner.js';
import type { Capture, CaptureMatch, ParameterTypeClass } from 'gitnexus-shared';
import {
  nodeIfType,
  nodeToCapture,
  sourceRangeKey,
  syntheticCapture,
  type SyntaxNode,
} from '../../utils/ast-helpers.js';
import { climbAncestors } from '../../utils/ancestor-climb.js';
import { cppTypedefOwner } from '../../class-extractors/configs/c-cpp.js';
import { getCppParser, getCppScopeQuery } from './query.js';
import { getTreeSitterBufferSize } from '../../constants.js';
import { ParseTimeoutError, parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { stripUeMacros } from '../../cpp-ue-preprocessor.js';
import { recoverCppMacroPragmas } from './pragma-recovery.js';
import { normalizeQualifiedName } from '../../utils/qualified-name.js';
import { withoutTypeComments } from '../../utils/type-parameters.js';
import { splitCppInclude, splitCppUsingDecl } from './import-decomposer.js';
import {
  classifyCppParameterDeclaration,
  classifyCppDeclaredType,
  computeCppDeclarationArity,
  computeCppCallArity,
  extractCppOperatorCastTargetType,
  findCppOperatorCast,
  normalizeCppParamType,
  templateArgumentsFor,
} from './arity-metadata.js';
import { markCppAnonymousNamespaceRange, markFileLocal } from './file-local-linkage.js';
import {
  cppDependentClassKey,
  markCppDependentBase,
  markCppDependentPackBase,
} from './two-phase-lookup.js';
import {
  markCppAdlSiteArgs,
  markCppAdlSiteNoAdl,
  setCppHeaderCallbacks,
  type CppAdlArgInfo,
} from './adl.js';
import {
  CPP_GLOBAL_NAMESPACE,
  markCppInlineNamespaceRange,
  splitCppQualifiedCallee,
} from './inline-namespaces.js';
import { extractCppTemplateConstraints } from './constraint-extractor.js';
import { captureCppMemberLookupFacts } from './member-lookup.js';
import { captureCppArrowOperators } from './arrow-operators.js';
import { captureCppUnreadPrototypes } from './unread-prototypes.js';
import {
  combineCppCv,
  cppMethodQualifiers,
  setCppImplicitObjects,
  type CppImplicitObject,
  type CppArrowObject,
  type CppImplicitObjectFacts,
  type CppFieldAccess,
  type CppMethodObject,
} from './implicit-object.js';
import {
  captureCppCtadFacts,
  collectCppCtadDeclarations,
  formatMemberOrParamSpelling,
  inferLocalCppCtadTemplateArguments,
} from './ctad.js';
import { CPP_BRACED_INIT_TYPE_PREFIX } from './conversion-rank.js';
import {
  attachCppUsingClaims,
  recordCppUsingDeclaration,
  resetCppUsingDeclarations,
} from './using-bindings.js';
import { logger } from '../../../logger.js';
import { recordCppIndexDeclaration } from './index-declarations.js';
import {
  cppIndexOperand,
  recordCppIndexSpecialization,
  resetCppIndexSpecializations,
} from './index-operand.js';
import { synthesizeReceiverChainCapture } from '../../utils/receiver-chain-captures.js';
import { encodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import {
  synthesizeCallableFlowCaptures,
  type CallableCaptureSignature,
} from '../../utils/callable-flow-captures.js';

const CALLABLE_PASS_THROUGH =
  /^(?:(?:::)?std::(?:forward|move|function)|(?:static|const|dynamic|reinterpret)_cast)\b/;

const CPP_CALLABLE_CAPTURE_OPTIONS = {
  functionNodeTypes: new Set(['function_definition', 'lambda_expression']),
  callNodeTypes: new Set(['call_expression']),
  parameterListNodeTypes: new Set(['parameter_list', 'argument_list']),
  parameterNodeTypes: new Set(['parameter_declaration', 'optional_parameter_declaration']),
  bindingNodeTypes: new Set(['init_declarator']),
  assignmentNodeTypes: new Set(['assignment_expression']),
  identifierNodeTypes: new Set([
    'identifier',
    'field_identifier',
    'type_identifier',
    'namespace_identifier',
  ]),
  callableSignatureDeclarationNodeTypes: new Set([
    'declaration',
    'field_declaration',
    'parameter_declaration',
    'optional_parameter_declaration',
  ]),
  callableReferenceNodeTypes: new Set(['qualified_identifier']),
  emitCanonicalInvokeReference: true,
  memberPointerOperators: new Set(['.*', '->*']),
  memberPointerParts: (node: SyntaxNode) => cppRecoveredMemberPointerParts(node),
  parameterPassingMode: (parameter: SyntaxNode) => cppOutermostPassingMode(parameter),
  isTrueReferenceBinding: (_container: SyntaxNode, destination: SyntaxNode) =>
    cppContainsNodeType(destination, 'reference_declarator'),
  expectedSignature: (container: SyntaxNode, destination: SyntaxNode) =>
    cppFunctionDeclaratorSignature(destination) ?? cppFunctionDeclaratorSignature(container),
  normalizeQualifiedName: (raw: string) => raw.replaceAll('::', '.'),
  returnsItsCallable: (node: SyntaxNode) =>
    CALLABLE_PASS_THROUGH.test(node.childForFieldName('function')?.text ?? ''),
} as const;

/**
 * Passing mode from the parameter's OUTERMOST declarator chain only. A deep
 * subtree scan inverted copy vs alias: `void reg(void (*cb)(int& out))` has a
 * `reference_declarator` inside the nested parameter list, but `cb` itself is
 * a by-value pointer copy — classifying it 'reference' made the solver
 * back-propagate formal targets into every caller's argument cell (#2522
 * review, M5). The chain walk never descends into nested parameter lists.
 */
function cppOutermostPassingMode(parameter: SyntaxNode): 'reference' | 'pointer' | 'value' {
  let sawReference = false;
  let sawPointer = false;
  let node: SyntaxNode | null = parameter.childForFieldName('declarator') ?? null;
  const visited = new Set<number>();
  while (node !== null && !visited.has(node.id)) {
    visited.add(node.id);
    if (node.type === 'reference_declarator' || node.type === 'abstract_reference_declarator') {
      // A reference ANYWHERE on the chain aliases the caller's storage —
      // `void (*&cb)(int)` is a reference to pointer, i.e. an alias.
      sawReference = true;
    } else if (node.type === 'pointer_declarator' || node.type === 'abstract_pointer_declarator') {
      sawPointer = true;
    }
    const next: SyntaxNode | null = node.childForFieldName('declarator');
    if (next !== null) {
      node = next;
      continue;
    }
    if (node.type === 'parenthesized_declarator') {
      node =
        node.namedChildren.find(
          (child): child is SyntaxNode => child !== null && child.type.includes('declarator'),
        ) ?? null;
      continue;
    }
    break;
  }
  return sawReference ? 'reference' : sawPointer ? 'pointer' : 'value';
}

function cppRecoveredMemberPointerParts(
  node: SyntaxNode,
): { receiver: SyntaxNode; member: SyntaxNode; operator: string } | undefined {
  if (!node.type.includes('parenthesized')) return undefined;
  const recovered = node.namedChildren.find(
    (child): child is SyntaxNode => child !== null && child.type === 'ERROR',
  );
  if (recovered === undefined) return undefined;
  const operator = recovered.children.find((child) => child !== null && child.text === '->*');
  const sibling = node.namedChildren.find(
    (child): child is SyntaxNode => child !== null && child.id !== recovered.id,
  );
  const errIdentifier = recovered.namedChildren.find(
    (child): child is SyntaxNode => child !== null,
  );
  if (operator === undefined || sibling === undefined || errIdentifier === undefined) {
    return undefined;
  }
  // tree-sitter's error recovery groups `(obj->*ptr)` two ways depending on
  // recovery cost (identifier lengths!): either `[identifier, ERROR "->*m"]`
  // or `[ERROR "obj->*", identifier]`. Disambiguate by token order INSIDE the
  // ERROR: an identifier BEFORE `->*` is the receiver (the sibling is the
  // pointer/member); an identifier AFTER `->*` is the member (the sibling is
  // the receiver). Assuming one fixed grouping swapped the roles and silently
  // dropped the call site (#2522 review, H2).
  if (errIdentifier.startIndex < operator.startIndex) {
    return { receiver: errIdentifier, member: sibling, operator: operator.text };
  }
  return { receiver: sibling, member: errIdentifier, operator: operator.text };
}

/**
 * Per-file wall-clock budget for the capture-emit loop (#2432). A worker
 * thread stuck in this loop cannot be terminated safely (terminating a
 * thread mid-N-API call aborts the whole process with Napi::Error), so the
 * loop must bound itself: on breach we return the captures accumulated so
 * far with a warning — degraded coverage for one file, never a crash or a
 * thrown error (a throw here would make the language-group catch drop every
 * remaining file in the batch).
 *
 * `GITNEXUS_CPP_CAPTURE_BUDGET_MS`: unset/invalid/negative → 20000; explicit
 * 0 → expires immediately (deterministic test hook).
 */
const CPP_CAPTURE_BUDGET_DEFAULT_MS = 20_000;

function cppCaptureBudgetMs(): number {
  const raw = process.env.GITNEXUS_CPP_CAPTURE_BUDGET_MS;
  if (raw === undefined || raw === '') return CPP_CAPTURE_BUDGET_DEFAULT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : CPP_CAPTURE_BUDGET_DEFAULT_MS;
}

function recoveryClosingAngle(recovery: SyntaxNode): SyntaxNode | null {
  const closer = recovery.lastChild;
  if (closer?.type === '>') return closer;
  // A trailing formal may be parsed as the function's return type, with
  // the closing angle in a separate error immediately after that type.
  const next = recovery.nextNamedSibling;
  const error = next?.type === 'function_definition' ? next.child(1) : null;
  return error?.type === 'ERROR' && error.childCount === 1 ? error.firstChild : null;
}

function validRecoveredHeader(header: string, node: SyntaxNode, recovery: SyntaxNode): boolean {
  // >= and <= have the same precedence and length. Change only confirmed
  // operator tokens, then ask the grammar to verify the complete parameter list.
  const chars = header.split('');
  chars[node.endIndex - node.startIndex - 1] = '<';
  for (const comparison of recovery.descendantsOfType('>=')) {
    chars[comparison.startIndex - node.startIndex] = '<';
  }
  const checked = chars.join('');
  const probe = 'template' + checked + ' struct Probe {};';
  try {
    const root = parseSourceSafe(getCppParser(), probe, undefined, {
      bufferSize: getTreeSitterBufferSize(probe),
    }).rootNode;
    return (
      !root.hasError && root.firstNamedChild?.childForFieldName('parameters')?.text === checked
    );
  } catch (error) {
    if (error instanceof ParseTimeoutError) return false;
    throw error;
  }
}

/** The grammar can split >= across its closing angle and an adjacent ERROR. */
function cppTypeParameterCapture(node: SyntaxNode, source: string, existing?: Capture): Capture {
  const capture = existing ?? nodeToCapture('@declaration.type-parameters', node);
  const recovery = node.nextSibling;
  if (
    recovery?.type !== 'ERROR' ||
    recovery.startIndex !== node.endIndex ||
    recovery.firstChild?.type !== '='
  )
    return capture;
  const last = node.lastNamedChild;
  if (last?.type !== 'optional_parameter_declaration') return capture;
  const equals = last.children.find((child) => child.type === '=');
  if (!equals) return capture;

  const closer = recoveryClosingAngle(recovery);
  if (node.lastChild?.type === '>' && closer?.type === '>') {
    const header = source.slice(node.startIndex, closer.endIndex);
    if (header.startsWith(capture.text + '=') && validRecoveredHeader(header, node, recovery)) {
      return {
        ...capture,
        text: header,
        range: {
          ...capture.range,
          endLine: closer.endPosition.row + 1,
          endCol: closer.endPosition.column,
        },
      };
    }
  }
  // The grammar could not verify the remaining text. Keep all complete
  // preceding formals and the last name without assigning it a partial default.
  return { ...capture, text: capture.text.slice(0, equals.startIndex - node.startIndex) + '>' };
}

const objectTypes = new Set(['type_identifier', 'qualified_identifier', 'template_type']);

function objectQualifiers(declaration: SyntaxNode, object: boolean) {
  return declaration.namedChildren
    .filter((node) => node.type === 'type_qualifier')
    .map((node) => (object && node.text === 'constexpr' ? 'const' : node.text))
    .filter((word) => word === 'const' || word === 'volatile');
}

/** Object cv-qualifiers sit beside the type node. Keep them for overload
 * resolution without qualifying the name used by ordinary class lookup. */
function preserveCppObjectQualifiers(
  grouped: Record<string, Capture>,
  type: SyntaxNode | undefined,
  declarator: SyntaxNode | null | undefined,
): void {
  const pointerChain = declarator?.type === 'pointer_declarator';
  if (!type?.parent || (!pointerChain && !objectTypes.has(type.type))) return;
  const declaration = type.parent;
  if (declaration.childForFieldName('type')?.id !== type.id) return;
  // In `auto p = new T` and `auto p = factory()`, the star belongs to
  // the expression or the function result, outside p's declarator.
  // Follow the captured name. In `T *p(), v();` only p returns a pointer.
  const pointerResult =
    declaration.type === 'new_expression' ||
    (grouped['@type-binding.return'] !== undefined &&
      declarator?.parent?.type === 'pointer_declarator');
  const cv = objectQualifiers(declaration, !pointerChain && !pointerResult);
  if (cv.length || pointerResult)
    grouped['@type-binding.declared-spelling'] = syntheticCapture(
      '@type-binding.declared-spelling',
      type,
      [...cv, type.text].join(' ') + (pointerResult ? '*' : ''),
    );
}

/** Preserve the pointee and intermediate pointer qualifiers. Ignore
 * top-level cv for the by-value key. */
function bindCppPointerChain(
  grouped: Record<string, Capture>,
  inner: SyntaxNode,
  type: SyntaxNode,
): boolean {
  let spelling = grouped['@type-binding.declared-spelling']?.text ?? type.text;
  let node: SyntaxNode | null = inner;
  while (node?.type === 'pointer_declarator') {
    spelling += '*';
    const next = node.childForFieldName('declarator');
    if (next?.type === 'pointer_declarator') {
      for (const child of node.namedChildren) {
        if (child.type === 'type_qualifier') spelling += ' ' + child.text;
      }
    }
    node = next;
  }
  if (node?.type !== 'identifier' && node?.type !== 'field_identifier') return false;
  grouped['@type-binding.name'] = nodeToCapture('@type-binding.name', node);
  grouped['@type-binding.declared-spelling'] = syntheticCapture(
    '@type-binding.declared-spelling',
    type,
    spelling,
  );
  return true;
}

// Tree-sitter can parse Flag<n < limit>::run() as a comparison
// against n<limit>::run(). A visible variable n cannot be a template.
// Respect a genuine comparison when the left operand is itself a value.
function recoverAliasComparison(
  nodes: Record<string, SyntaxNode>,
  grouped: Record<string, Capture>,
): void {
  const call = nodes['@reference.call.qualified'];
  const receiver = nodes['@reference.receiver'];
  if (!call || receiver?.type !== 'template_type') return;
  const expression = call.parent;
  if (
    expression?.type !== 'binary_expression' ||
    expression.childForFieldName('operator')?.type !== '<'
  )
    return;
  if (expression.childForFieldName('right')?.id !== call.id) return;
  const left = expression.childForFieldName('left');
  const operand = receiver.childForFieldName('name');
  if (left?.type !== 'identifier' || !operand) return;
  if (!lookupCppVariableDeclarator(operand) || lookupCppVariableDeclarator(left)) return;
  const anchor = nodeToCapture('@reference.call.qualified', expression);
  const original = grouped['@reference.receiver'];
  grouped[anchor.name] = anchor;
  grouped['@reference.receiver'] = {
    ...original,
    text: anchor.text.slice(0, receiver.endIndex - expression.startIndex),
    range: {
      ...original.range,
      startLine: anchor.range.startLine,
      startCol: anchor.range.startCol,
    },
  };
}

// A template-id can appear in a type or requirement without calling the
// method. The grammar parses the noexcept operator as a call expression.
function unevaluatedAt(ancestor: SyntaxNode): boolean | undefined {
  switch (ancestor.type) {
    case 'compound_statement':
      return false;
    case 'decltype':
    case 'sizeof_expression':
    case 'noexcept':
    case 'requires_expression':
      return true;
    case 'call_expression':
      return ancestor.childForFieldName('function')?.text === 'noexcept' || undefined;
    default:
      return undefined;
  }
}

/** When `run` may hold a callback, the shared callable capture reports ::run() as an
 * ordinary call. The query has already reported it as a qualified one. */
function repeatsGlobalCall(match: CaptureMatch): boolean {
  const call = match['@reference.call.free']?.text;
  return call !== undefined && /^::\s*[^\s:<(]+\s*\(/.test(call);
}

/** The qualifier of a call. In ::run() it is the global namespace, which has no node. */
function captureCppQualifier(
  callee: SyntaxNode,
  terminal: SyntaxNode | null,
  nodeMap: Record<string, SyntaxNode>,
  grouped: Record<string, Capture>,
): boolean {
  const tag = '@reference.receiver';
  const receiver = terminal?.parent?.childForFieldName('scope');
  if (receiver) {
    nodeMap[tag] = receiver;
    grouped[tag] = nodeToCapture(tag, receiver);
    return true;
  }
  if (!callee.text.startsWith('::')) return false;
  grouped[tag] = syntheticCapture(tag, callee, CPP_GLOBAL_NAMESPACE);
  return true;
}

/** Keep the written path for namespace lookup and the terminal receiver
 * for class and base lookup. Definitions keep their whole owning scope. */
function captureCppQualifiedName(
  nodeMap: Record<string, SyntaxNode>,
  grouped: Record<string, Capture>,
  unevaluated: Map<number, boolean>,
): boolean {
  const callee = nodeMap['@reference.qualified-name'];
  if (callee) {
    const terminal = unwrapCppQualifiedNameNode(callee);
    const name =
      terminal?.type === 'template_function' || terminal?.type === 'template_method'
        ? terminal.childForFieldName('name')
        : terminal;
    const member = nodeMap['@reference.call.member'];
    if (member && climbAncestors(member, unevaluated, unevaluatedAt, false)) return false;
    if (name?.type !== (member ? 'field_identifier' : 'identifier')) return false;
    nodeMap['@reference.name'] = name;
    grouped['@reference.name'] = nodeToCapture('@reference.name', name);
    // In p->Key::run() the receiver is p. Key qualifies the member.
    if (!member && !captureCppQualifier(callee, terminal, nodeMap, grouped)) return false;
  }
  const candidate = nodeMap['@declaration.qualified-candidate'];
  return !candidate || captureCppQualifiedDeclaration(candidate, nodeMap, grouped);
}

function captureCppQualifiedDeclaration(
  candidate: SyntaxNode,
  nodeMap: Record<string, SyntaxNode>,
  grouped: Record<string, Capture>,
): boolean {
  const owner = resolveCppDetachedOwnerName(candidate);
  if (!owner) return false;
  const qualified = findCppOutOfLineQualifiedDeclarator(candidate);
  if (!qualified) return false;
  const name = unwrapCppQualifiedNameNode(qualified);
  if (!name) return false;
  nodeMap['@declaration.method'] = candidate;
  nodeMap['@declaration.name'] = name;
  grouped['@declaration.method'] = nodeToCapture('@declaration.method', candidate);
  grouped['@declaration.name'] = nodeToCapture('@declaration.name', name);
  grouped['@declaration.qualified_name'] = syntheticCapture(
    '@declaration.qualified_name',
    qualified,
    owner + '.' + name.text,
  );
  return true;
}

function cppScopeMatches(root: SyntaxNode, filePath: string) {
  const matches = getCppScopeQuery().matches(root);
  const completed = captureCppMemberLookupFacts(root, filePath);
  captureCppUnreadPrototypes(root, filePath);
  captureCppArrowOperators(root, filePath);
  if (!completed.size) return matches;
  return matches.filter(
    ({ captures }) =>
      !captures.some(
        ({ name, node }) =>
          (name === 'declaration.class' || name === 'declaration.struct') && completed.has(node.id),
      ),
  );
}

export function emitCppScopeCaptures(
  sourceText: string,
  filePath: string,
  cachedTree?: unknown,
): readonly CaptureMatch[] {
  let tree = cachedTree as ReturnType<ReturnType<typeof getCppParser>['parse']> | undefined;
  if (tree === undefined) {
    // Idempotent re-application: `extractParsedFile` already preprocesses, but
    // direct emitter callers (benchmarks, capture goldens) must see the same
    // program the pipeline does.
    const parseText = stripUeMacros(sourceText);
    tree = parseSourceSafe(getCppParser(), parseText, undefined, {
      bufferSize: getTreeSitterBufferSize(parseText),
    });
    tree = recoverCppMacroPragmas(tree, parseText);
  }

  const rawMatches = cppScopeMatches(tree.rootNode, filePath);
  const out: CaptureMatch[] = [];
  const objectFacts: CppImplicitObjectFacts = { methods: {}, receivers: {} };
  resetCppUsingDeclarations(filePath);
  resetCppIndexSpecializations(filePath);

  // #2432: reset the per-file lookup index. The identifier-argument type
  // lookups below used to re-walk the AST per identifier (full-tree DFS in
  // isKnownEnumName, per-scope declaration scans) — O(calls × args × treeSize)
  // per file, 151s on a 194KB file that parses in 46ms. The index makes each
  // lookup O(1) after a single lazily-built pass.
  const ctad = collectCppCtadDeclarations(tree.rootNode);
  resetCppFileLookupIndex(ctad.templates);

  const typedefBases = new Map<number, string>();
  const unevaluated = new Map<number, boolean>();

  // #2432: per-file deadline for the loop below (see cppCaptureBudgetMs).
  // Checked every 64 matches — post-index a single iteration is microseconds,
  // so the check granularity costs nothing and bounds the drift past the
  // deadline to well under a second.
  const budgetMs = cppCaptureBudgetMs();
  const deadline = Date.now() + budgetMs;
  let matchIndex = 0;

  for (const m of rawMatches) {
    if ((matchIndex++ & 63) === 0 && Date.now() >= deadline) {
      logger.warn(
        { filePath, budgetMs, processedMatches: matchIndex - 1, totalMatches: rawMatches.length },
        `C++ capture extraction exceeded its ${budgetMs}ms budget for ${filePath}; returning partial captures for this file (#2432).`,
      );
      break;
    }
    const grouped: Record<string, Capture> = {};
    // Parallel tag -> captured SyntaxNode map. The tree-sitter query already
    // hands us each matched node as `c.node`, so anchors resolve via a
    // type-guarded lookup (`nodeIfType`) instead of re-deriving them with
    // `findNodeAtRange(tree.rootNode, ...)` per match — the
    // O(matches × rootChildren) root-walk fixed for go #1848 / python #1918 /
    // rust/csharp #1915 / java, mirrored here for C++ (#1951). Each C++
    // scope-query anchor used below captures directly ON the node the old
    // root-walk re-derived (verified against CPP_SCOPE_QUERY in query.ts and a
    // real-parse AST probe), so the type check is exact.
    const nodeMap: Record<string, SyntaxNode> = {};
    for (const c of m.captures) {
      const tag = '@' + c.name;
      if (tag.startsWith('@_')) continue;
      nodeMap[tag] = c.node;
      if (tag !== '@declaration.qualified-candidate') grouped[tag] = nodeToCapture(tag, c.node);
    }
    recordCppIndexDeclaration(nodeMap, filePath);
    recordCppIndexSpecialization(nodeMap['@scope.class'], filePath);
    if (!captureCppQualifiedName(nodeMap, grouped, unevaluated)) continue;
    recoverAliasComparison(nodeMap, grouped);

    if (Object.keys(grouped).length === 0) continue;

    if (grouped['@import.namespace-alias'] !== undefined) {
      recordCppUsingDeclaration(filePath, grouped);
      continue;
    }

    // ── Handle #include statements ──────────────────────────────────
    // `@import.statement` is captured directly on the `preproc_include` node.
    if (grouped['@import.statement'] !== undefined) {
      const includeNode = nodeIfType(nodeMap['@import.statement'], 'preproc_include');
      if (includeNode !== null) {
        const split = splitCppInclude(includeNode);
        if (split !== null) {
          out.push(split);
          continue;
        }
      }
    }

    // A prototype and its definition need the same template parameter names
    // and defaults when the return type names one of those parameters.
    const callable =
      nodeMap['@declaration.function'] ??
      nodeIfType(nodeMap['@declaration.method'], 'function_definition');
    const template = (callable ?? nodeMap['@declaration.union'] ?? nodeMap['@declaration.typedef'])
      ?.parent;
    const parameters =
      template?.type === 'template_declaration'
        ? template.childForFieldName('parameters')
        : nodeMap['@declaration.type-parameters'];
    if (parameters) {
      grouped['@declaration.type-parameters'] = cppTypeParameterCapture(
        parameters,
        sourceText,
        grouped['@declaration.type-parameters'],
      );
    }

    // ── Handle using declarations (using namespace / using name) ────
    // `@import.using-decl` is captured directly on the `using_declaration` node.
    if (grouped['@import.using-decl'] !== undefined) {
      const usingNode = nodeIfType(nodeMap['@import.using-decl'], 'using_declaration');
      if (usingNode !== null) {
        const split = splitCppUsingDecl(usingNode);
        if (split !== null) {
          recordCppUsingDeclaration(filePath, split);
          out.push(split);
          continue;
        }
      }
    }

    if (
      grouped['@declaration.typedef'] &&
      !preserveIndirectTypedef(grouped, nodeMap, typedefBases)
    ) {
      continue;
    }

    // ── Enrich function/method declarations with arity metadata ─────
    // `@declaration.function` / `@declaration.method` capture directly on the
    // `function_definition` (definitions/templates), `declaration` (free/
    // constructor prototypes), or `field_declaration` (class-body method
    // prototypes) node — the node the old findNodeAtRange re-derived.
    const declAnchorNode = nodeMap['@declaration.function'] ?? nodeMap['@declaration.method'];
    if (declAnchorNode !== undefined) {
      const fnNode = nodeIfType(
        declAnchorNode,
        'function_definition',
        'declaration',
        'field_declaration',
      );
      if (fnNode !== null) {
        const explicit = hasExplicitSpecifier(fnNode);
        recordCppMethodObject(fnNode, explicit, grouped, objectFacts);
        const matched = selectedFunctionDeclarator(fnNode, nodeMap['@declaration.name']);
        Object.assign(grouped, laterDeclaratorPosition(fnNode, matched));
        const arity = computeCppDeclarationArity(matched ?? fnNode);
        if (arity.parameterCount !== undefined) {
          grouped['@declaration.parameter-count'] = syntheticCapture(
            '@declaration.parameter-count',
            fnNode,
            String(arity.parameterCount),
          );
        }
        if (arity.requiredParameterCount !== undefined) {
          grouped['@declaration.required-parameter-count'] = syntheticCapture(
            '@declaration.required-parameter-count',
            fnNode,
            String(arity.requiredParameterCount),
          );
        }
        if (arity.parameterTypes !== undefined) {
          grouped['@declaration.parameter-types'] = syntheticCapture(
            '@declaration.parameter-types',
            fnNode,
            JSON.stringify(arity.parameterTypes),
          );
        }
        if (arity.parameterTypeClasses !== undefined) {
          grouped['@declaration.parameter-type-classes'] = syntheticCapture(
            '@declaration.parameter-type-classes',
            fnNode,
            JSON.stringify(
              arity.parameterTypeClasses.map((shape) => {
                if (shape.base !== 'string' || shape.typeIdentity) return shape;
                const identity = visibleClassSpelling(fnNode, 'string');
                return identity ? { ...shape, typeIdentity: identity } : shape;
              }),
            ),
          );
        }
        const returnType = extractCppDeclarationReturnType(fnNode, matched);
        if (returnType !== undefined) {
          grouped['@declaration.return-type'] = syntheticCapture(
            '@declaration.return-type',
            fnNode,
            returnType,
          );
        }
        if (explicit === true) {
          grouped['@declaration.is-explicit'] = syntheticCapture(
            '@declaration.is-explicit',
            fnNode,
            'true',
          );
        }
        if (hasDeletedMethodClause(fnNode, grouped['@declaration.name']?.text)) {
          grouped['@declaration.is-deleted'] = syntheticCapture(
            '@declaration.is-deleted',
            fnNode,
            'true',
          );
        }

        // Detect static storage class (file-local linkage)
        if (hasStaticStorageClass(fnNode)) {
          const nameText = grouped['@declaration.name']?.text;
          if (nameText !== undefined) {
            markFileLocal(filePath, nameText);
          }
        }

        // Detect anonymous namespace (file-local linkage)
        if (isInsideAnonymousNamespace(fnNode)) {
          const nameText = grouped['@declaration.name']?.text;
          if (nameText !== undefined) {
            markFileLocal(filePath, nameText);
          }
        }

        // SFINAE / `requires`-clause aware constraints for overload
        // narrowing (issue #1579). Walk from the enclosing
        // `template_declaration` — not the inner `function_definition` —
        // so inline method templates (`template<...> class C { template<...> void f(); }`)
        // pick up the correct outer constraint scope.
        const templateDecl = findEnclosingTemplateDeclaration(fnNode);
        if (templateDecl !== null) {
          const funcDeclarator = findFunctionDeclarator(fnNode);
          const constraints = extractCppTemplateConstraints(templateDecl, funcDeclarator);
          if (constraints !== undefined) {
            grouped['@declaration.template-constraints'] = syntheticCapture(
              '@declaration.template-constraints',
              fnNode,
              JSON.stringify(constraints),
            );
          }
        }
      }
    }

    recordCppFieldAccess(nodeMap, grouped, objectFacts);

    // ── Detect static variables (file-local linkage) ────────────────
    // `@declaration.variable` is captured directly on the `declaration` node.
    if (grouped['@declaration.variable'] !== undefined) {
      const varNode = nodeIfType(nodeMap['@declaration.variable'], 'declaration');
      if (varNode !== null) {
        if (hasStaticStorageClass(varNode) || isInsideAnonymousNamespace(varNode)) {
          const nameText = grouped['@declaration.name']?.text;
          if (nameText !== undefined) {
            markFileLocal(filePath, nameText);
          }
        }
      }
    }

    // ── Enrich call references with arity ───────────────────────────
    // `@reference.call.free` / `.member` capture on the `call_expression` (plain
    // / member / template calls) or on the `binary_expression` (the operator-call
    // patterns: `a + b`, `lhs << rhs`); `@reference.call.qualified` always on the
    // `call_expression`. The captured node IS the node the old findNodeAtRange
    // re-derived (verified against CPP_SCOPE_QUERY + a real-parse probe).
    const callAnchor =
      grouped['@reference.call.free'] ??
      grouped['@reference.call.member'] ??
      grouped['@reference.call.qualified'];
    const callAnchorNode =
      nodeMap['@reference.call.free'] ??
      nodeMap['@reference.call.member'] ??
      nodeMap['@reference.call.qualified'];
    const memberCall = grouped['@reference.call.member'];
    const receiver = nodeMap['@reference.receiver'];
    if (memberCall && receiver) {
      recordCppMemberObject(receiver, memberCall, objectFacts);
      if (receiver.type === 'subscript_expression') captureIndexedFactory(grouped, receiver);
      const owner = temporaryReceiverName(receiver);
      if (owner) grouped['@reference.receiver'] = nodeToCapture('@reference.receiver', owner);
    }
    const operatorAnchor = grouped['@reference.operator'];
    if (operatorAnchor !== undefined) {
      // When `@reference.operator` fires, the co-captured call anchor is the
      // enclosing `binary_expression` itself, so a type guard reproduces the
      // old findNodeAtRange(callAnchor.range, 'binary_expression').
      const operatorNode =
        callAnchorNode !== undefined ? nodeIfType(callAnchorNode, 'binary_expression') : null;
      if (operatorNode !== null && isPrimitiveOnlyBinaryOperator(operatorNode)) continue;
    }
    if (callAnchorNode !== undefined && grouped['@reference.arity'] === undefined) {
      const callNode = nodeIfType(callAnchorNode, 'call_expression', 'binary_expression');
      if (callNode?.type === 'call_expression') {
        grouped['@reference.arity'] = syntheticCapture(
          '@reference.arity',
          callNode,
          String(computeCppCallArity(callNode)),
        );
      } else if (callNode?.type === 'binary_expression') {
        grouped['@reference.arity'] = syntheticCapture(
          '@reference.arity',
          callNode,
          grouped['@reference.call.member'] !== undefined ? '1' : '2',
        );
      }
    }

    if (operatorAnchor !== undefined && grouped['@reference.name'] === undefined) {
      // Synthetic operator names still refer to the written operator token.
      // A translation-unit range makes distinct operators share one identity.
      grouped['@reference.name'] = syntheticCapture(
        '@reference.name',
        nodeMap['@reference.operator']!,
        `operator${operatorAnchor.text}`,
      );
    }

    // ── Enrich constructor calls (new Foo()) with arity ─────────────
    // `@reference.call.constructor` is captured directly on the `new_expression`.
    const ctorCallAnchor = grouped['@reference.call.constructor'];
    const ctorCallAnchorNode = nodeMap['@reference.call.constructor'];
    if (ctorCallAnchor !== undefined && grouped['@reference.arity'] === undefined) {
      const newNode = nodeIfType(ctorCallAnchorNode, 'new_expression');
      if (newNode !== null) {
        grouped['@reference.arity'] = syntheticCapture(
          '@reference.arity',
          newNode,
          String(computeCppCallArity(newNode)),
        );
      }
    }

    // ── Synthesize argument types for overload narrowing ────────────
    // The any-call anchor is either the call/operator anchor (`call_expression`
    // / `binary_expression`) or the constructor anchor (`new_expression`); the
    // captured node IS what the old findNodeAtRange re-derived.
    const anyCallAnchor = callAnchor ?? ctorCallAnchor;
    const anyCallAnchorNode = callAnchorNode ?? ctorCallAnchorNode;
    if (anyCallAnchor !== undefined && grouped['@reference.parameter-types'] === undefined) {
      const cNode = nodeIfType(
        anyCallAnchorNode,
        'call_expression',
        'new_expression',
        'binary_expression',
      );
      if (cNode !== null) {
        const argTypes =
          cNode.type === 'binary_expression'
            ? inferCppBinaryOperatorArgTypes(cNode, grouped['@reference.call.free'] !== undefined)
            : inferCppCallArgTypes(cNode);
        if (argTypes !== undefined && argTypes.length > 0) {
          grouped['@reference.parameter-types'] = syntheticCapture(
            '@reference.parameter-types',
            cNode,
            JSON.stringify(argTypes),
          );
        }
        const argTypeClasses =
          cNode.type === 'binary_expression'
            ? inferCppBinaryOperatorArgTypeClasses(
                cNode,
                grouped['@reference.call.free'] !== undefined,
              )
            : inferCppCallArgTypeClasses(cNode, grouped);
        if (argTypeClasses !== undefined && argTypeClasses.length > 0) {
          grouped['@reference.parameter-type-classes'] = syntheticCapture(
            '@reference.parameter-type-classes',
            cNode,
            JSON.stringify(argTypeClasses),
          );
        }
      }
    }

    // ── Inline namespace detection ──────────────────────────────────
    // `inline namespace v1 { ... }` — tree-sitter-cpp exposes the
    // `inline` keyword as a child of `namespace_definition`. Record the
    // namespace's source range so `populateCppInlineNamespaceScopes`
    // (during populateOwners) can match it back to the corresponding
    // Namespace scope.
    // `@declaration.namespace` fires only for NAMED namespaces (the query
    // requires a `name: (namespace_identifier)` child). Use the unconditional
    // `@scope.namespace` capture so the anonymous-namespace branch also runs.
    // `@declaration.namespace` and `@scope.namespace` both capture directly on
    // the `namespace_definition` node.
    const namespaceScopeAnchorNode =
      nodeMap['@declaration.namespace'] ?? nodeMap['@scope.namespace'];
    if (namespaceScopeAnchorNode !== undefined) {
      const nsNode = nodeIfType(namespaceScopeAnchorNode, 'namespace_definition');
      if (nsNode !== null) {
        // Range coords stored in the shared Range shape use 1-based
        // line numbers (see `ast-helpers.ts` rangeForNode where
        // `startPosition.row + 1` is applied). Match that convention so
        // the populators can join against `Scope.range`.
        const nsRange = {
          startLine: nsNode.startPosition.row + 1,
          startCol: nsNode.startPosition.column,
          endLine: nsNode.endPosition.row + 1,
          endCol: nsNode.endPosition.column,
        };
        if (isInlineNamespace(nsNode)) {
          markCppInlineNamespaceRange(filePath, nsRange);
        }
        // Anonymous namespace: `namespace_definition` with no `name` field.
        // Recorded so `expandCppWildcardNames` can propagate its members
        // to including TUs even though their names are also `markFileLocal`'d
        // (which blocks the global free-call fallback's cross-file path).
        if ((nsNode.childForFieldName?.('name') ?? null) === null) {
          markCppAnonymousNamespaceRange(filePath, nsRange);
        }
      }
    }

    // ── ADL (Koenig lookup) per-site recording ──────────────────────
    // Only free-call sites (no explicit receiver) participate in ADL —
    // qualified `Ns::f(s)` and member `obj.f(s)` calls bypass the
    // free-call fallback entirely (handled by receiver-bound-calls).
    if (grouped['@reference.call.free'] !== undefined) {
      // `@reference.call.free` captures on a `call_expression` (plain/template
      // free call) or a `binary_expression` (the `lhs << rhs` operator-call
      // pattern). The old findNodeAtRange filtered to `call_expression`, so the
      // `binary_expression` case yields null here — `nodeIfType` matches exactly.
      const freeCallNode = nodeIfType(nodeMap['@reference.call.free'], 'call_expression');
      if (freeCallNode !== null) {
        const adlAnchorRange = grouped['@reference.call.free']!.range;
        if (isParenthesizedFunctionCall(freeCallNode)) {
          markCppAdlSiteNoAdl(filePath, adlAnchorRange.startLine, adlAnchorRange.startCol);
        }
        const adlArgs = inferCppCallAdlArgs(freeCallNode);
        if (adlArgs.length > 0) {
          markCppAdlSiteArgs(filePath, adlAnchorRange.startLine, adlAnchorRange.startCol, adlArgs);
        }
      }
    }

    if (grouped['@type-binding.assignment'] && grouped['@type-binding.type']?.text === 'auto') {
      // A declaration can contain several initializers. Start at the captured
      // name so both the inferred type and its call range belong to this one.
      const init = nodeMap['@type-binding.name']?.parent;
      if (init?.type === 'init_declarator') captureCppAutoBinding(grouped, init);
    }

    // A prototype's return type (`D makeD();`) is a module-level fact only at
    // namespace scope. In a function body the same syntax declares a
    // block-scope function — the most vexing parse, `D x();` — and its binding
    // would be hoisted to the module and type every undeclared `x` in the file.
    // Only the prototype rules anchor `@type-binding.return` on a `declaration`
    // (definitions anchor on `function_definition`, in-class prototypes on
    // `field_declaration`), and the match carries nothing else, so it is dropped
    // whole.
    const prototypeReturn = nodeIfType(nodeMap['@type-binding.return'], 'declaration');
    if (prototypeReturn !== null && !isCppNamespaceScopeDeclaration(prototypeReturn)) continue;

    // Out-of-class qualified definitions (`User Foo::pick() {}`) belong to the
    // detached owner, never to the enclosing Module or Namespace scope (#4562):
    // 1. Suppress bare-name value binding in `pass2AttachDeclarations` via empty
    //    `@declaration.binding-name` while keeping `Method` node identity,
    //    `qualifiedName`, and `@declaration.name` intact. Inline class methods
    //    lack `@declaration.qualified_name` and keep their Class-scope binding.
    // 2. Drop any `@type-binding.return` attached to a qualified function
    //    definition (defense against future pointer/reference return rules).
    if (
      nodeMap['@declaration.qualified-candidate'] !== undefined &&
      grouped['@declaration.method'] !== undefined &&
      grouped['@declaration.qualified_name'] !== undefined &&
      grouped['@declaration.binding-name'] === undefined
    ) {
      const bindingNode =
        nodeMap['@declaration.name'] ??
        nodeMap['@declaration.method'] ??
        nodeMap['@declaration.qualified-candidate']!;
      grouped['@declaration.binding-name'] = syntheticCapture(
        '@declaration.binding-name',
        bindingNode,
        '',
      );
    }
    const returnFn = nodeIfType(nodeMap['@type-binding.return'], 'function_definition');
    if (returnFn !== null && resolveCppDetachedOwnerName(returnFn) !== undefined) {
      if (
        grouped['@declaration.method'] !== undefined ||
        grouped['@declaration.function'] !== undefined
      ) {
        delete grouped['@type-binding.return'];
      } else {
        continue;
      }
    }

    const parameterNode = nodeMap['@type-binding.parameter'];
    const parameterCapture = grouped['@type-binding.parameter'];
    if (parameterNode !== undefined && parameterCapture !== undefined) {
      // Parameter names in a prototype or nested function-pointer type are
      // not locals in the containing function. Arity metadata still comes
      // from the declaration AST, independently of these local type facts.
      if (!isCppLexicalParameter(parameterNode)) continue;
      grouped['@type-binding.lexical-parameter'] = parameterCapture;
    }
    // Function-pointer parameters claim their names without an object type.
    // Dropping the capture would expose a same-named outer variable.
    const pointer = nodeMap['@type-binding.name']?.parent;
    const type = nodeMap['@type-binding.type'];
    preserveCppObjectQualifiers(grouped, type, pointer);
    if (
      type &&
      pointer?.type === 'pointer_declarator' &&
      !bindCppPointerChain(grouped, pointer, type)
    )
      continue;

    // Structural receiver chain for a call whose receiver is itself an
    // expression, so resolution can type it by folding over structure
    // instead of re-parsing the receiver's source text. Self-gating: a
    // non-call match, an absent receiver, or a chain with no nameable base
    // all leave `grouped` untouched.
    markCppTemporaryConstructor(
      grouped,
      nodeMap['@reference.call.free'] ?? nodeMap['@reference.call.qualified'],
    );
    synthesizeReceiverChainCapture(grouped, nodeMap['@reference.receiver'], undefined, (node) =>
      cppIndexOperand(node, cppNumberLiteralClass, inferCppLiteralType),
    );
    out.push(grouped);
  }

  // ── Emit inheritance references for scope-resolution MRO / EXTENDS ──
  // Walk every class/struct base list and synthesize `@reference.inherits`
  // captures consumed by the registry-primary graph bridge. The lookup name
  // is normalized to the bare class name so `Base<T>` / `outer::v1::Base<T>`
  // resolve through V1's simple-name `findClassBindingInScope('Base')`.
  emitCppInheritanceCaptures(tree.rootNode, out, filePath);

  // ── Detect dependent-base relationships for two-phase template lookup ──
  // Walk the tree once, finding every `template_declaration` whose
  // child is a class/struct definition with a `base_class_clause` whose
  // base names reference an in-scope template parameter. Record the
  // (className, dependentBaseName) pair so `populateCppDependentBases`
  // (called from the `populateOwners` hook) can resolve names to nodeIds
  // and the resolver can suppress unqualified-call binding to those
  // bases per ISO C++ two-phase lookup.
  detectCppDependentBases(tree.rootNode, filePath);
  setCppHeaderCallbacks(filePath, fileCallbackTypes(tree.rootNode, sourceText));
  setCppImplicitObjects(filePath, objectFacts);
  captureCppCtadFacts(ctad, filePath, lookupFullTypeSpellingForIdentifier, cppNumberLiteralClass);

  const flow = synthesizeCallableFlowCaptures(tree.rootNode, CPP_CALLABLE_CAPTURE_OPTIONS);
  out.push(...flow.filter((match) => !repeatsGlobalCall(match)));
  attachCppUsingClaims(out, filePath);
  return out;
}

function recordCppMethodObject(
  fnNode: SyntaxNode,
  explicit: boolean | undefined,
  captures: Readonly<Record<string, Capture>>,
  objects: CppImplicitObjectFacts,
): void {
  const container = fnNode.parent?.type === 'template_declaration' ? fnNode.parent : fnNode;
  const visibility =
    container.parent?.type === 'field_declaration_list'
      ? cppMethodConfig.extractVisibility(fnNode)
      : 'public';
  const restricted = visibility !== 'public';
  const object = declaredCppMethodObject(fnNode);
  const method =
    captures['@declaration.method'] ??
    // A deleted member has no method capture.
    (explicit === undefined || restricted || object?.isConstrained
      ? captures['@declaration.function']
      : undefined);
  if (method) {
    if (explicit === undefined || restricted) {
      objects.methods[sourceRangeKey(method.range)] = {
        cv: 'none',
        ...object,
        ...(explicit === undefined && { conditionalExplicit: true }),
        ...(restricted && { restrictedAccess: true }),
        ...(visibility === 'protected' && { isProtected: true }),
        ...(!object && hasStaticStorageClass(fnNode) && { isStatic: true }),
      };
    } else if (object) {
      objects.methods[sourceRangeKey(method.range)] = object;
    }
  }
}

export function declaredCppMethodObject(node: SyntaxNode): CppMethodObject | undefined {
  if (hasStaticStorageClass(node)) return undefined;
  const cast = findCppOperatorCast(node);
  const declarator = cast
    ? cppFindDescendantOfType(cast, 'abstract_function_declarator')
    : findFunctionDeclarator(node);
  if (!declarator) return undefined;
  const isConstrained = declarator.namedChildren.some((c) => c.type === 'requires_clause');
  const qualifiers = {
    ...cppMethodQualifiers(declarator),
    ...(isConstrained && { isConstrained: true as const }),
  };
  if (cast) return { ...qualifiers, isConversionFunction: true };
  // An unqualified out-of-class definition may implement a static declaration.
  let owner = node.parent;
  while (owner?.type === 'template_declaration') owner = owner.parent;
  return owner?.type === 'field_declaration_list' || qualifiers.category || qualifiers.cv !== 'none'
    ? qualifiers
    : undefined;
}

function temporaryReceiverName(receiver: SyntaxNode): SyntaxNode | undefined {
  if (receiver.type === 'compound_literal_expression') {
    const type = receiver.childForFieldName('type');
    return type?.type === 'type_identifier' ? type : undefined;
  }
  if (receiver.type === 'call_expression' && inferCppCallTemporaryType(receiver)) {
    return receiver.childForFieldName('function') ?? undefined;
  }
  return undefined;
}

/** Follow only the declarator, never a parameter or array bound. For a
 * function or array, keep the abstract declarator intact. Its alias must
 * not resolve as a pointer to the return type or to a single element. */
export function cppTypedefName(declarator: SyntaxNode, layers?: string[]): SyntaxNode | null {
  let node: SyntaxNode | null = declarator;
  let complex = false;
  while (node && node.type !== 'type_identifier') {
    switch (node.type) {
      case 'function_declarator':
      case 'array_declarator':
        complex = true;
        break;
      case 'pointer_declarator':
      case 'reference_declarator':
        layers?.push(typedefSuffix(node));
        break;
      case 'parenthesized_declarator':
        break;
      default:
        return null;
    }
    node =
      node.type === 'parenthesized_declarator' || node.type === 'reference_declarator'
        ? (node.namedChildren.find((child) => child.type !== 'comment') ?? null)
        : node.childForFieldName('declarator');
  }
  if (complex && node && layers) {
    const text = declarator.text;
    const prefix = text.slice(0, node.startIndex - declarator.startIndex).trimEnd();
    layers.splice(
      0,
      layers.length,
      ' ' + prefix + text.slice(node.endIndex - declarator.startIndex),
    );
  }
  return node;
}

function typedefSuffix(declarator: SyntaxNode): string {
  if (declarator.type === 'reference_declarator') {
    return declarator.firstChild?.type === '&&' ? '&&' : '&';
  }
  const cv = cppMethodQualifiers(declarator).cv;
  // The grammar does not know "typedef int S::*P" and leaves "S::" before the declarator.
  const before = declarator.previousSibling;
  const owner = before?.type === 'ERROR' && before.text.endsWith('::') ? ` ${before.text}` : '';
  return cv === 'none' ? `${owner}*` : `${owner}* ${cv}`;
}

function unnamedTypedefTarget(
  grouped: Record<string, Capture>,
  declaration: SyntaxNode,
  name: SyntaxNode,
): Capture | undefined {
  const specifier = declaration.childForFieldName('type');
  const owner = cppTypedefOwner(specifier);
  if (!specifier || !owner) return;
  const type = nodeToCapture('@declaration.field-type', owner);
  if (name.id !== owner.id) {
    grouped['@declaration.field-type'] = type;
    return type;
  }
  let tag = '@declaration.struct';
  if (specifier.type === 'class_specifier') tag = '@declaration.class';
  if (specifier.type === 'union_specifier') tag = '@declaration.union';
  if (specifier.type === 'enum_specifier') tag = '@declaration.enum';
  grouped[tag] = nodeToCapture(tag, specifier);
  delete grouped['@declaration.typedef'];
  // The owner supplies the graph identity. Keep its own spelling too
  // when the shared specifiers qualify the type named by this typedef.
  return type;
}

/** Compute the shared specifiers once, even for a long list of aliases. */
function typedefBase(declaration: SyntaxNode, type: string, bases: Map<number, string>): string {
  if (declaration.namedChildCount <= 2) return type;
  const cached = bases.get(declaration.id);
  if (cached !== undefined) return cached;
  const cv = cppMethodQualifiers(declaration).cv;
  const base = cv === 'none' ? type : `${cv} ${type}`;
  bases.set(declaration.id, base);
  return base;
}

function preserveIndirectTypedef(
  grouped: Record<string, Capture>,
  nodes: Record<string, SyntaxNode>,
  bases: Map<number, string>,
): boolean {
  const declaration = nodes['@declaration.typedef'];
  if (declaration.type !== 'type_definition') return true;
  const declarator = nodes['@declaration.name'];
  const layers: string[] = [];
  const name = cppTypedefName(declarator, layers);
  if (!name) return false;
  if (layers.length) {
    nodes['@declaration.name'] = name;
    grouped['@declaration.name'] = nodeToCapture('@declaration.name', name);
  }
  const type =
    grouped['@declaration.field-type'] ?? unnamedTypedefTarget(grouped, declaration, name);
  if (!type) return true;
  const base = typedefBase(declaration, type.text, bases);
  if (layers.length || base !== type.text) {
    grouped['@declaration.field-type'] = { ...type, text: base + layers.join('') };
  }
  return true;
}

function fieldAccess(field: SyntaxNode, name: SyntaxNode): CppFieldAccess | undefined {
  if (cppMethodConfig.extractVisibility(field) !== 'public') return 'restricted';
  if (name.parent?.type === 'reference_declarator') return 'independent';
  // Only inspect shared specifiers. Walking every declarator for each
  // field would make long comma-separated declarations quadratic.
  const first = field.childForFieldName('declarator');
  for (let i = 0; i < field.namedChildCount; i++) {
    const child = field.namedChild(i);
    if (!child || child.id === first?.id) break;
    if (child.type === 'storage_class_specifier' && child.text === 'static') return 'independent';
    if (child.type === 'type_qualifier' && child.text === 'mutable') return 'mutable';
  }
}

function recordCppFieldAccess(
  nodes: Record<string, SyntaxNode>,
  grouped: Record<string, Capture>,
  facts: CppImplicitObjectFacts,
): void {
  const type =
    nodes['@declaration.typedef'] ??
    nodes['@declaration.class'] ??
    nodes['@declaration.struct'] ??
    nodes['@declaration.union'];
  if (type && grouped['@declaration.name']) {
    // A nested class specifier sits inside a field declaration.
    const parent = type.parent;
    const declaration =
      parent?.type === 'template_declaration' || parent?.type === 'field_declaration'
        ? parent
        : type;
    if (declaration.parent?.type !== 'field_declaration_list') return;
    const visibility = cppMethodConfig.extractVisibility(declaration);
    if (visibility === 'private' || visibility === 'protected') {
      facts.aliases ??= {};
      facts.aliases[sourceRangeKey(grouped['@declaration.name'].range)] = visibility;
    }
    return;
  }
  const field = nodes['@declaration.field'];
  if (!field || !nodes['@declaration.name']) return;
  const kind = fieldAccess(field, nodes['@declaration.name']);
  if (!kind) return;
  facts.fields ??= {};
  facts.fields[sourceRangeKey(grouped['@declaration.name'].range)] = kind;
}

function recordCppMemberObject(
  receiver: SyntaxNode,
  call: Capture,
  facts: CppImplicitObjectFacts,
): void {
  const arrow = receiver.parent?.childForFieldName('operator')?.text === '->';
  // Resolve a name once, for both the object and its declaration's cv.
  const declarator =
    receiver.type === 'identifier' ? lookupCppVariableDeclarator(receiver) : undefined;
  const object = inferCppMemberObject(receiver, declarator, arrow);
  if (!object && !arrow) return;
  const key = sourceRangeKey(call.range);
  if (arrow) {
    facts.arrows ??= {};
    facts.arrows[key] = arrowObject(receiver, declarator);
  }
  if (object) facts.receivers[key] = object;
}

function arrowObject(receiver: SyntaxNode, declarator?: SyntaxNode): CppArrowObject {
  if (receiver.type === 'call_expression') return 'result';
  // decltype(auto) keeps the exact type of the result, and auto copies it.
  const type = declarator?.parent?.childForFieldName('type')?.text.replaceAll(/\s/g, '');
  if (type === 'decltype(auto)') return 'exact';
  const auto = declarator && classifyAutoObject(declarator);
  return auto?.cv.includes('const') ? 'const' : true;
}

/** A named by-value auto variable is an lvalue. Its initializer determines
 * the class, but only the declaration contributes top-level cv. A reference
 * may also retain its initializer's qualifiers. */
function classifyAutoObject(init: SyntaxNode): CppImplicitObject | undefined {
  const declaration = init.parent;
  if (
    init.type !== 'init_declarator' ||
    init.childForFieldName('declarator')?.type !== 'identifier' ||
    declaration?.childForFieldName('type')?.text !== 'auto'
  )
    return;
  const cv = objectQualifiers(declaration, true).reduce<CppImplicitObject['cv']>(
    combineCppCv,
    'none',
  );
  return { category: 'lvalue', cv };
}

function inferCppMemberObject(
  receiver: SyntaxNode,
  declarator: SyntaxNode | undefined,
  arrow: boolean,
): CppImplicitObject | undefined {
  // A placeholder can describe the receiver even when the initializer's
  // type is still unknown at capture time.
  const named = receiver.type === 'identifier';
  const type = named ? typeClassForDeclarator(declarator) : inferCppExpressionTypeClass(receiver);
  if (type.cv === 'unknown')
    return !arrow && declarator ? classifyAutoObject(declarator) : undefined;
  if (arrow) {
    // Built-in arrow dereferences an object pointer. Its pointee is an lvalue,
    // irrespective of the pointer expression's own category or top-level cv.
    return type.pointerDepth === 1 && type.pointeeKind === undefined
      ? { cv: type.cvLevels?.[0] ?? type.cv, category: 'lvalue' }
      : undefined;
  }
  const category = named ? 'lvalue' : type.valueCategory;
  return type.pointerDepth === 0 && category ? { cv: type.cv, category } : undefined;
}

function captureCppAutoBinding(grouped: Record<string, Capture>, init: SyntaxNode) {
  const value = init.childForFieldName('value');
  if (!value) return;
  const call = value.type === 'call_expression';
  const rhs = call ? value.childForFieldName('function') : value;
  if (!rhs) return;

  if (rhs.type === 'field_expression') {
    // Both obj.field and obj.method() use the receiver's member lookup.
    const receiver = rhs.childForFieldName('argument');
    const field = rhs.childForFieldName('field');
    if (!receiver || !field) return;
    grouped['@type-binding.member-access'] = grouped['@type-binding.assignment'];
    grouped['@type-binding.member-access-receiver'] = nodeToCapture(
      '@type-binding.member-access-receiver',
      receiver,
    );
    grouped['@type-binding.type'] = nodeToCapture('@type-binding.type', field);
  } else if (call && isCppQualifiedCallee(rhs)) {
    // Keep the whole qualified callee for lookup by call site. A user
    // factory can return a type unrelated to its template arguments.
    grouped['@type-binding.constructor'] = nodeToCapture('@type-binding.constructor', init);
    grouped['@type-binding.type'] = nodeToCapture('@type-binding.type', rhs);
  } else if (!call && rhs.type === 'identifier') {
    grouped['@type-binding.alias'] = grouped['@type-binding.assignment'];
    grouped['@type-binding.type'] = nodeToCapture('@type-binding.type', rhs);
  } else {
    return;
  }
  delete grouped['@type-binding.assignment'];
}

// The generic receiver walk stops at a namespace-qualified free function.
// Keep the call and its index together so lookup can use the selected return.
function captureIndexedFactory(grouped: Record<string, Capture>, receiver: SyntaxNode) {
  const call = receiver.childForFieldName('argument');
  if (call?.type !== 'call_expression') return;
  const fn = call.childForFieldName('function');
  if (!fn || !isCppQualifiedCallee(fn)) return;
  const parts = splitCppQualifiedCallee(fn.text);
  const operand = cppIndexOperand(receiver, cppNumberLiteralClass, inferCppLiteralType);
  if (!parts || !operand) return;
  const chain = encodeReceiverChain(parts.receiver, [
    { kind: 'call', name: parts.member.split('<', 1)[0].trim() },
    { kind: 'index', operand },
  ]);
  if (chain)
    grouped['@reference.receiver-chain'] = syntheticCapture(
      '@reference.receiver-chain',
      receiver,
      chain,
    );
}

/** A qualified function, function template or class used in an initializer. */
function isCppQualifiedCallee(node: SyntaxNode): boolean {
  if (node.type !== 'qualified_identifier') return false;
  const terminal = unwrapCppQualifiedNameNode(node);
  return terminal?.type === 'identifier' || terminal?.type === 'template_function';
}

/** Nodes a namespace-scope declaration may sit inside without leaving namespace
 *  scope: preprocessor conditionals (include guards nest every declaration of a
 *  guarded header in one), single-declaration `extern "C"`, and a `template`
 *  prefix. */
export const CPP_NAMESPACE_SCOPE_WRAPPERS: ReadonlySet<string> = new Set([
  'preproc_if',
  'preproc_ifdef',
  'preproc_else',
  'preproc_elif',
  'preproc_elifdef',
  'linkage_specification',
  'template_declaration',
]);

/**
 * Is `node` declared at namespace scope — directly in the translation unit or in
 * a namespace / `extern "C" {}` body (`declaration_list`), through any number of
 * {@link CPP_NAMESPACE_SCOPE_WRAPPERS}? A function body, class body, friend
 * declaration or anything else on the way up answers no.
 */
function isCppNamespaceScopeDeclaration(node: SyntaxNode): boolean {
  for (let parent = node.parent; parent !== null; parent = parent.parent) {
    if (parent.type === 'translation_unit' || parent.type === 'declaration_list') return true;
    if (!CPP_NAMESPACE_SCOPE_WRAPPERS.has(parent.type)) return false;
  }
  return false;
}

/** Prototype and nested function-pointer parameter names do not bind the body. */
function isCppLexicalParameter(node: SyntaxNode): boolean {
  for (let parent = node.parent; parent !== null; parent = parent.parent) {
    if (parent.type === 'function_definition' || parent.type === 'lambda_expression') return true;
    if (
      parent.type === 'declaration' ||
      parent.type === 'field_declaration' ||
      parent.type === 'parameter_declaration' ||
      parent.type === 'optional_parameter_declaration'
    )
      return false;
  }
  return false;
}

function cppFunctionDeclaratorSignature(node: SyntaxNode): CallableCaptureSignature | undefined {
  const declarator = cppFindDescendantOfType(node, 'function_declarator');
  const parameters = declarator?.childForFieldName('parameters');
  if (parameters === null || parameters === undefined) {
    return recoverCppMemberPointerSignature(node.text);
  }
  const parameterNodes = parameters.namedChildren.filter(
    (child): child is SyntaxNode => child !== null && child.type.includes('parameter_declaration'),
  );
  const hasEllipsis =
    parameters.children.some(
      (child) => child.type === '...' || (!child.isNamed && child.text === '...'),
    ) || parameterNodes.some((parameter) => parameter.type === 'variadic_parameter_declaration');
  const isVoidOnly =
    parameterNodes.length === 1 &&
    parameterNodes[0]!.namedChildCount === 1 &&
    parameterNodes[0]!.firstNamedChild?.text === 'void';
  if (isVoidOnly) {
    return { parameterCount: 0, parameterTypes: [], parameterTypeClasses: [] };
  }
  const parameterTypes: string[] = [];
  const parameterTypeClasses: ParameterTypeClass[] = [];
  for (const parameter of parameterNodes) {
    if (parameter.type === 'variadic_parameter_declaration') {
      parameterTypes.push('...');
      parameterTypeClasses.push({
        base: '...',
        cv: 'unknown',
        indirection: 'unknown',
        pointerDepth: 0,
      });
      continue;
    }
    const rawType = parameter.childForFieldName('type')?.text ?? 'unknown';
    parameterTypes.push(normalizeCppParamType(rawType));
    parameterTypeClasses.push(classifyCppParameterDeclaration(parameter, rawType));
  }
  if (hasEllipsis && !parameterTypes.includes('...')) {
    parameterTypes.push('...');
    parameterTypeClasses.push({
      base: '...',
      cv: 'unknown',
      indirection: 'unknown',
      pointerDepth: 0,
    });
  }
  return {
    ...(hasEllipsis ? {} : { parameterCount: parameterNodes.length }),
    parameterTypes,
    parameterTypeClasses,
    isConst: /\)\s*const(?:\s|$)/.test(declarator.text),
  };
}

/**
 * tree-sitter-cpp parses a non-const pointer-to-member variable such as
 * `void (Base::*member)()` as nested call expressions (while the cv-qualified
 * twin is a declaration). Recover the callable shape from the declarator text
 * so `const`/non-`const` overload sets remain distinguishable.
 */
function recoverCppMemberPointerSignature(text: string): CallableCaptureSignature | undefined {
  const match = text.match(/\(\s*[^()]*::\s*\*\s*[A-Za-z_]\w*\s*\)\s*\(([^()]*)\)\s*(const\b)?/);
  if (match === null) return undefined;
  const rawParameters = match[1]!.trim();
  const parameterCount =
    rawParameters === '' || rawParameters === 'void'
      ? 0
      : splitTopLevelCppParameters(rawParameters).length;
  return { parameterCount, isConst: match[2] !== undefined };
}

function splitTopLevelCppParameters(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  let angleDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let index = 0; index < text.length; index++) {
    switch (text[index]) {
      case '<':
        angleDepth++;
        break;
      case '>':
        angleDepth = Math.max(0, angleDepth - 1);
        break;
      case '(':
        parenDepth++;
        break;
      case ')':
        parenDepth = Math.max(0, parenDepth - 1);
        break;
      case '[':
        bracketDepth++;
        break;
      case ']':
        bracketDepth = Math.max(0, bracketDepth - 1);
        break;
      case ',':
        if (angleDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
          out.push(text.slice(start, index).trim());
          start = index + 1;
        }
        break;
    }
  }
  out.push(text.slice(start).trim());
  return out.filter((parameter) => parameter.length > 0);
}

function cppContainsNodeType(root: SyntaxNode, type: string): boolean {
  return cppFindDescendantOfType(root, type) !== null;
}

function cppFindDescendantOfType(root: SyntaxNode, type: string): SyntaxNode | null {
  const stack: SyntaxNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === type) return node;
    for (const child of node.namedChildren) if (child !== null) stack.push(child);
  }
  return null;
}

// A prototype can contain several declarators. Start at the selected
// function, then recover every star up to its own declaration.
export function cppLayeredReturnType(node: SyntaxNode, fn: SyntaxNode | null): string | undefined {
  let outer = fn?.parent?.parent;
  if (outer?.type !== 'pointer_declarator') return;
  while (outer.parent?.type === 'pointer_declarator') outer = outer.parent;
  const owner = node.type === 'pointer_declarator' ? node.parent : node;
  if (!owner || outer.parent?.id !== owner.id) return;
  const type = owner.childForFieldName('type');
  if (type) return formatMemberOrParamSpelling(owner, type, outer);
}

export function extractCppDeclarationReturnType(
  fnNode: SyntaxNode,
  funcDeclarator = findFunctionDeclarator(fnNode),
): string | undefined {
  const opCast = findCppOperatorCast(fnNode);
  if (opCast !== null) return extractCppOperatorCastTargetType(opCast);
  const typeNode = fnNode.childForFieldName('type');
  if (typeNode === null) return undefined;
  if (funcDeclarator !== null && isCppUnsupportedReturnTypeDeclarator(funcDeclarator)) {
    return undefined;
  }
  const typeText = typeNode.text.trim();
  if (typeText !== 'auto') {
    // In "S plain(), *later()" the declaration's first declarator belongs
    // to plain. Recover the layers around the selected function only.
    let outer = funcDeclarator;
    while (
      outer?.parent?.type === 'pointer_declarator' ||
      outer?.parent?.type === 'reference_declarator'
    )
      outer = outer.parent;
    return formatMemberOrParamSpelling(fnNode, typeNode, outer) || undefined;
  }
  if (funcDeclarator === null) return typeText;
  for (let i = 0; i < funcDeclarator.namedChildCount; i++) {
    const child = funcDeclarator.namedChild(i);
    if (child?.type !== 'trailing_return_type') continue;
    const typeDesc = child.firstNamedChild;
    return typeDesc?.text.trim() || typeText;
  }
  return typeText;
}

function isCppUnsupportedReturnTypeDeclarator(funcDeclarator: SyntaxNode): boolean {
  const text = funcDeclarator.text;
  return /\boperator\b/.test(text) || /(^|[(:\s])~\s*[A-Za-z_]\w*/.test(text);
}

/**
 * Walk every C++ class/struct base clause and emit `@reference.inherits`
 * captures for each base so scope resolution can resolve them into EXTENDS
 * edges. Keep the simple lookup name alongside any written qualifier.
 * An explicit empty argument list requests defaults, unlike a bare name.
 */
function emitCppInheritanceCaptures(root: SyntaxNode, out: CaptureMatch[], filePath: string): void {
  const stack: SyntaxNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === 'class_specifier' || node.type === 'struct_specifier') {
      const baseClause = findChildOfType(node, ['base_class_clause']);
      if (baseClause !== null) {
        for (const base of iterBaseClasses(baseClause)) {
          if (base.isPackExpansion) {
            markClassWithPackExpandedBase(filePath, node);
            continue;
          }
          const baseName = extractBaseLookupName(base.node);
          if (baseName.length === 0) continue;
          // Preserve the qualified form (`Other::Inner`, template-stripped) when the
          // source wrote one, so a same-tail nested base resolves to the matching
          // qualified node instead of the first-inserted same-tail one (#1982). The
          // bare `@reference.name` stays the V1 simple-name contract; the qualifier
          // is an additive sidecar resolution tries first (see resolveInheritanceBaseInScope).
          const qualifiedBaseName = extractQualifiedBaseName(base.node, true);
          const args = findTemplateTypeNode(base.node)?.childForFieldName('arguments');
          out.push({
            '@reference.inherits': nodeToCapture('@reference.inherits', base.node),
            '@reference.name': syntheticCapture('@reference.name', base.node, baseName),
            ...(args && /^<\s*>$/.test(withoutTypeComments(args.text))
              ? {
                  '@reference.type-arguments': syntheticCapture(
                    '@reference.type-arguments',
                    args,
                    '',
                  ),
                }
              : {}),
            ...(qualifiedBaseName.length > 0 && qualifiedBaseName !== baseName
              ? {
                  '@reference.qualified-name': syntheticCapture(
                    '@reference.qualified-name',
                    base.node,
                    qualifiedBaseName,
                  ),
                }
              : {}),
          });
        }
      }
    }
    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i);
      if (child !== null) stack.push(child);
    }
  }
}

/**
 * Walk the AST finding every template_declaration containing a class or
 * struct definition with a dependent base. Records (className, baseName)
 * pairs into the module-level state via `markCppDependentBase`.
 *
 * A base is "dependent" when its name (typically a template_type like
 * `Base<T>`) uses a template parameter of the enclosing template_declaration.
 * Conservative bias: `typename T::U`, `decltype(...)` and template-template
 * parameter shapes are also treated as dependent.
 */
function detectCppDependentBases(root: SyntaxNode, filePath: string): void {
  const stack: SyntaxNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === 'template_declaration') {
      // Collect template-parameter names declared by this declaration.
      // Inner template_declarations shadow outer ones — handled by the
      // recursive descent below (each template_declaration creates its
      // own parameter scope).
      const params = collectTemplateParameterNames(node);

      // Find the class/struct definition inside this template_declaration.
      const classNode = findChildOfType(node, ['class_specifier', 'struct_specifier']);
      if (classNode !== null) {
        const className = getTypeIdentifierName(classNode);
        if (className !== '') {
          const baseClause = findChildOfType(classNode, ['base_class_clause']);
          if (baseClause !== null) {
            for (const base of iterBaseClasses(baseClause)) {
              if (base.isPackExpansion || isBaseDependent(base.node, params)) {
                if (base.isPackExpansion) {
                  markClassWithPackExpandedBase(filePath, classNode);
                }
                const baseName = extractBaseLookupName(base.node);
                const baseQualifier = extractBaseLookupQualifier(base.node);
                if (baseName !== '') {
                  const { row, column } = classNode.startPosition;
                  markCppDependentBase(
                    filePath,
                    cppDependentClassKey(row + 1, column),
                    baseName,
                    baseQualifier,
                  );
                }
              }
            }
          }
        }
      }
    }
    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i);
      if (child !== null) stack.push(child);
    }
  }
}

/** Collect simple template parameter names from a template_declaration. */
function collectTemplateParameterNames(templateDecl: SyntaxNode): Set<string> {
  const names = new Set<string>();
  const paramList = findChildOfType(templateDecl, ['template_parameter_list']);
  if (paramList === null) return names;
  for (let i = 0; i < paramList.childCount; i++) {
    const param = paramList.child(i);
    if (param === null) continue;
    if (
      param.type === 'type_parameter_declaration' ||
      param.type === 'optional_type_parameter_declaration' ||
      param.type === 'variadic_type_parameter_declaration' ||
      param.type === 'template_template_parameter_declaration'
    ) {
      const idNode = findFirstDescendantOfType(param, 'type_identifier');
      if (idNode !== null) names.add(idNode.text);
    } else if (
      param.type === 'parameter_declaration' ||
      param.type === 'optional_parameter_declaration' ||
      param.type === 'variadic_parameter_declaration'
    ) {
      // Non-type template parameter (e.g. `template<int N>`).
      const idNode = findFirstDescendantOfType(param, 'identifier');
      if (idNode !== null) names.add(idNode.text);
    }
  }
  return names;
}

function markClassWithPackExpandedBase(filePath: string, classNode: SyntaxNode): void {
  const className = getTypeIdentifierName(classNode);
  if (className !== '') {
    const { row, column } = classNode.startPosition;
    markCppDependentPackBase(filePath, cppDependentClassKey(row + 1, column));
  }
}

interface CppBaseClassEntry {
  readonly node: SyntaxNode;
  readonly isPackExpansion: boolean;
}

/** Yield each base-class entry from a `base_class_clause`. */
function* iterBaseClasses(baseClause: SyntaxNode): IterableIterator<CppBaseClassEntry> {
  for (let i = 0; i < baseClause.childCount; i++) {
    const child = baseClause.child(i);
    if (child === null) continue;
    // Skip ':', ',', and access_specifier nodes — the base names are
    // type_identifier, template_type, or qualified_identifier.
    if (
      child.type === 'type_identifier' ||
      child.type === 'template_type' ||
      child.type === 'qualified_identifier'
    ) {
      yield { node: child, isPackExpansion: isFollowedByPackExpansion(baseClause, i) };
    }
  }
}

function isFollowedByPackExpansion(baseClause: SyntaxNode, childIndex: number): boolean {
  for (let i = childIndex + 1; i < baseClause.childCount; i++) {
    const sibling = baseClause.child(i);
    if (sibling === null) continue;
    if (sibling.type === '...' || (!sibling.isNamed && sibling.text === '...')) return true;
    if (sibling.type === ',' || sibling.type === 'access_specifier') return false;
    if (sibling.type === 'comment') continue;
    if (sibling.isNamed) return false;
  }
  return false;
}

/**
 * A base is dependent when:
 *   - it's a `template_type` and its argument list contains a
 *     `type_identifier` matching one of the enclosing template's params
 *     (e.g., `Base<T>` where `T` is a template parameter), OR
 *   - it contains a `typename`, `decltype`, or `template_template_parameter`
 *     shape (conservatively treated as dependent).
 *
 * Non-dependent: `Base<int>`, `ConcreteBase`, `Base<MyConcrete>` where
 * `MyConcrete` is not a template parameter.
 */
function isBaseDependent(baseNode: SyntaxNode, templateParams: Set<string>): boolean {
  if (baseNode.type !== 'template_type') {
    if (baseNode.type === 'qualified_identifier') {
      // Qualified identifier bases (e.g. `detail::Inner<T>`) may contain
      // template_type children — descend into them for template param check.
      // Fall through to the stack walk below.
    } else {
      // Bare `type_identifier` bases — not dependent.
      return false;
    }
  }
  // Walk all descendants of the template_argument_list looking for any
  // type_identifier matching a template parameter, or any conservative-
  // dependent shape.
  const stack: SyntaxNode[] = [baseNode];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === 'type_identifier' && templateParams.has(node.text)) {
      return true;
    }
    if (
      node.type === 'decltype' ||
      node.type === 'dependent_type' ||
      node.type === 'template_template_parameter_declaration'
    ) {
      return true;
    }
    if (node.type === 'qualified_identifier') {
      // `typename T::U` or `T::nested` — if any inner identifier matches
      // a template parameter, dependent.
      for (let i = 0; i < node.childCount; i++) {
        const c = node.child(i);
        if (c !== null) stack.push(c);
      }
      continue;
    }
    for (let i = 0; i < node.childCount; i++) {
      const c = node.child(i);
      if (c !== null) stack.push(c);
    }
  }
  return false;
}

/**
 * Recursively extract the bare lookup name of a base class node.
 * Examples: `Base` → `Base`, `Base<T>` → `Base`,
 * `outer::v1::Base<T>` → `Base`. Namespace qualifiers are intentionally
 * dropped to align with V1 scope-chain lookup everywhere else in the
 * registry-primary pipeline.
 */
function extractBaseLookupName(baseNode: SyntaxNode): string {
  if (baseNode.type === 'type_identifier' || baseNode.type === 'identifier') return baseNode.text;
  if (baseNode.type === 'template_type') {
    const nameNode = baseNode.childForFieldName('name');
    if (nameNode !== null) return extractBaseLookupName(nameNode);
    const id =
      findFirstDescendantOfType(baseNode, 'type_identifier') ??
      findFirstDescendantOfType(baseNode, 'identifier');
    if (id !== null) return id.text;
  }
  if (baseNode.type === 'qualified_identifier') {
    const nameNode = baseNode.childForFieldName('name');
    if (nameNode !== null) {
      const nested = extractBaseLookupName(nameNode);
      if (nested.length > 0) return nested;
    }
    for (let i = baseNode.childCount - 1; i >= 0; i--) {
      const child = baseNode.child(i);
      if (child === null) continue;
      const nested = extractBaseLookupName(child);
      if (nested.length > 0) return nested;
    }
  }
  return '';
}

/**
 * Like `extractBaseLookupName` but PRESERVES the namespace/class qualifier
 * (`Other::Inner`, `ns::v1::Base`) while stripping template arguments
 * (`ns::Base<T>` → `ns::Base`). Returns `''` for shapes it can't qualify, and
 * returns the bare name unchanged for an unqualified base (the emit site then
 * skips the sidecar capture). Powers `@reference.qualified-name` so #1982
 * resolution can pick the matching same-tail nested base via the full-path
 * QualifiedNameIndex instead of the first-inserted same-tail sibling.
 */
function extractQualifiedBaseName(baseNode: SyntaxNode, keepScopeArguments = false): string {
  if (baseNode.type === 'template_type') {
    const nameNode = baseNode.childForFieldName('name');
    return nameNode !== null ? extractQualifiedBaseName(nameNode, keepScopeArguments) : '';
  }
  if (baseNode.type === 'qualified_identifier')
    return qualifiedBasePath(baseNode, keepScopeArguments);
  if (
    baseNode.type === 'namespace_identifier' ||
    baseNode.type === 'type_identifier' ||
    baseNode.type === 'identifier'
  ) {
    return baseNode.text;
  }
  return '';
}

/** The arguments in O<int>::I can select a specialization of O. */
function qualifiedBasePath(baseNode: SyntaxNode, keepScopeArguments: boolean): string {
  if (!baseNode.text.includes('<')) return baseNode.text;
  const scope = baseNode.childForFieldName('scope');
  const name = baseNode.childForFieldName('name');
  const left =
    keepScopeArguments && scope?.type === 'template_type'
      ? withoutTypeComments(scope.text)
      : scope && extractQualifiedBaseName(scope, keepScopeArguments);
  const right = name && extractQualifiedBaseName(name, keepScopeArguments);
  if (!right) return left ?? '';
  if (left) return left + '::' + right;
  return !scope && baseNode.firstChild?.type === '::' ? '::' + right : right;
}

/** Use the same template-stripped spelling as the inheritance site.
 * Keep all qualifier components and distinguish a leading global ::. */
function extractBaseLookupQualifier(baseNode: SyntaxNode): string {
  if (baseNode.type !== 'qualified_identifier' && baseNode.type !== 'template_type') return '';
  const name = extractQualifiedBaseName(baseNode);
  const separator = name.lastIndexOf('::');
  if (separator < 0) return '';
  return separator === 0 ? '::' : name.slice(0, separator);
}

/**
 * Walk parent chain from a function_definition / declaration / field_declaration
 * to find the enclosing `template_declaration`. Returns null when the function
 * isn't templated. The walk only ascends through wrapper nodes the C++
 * grammar inserts between `template_declaration` and the function — direct
 * parent in the common case, two hops for member templates whose outer
 * class is also templated (we return the INNERMOST template_declaration,
 * which carries this function's own template parameters).
 */
function findEnclosingTemplateDeclaration(fnNode: SyntaxNode): SyntaxNode | null {
  let cur: SyntaxNode | null = fnNode.parent;
  // Cap the walk — `template_declaration` is typically the immediate parent
  // or one wrapper away. Anything deeper is an inline-method-in-template
  // shape and we still want the innermost templates_declaration whose body
  // wraps `fnNode`.
  let hops = 8;
  while (cur !== null && hops-- > 0) {
    if (cur.type === 'template_declaration') return cur;
    // Don't ascend past structural boundaries that should reset template scope.
    if (cur.type === 'translation_unit') return null;
    cur = cur.parent;
  }
  return null;
}

// A declaration can contain several functions. Follow the captured name
// to its own declarator before falling back to the declaration's first one.
function selectedFunctionDeclarator(node: SyntaxNode, name?: SyntaxNode) {
  if (node.type !== 'declaration' && node.type !== 'field_declaration') return;
  const fn = name?.parent;
  return fn?.type === 'function_declarator' ? fn : undefined;
}

// The graph anchors the first prototype to its declaration and each later
// one to its own declarator. Member prototypes all stay on their declaration.
function laterDeclaratorPosition(declaration: SyntaxNode, fn: SyntaxNode | undefined) {
  if (!fn || declaration.type !== 'declaration') return;
  let outer = fn;
  while (outer.parent && outer.parent.id !== declaration.id) outer = outer.parent;
  if (outer.id === declaration.childForFieldName('declarator')?.id) return;
  return {
    '@declaration.graph-position': nodeToCapture('@declaration.graph-position', outer),
  };
}

/**
 * Locate the `function_declarator` AST node within a function definition
 * or declaration. Unwraps pointer/reference declarator wrappers. Returns
 * null when no function_declarator is found (e.g. variable declaration
 * mis-classified upstream).
 */
function findFunctionDeclarator(fnNode: SyntaxNode): SyntaxNode | null {
  const direct = fnNode.childForFieldName('declarator');
  let cur: SyntaxNode | null = direct;
  let hops = 8;
  while (cur !== null && hops-- > 0) {
    if (cur.type === 'function_declarator') return cur;
    if (cur.type === 'pointer_declarator' || cur.type === 'reference_declarator') {
      cur = cur.childForFieldName('declarator');
      continue;
    }
    break;
  }
  return findFirstDescendantOfType(fnNode, 'function_declarator');
}

/** Find the first direct child matching one of the given types. */
function findChildOfType(node: SyntaxNode, types: readonly string[]): SyntaxNode | null {
  for (let i = 0; i < node.childCount; i++) {
    const c = node.child(i);
    if (c !== null && types.includes(c.type)) return c;
  }
  return null;
}

/** Recursive search for the first descendant of a given type. */
function findFirstDescendantOfType(node: SyntaxNode, type: string): SyntaxNode | null {
  if (node.type === type) return node;
  for (let i = 0; i < node.childCount; i++) {
    const c = node.child(i);
    if (c === null) continue;
    const hit = findFirstDescendantOfType(c, type);
    if (hit !== null) return hit;
  }
  return null;
}

/** Get the name of a class/struct/template_type node via its `name` field. */
function getTypeIdentifierName(node: SyntaxNode): string {
  const nameNode = node.childForFieldName('name');
  if (nameNode !== null) return nameNode.text;
  const id = findFirstDescendantOfType(node, 'type_identifier');
  return id !== null ? id.text : '';
}

/**
 * Infer argument types from a call_expression or new_expression node.
 * Used for overload disambiguation by parameter types.
 *
 * Infers literals, in-scope declared identifiers, and constructed class
 * temporaries; other complex expressions return empty string (unknown).
 */
function inferCppCallArgTypes(node: SyntaxNode): string[] | undefined {
  const argList = node.childForFieldName('arguments');
  if (argList === null) return undefined;

  const types: string[] = [];
  for (let i = 0; i < argList.childCount; i++) {
    const child = argList.child(i);
    if (child === null) continue;
    if (child.type === ',' || child.type === '(' || child.type === ')') continue;
    types.push(inferCppExpressionType(child));
  }
  return types.length > 0 ? types : undefined;
}

// A block-local alias can hide a type used at a variable declaration.
// Even one argument can contain a fixed template slot such as Pair<T, I>.
// An enclosing argument, as in Box<I>::In, can name a local alias or constant.
function captureArgumentLookups(
  args: SyntaxNode,
  callee: SyntaxNode | null,
  shapes: readonly ParameterTypeClass[],
  match: Record<string, Capture>,
) {
  if (args.namedChildCount === 0) return;
  if (
    callee?.type !== 'qualified_identifier' &&
    callee?.type !== 'field_expression' &&
    !shapes.some((shape) => (shape.typeIdentity ?? shape.base).includes('>::'))
  )
    return;
  const values = args.namedChildren;
  if (!values.some((value) => value.type === 'identifier')) return;
  const details = values.map((value) =>
    value.type === 'identifier' ? { lookup: { kind: 'value', name: value.text } } : {},
  );
  const tag = '@reference.argument-details';
  match[tag] = syntheticCapture(tag, args, JSON.stringify(details));
}

function inferCppCallArgTypeClasses(
  node: SyntaxNode,
  match: Record<string, Capture>,
): ParameterTypeClass[] | undefined {
  const argList = node.childForFieldName('arguments');
  if (argList === null) return undefined;

  const callee = node.childForFieldName('function');
  let calledName = callee;
  if (callee?.type === 'qualified_identifier') calledName = callee.childForFieldName('name');
  if (callee?.type === 'field_expression') calledName = callee.childForFieldName('field');
  const implicitUnary =
    argList.namedChildCount === 1 &&
    (calledName?.type === 'identifier' || calledName?.type === 'field_identifier');
  const classes: ParameterTypeClass[] = [];
  for (let i = 0; i < argList.childCount; i++) {
    const child = argList.child(i);
    if (child === null) continue;
    if (child.type === ',' || child.type === '(' || child.type === ')') continue;
    const shape = inferCppExpressionTypeClass(child);
    classes.push(
      implicitUnary &&
        (child.type === 'identifier' ||
          child.type === 'number_literal' ||
          child.type === 'compound_literal_expression' ||
          child.type === 'call_expression') &&
        shape.valueCategory
        ? { ...shape, singleArgumentDeduction: true }
        : shape,
    );
  }
  captureArgumentLookups(argList, callee, classes, match);
  recordExplicitArguments(callee, classes);
  return classes.length > 0 ? classes : undefined;
}

// In f<int>(1.5) the constraints of f apply to int. A qualified or member
// call keeps its arguments in the written name.
function recordExplicitArguments(callee: SyntaxNode | null, classes: ParameterTypeClass[]) {
  if (callee?.type !== 'template_function' || !classes.length) return;
  const explicitTypeArguments = callee.childForFieldName('arguments')?.text;
  if (explicitTypeArguments) classes[0] = { ...classes[0], explicitTypeArguments };
}

function inferCppBinaryOperatorArgTypes(
  node: SyntaxNode,
  includeLeftOperand: boolean,
): string[] | undefined {
  const operands = binaryOperatorOperands(node, includeLeftOperand);
  if (operands.length === 0) return undefined;
  const types = operands.map(inferCppExpressionType);
  return types.length > 0 ? types : undefined;
}

function inferCppBinaryOperatorArgTypeClasses(
  node: SyntaxNode,
  includeLeftOperand: boolean,
): ParameterTypeClass[] | undefined {
  const operands = binaryOperatorOperands(node, includeLeftOperand);
  if (operands.length === 0) return undefined;
  const classes = operands.map(inferCppExpressionTypeClass);
  return classes.length > 0 ? classes : undefined;
}

function binaryOperatorOperands(node: SyntaxNode, includeLeftOperand: boolean): SyntaxNode[] {
  const operands: SyntaxNode[] = [];
  const left = node.childForFieldName('left');
  const right = node.childForFieldName('right');
  if (includeLeftOperand && left !== null) operands.push(left);
  if (right !== null) operands.push(right);
  return operands;
}

function isPrimitiveOnlyBinaryOperator(node: SyntaxNode): boolean {
  const operands = binaryOperatorOperands(node, true);
  return operands.length > 0 && operands.every((operand) => isBuiltinOperatorType(operand));
}

function isBuiltinOperatorType(node: SyntaxNode): boolean {
  const type = inferCppExpressionType(node);
  return (
    type === 'bool' ||
    type === 'char' ||
    type === 'double' ||
    type === 'float' ||
    type === 'int' ||
    type === 'long' ||
    type === 'short' ||
    type === 'signed' ||
    type === 'unsigned'
  );
}

function inferCppCallTemporaryType(node: SyntaxNode): string {
  const callee = node.childForFieldName('function');
  if (callee === null) return '';
  const candidate = normalizeCppParamType(callee.text);
  if (candidate === '') return '';
  return isKnownQualifiedClassName(callee, candidate) ? candidate : '';
}

/** Record the same constructor on the inner call that supplied the outer argument type. */
function markCppTemporaryConstructor(grouped: Record<string, Capture>, call?: SyntaxNode): void {
  if (call?.type !== 'call_expression' || call.parent?.type !== 'argument_list') return;
  const target = call.childForFieldName('function');
  if (
    !target ||
    !['identifier', 'qualified_identifier'].includes(target.type) ||
    !inferCppCallTemporaryType(call)
  )
    return;
  grouped['@reference.call.constructor'] = nodeToCapture('@reference.call.constructor', call);
  delete grouped['@reference.call.free'];
  delete grouped['@reference.call.qualified'];
  if (target.type === 'qualified_identifier') {
    const owner = visibleClassSpelling(call, normalizeCppParamType(target.text));
    if (owner)
      grouped['@reference.qualified-name'] = syntheticCapture(
        '@reference.qualified-name',
        target,
        owner.slice(2).replaceAll('::', '.'),
      );
    delete grouped['@reference.receiver'];
  }
}

function inferCppTemporaryConstructedType(node: SyntaxNode): string {
  if (node.type === 'compound_literal_expression') {
    const typeNode = node.childForFieldName('type');
    return typeNode === null ? '' : normalizeCppParamType(typeNode.text);
  }
  if (node.type === 'call_expression') {
    return inferCppCallTemporaryType(node);
  }
  return '';
}

/** Address-taking for a declared built-in scalar cannot invoke an overloaded operator. */
function builtinAddressType(node: SyntaxNode): ParameterTypeClass | undefined {
  if (node.childForFieldName('operator')?.text !== '&') return undefined;
  const operand = node.childForFieldName('argument');
  if (operand?.type !== 'identifier') return undefined;
  const shape = lookupDeclaredTypeClassForIdentifier(operand);
  if (
    shape.pointerDepth ||
    shape.cv === 'unknown' ||
    !isArithmeticType(shape.typeIdentity ?? shape.base)
  )
    return undefined;
  return {
    base: shape.base,
    typeIdentity: shape.typeIdentity,
    cv: shape.cv,
    indirection: 'pointer',
    pointerDepth: 1,
    valueCategory: 'rvalue',
  };
}

function inferCppExpressionType(node: SyntaxNode): string {
  if (node.type === 'pointer_expression') return builtinAddressType(node)?.base ?? '';
  const litType = inferCppLiteralType(node);
  if (litType !== '') return litType;
  if (node.type === 'identifier') return lookupDeclaredTypeForIdentifier(node);
  return inferCppTemporaryConstructedType(node);
}

const integerTypeWords = new Set(['signed', 'unsigned', 'short', 'long', 'int']);

/**
 * `T{}` for an integer type other than the character types and bool. g++ takes the
 * value zero of such a temporary for a null pointer constant, so `f(int{})` binds
 * `f(int*)`; clang++ and the standard ([conv.ptr]: an integer literal) do not. The
 * conversion to a pointer parameter is therefore unknown.
 */
function isValueInitializedInteger(node: SyntaxNode): boolean {
  const typeText = node.childForFieldName('type')?.text;
  if (typeText === undefined || node.childForFieldName('value')?.namedChildCount !== 0) {
    return false;
  }
  return typeText.split(/\s+/).every((word) => integerTypeWords.has(word));
}

function inferCppExpressionTypeClass(node: SyntaxNode): ParameterTypeClass {
  if (node.type === 'pointer_expression')
    return builtinAddressType(node) ?? unknownTypeClass('unknown');
  if (node.type === 'number_literal') {
    return cppNumberLiteralClass(node.text) ?? unknownTypeClass('unknown');
  }
  const litType = inferCppLiteralType(node);
  if (litType === 'string') return stringLiteralShape(node);
  if (litType !== '') return valueTypeClass(litType, literalValueCategory(node));
  if (node.type === 'identifier') {
    const declared = lookupDeclaredTypeClassForIdentifier(node);
    // A plain name that resolved to a declared variable or parameter is an lvalue.
    return declared.cv === 'unknown' ? declared : { ...declared, valueCategory: 'lvalue' };
  }
  const tempType = inferCppTemporaryConstructedType(node);
  if (tempType !== '') {
    const shape = valueTypeClass(tempType, temporaryValueCategory(node));
    if (isValueInitializedInteger(node)) shape.maybeNullPointerConstant = true;
    // Keep the same template arguments for Wrap<Cat>{} as for a named Wrap<Cat>.
    const field = node.type === 'compound_literal_expression' ? 'type' : 'function';
    const written = node.childForFieldName(field)?.text;
    return written?.includes('<') ? { ...shape, ...templateArgumentsFor(written) } : shape;
  }
  return unknownTypeClass('unknown');
}

/** Escapes, raw spellings and non-basic characters can change the number of code units. */
function plainStringLiteralExtent(tokens: readonly SyntaxNode[]): string {
  let extent = 1; // The concatenated array has one terminating null.
  for (const token of tokens) {
    const contents = /^(?:u8|u|U|L)?"([^"\\]*)"$/.exec(token.text)?.[1];
    if (contents === undefined || /[^\x20-\x7e]/u.test(contents)) return '';
    extent += contents.length;
  }
  return String(extent);
}

function stringLiteralShape(node: SyntaxNode): ParameterTypeClass {
  const tokens = node.type === 'concatenated_string' ? node.namedChildren : [node];
  const element = stringLiteralElementType(tokens);
  if (!element) return unknownTypeClass('string');
  return {
    base: 'string',
    typeIdentity: element,
    cv: 'const',
    indirection: 'pointer',
    pointerDepth: 1,
    sourceArrayType: `const ${element}[${plainStringLiteralExtent(tokens)}]`,
  };
}

function literalValueCategory(node: SyntaxNode): ParameterTypeClass['valueCategory'] {
  switch (node.type) {
    case 'initializer_list':
    case 'string_literal':
    case 'raw_string_literal':
    case 'concatenated_string':
      return undefined;
    default:
      return 'rvalue';
  }
}

/** `T()` and `T{}` are prvalues; the GNU `(T){}` compound literal is an lvalue, so it stays unknown. */
function temporaryValueCategory(node: SyntaxNode): ParameterTypeClass['valueCategory'] {
  return node.childForFieldName('type')?.type === 'type_descriptor' ? undefined : 'rvalue';
}

function valueTypeClass(
  base: string,
  valueCategory?: ParameterTypeClass['valueCategory'],
  typeIdentity = base,
): ParameterTypeClass {
  return {
    base,
    cv: 'none',
    indirection: 'value',
    pointerDepth: 0,
    ...(valueCategory !== undefined ? { valueCategory } : {}),
    ...(typeIdentity !== base ? { typeIdentity } : {}),
  };
}

function unknownTypeClass(base: string): ParameterTypeClass {
  return { base, cv: 'unknown', indirection: 'unknown', pointerDepth: 0 };
}

/**
 * Infer the canonical type name of a C++ literal AST node.
 * Returns empty string for non-literal / unknown nodes.
 */
function inferCppLiteralType(node: SyntaxNode): string {
  switch (node.type) {
    case 'initializer_list':
      return inferCppBracedInitType(node);
    case 'number_literal':
      return cppNumberLiteralClass(node.text)?.base ?? '';
    case 'string_literal':
    case 'raw_string_literal':
    case 'concatenated_string':
      return 'string';
    case 'char_literal':
      return characterLiteralType(node);
    case 'true':
    case 'false':
      return 'bool';
    case 'null':
    case 'nullptr':
      return 'null';
    default:
      return '';
  }
}

const DECIMAL_FLOAT_FORMS = [/^(?:\d+\.\d*|\.\d+)(?:e[+-]?\d+)?$/i, /^\d+e[+-]?\d+$/i];
const HEX_FLOAT = /^0x([a-f\d.]+)p[+-]?\d+$/i;
const HEX_FLOAT_MANTISSAS = [/^[a-f\d]+(?:\.[a-f\d]*)?$/i, /^\.[a-f\d]+$/i];

// [lex.icon]: the first type of the suffix's list that holds the value, with the
// LP64 widths g++ uses on Linux and macOS (int 32 bits, long and long long 64).
// On an LLP64 target `long` has 32 bits; the types only differ by name and every
// integer type converts to the others at the same rank, so only the preference
// for an exact `long` parameter over a conversion can go missing there.
const INTEGER_LITERAL_TYPES = [
  { type: 'int', bits: 32, unsigned: false },
  { type: 'unsigned int', bits: 32, unsigned: true },
  { type: 'long', bits: 64, unsigned: false },
  { type: 'unsigned long', bits: 64, unsigned: true },
  { type: 'long long', bits: 64, unsigned: false },
  { type: 'unsigned long long', bits: 64, unsigned: true },
];
// On LP64 the signed counterpart of size_t is long. Its unsigned counterpart
// follows it in the table, and no later entry has a wider range.
const INTEGER_LITERAL_FIRST_TYPE: Record<string, number> = { '': 0, l: 2, ll: 4, z: 2 };

function integerLiteralMagnitude(digits: string): bigint | undefined {
  // A literal of up to six characters always fits an int.
  return digits.length <= 6 ? 0n : integerLiteralValue(digits);
}

function integerLiteralClass(digits: string, rawSuffix: string): ParameterTypeClass | undefined {
  const suffix = rawSuffix.toLowerCase();
  const magnitude = integerLiteralMagnitude(digits);
  if (magnitude === undefined) return undefined;
  const unsigned = suffix.includes('u');
  // A decimal literal without `u` takes only signed types; `u` takes only unsigned ones.
  const signedOnly = !unsigned && /^[1-9]/.test(digits);
  const first = INTEGER_LITERAL_FIRST_TYPE[suffix.replace('u', '')];
  const type = INTEGER_LITERAL_TYPES.slice(first).find(
    (candidate) =>
      (!unsigned || candidate.unsigned) &&
      (!signedOnly || !candidate.unsigned) &&
      magnitude < 1n << BigInt(candidate.bits - (candidate.unsigned ? 0 : 1)),
  );
  return type === undefined ? undefined : valueTypeClass('int', 'rvalue', type.type);
}

/** A hexadecimal floating literal needs a mantissa with at least one digit and a binary exponent. */
function isHexFloatBody(body: string): boolean {
  const mantissa = HEX_FLOAT.exec(body)?.[1];
  return mantissa !== undefined && HEX_FLOAT_MANTISSAS.some((form) => form.test(mantissa));
}

function floatingLiteralType(suffix: string): string {
  if (suffix === 'f') return 'float';
  if (suffix === 'l') return 'long double';
  return 'double';
}

/** A floating literal's body never ends in `f` or `l`, so a trailing one is the suffix. */
function floatingLiteralClass(text: string): ParameterTypeClass | undefined {
  const suffix = /[fl]$/i.test(text) ? text.slice(-1).toLowerCase() : '';
  const body = text.slice(0, text.length - suffix.length);
  if (!DECIMAL_FLOAT_FORMS.some((form) => form.test(body)) && !isHexFloatBody(body)) {
    return undefined;
  }
  return valueTypeClass('double', 'rvalue', floatingLiteralType(suffix));
}

/** Return the first type of a built-in literal suffix when the value fits it. */
function cppNumberLiteralClass(raw: string): ParameterTypeClass | undefined {
  const text = raw.replace(/^[+-]/, '').replaceAll("'", '');
  const integer = splitIntegerLiteral(text);
  if (integer !== undefined) {
    const shape = integerLiteralClass(integer.digits, integer.suffix);
    return shape && !/^[+-]/.test(raw) && /^0(?:[bx])?0*$/i.test(integer.digits)
      ? { ...shape, nullPointerConstant: true }
      : shape;
  }
  return floatingLiteralClass(text);
}

function inferCppBracedInitType(node: SyntaxNode): string {
  const elementTypes: string[] = [];
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (child === null) continue;
    if (child.type === ',' || child.type === '{' || child.type === '}') continue;
    const elementType = inferCppLiteralType(child);
    if (elementType === '' || elementType.startsWith(CPP_BRACED_INIT_TYPE_PREFIX)) {
      return `${CPP_BRACED_INIT_TYPE_PREFIX}unknown:${elementTypes.length + 1}`;
    }
    elementTypes.push(elementType);
  }
  if (elementTypes.length === 0) return `${CPP_BRACED_INIT_TYPE_PREFIX}unknown:0`;
  const first = elementTypes[0];
  return elementTypes.every((type) => type === first)
    ? `${CPP_BRACED_INIT_TYPE_PREFIX}${first}:${elementTypes.length}`
    : `${CPP_BRACED_INIT_TYPE_PREFIX}unknown:${elementTypes.length}`;
}

/**
 * Per-file lookup index (#2432). Reset at the top of `emitCppScopeCaptures`
 * (the single per-file entry) and populated lazily by the lookup helpers
 * below. Everything is keyed by `SyntaxNode.id` — node WRAPPER objects are
 * recreated per access by the tree-sitter binding, so object identity (and
 * therefore WeakMap keys) would silently never hit.
 *
 * - `typeNames`: enum names and scoped ordinary/class declaration positions,
 *   collected by ONE root DFS on first `isKnownEnumName` query (was: one
 *   full-tree DFS per identifier argument — the #2432 hotspot).
 * - `scopeDecls`: each block's variable declarators by name. Lookup checks
 *   the point of declaration before considering the next enclosing block.
 * - `fnParams`: per `function_definition`/`function_declarator`, map of
 *   parameter name → `parameter_declaration` (null when the function has
 *   no parameter list, preserving the scan's early-return semantics).
 */
interface CppFileLookupIndex {
  typeNames: CppTypeNames | null;
  templates: ReturnType<typeof collectCppCtadDeclarations>['templates'];
  scopeDecls: Map<number, Map<string, SyntaxNode>>;
  deducedArguments: Map<number, string[] | undefined>;
  fnParams: Map<number, Map<string, SyntaxNode> | null>;
}

let fileLookupIndex: CppFileLookupIndex = {
  typeNames: null,
  templates: new Map(),
  scopeDecls: new Map(),
  deducedArguments: new Map(),
  fnParams: new Map(),
};

function resetCppFileLookupIndex(templates: CppFileLookupIndex['templates']): void {
  fileLookupIndex = {
    typeNames: null,
    templates,
    scopeDecls: new Map(),
    deducedArguments: new Map(),
    fnParams: new Map(),
  };
}

/** Record a using-declaration under the name it introduces, or `*` for a using-directive. */
function recordUsingDeclaration(decls: Map<string, SyntaxNode>, statement: SyntaxNode): void {
  const use = splitCppUsingDecl(statement);
  const name = use?.['@import.name']?.text ?? '*';
  if (!decls.has(name)) decls.set(name, statement);
}

/** Record every declarator of a declaration, including siblings in `int *p, x`. */
function recordDeclarators(decls: Map<string, SyntaxNode>, statement: SyntaxNode): void {
  for (const declarator of statement.childrenForFieldName('declarator')) {
    if (!declarator) continue;
    const name = extractDeclaratorLeafName(declarator);
    if (name && !decls.has(name)) decls.set(name, declarator);
  }
}

/** Index the declarator of each local, including siblings in `int *p, x`. */
function scopeDeclarationsFor(scope: SyntaxNode): Map<string, SyntaxNode> {
  const cached = fileLookupIndex.scopeDecls.get(scope.id);
  if (cached !== undefined) return cached;
  const decls = new Map<string, SyntaxNode>();
  for (const statement of scope.namedChildren) {
    if (statement?.type === 'using_declaration') {
      recordUsingDeclaration(decls, statement);
    } else if (statement?.type === 'declaration' || statement?.type === 'function_definition') {
      recordDeclarators(decls, statement);
    }
  }
  fileLookupIndex.scopeDecls.set(scope.id, decls);
  return decls;
}

const BLOCK_SCOPE_TYPES = new Set([
  'compound_statement',
  'translation_unit',
  'declaration_list',
  'for_statement',
]);
const FUNCTION_SCOPE_TYPES = new Set([
  'function_definition',
  'function_declarator',
  'lambda_expression',
]);

/** The outcome of looking a name up in one scope: the declarator found, possibly none. */
interface ScopeVerdict {
  readonly declarator: SyntaxNode | undefined;
}

const USING_DIRECTIVE = Symbol('using-directive');

/** A using-directive introduces names at namespace scope, after local lookup. */
function lookupInBlockScope(
  scope: SyntaxNode,
  identifier: SyntaxNode,
): ScopeVerdict | typeof USING_DIRECTIVE | undefined {
  const declarations = scopeDeclarationsFor(scope);
  const declarator = declarations.get(identifier.text);
  const wildcard = declarations.get('*');
  const nameAndType =
    declarator?.type === 'init_declarator'
      ? declarator.childForFieldName('declarator')
      : declarator;
  if ((nameAndType?.endIndex ?? Infinity) <= identifier.startIndex) {
    // A block-scope function declaration may redeclare an outer name.
    // Its linkage must be established before treating it as a function value.
    if (scope.type === 'compound_statement' && nameAndType?.type === 'function_declarator') {
      return { declarator: undefined };
    }
    return { declarator };
  }
  if ((wildcard?.endIndex ?? Infinity) <= identifier.startIndex) return USING_DIRECTIVE;
  return undefined;
}

/** A function, declarator or lambda scope decides for its parameters and for a detached member. */
function lookupInFunctionScope(
  scope: SyntaxNode,
  identifier: SyntaxNode,
): ScopeVerdict | undefined {
  const parameter = enclosingFunctionParametersFor(scope)?.get(identifier.text);
  const declarator = parameter?.childForFieldName('declarator');
  if (declarator && declarator.endIndex <= identifier.startIndex) return { declarator };
  // A detached member can see class members outside this syntax subtree.
  if (scope.type === 'function_definition' && findCppOutOfLineQualifiedDeclarator(scope)) {
    return { declarator: undefined };
  }
  return undefined;
}

function lookupCppVariableDeclarator(identifier: SyntaxNode): SyntaxNode | undefined {
  let hasUsingDirective = false;
  for (let scope = identifier.parent; scope !== null; scope = scope.parent) {
    if (scope.type === 'field_declaration_list') return undefined;
    const namespaceScope = scope.type === 'translation_unit' || scope.type === 'declaration_list';
    if (hasUsingDirective && namespaceScope) return undefined;
    let verdict: ScopeVerdict | typeof USING_DIRECTIVE | undefined;
    if (BLOCK_SCOPE_TYPES.has(scope.type)) verdict = lookupInBlockScope(scope, identifier);
    else if (FUNCTION_SCOPE_TYPES.has(scope.type))
      verdict = lookupInFunctionScope(scope, identifier);
    if (verdict === USING_DIRECTIVE) {
      if (namespaceScope) return undefined;
      hasUsingDirective = true;
    } else if (verdict) return verdict.declarator;
  }
  return undefined;
}

function lookupDeclaredTypeForIdentifier(identNode: SyntaxNode): string {
  const typeNode = lookupCppVariableDeclarator(identNode)?.parent?.childForFieldName('type');
  return typeNode?.type === 'placeholder_type_specifier'
    ? ''
    : normalizeCppTypeText(typeNode?.text ?? '');
}

function completeStringArrayBound(shape: ParameterTypeClass, declarator: SyntaxNode): void {
  if (!shape.sourceArrayType?.endsWith('[]')) return;
  const value = declarator.childForFieldName('value');
  if (!value || inferCppLiteralType(value) !== 'string') return;
  const literal = stringLiteralShape(value);
  if (literal.typeIdentity === shape.base && literal.sourceArrayType) {
    const bound = literal.sourceArrayType.slice(literal.sourceArrayType.lastIndexOf('['));
    shape.sourceArrayType = shape.sourceArrayType.slice(0, -2) + bound;
  }
}

function lookupDeclaredTypeClassForIdentifier(identNode: SyntaxNode): ParameterTypeClass {
  return typeClassForDeclarator(lookupCppVariableDeclarator(identNode));
}

function typeClassForDeclarator(declarator: SyntaxNode | undefined): ParameterTypeClass {
  const declaration = declarator?.parent;
  const type = declaration?.childForFieldName('type');
  if (!declarator || !declaration || !type || type.type === 'placeholder_type_specifier') {
    return unknownTypeClass('unknown');
  }
  const typeClass = classifyCppDeclaredType(declaration, declarator);
  if (typeClass.indirection === 'value') {
    const callback = visibleCallbackType(type);
    if (callback) return callback;
  }
  completeStringArrayBound(typeClass, declarator);
  if (!typeClass.templateArguments) {
    const deduced = localTemplateArguments(declarator);
    if (deduced?.length) return { ...typeClass, templateArguments: deduced };
  }
  const kind = visibleEnumKind(declaration, typeClass.base);
  if (!kind) return typeClass;
  const prefix = kind === 'unscoped' ? 'enum:unscoped:' : 'enum:';
  return { ...typeClass, base: prefix + typeClass.base };
}

// Cache by the declarator, not the spelling, so that shadowed locals stay distinct.
// Mark a lookup in progress before following identifiers in its initializer.
function localTemplateArguments(declarator: SyntaxNode): string[] | undefined {
  if (declarator.type !== 'init_declarator' || !declarator.parent) return undefined;
  const memo = fileLookupIndex.deducedArguments;
  if (memo.has(declarator.id)) return memo.get(declarator.id);
  memo.set(declarator.id, undefined);
  const args = inferLocalCppCtadTemplateArguments(
    declarator.parent,
    fileLookupIndex.templates,
    lookupFullTypeSpellingForIdentifier,
    cppNumberLiteralClass,
  );
  memo.set(declarator.id, args);
  return args;
}

function lookupFullTypeSpellingForIdentifier(identNode: SyntaxNode): string {
  const declarator = lookupCppVariableDeclarator(identNode);
  if (!declarator?.parent) return '';
  const spelling = formatDeclarationNodeTypeSpelling(declarator.parent, declarator);
  if (!spelling || spelling.includes('<')) return spelling;
  const args = localTemplateArguments(declarator);
  return args?.length ? `${spelling}<${args.join(', ')}>` : spelling;
}

function formatDeclarationNodeTypeSpelling(
  declOrParam: SyntaxNode,
  declarator: SyntaxNode,
): string {
  const typeNode = declOrParam.childForFieldName('type');
  if (typeNode === null || typeNode.type === 'placeholder_type_specifier') return '';
  const nameOrWrapper =
    declarator.type === 'init_declarator' ? declarator.childForFieldName('declarator') : declarator;
  // A local reference keeps pointer and reference wrappers but omits array bounds.
  return formatMemberOrParamSpelling(declOrParam, typeNode, nameOrWrapper, false);
}

function functionDeclaratorOf(fnNode: SyntaxNode): SyntaxNode | null {
  if (fnNode.type === 'lambda_expression') return fnNode.childForFieldName('declarator');
  if (fnNode.type === 'function_declarator') return fnNode;
  return findFirstDescendantOfType(fnNode, 'function_declarator');
}

function indexParametersByName(params: SyntaxNode): Map<string, SyntaxNode> {
  const index = new Map<string, SyntaxNode>();
  for (let i = 0; i < params.namedChildCount; i++) {
    const param = params.namedChild(i);
    if (param?.type !== 'parameter_declaration' && param?.type !== 'optional_parameter_declaration')
      continue;
    const declarator = param.childForFieldName('declarator');
    if (declarator === null) continue;
    const name = extractDeclaratorLeafName(declarator);
    if (!name || index.has(name)) continue;
    index.set(name, param);
  }
  return index;
}

/**
 * First-wins map of a function's `parameter_declaration`s by declarator
 * leaf name (#2432; was a per-identifier scan). `null` when the function
 * has no parameter list — the caller returns null without walking further
 * up, preserving the replaced scan's early-return.
 */
function enclosingFunctionParametersFor(fnNode: SyntaxNode): Map<string, SyntaxNode> | null {
  const cached = fileLookupIndex.fnParams.get(fnNode.id);
  if (cached !== undefined) return cached;
  const params = functionDeclaratorOf(fnNode)?.childForFieldName('parameters') ?? null;
  const index = params === null ? null : indexParametersByName(params);
  fileLookupIndex.fnParams.set(fnNode.id, index);
  return index;
}

/** Normalize a type-specifier text for argument type matching.
 *  Strips qualifiers (const, volatile), namespace prefixes (std::),
 *  and pointer/reference markers. */
function normalizeCppTypeText(text: string): string {
  let t = text.trim();
  t = t.replace(/\b(const|volatile|static|extern|mutable)\b/g, '').trim();
  t = t.replace(/^.*::/, ''); // strip namespace prefix
  t = t.replace(/[*&]/g, '').trim();
  return t;
}

interface CppTypeNames {
  callbackAliases: Map<string, { at: number; shape: ParameterTypeClass }>;
  enumNames: Set<string>;
  enums: Map<string, { at: number; kind: 'scoped' | 'unscoped' }>;
  classNames: Set<string>;
  classes: Map<string, number>;
  ordinaryNames: Map<string, number>;
}

const classSpecifiers = new Set(['class_specifier', 'struct_specifier', 'union_specifier']);
const localScopes = new Set([
  'compound_statement',
  'function_definition',
  'lambda_expression',
  'for_statement',
  'for_range_loop',
  'if_statement',
  'switch_statement',
  'while_statement',
  'catch_clause',
]);

/** Named scopes can reopen. A local block is visible only to its own descendants. */
function cppTypeScopePart(node: SyntaxNode): string | undefined {
  if (localScopes.has(node.type)) return `@${node.id}`;
  if (classSpecifiers.has(node.type) || node.type === 'namespace_definition') {
    const name = node.childForFieldName('name');
    return name ? normalizeCppParamType(name.text) : undefined;
  }
  return undefined;
}

function enclosingCppTypeScopeParts(node: SyntaxNode): { name: string; at: number }[] {
  const parts: { name: string; at: number }[] = [];
  let child = node;
  let inBody = false;
  for (let scope = node.parent; scope; scope = scope.parent) {
    if (scope.type === 'function_definition' && scope.childForFieldName('body')?.id === child.id) {
      inBody = true;
    }
    const part = cppTypeScopePart(scope);
    if (part) {
      // An inline member body sees the complete class, including members declared later.
      const at = inBody && classSpecifiers.has(scope.type) ? scope.endIndex : node.startIndex;
      parts.unshift({ name: part, at });
    }
    child = scope;
  }
  return parts;
}

function cppScopeVisibility(node: SyntaxNode): Map<string, number> {
  const positions = new Map([['', node.startIndex]]);
  let prefix = '';
  for (const { name, at } of enclosingCppTypeScopeParts(node)) {
    for (const part of name.split('::')) {
      prefix += part + '::';
      positions.set(prefix, at);
    }
  }
  return positions;
}

function recordFirstDeclaration(index: Map<string, number>, key: string, at: number): void {
  index.set(key, Math.min(at, index.get(key) ?? Infinity));
}

function recordEnumName(
  node: SyntaxNode,
  nameNode: SyntaxNode,
  scope: string,
  names: CppTypeNames,
): void {
  names.enumNames.add(nameNode.text);
  const key = scope + nameNode.text;
  if (names.enums.has(key)) return;
  const scoped = node.children.some((child) => child?.type === 'class' || child?.type === 'struct');
  names.enums.set(key, { at: nameNode.startIndex, kind: scoped ? 'scoped' : 'unscoped' });
}

function recordOrdinaryDeclarators(node: SyntaxNode, scope: string, names: CppTypeNames): void {
  for (const declarator of node.childrenForFieldName('declarator')) {
    if (!declarator) continue;
    const name = extractDeclaratorLeafName(declarator, true);
    // A constructor does not introduce an ordinary name hiding its class.
    if (!name || scope.endsWith(`::${name}::`) || scope === name + '::') continue;
    recordFirstDeclaration(names.ordinaryNames, scope + name, declarator.startIndex);
  }
}

function recordCallbackAlias(
  node: SyntaxNode,
  scope: string,
  aliases: CppTypeNames['callbackAliases'],
): void {
  const record = (name: string, type: SyntaxNode, declarator: SyntaxNode) => {
    const key = scope + name;
    const at = declarator.startIndex;
    if ((aliases.get(key)?.at ?? Infinity) <= at) return;
    const shape = classifyCppDeclaredType(type, declarator);
    if (shape.pointeeKind === 'function') aliases.set(key, { at, shape });
  };
  if (node.type === 'alias_declaration') {
    const type = node.childForFieldName('type');
    const target = type?.childForFieldName('declarator');
    const name = node.childForFieldName('name');
    if (type && target?.type === 'abstract_function_declarator' && name)
      record(name.text, type, target);
    return;
  }
  for (const decl of node.childrenForFieldName('declarator')) {
    if (decl?.type !== 'function_declarator') continue;
    const name = extractDeclaratorLeafName(decl);
    if (name) record(name, node, decl);
  }
}

/** Headers with no calls may never have needed a local type lookup. Read
 * just the alias declarations in that case. Only file-scope names pass
 * through an include as bare type names. */
function fileCallbackTypes(root: SyntaxNode, source: string): [string, ParameterTypeClass][] {
  if (!source.includes('typedef') && !source.includes('using')) return [];
  const aliases: CppTypeNames['callbackAliases'] =
    fileLookupIndex.typeNames?.callbackAliases ?? new Map();
  if (!fileLookupIndex.typeNames) {
    for (const node of root.descendantsOfType(['alias_declaration', 'type_definition'])) {
      if (enclosingCppTypeScopeParts(node).length === 0) recordCallbackAlias(node, '', aliases);
    }
  }
  const callbacks: [string, ParameterTypeClass][] = [];
  for (const [name, { shape }] of aliases) {
    if (!name.includes('::')) callbacks.push([name, shape]);
  }
  return callbacks;
}

function collectNodeTypeNames(node: SyntaxNode, scope: string, names: CppTypeNames): void {
  const nameNode = node.childForFieldName('name');
  if (node.type === 'enum_specifier' && nameNode) recordEnumName(node, nameNode, scope, names);
  if (classSpecifiers.has(node.type) && nameNode) {
    const name = normalizeCppParamType(nameNode.text);
    names.classNames.add(name.split('::').pop() ?? name);
    recordFirstDeclaration(names.classes, scope + name, nameNode.startIndex);
  }
  if (ordinaryDeclarations.has(node.type)) recordOrdinaryDeclarators(node, scope, names);
  if (node.type === 'alias_declaration' || node.type === 'type_definition')
    recordCallbackAlias(node, scope, names.callbackAliases);
}

const ordinaryDeclarations = new Set(['declaration', 'field_declaration', 'function_definition']);

function recordScopeParameters(node: SyntaxNode, scope: string, names: CppTypeNames): void {
  if (node.type !== 'function_definition' && node.type !== 'lambda_expression') return;
  const parameters = enclosingFunctionParametersFor(node);
  if (!parameters) return;
  for (const [name, parameter] of parameters) {
    recordFirstDeclaration(names.ordinaryNames, scope + name, parameter.startIndex);
  }
}

function ensureTypeNamesIndexed(node: SyntaxNode): CppTypeNames {
  if (fileLookupIndex.typeNames) return fileLookupIndex.typeNames;
  const names: CppTypeNames = {
    callbackAliases: new Map(),
    enumNames: new Set(),
    enums: new Map(),
    classNames: new Set(),
    classes: new Map(),
    ordinaryNames: new Map(),
  };
  let root = node;
  while (root.parent) root = root.parent;
  const stack = [{ node: root, scope: '' }];
  while (stack.length) {
    const entry = stack.pop();
    if (!entry) continue;
    collectNodeTypeNames(entry.node, entry.scope, names);
    const part = cppTypeScopePart(entry.node);
    const scope = part ? entry.scope + part + '::' : entry.scope;
    recordScopeParameters(entry.node, scope, names);
    for (const child of entry.node.namedChildren) {
      if (child) stack.push({ node: child, scope });
    }
  }
  fileLookupIndex.typeNames = names;
  return names;
}

function isKnownEnumName(node: SyntaxNode, typeName: string): boolean {
  if (typeName === '' || typeName === 'unknown') return false;
  return ensureTypeNamesIndexed(node).enumNames.has(typeName);
}

/** Resolve an enum at the declaration of the argument, including a nearer class hiding an enum. */
function visibleEnumKind(node: SyntaxNode, type: string): 'scoped' | 'unscoped' | undefined {
  const leaf = type.split('::').at(-1) ?? '';
  if (!isKnownEnumName(node, leaf)) return undefined;
  const names = ensureTypeNamesIndexed(node);
  const scopes = [...cppScopeVisibility(node)];
  scopes.reverse();
  for (const [prefix, at] of scopes) {
    if (type.startsWith('::') && prefix) continue;
    const key = prefix + type.replace(/^::/, '');
    if ((names.classes.get(key) ?? Infinity) <= at) return undefined;
    const found = names.enums.get(key);
    if (!found) continue;
    if (found.at <= at) return found.kind;
  }
  return undefined;
}

function classAtScope(names: CppTypeNames, key: string, at: number): boolean | undefined {
  if ((names.ordinaryNames.get(key) ?? Infinity) <= at) return false;
  if ((names.classes.get(key) ?? Infinity) <= at) return true;
  return undefined;
}

function isKnownQualifiedClassName(node: SyntaxNode, qualifiedName: string): boolean {
  return visibleClassSpelling(node, qualifiedName) !== undefined;
}

function visibleClassSpelling(node: SyntaxNode, qualifiedName: string): string | undefined {
  const names = ensureTypeNamesIndexed(node);
  const leaf = qualifiedName.split('::').at(-1) ?? '';
  if (!names.classNames.has(leaf)) return undefined;
  const positions = cppScopeVisibility(node);
  const absolute = qualifiedName.startsWith('::');
  const name = absolute ? qualifiedName.slice(2) : qualifiedName;
  const prefixes = absolute ? [''] : Array.from(positions.keys());
  prefixes.reverse();
  for (const prefix of prefixes) {
    const key = prefix + name;
    const owner = key.slice(0, -leaf.length);
    const found = classAtScope(names, key, positions.get(owner) ?? node.startIndex);
    if (found !== undefined) return found ? '::' + key : undefined;
  }
  return undefined;
}

/**
 * Detect whether a `namespace_definition` AST node is inline.
 * Tree-sitter-cpp exposes the `inline` keyword as an anonymous child
 * node — we scan direct children for that keyword.
 */
export function isInlineNamespace(nsNode: SyntaxNode): boolean {
  for (let i = 0; i < nsNode.childCount; i++) {
    const c = nsNode.child(i);
    if (c === null) continue;
    if (c.type === 'inline') return true;
    // Some grammar variants surface keywords by their text rather than
    // by a dedicated node type; check both for resilience.
    if (c.text === 'inline' && (c.type === 'storage_class_specifier' || c.type === 'inline')) {
      return true;
    }
  }
  return false;
}

/**
 * Detect `(f)(args)` shape — the call-expression's `function` field is a
 * `parenthesized_expression`. ISO C++ specifies that this form suppresses
 * ADL (`[basic.lookup.argdep]/3.1`): the parenthesized name is treated as
 * an ordinary unqualified-lookup-only callee.
 */
function isParenthesizedFunctionCall(callNode: SyntaxNode): boolean {
  const fn = callNode.childForFieldName('function');
  return fn !== null && fn.type === 'parenthesized_expression';
}

/**
 * Per-argument ADL classification: walk each argument of a free call and
 * classify its declared type for associated-namespace lookup.
 *
 * Value/pointer/reference class-typed args and template specializations
 * with explicit type arguments contribute; function pointers, primitives,
 * literals, and other unsupported shapes produce an empty result.
 *
 * Class-typed values/pointers/references (`N::S`, `N::S*`, `N::S&`) all
 * preserve the class name for associated-namespace lookup.
 * Function pointers remain excluded even when their return type names a
 * class, because the associated entity is the pointed-to function type,
 * not the return type.
 */
function inferCppCallAdlArgs(callNode: SyntaxNode): CppAdlArgInfo[] {
  const argList = callNode.childForFieldName('arguments');
  if (argList === null) return [];
  const out: CppAdlArgInfo[] = [];
  for (let i = 0; i < argList.childCount; i++) {
    const child = argList.child(i);
    if (child === null) continue;
    if (child.type === ',' || child.type === '(' || child.type === ')') continue;
    out.push(classifyAdlArg(child));
  }
  return out;
}

const ADL_TEMPLATE_RECURSION_MAX_DEPTH = 8;
const EMPTY_ADL_ARG: CppAdlArgInfo = {
  simpleClassName: '',
  templateSimpleClassName: '',
  templateNamespace: '',
  templateArgClassNames: [],
  templateArgNamespaces: [],
};

function classifyAdlArg(argNode: SyntaxNode): CppAdlArgInfo {
  // Literals and primitive-shaped expressions never have associated namespaces.
  if (
    argNode.type === 'number_literal' ||
    argNode.type === 'string_literal' ||
    argNode.type === 'raw_string_literal' ||
    argNode.type === 'char_literal' ||
    argNode.type === 'true' ||
    argNode.type === 'false' ||
    argNode.type === 'null' ||
    argNode.type === 'nullptr'
  ) {
    return EMPTY_ADL_ARG;
  }
  // Qualified expression (a::b) — may be a function, variable, enum value,
  // or static member. Record as a potential function reference; resolution
  // time verifies via workspace lookup that a Function/Method with this simple
  // name exists in the extracted namespace before contributing to the set.
  if (argNode.type === 'qualified_identifier') {
    return {
      simpleClassName: '',
      templateSimpleClassName: '',
      templateNamespace: '',
      templateArgClassNames: [],
      templateArgNamespaces: [],
      functionRefText: argNode.text,
    };
  }
  // Variable reference — look up its declared type (preserving pointer /
  // reference / qualified-name shape; the existing arity-narrowing helper
  // strips this info).
  if (argNode.type === 'identifier') {
    const result = lookupAdlIdentifierType(argNode);
    if (result === null) {
      // An unbound identifier may refer to a namespace-scope function.
      return {
        simpleClassName: '',
        templateSimpleClassName: '',
        templateNamespace: '',
        templateArgClassNames: [],
        templateArgNamespaces: [],
        functionRefText: argNode.text,
      };
    }
    return result;
  }
  // Other shapes (calls, member access, operators) — V1 unsupported.
  return EMPTY_ADL_ARG;
}

/** An alias of a function pointer contributes no class by its written name.
 * Respect scope and declaration order before looking up classes by leaf name. */
function visibleCallbackType(type: SyntaxNode): ParameterTypeClass | undefined {
  if (type.type !== 'type_identifier' && type.type !== 'qualified_identifier') return;
  const names = ensureTypeNamesIndexed(type);
  if (names.callbackAliases.size === 0) return;
  const spelling = type.type === 'type_identifier' ? type.text : normalizeCppParamType(type.text);
  const absolute = spelling.startsWith('::');
  const name = absolute ? spelling.slice(2) : spelling;
  const positions = cppScopeVisibility(type);
  const prefixes = absolute ? [''] : [...positions.keys()].reverse();
  for (const prefix of prefixes) {
    const key = prefix + name;
    const at = positions.get(prefix) ?? type.startIndex;
    const alias = names.callbackAliases.get(key);
    if (alias && alias.at <= at) return alias.shape;
    if ((names.classes.get(key) ?? Infinity) <= at) return;
  }
}

/** Use the same lexical lookup as argument typing, including parameters
 * and shadowing locals. Only a function name contributes its signature. */
function lookupAdlIdentifierType(identNode: SyntaxNode): CppAdlArgInfo | null {
  const declarator = lookupCppVariableDeclarator(identNode);
  const declaration = declarator?.parent;
  if (!declarator || !declaration || declaration.type === 'function_definition') return null;
  if (declarator.type === 'using_declaration') return null;
  const name =
    declarator.type === 'init_declarator' ? declarator.childForFieldName('declarator') : declarator;
  if (!name) return EMPTY_ADL_ARG;
  // A pointer variable or callback parameter must not contribute the
  // return type as its own class, or fall through to a namesake function.
  const fn = findFirstDescendantOfType(name, 'function_declarator');
  if (fn) {
    return declaration.type === 'declaration' &&
      fn.childForFieldName('declarator')?.type === 'identifier'
      ? null
      : EMPTY_ADL_ARG;
  }
  const type = declaration.childForFieldName('type');
  if (!type || type.type === 'placeholder_type_specifier' || visibleCallbackType(type))
    return EMPTY_ADL_ARG;
  const simpleClassName = extractAdlSimpleTypeName(type);
  const arg = { simpleClassName, ...extractAdlTemplateInfo(type) };
  if (!unresolvedFileType(type, simpleClassName)) return arg;
  return { ...arg, unresolvedTypeLine: type.startPosition.row + 1 };
}

/** A file-scope alias can be written as Callback or ::Callback. A
 * namespace-qualified name cannot refer to that same declaration. */
function unresolvedFileType(type: SyntaxNode, name: string): boolean {
  if (type.type === 'type_identifier') return !isKnownQualifiedClassName(type, name);
  if (type.type !== 'qualified_identifier' || type.childForFieldName('scope')) return false;
  return (
    type.childForFieldName('name')?.type === 'type_identifier' &&
    !isKnownQualifiedClassName(type, '::' + name)
  );
}

/** Extract the simple class-like type name from a `type:` field node.
 *  Returns '' for primitives and any other
 *  unsupported type-only shape. Function pointers are filtered at the
 *  declarator level in `lookupAdlIdentifierType`. */
function extractAdlSimpleTypeName(typeNode: SyntaxNode): string {
  if (typeNode.type === 'type_descriptor') {
    const innerType = typeNode.childForFieldName('type');
    if (innerType !== null) return extractAdlSimpleTypeName(innerType);
    for (let i = 0; i < typeNode.childCount; i++) {
      const child = typeNode.child(i);
      if (child === null) continue;
      if (
        child.type === 'type_identifier' ||
        child.type === 'qualified_identifier' ||
        child.type === 'template_type'
      ) {
        return extractAdlSimpleTypeName(child);
      }
    }
    return '';
  }
  if (typeNode.type === 'primitive_type') return '';
  if (typeNode.type === 'sized_type_specifier') return '';
  if (typeNode.type === 'type_identifier') return typeNode.text;
  if (typeNode.type === 'template_type') {
    const nameNode = typeNode.childForFieldName('name');
    if (nameNode !== null) return extractAdlSimpleTypeName(nameNode);
    const id = findFirstDescendantOfType(typeNode, 'type_identifier');
    return id !== null ? id.text : '';
  }
  if (typeNode.type === 'qualified_identifier') {
    const nameNode = typeNode.childForFieldName('name');
    if (nameNode !== null) return extractAdlSimpleTypeName(nameNode);
    const id = findFirstDescendantOfType(typeNode, 'type_identifier');
    return id !== null ? id.text : '';
  }
  // Function pointers, decltype, etc — unsupported for ADL participation.
  return '';
}

function extractAdlTypeNamespace(typeNode: SyntaxNode): string {
  if (typeNode.type === 'type_descriptor') {
    const innerType = typeNode.childForFieldName('type');
    if (innerType !== null) return extractAdlTypeNamespace(innerType);
    for (let i = 0; i < typeNode.childCount; i++) {
      const child = typeNode.child(i);
      if (child === null) continue;
      if (
        child.type === 'qualified_identifier' ||
        child.type === 'template_type' ||
        child.type === 'type_identifier'
      ) {
        return extractAdlTypeNamespace(child);
      }
    }
    return '';
  }
  if (typeNode.type === 'template_type') {
    const nameNode = typeNode.childForFieldName('name');
    return nameNode !== null ? extractAdlTypeNamespace(nameNode) : '';
  }
  if (typeNode.type === 'qualified_identifier') {
    const scope = typeNode.childForFieldName('scope');
    if (scope !== null) return normalizeQualifiedName(scope.text);
    return extractNamespaceFromQualifiedText(typeNode.text);
  }
  return '';
}

function extractAdlTemplateInfo(typeNode: SyntaxNode): {
  templateSimpleClassName: string;
  templateNamespace: string;
  templateArgClassNames: string[];
  templateArgNamespaces: string[];
} {
  const templateTypeNode = findTemplateTypeNode(typeNode);
  if (templateTypeNode === null) {
    return {
      templateSimpleClassName: '',
      templateNamespace: '',
      templateArgClassNames: [],
      templateArgNamespaces: [],
    };
  }
  const templateArgClassNames: string[] = [];
  const templateArgNamespaces: string[] = [];
  collectAdlTemplateArgs(templateTypeNode, 0, templateArgClassNames, templateArgNamespaces);
  return {
    templateSimpleClassName: extractAdlSimpleTypeName(templateTypeNode),
    templateNamespace: extractAdlTypeNamespace(typeNode),
    templateArgClassNames,
    templateArgNamespaces,
  };
}

function collectAdlTemplateArgs(
  templateTypeNode: SyntaxNode,
  depth: number,
  outClassNames: string[],
  outNamespaces: string[],
): void {
  if (depth >= ADL_TEMPLATE_RECURSION_MAX_DEPTH) return;
  if (templateTypeNode.type !== 'template_type') return;

  const argList =
    templateTypeNode.childForFieldName('arguments') ??
    findChildOfType(templateTypeNode, ['template_argument_list']);
  if (argList === null) return;

  for (let i = 0; i < argList.namedChildCount; i++) {
    const arg = argList.namedChild(i);
    if (arg === null || arg.type !== 'type_descriptor') continue;
    const simpleClassName = extractAdlSimpleTypeName(arg);
    if (simpleClassName.length > 0) outClassNames.push(simpleClassName);
    const ns = extractAdlTypeNamespace(arg);
    if (ns.length > 0) outNamespaces.push(ns);

    const nestedType = arg.childForFieldName('type');
    const nestedTemplate = nestedType !== null ? findTemplateTypeNode(nestedType) : null;
    if (nestedTemplate !== null) {
      collectAdlTemplateArgs(nestedTemplate, depth + 1, outClassNames, outNamespaces);
    }
  }
}

function findTemplateTypeNode(typeNode: SyntaxNode): SyntaxNode | null {
  if (typeNode.type === 'template_type') return typeNode;
  if (typeNode.type === 'type_descriptor') {
    const innerType = typeNode.childForFieldName('type');
    if (innerType !== null) return findTemplateTypeNode(innerType);
    return null;
  }
  if (typeNode.type === 'qualified_identifier') {
    const nameNode = typeNode.childForFieldName('name');
    if (nameNode !== null) return findTemplateTypeNode(nameNode);
    return null;
  }
  return null;
}

function extractNamespaceFromQualifiedText(text: string): string {
  const cleaned = text.replace(/\s+/g, '');
  const idx = cleaned.lastIndexOf('::');
  if (idx <= 0) return '';
  return normalizeQualifiedName(cleaned.slice(0, idx));
}

const declaratorLeafKinds = new Set(['identifier', 'type_identifier', 'operator_name']);

/**
 * Walk a declarator node chain, unwrapping pointer/reference/function/
 * parenthesized wrappers, and return the text of the innermost identifier.
 * Returns `null` when no identifier is found within `safety` steps.
 * Used by `lookupAdlIdentifierType` to extract the variable name from
 * function-pointer declarator trees such as `(*g)()` in `void (*g)()`.
 */
function extractDeclaratorLeafName(node: SyntaxNode, includeFieldName = false): string | null {
  let cur: SyntaxNode = node;
  let safety = 16;
  while (safety-- > 0) {
    if (
      declaratorLeafKinds.has(cur.type) ||
      (includeFieldName && cur.type === 'field_identifier')
    ) {
      return cur.text;
    }
    // Common wrapper nodes — follow the 'declarator' field when present.
    const next =
      cur.childForFieldName('declarator') ??
      // parenthesized_declarator: single named child
      (cur.type === 'parenthesized_declarator' || cur.type.endsWith('_declarator')
        ? cur.namedChild(0)
        : null);
    if (next === null) return null;
    cur = next;
  }
  return null;
}

function hasDeletedMethodClause(node: SyntaxNode, callableName: string | undefined): boolean {
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (child?.type === 'delete_method_clause' || child?.type === 'delete_expression') {
      return true;
    }
    // tree-sitter-cpp 0.23 parses a deleted free-function declaration as
    // `declaration > init_declarator > delete_expression`, while class
    // members use the dedicated `delete_method_clause`.
    if (
      child?.type === 'init_declarator' &&
      child.childForFieldName('value')?.type === 'delete_expression' &&
      callableName !== undefined &&
      extractDeclaratorLeafName(child.childForFieldName('declarator') ?? child) === callableName
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Check if a C++ function_definition or declaration has `static` storage class.
 */
function hasStaticStorageClass(node: SyntaxNode): boolean {
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (child !== null && child.type === 'storage_class_specifier' && child.text === 'static') {
      return true;
    }
  }
  return false;
}

/**
 * Check if a node is inside an anonymous namespace (file-local linkage in C++).
 * Anonymous namespaces have no `name` field in tree-sitter-cpp.
 */
function isInsideAnonymousNamespace(node: SyntaxNode): boolean {
  let ancestor: SyntaxNode | null = node.parent ?? null;
  while (ancestor !== null) {
    if (ancestor.type === 'namespace_definition') {
      // Anonymous namespace: has declaration_list but no name child
      const nameChild = ancestor.childForFieldName?.('name') ?? null;
      if (nameChild === null) return true;
    }
    ancestor = ancestor.parent;
  }
  return false;
}
