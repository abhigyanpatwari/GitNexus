import {
  recordKotlinIndexDeclaration,
  setKotlinIndexDeclarations,
  type KotlinIndexDeclarations,
} from './index-operators.js';
import { kotlinIndexValues, simpleValue } from './index-values.js';
import { captureLambdaType, setKotlinLambdaFacts, type KotlinLambdaFacts } from './lambda-types.js';
import { collectKotlinClassifier } from './classifier-factories.js';
import { setKotlinClassifierEntries, type KotlinClassifierEntry } from './classes.js';
import { makeScopeId, type Capture, type CaptureMatch, type ScopeId } from 'gitnexus-shared';
import {
  materializeClassAnnotationFacts,
  recordClassAnnotationCapture,
} from '../../frameworks/spring/bean-candidates.js';
import {
  nodeIfType,
  nodeToCapture,
  sourceRangeKey,
  syntheticCapture,
  type SyntaxNode,
} from '../../utils/ast-helpers.js';
import { kotlinClassIdentity } from '../../class-extractors/configs/jvm.js';
import { getTreeSitterBufferSize } from '../../constants.js';
import { parseTypeParameterList } from '../../utils/type-parameters.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import {
  isKotlinCheckedReceiver,
  isUppercaseName,
  kotlinArgumentTypes,
  kotlinCastType,
  kotlinCastValueType,
} from './argument-types.js';
import { canonicalName } from './identifiers.js';
import { kotlinReadProjection } from './nullable-heritage.js';
import { computeKotlinArityMetadata, type KotlinArityMetadata } from './arity-metadata.js';
import { splitKotlinImportHeader } from './import-decomposer.js';
import { recordKotlinCacheHit, recordKotlinCacheMiss } from './cache-stats.js';
import { KOTLIN_QUALIFIED_CALLEE_TAG, normalizeKotlinType } from './interpret.js';
import {
  extensionReceiverNode,
  synthesizeKotlinReceiverBinding,
  type KotlinMemberExtensions,
} from './receiver-binding.js';
import { getKotlinParser, getKotlinScopeQuery } from './query.js';
import {
  bindKotlinCastReceiver,
  kotlinSmartCastBinding,
  kotlinSmartCastStatement,
  smartCastKey,
} from './casts.js';
import {
  captureKotlinLambdaReceiver,
  kotlinScopeFunctionCalls,
  type KotlinLambdaReceiver,
  type KotlinScopeFunctionCall,
} from './lambda-receivers.js';
import { captureKotlinReceiverFacts } from './implicit-receivers.js';
import { collectKotlinNameClaims } from './lexical-bindings.js';
import { markCompanionScope } from './companion-scopes.js';
import {
  setKotlinOrdinaryGetters,
  setKotlinPackageFunctions,
  setKotlinWorkspaceFacts,
  type KotlinLoopReturn,
  setKotlinArgumentCalls,
  literalReceiverKey,
  setKotlinLiteralReceivers,
  setKotlinSafeCalls,
  setKotlinSmartCasts,
  setKotlinLambdaReceivers,
  setKotlinReceiverFacts,
  setKotlinClassAnnotationFacts,
  setKotlinSpringAopFacts,
  setKotlinSpringConditionalFacts,
  setKotlinSpringDiFacts,
  setKotlinSpringDynamicLookupFacts,
  setKotlinSpringMessageProducerFacts,
  setKotlinSpringNonHttpHandlerFacts,
  setKotlinSpringConfigConsumerFacts,
} from './capture-side-channel.js';
import {
  captureKotlinPackageFact,
  declarationPosition,
  declarationVisibility,
} from './package-facts.js';
import type { JvmFunctionVisibility } from '../jvm/source-visibility.js';
import { synthesizeCallableFlowCaptures } from '../../utils/callable-flow-captures.js';
import { synthesizeLombokAccessorCaptures } from './lombok-synthesizer.js';
import { captureKotlinSpringDiClassFact, type KotlinSpringDiClassFact } from './spring-di.js';
import { captureKotlinSpringConfigConsumerFacts } from './spring-config-bindings.js';
import type { SpringDynamicLookupFact } from '../../frameworks/spring/dynamic-lookups.js';
import { captureKotlinSpringDynamicLookupFact } from './spring-dynamic-lookup.js';
import type { SpringMessageProducerFact } from '../../frameworks/spring/message-producers.js';
import { captureKotlinSpringMessageProducerFact } from './spring-message-producers.js';
import {
  kotlinIndexOperand,
  recordKotlinIndexFact,
  type KotlinIndexFacts,
} from './index-operand.js';
import type { ElementIndexEvidence } from '../../utils/call-analysis.js';
import { synthesizeReceiverChainCapture } from '../../utils/receiver-chain-captures.js';
import { captureKotlinSpringAopFacts, type KotlinSpringAopFact } from './spring-aop.js';
import {
  captureKotlinSpringConditionalFacts,
  type KotlinSpringConditionalFact,
} from './spring-conditionals.js';
import {
  captureKotlinSpringNonHttpHandlerFacts,
  type KotlinSpringNonHttpHandlerFact,
} from './spring-non-http-handlers.js';

const FUNCTION_DECL_TAGS = ['@declaration.function'] as const;

const KOTLIN_CALLABLE_CAPTURE_OPTIONS = {
  functionNodeTypes: new Set(['function_declaration', 'anonymous_function', 'lambda_literal']),
  callNodeTypes: new Set(['call_expression']),
  parameterListNodeTypes: new Set(['function_value_parameters', 'value_arguments']),
  parameterNodeTypes: new Set(['parameter']),
  bindingNodeTypes: new Set(['property_declaration']),
  assignmentNodeTypes: new Set(['assignment']),
  identifierNodeTypes: new Set(['simple_identifier', 'type_identifier']),
  callableReferenceNodeTypes: new Set(['callable_reference']),
  callableProtocolMethods: new Set(['invoke']),
  functionName: (node: SyntaxNode) =>
    node.namedChildren.find(
      (child): child is SyntaxNode => child !== null && child.type === 'simple_identifier',
    )?.text,
  extractAssignment: (node: SyntaxNode) => {
    // tree-sitter-kotlin's `assignment` node is FIELDLESS (positional
    // `directly_assignable_expression` then the value), so the shared
    // field-based fallback returned nothing and nested reassignments
    // (`chosen = ::target` inside a block) never produced flow facts
    // (#2522 review, shallow-coverage gap).
    if (node.type === 'assignment') {
      const named = node.namedChildren.filter((child): child is SyntaxNode => child !== null);
      if (named.length < 2) return undefined;
      return { destination: named[0]!, source: named[named.length - 1]! };
    }
    if (node.type !== 'property_declaration') return undefined;
    if (!node.children.some((child) => child.text === '=')) return undefined;
    const destination = node.namedChildren.find(
      (child): child is SyntaxNode => child !== null && child.type === 'variable_declaration',
    );
    const source = [...node.namedChildren]
      .reverse()
      .find(
        (child): child is SyntaxNode =>
          child !== null && child.id !== destination?.id && child.type !== 'binding_pattern_kind',
      );
    return destination === undefined || source === undefined ? undefined : { destination, source };
  },
  normalizeQualifiedName: (raw: string) => raw.replaceAll('::', '.'),
  valueAlternatives: (node: SyntaxNode) => kotlinValueAlternatives(node),
} as const;

const isKotlinComment = (node: SyntaxNode): boolean =>
  node.type === 'line_comment' || node.type === 'multiline_comment';

const namedNonComments = (node: SyntaxNode): SyntaxNode[] =>
  node.namedChildren.filter(
    (child): child is SyntaxNode => child !== null && !isKotlinComment(child),
  );

/**
 * Branches of a Kotlin value-selecting expression (#3354). `a ?: b` is a
 * FIELDLESS `elvis_expression` (positional operands), so the shared
 * field-based rule never saw it and only the last operand flowed. An
 * `if_expression` fields its branches as `control_structure_body` wrappers:
 * a bare branch (`if (c) ::f`) holds the expression directly, a braced one
 * (`if (c) { ::f }`) nests it one level deeper in a `statements` node. A
 * branch holding exactly one expression is that expression's value; an
 * empty or multi-statement block, or an `if` without `else`, keeps the
 * whole `if` one opaque source.
 */
function kotlinValueAlternatives(node: SyntaxNode): readonly SyntaxNode[] | undefined {
  if (node.type === 'elvis_expression') {
    const operands = namedNonComments(node);
    return operands.length === 2 ? operands : undefined;
  }
  if (node.type !== 'if_expression') return undefined;
  const branches: SyntaxNode[] = [];
  for (const field of ['consequence', 'alternative'] as const) {
    const body = node.childForFieldName(field);
    if (body === null) return [node];
    let values = namedNonComments(body);
    const [block] = values;
    if (values.length === 1 && block?.type === 'statements') values = namedNonComments(block);
    const [value] = values;
    if (values.length !== 1 || value === undefined) return [node];
    branches.push(value);
  }
  return branches;
}

export function emitKotlinScopeCaptures(
  sourceText: string,
  filePath: string,
  cachedTree?: unknown,
): readonly CaptureMatch[] {
  let tree = cachedTree as ReturnType<ReturnType<typeof getKotlinParser>['parse']> | undefined;
  if (tree === undefined) {
    tree = parseSourceSafe(getKotlinParser(), sourceText, undefined, {
      bufferSize: getTreeSitterBufferSize(sourceText),
    });
    recordKotlinCacheMiss();
  } else {
    recordKotlinCacheHit();
  }
  captureKotlinPackageFact(filePath, tree.rootNode);

  const classAnnotations = new Map<ScopeId, Set<string>>();
  const springAopFacts: KotlinSpringAopFact[] = [];
  const springAopTypeNodeIds = new Set<number>();
  const springConditionalFacts: KotlinSpringConditionalFact[] = [];
  const springDiFacts: KotlinSpringDiClassFact[] = [];
  const springNonHttpHandlerFacts: KotlinSpringNonHttpHandlerFact[] = [];
  const springNonHttpHandlerTypeNodeIds = new Set<number>();
  const springDiClassNodeIds = new Set<number>();
  const springDynamicLookupFacts: SpringDynamicLookupFact[] = [];
  const springMessageProducerFacts: SpringMessageProducerFact[] = [];
  const classifiers: KotlinClassifierEntry[] = [];
  const lambdaFacts: KotlinLambdaFacts = { declarations: [], aliases: [], tails: [] };
  const packageFunctions: Record<string, JvmFunctionVisibility> = {};
  const literalReceivers: Record<string, string> = {};
  const safeCalls: string[] = [];
  const memberExtensions: KotlinMemberExtensions = {};
  const argumentCalls: Record<string, string[]> = {};
  const receiverCalls: Record<string, string> = {};
  const namedArgumentTypes: Record<string, string[]> = {};
  const springMemberCallNodeIds = new Set<number>();
  const matches = getKotlinScopeQuery().matches(tree.rootNode);
  const scopeNodes = new Set<number>();
  const indexDeclarations: KotlinIndexDeclarations = {
    operators: {},
    parameters: {},
    enums: {},
    returnedKeys: {},
  };
  const indexValues = kotlinIndexValues(tree.rootNode, indexDeclarations);
  const indexFacts: KotlinIndexFacts = {
    evidence: (node) => kotlinIndexOperand(node, indexValues),
    ordinaryGetters: [],
  };
  for (const match of matches) {
    for (const capture of match.captures) {
      if (capture.name.startsWith('scope.')) {
        scopeNodes.add(capture.node.id);
        recordKotlinIndexDeclaration(indexDeclarations, capture.node);
      }
      recordKotlinIndexFact(indexFacts, capture.name, capture.node);
    }
  }

  const returnTypes = collectKotlinReturnTypeTexts(tree.rootNode);
  const typedLoopVariables = new Set<number>();
  // Emit in the usual capture order while sharing the lexical environment of each binder.
  const binderTypes: KotlinBinderTypes = {
    loops: [],
    loopReturns: [],
    lambdas: [],
    typedLoopVariables,
    argumentTypes: new Map(),
    smartCasts: [],
    lambdaReceivers: [],
    indexOperand: indexFacts.evidence,
  };
  const out: CaptureMatch[] = [
    ...synthesizeKotlinLocalAssignmentBindings(tree.rootNode, returnTypes, scopeNodes, binderTypes),
    ...binderTypes.loops,
    ...synthesizeKotlinSmartCastBindings(tree.rootNode),
    ...binderTypes.lambdas,
    ...synthesizeKotlinCatchParameterBindings(tree.rootNode),
    ...synthesizeKotlinInheritanceReferences(tree.rootNode),
    ...synthesizeKotlinSecondaryConstructorDeclarations(tree.rootNode, lambdaFacts),
  ];

  const nameClaims = collectKotlinNameClaims(tree.rootNode, scopeNodes, typedLoopVariables);
  for (const match of matches) {
    const grouped: Record<string, Capture> = {};
    // Parallel tag -> captured SyntaxNode map. The query hands us each matched
    // node as capture.node, so anchors resolve via a type-guarded lookup
    // (nodeIfType) instead of re-deriving them with
    // findNodeAtRange(tree.rootNode, ...) per match — the O(matches x N)
    // root-walk fixed for go #1915 / python #1918 / csharp, mirrored here.
    const groupedNodes: Record<string, SyntaxNode> = {};
    for (const capture of match.captures) {
      const tag = '@' + capture.name;
      grouped[tag] = nodeToCapture(tag, capture.node);
      groupedNodes[tag] = capture.node;
    }
    if (Object.keys(grouped).length === 0) continue;
    // Use the structural class ID for same-tail types, including heritage sources.
    const declaration =
      groupedNodes['@declaration.class'] ?? groupedNodes['@declaration.interface'];
    if (declaration !== undefined) {
      captureExtensionConstraints(grouped, declaration);
      const type = kotlinClassIdentity.resolveContainerTypeOwner(declaration, filePath);
      if (type) {
        grouped['@declaration.qualified_name'] = syntheticCapture(
          '@declaration.qualified_name',
          declaration,
          type.name,
        );
      }
    }

    const localDecl = nodeIfType(
      groupedNodes['@type-binding.annotation'] ?? groupedNodes['@type-binding.constructor'],
      'property_declaration',
    );
    const localExtent = localDecl === null ? null : kotlinLocalBlockExtent(localDecl, scopeNodes);
    if (localExtent !== null) grouped['@type-binding.extent'] = localExtent;

    const scopeTag = Object.keys(groupedNodes).find((tag) => tag.startsWith('@scope.'));
    const scopeNode = scopeTag === undefined ? undefined : groupedNodes[scopeTag];
    const claims = scopeNode === undefined ? undefined : nameClaims.get(scopeNode.id);
    if (scopeNode !== undefined && claims !== undefined) {
      grouped['@scope.name-claims'] = syntheticCapture(
        '@scope.name-claims',
        scopeNode,
        JSON.stringify(claims),
      );
    }

    captureLambdaType(
      lambdaFacts,
      groupedNodes['@declaration.interface'] ?? groupedNodes['@declaration.type_alias'],
      grouped['@declaration.name']?.range,
    );
    collectKotlinClassifier(
      classifiers,
      groupedNodes['@declaration.class'] ?? groupedNodes['@declaration.interface'],
      grouped['@declaration.name']?.range,
    );

    // One visit per member call node: the same invocation can back several
    // query matches, and both Spring call-shape captures must see it once.
    const memberCallNode = nodeIfType(groupedNodes['@reference.call.member'], 'call_expression');
    if (memberCallNode !== null && !springMemberCallNodeIds.has(memberCallNode.id)) {
      springMemberCallNodeIds.add(memberCallNode.id);
      const lookupFact = captureKotlinSpringDynamicLookupFact(memberCallNode, filePath);
      if (lookupFact !== null) springDynamicLookupFacts.push(lookupFact);
      const producerFact = captureKotlinSpringMessageProducerFact(memberCallNode, filePath);
      if (producerFact !== null) springMessageProducerFacts.push(producerFact);
    }

    // tree-sitter-kotlin represents both classes and interfaces with
    // `class_declaration`; `object_declaration` is the separate object form.
    const springAopTypeNode = [
      nodeIfType(groupedNodes['@scope.class'], 'class_declaration'),
      nodeIfType(groupedNodes['@scope.class'], 'object_declaration'),
      nodeIfType(groupedNodes['@scope.class'], 'companion_object'),
    ].find((node): node is SyntaxNode => node !== null);
    if (springAopTypeNode !== undefined) {
      if (!springAopTypeNodeIds.has(springAopTypeNode.id)) {
        springAopTypeNodeIds.add(springAopTypeNode.id);
        springAopFacts.push(...captureKotlinSpringAopFacts(springAopTypeNode, filePath));
      }
      if (!springNonHttpHandlerTypeNodeIds.has(springAopTypeNode.id)) {
        springNonHttpHandlerTypeNodeIds.add(springAopTypeNode.id);
        springNonHttpHandlerFacts.push(
          ...captureKotlinSpringNonHttpHandlerFacts(springAopTypeNode, filePath),
        );
      }
    }

    const springDiClassNode = nodeIfType(groupedNodes['@scope.class'], 'class_declaration');
    if (springDiClassNode !== null && !springDiClassNodeIds.has(springDiClassNode.id)) {
      springDiClassNodeIds.add(springDiClassNode.id);
      springConditionalFacts.push(
        ...captureKotlinSpringConditionalFacts(springDiClassNode, filePath),
      );
      const fact = captureKotlinSpringDiClassFact(springDiClassNode, filePath);
      if (fact !== null) springDiFacts.push(fact);
    }

    const annotatedClass = grouped['@class-annotation.class'];
    const annotationName = grouped['@class-annotation.name'];
    if (annotatedClass !== undefined && annotationName !== undefined) {
      const classNode = nodeIfType(groupedNodes['@class-annotation.class'], 'class_declaration');
      if (classNode !== null && isKotlinBeanCandidateClass(classNode)) {
        recordClassAnnotationCapture(
          classAnnotations,
          filePath,
          annotatedClass,
          annotationName.text,
        );
      }
      continue;
    }

    // Companion-object marker (#1756 / U4). The `@scope.companion`
    // capture is a side-channel marker — it shares its range with the
    // existing `(companion_object) @scope.class` rule, so the Class
    // scope already exists in the scope tree. Record the scope id into
    // the per-file companion-scope set so `populateCompanionMembersOn
    // EnclosingClass` (owners.ts) can identify companion scopes
    // unambiguously, regardless of whether they are anonymous, named,
    // or contain nested classes. The match itself is consumed here and
    // NOT pushed to the output — the scope-extractor would reject the
    // `companion` kind suffix anyway, but suppressing the emit keeps
    // downstream pipelines from re-processing the same range twice.
    if (grouped['@scope.companion'] !== undefined) {
      const scopeId = makeScopeId({
        filePath,
        range: grouped['@scope.companion']!.range,
        kind: 'Class',
      });
      const companion = nodeIfType(groupedNodes['@scope.companion'], 'companion_object');
      const hasNoSupertypes =
        companion !== null &&
        !companion.namedChildren.some(
          (child) => child?.type === 'delegation_specifier' || child?.type === 'ERROR',
        );
      markCompanionScope(filePath, scopeId, hasNoSupertypes);
      continue;
    }

    if (grouped['@import.statement'] !== undefined) {
      const importNode = nodeIfType(groupedNodes['@import.statement'], 'import_header');
      if (importNode !== null) {
        const decomposed = splitKotlinImportHeader(importNode);
        if (decomposed !== null) {
          out.push(decomposed);
          continue;
        }
      }
    }

    // Callable references (`::method`, `Type::new`, `obj::m`) — F47 (#1919).
    // The query captures the referenced member as `@reference.name`, an
    // optional receiver type as `@reference.receiver`, and the whole node as
    // `@reference.callable`. Rewrite into a call reference so it participates
    // in call-graph resolution: a bare `::member` resolves as a free call;
    // a `Receiver::member` resolves as a member call against the receiver
    // type. A free reference's explicit function type can constrain arity;
    // otherwise there are no invocation arguments to infer it from.
    if (grouped['@reference.callable'] !== undefined) {
      const nameCap = grouped['@reference.name'];
      const callableNode = groupedNodes['@reference.callable'];
      if (nameCap !== undefined && callableNode !== undefined) {
        const receiverCap = grouped['@reference.receiver'];
        const declaration = callableNode.parent;
        const variable =
          declaration?.type === 'property_declaration'
            ? declaration.namedChildren.find((child) => child.type === 'variable_declaration')
            : undefined;
        const expectedType = variable?.namedChildren.find(
          (child) => child.type === 'function_type',
        );
        const expectedParameters = expectedType?.namedChildren.find(
          (child) => child.type === 'function_type_parameters',
        );
        // A typed callable reference carries its expected function arity even
        // though it has no invocation arguments. Let the existing overload
        // resolver use that semantic constraint, rather than inventing a call.
        const arity =
          receiverCap === undefined &&
          expectedParameters &&
          expectedType &&
          namedNonComments(expectedType)[0]?.id === expectedParameters.id
            ? {
                '@reference.arity': syntheticCapture(
                  '@reference.arity',
                  callableNode,
                  String(namedNonComments(expectedParameters).length),
                ),
              }
            : {};
        // The anchor Capture must carry the call-form tag as its `name` —
        // the scope-extractor reads `Capture.name` (not the map key) to
        // classify the reference kind, so re-wrap via nodeToCapture rather
        // than reusing the `@reference.callable`-named Capture (whose head
        // `callable` resolves to no ReferenceKind and silently drops it).
        if (receiverCap !== undefined) {
          out.push({
            '@reference.call.member': nodeToCapture('@reference.call.member', callableNode),
            '@reference.name': nameCap,
            '@reference.receiver': receiverCap,
            ...arity,
          });
        } else {
          out.push({
            '@reference.call.free': nodeToCapture('@reference.call.free', callableNode),
            '@reference.name': nameCap,
            ...arity,
          });
        }
      }
      continue;
    }

    if (grouped['@reference.write.member'] !== undefined) {
      const assignment = groupedNodes['@reference.write.member'];
      const target = assignment?.firstNamedChild;
      const receiver = groupedNodes['@reference.receiver'];
      const name = groupedNodes['@reference.name'];
      if (target?.type === 'directly_assignable_expression' && receiver && name) {
        // Assignment chains are flat in this grammar. The query can pair any
        // preceding child with any suffix; only the base starts a receiver.
        if (receiver.id !== target.firstNamedChild?.id) continue;
        const suffix = name.parent;
        if (!suffix) continue;
        const prefix = target.text.slice(0, suffix.startIndex - target.startIndex);
        grouped['@reference.receiver'] = syntheticCapture('@reference.receiver', receiver, prefix);
        const binding =
          suffix.id === receiver.nextNamedSibling?.id
            ? bindKotlinCastReceiver(grouped, receiver, assignment, indexFacts.evidence)
            : undefined;
        if (binding) out.push(binding);
        // The original capture names only the base, not this reconstructed
        // prefix. Do not later encode that shorter AST as the full receiver.
        delete groupedNodes['@reference.receiver'];
        if (suffix.id !== target.lastNamedChild?.id) {
          delete grouped['@reference.write.member'];
          grouped['@reference.read.member'] = nodeToCapture('@reference.read.member', suffix);
          // Prefixes are reads, but are not nested navigation_expression nodes.
          out.push(grouped);
          continue;
        }
      }
    }

    if (
      grouped['@reference.call.free'] !== undefined &&
      grouped['@reference.receiver'] !== undefined
    ) {
      continue;
    }

    if (grouped['@reference.read.member'] !== undefined) {
      const navNode = nodeIfType(groupedNodes['@reference.read.member'], 'navigation_expression');
      if (navNode === null || !shouldEmitReadMember(navNode)) continue;
    }

    // Virtual dispatch via constructor type (#1762). When a property
    // declaration carries BOTH an explicit type annotation AND a
    // constructor-style call value (e.g. `val animal: Animal = Dog()`),
    // suppress the annotation capture so the constructor-inferred
    // binding wins. This matches Kotlin's virtual dispatch semantics:
    // `animal.speak()` should resolve to the overriding `Dog.speak`
    // (the dynamic type), not `Animal.speak` (the static annotation).
    //
    // The annotation source has higher precedence than constructor-
    // inferred in the generic scope-extractor (see
    // `typeBindingStrength` in scope-extractor.ts), so the only way to
    // make the constructor type prevail is to drop the annotation at
    // emission time.
    if (
      grouped['@type-binding.annotation'] !== undefined &&
      grouped['@type-binding.name'] !== undefined &&
      grouped['@type-binding.type'] !== undefined
    ) {
      const propNode = nodeIfType(groupedNodes['@type-binding.annotation'], 'property_declaration');
      if (propNode !== null && propertyDeclHasConstructorValue(propNode)) {
        continue;
      }
      // The query sees the type of `x as? Dog` but not the null of a failed cast.
      const type = groupedNodes['@type-binding.type'];
      const cast = type?.parent && kotlinCastType(type.parent);
      if (cast)
        grouped['@type-binding.type'] = syntheticCapture('@type-binding.type', type, cast.text);
    }

    if (grouped['@scope.function'] !== undefined) {
      // Structural receiver chain for a call whose receiver is itself an
      // expression, so resolution can type it by folding over structure
      // instead of re-parsing the receiver's source text. Self-gating: a
      // non-call match, an absent receiver, or a chain with no nameable base
      // all leave `grouped` untouched.
      synthesizeReceiverChainCapture(
        grouped,
        groupedNodes['@reference.receiver'],
        undefined,
        indexFacts.evidence,
      );
      out.push(grouped);
      const fnNode = nodeIfType(groupedNodes['@scope.function'], 'function_declaration');
      if (fnNode !== null) {
        out.push(...synthesizeKotlinReceiverBinding(fnNode));
      }
      continue;
    }

    const declTag = FUNCTION_DECL_TAGS.find((tag) => grouped[tag] !== undefined);
    if (declTag !== undefined) {
      const fnNode = nodeIfType(groupedNodes[declTag], 'function_declaration');
      if (fnNode !== null) {
        captureExtensionConstraints(grouped, fnNode);
        const name = groupedNodes['@declaration.name'];
        // Use the exact declaration for overloaded operators such as `get` (#4461).
        const result = returnTypes.byDeclaration.get(fnNode.id);
        if (result)
          grouped['@declaration.return-type'] = syntheticCapture(
            '@declaration.return-type',
            fnNode,
            result,
          );
        if (name && fnNode.parent?.type === 'class_body' && extensionReceiverNode(fnNode))
          memberExtensions[declarationPosition(grouped['@declaration.name'].range)] =
            declarationVisibility(fnNode);
        const isPrivateMember =
          fnNode.parent?.type === 'class_body' && declarationVisibility(fnNode) === 'private';
        if (isPrivateMember || (fnNode.parent?.type === 'source_file' && name)) {
          const visibility = isPrivateMember ? undefined : packageFunctionVisibility(fnNode);
          if (visibility) {
            const range = grouped['@declaration.name'].range;
            packageFunctions[declarationPosition(range)] = visibility;
          } else {
            // Keep private overloads available locally, out of imports and subclasses.
            grouped['@declaration.is-exported'] = syntheticCapture(
              '@declaration.is-exported',
              fnNode,
              'false',
            );
          }
        }
        const arity = computeKotlinArityMetadata(fnNode);
        captureParameterBinding(grouped, fnNode, arity, lambdaFacts);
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
        // Top-level overloads need the same nullable formals as members.
        // Keep parameter-types unchanged for the declaration's graph ID.
        if (arity.declaredParameterTypes) {
          grouped['@declaration.declared-parameter-types'] = syntheticCapture(
            '@declaration.declared-parameter-types',
            fnNode,
            JSON.stringify(arity.declaredParameterTypes),
          );
        }
        if (arity.parameterTypes !== undefined) {
          grouped['@declaration.parameter-types'] = syntheticCapture(
            '@declaration.parameter-types',
            fnNode,
            JSON.stringify(arity.parameterTypes),
          );
        }
      }
    }

    const callTag = (
      ['@reference.call.free', '@reference.call.member', '@reference.call.constructor'] as const
    ).find((tag) => grouped[tag] !== undefined);
    if (callTag !== undefined && grouped['@reference.arity'] === undefined) {
      const callNode = nodeIfType(groupedNodes[callTag], 'call_expression');
      if (callNode !== null) {
        const args = callArguments(callNode);
        captureArgumentBinding(grouped, callNode, args);
        grouped['@reference.arity'] = syntheticCapture(
          '@reference.arity',
          callNode,
          String(args.length),
        );
        grouped['@reference.parameter-types'] = syntheticCapture(
          '@reference.parameter-types',
          callNode,
          JSON.stringify(
            kotlinArgumentTypes(
              args,
              grouped[callTag]!.range,
              argumentCalls,
              binderTypes.argumentTypes,
              namedArgumentTypes,
            ),
          ),
        );
      }
    }

    const castBinding = bindKotlinCastReceiver(
      grouped,
      groupedNodes['@reference.receiver'],
      groupedNodes['@reference.call.member'] ?? groupedNodes['@reference.read.member'],
      indexFacts.evidence,
    );
    if (castBinding) out.push(castBinding);

    // Structural receiver chain for a call whose receiver is itself an
    // expression, so resolution can type it by folding over structure
    // instead of re-parsing the receiver's source text. Self-gating: a
    // non-call match, an absent receiver, or a chain with no nameable base
    // all leave `grouped` untouched.
    synthesizeReceiverChainCapture(
      grouped,
      groupedNodes['@reference.receiver'],
      undefined,
      indexFacts.evidence,
    );
    out.push(grouped);

    // A literal extension call has one member site. A second free-call
    // candidate at this range could bind an unrelated top-level function.
    const member = grouped['@reference.call.member'];
    if (member) {
      const receiver = groupedNodes['@reference.receiver'];
      const capture = grouped['@reference.receiver'];
      if (capture && receiver?.type === 'call_expression')
        receiverCalls[sourceRangeKey(member.range)] = sourceRangeKey(capture.range);
      const type = simpleValue(receiver);
      if (type) literalReceivers[literalReceiverKey(member.range)] = type;
      if (
        receiver?.nextNamedSibling?.firstChild?.type === '?.' ||
        isKotlinCheckedReceiver(receiver)
      )
        safeCalls.push(literalReceiverKey(member.range));
    }
  }

  setKotlinIndexDeclarations(filePath, indexDeclarations);
  setKotlinOrdinaryGetters(filePath, indexFacts.ordinaryGetters);
  setKotlinPackageFunctions(filePath, packageFunctions);
  setKotlinWorkspaceFacts(
    filePath,
    binderTypes.loopReturns,
    gradleProjects(filePath, tree.rootNode),
    memberExtensions,
  );
  setKotlinSmartCasts(filePath, binderTypes.smartCasts);
  setKotlinLambdaReceivers(filePath, binderTypes.lambdaReceivers);
  setKotlinReceiverFacts(filePath, captureKotlinReceiverFacts(tree.rootNode));
  setKotlinLiteralReceivers(filePath, literalReceivers);
  setKotlinSafeCalls(filePath, safeCalls);
  setKotlinArgumentCalls(filePath, argumentCalls, namedArgumentTypes, receiverCalls);
  setKotlinClassAnnotationFacts(filePath, materializeClassAnnotationFacts(classAnnotations));
  setKotlinSpringAopFacts(filePath, springAopFacts);
  setKotlinSpringConditionalFacts(filePath, springConditionalFacts);
  setKotlinSpringDiFacts(filePath, springDiFacts);
  setKotlinSpringDynamicLookupFacts(filePath, springDynamicLookupFacts);
  setKotlinSpringNonHttpHandlerFacts(filePath, springNonHttpHandlerFacts);
  setKotlinSpringConfigConsumerFacts(
    filePath,
    captureKotlinSpringConfigConsumerFacts(tree.rootNode, filePath),
  );
  setKotlinSpringMessageProducerFacts(filePath, springMessageProducerFacts);
  setKotlinLambdaFacts(filePath, lambdaFacts);
  setKotlinClassifierEntries(filePath, classifiers);
  out.push(...synthesizeLombokAccessorCaptures(tree.rootNode));
  out.push(...synthesizeCallableFlowCaptures(tree.rootNode, KOTLIN_CALLABLE_CAPTURE_OPTIONS));
  return out;
}

function packageFunctionVisibility(fn: SyntaxNode): JvmFunctionVisibility | undefined {
  const visibility = declarationVisibility(fn);
  return visibility === 'private' || visibility === 'protected' ? undefined : visibility;
}

function isKotlinBeanCandidateClass(classNode: SyntaxNode): boolean {
  if (classNode.children.some((child) => child.type === 'interface' || child.type === 'enum')) {
    return false;
  }
  const modifiers = classNode.namedChildren.find((child) => child.type === 'modifiers');
  return !modifiers?.namedChildren.some(
    (child) => child.type === 'class_modifier' && child.text.trim() === 'annotation',
  );
}

// Extension receivers and projected iterable elements need both inline
// bounds and bounds written in a where clause.
function captureExtensionConstraints(grouped: Record<string, Capture>, fn: SyntaxNode) {
  const header = grouped['@declaration.type-parameters'];
  if (!header || (fn.type === 'function_declaration' && !fn.childForFieldName('receiver'))) return;
  const where = fn.namedChildren.find((part) => part.type === 'type_constraints');
  if (!where) return;
  const parameters = parseTypeParameterList(header.text);
  if (!parameters) return;
  const constraints = where.namedChildren.filter((child) => child.type === 'type_constraint');
  const items = parameters.map(({ name, bound }) => {
    const bounds = bound ? [bound] : [];
    for (const constraint of constraints) {
      if (constraint.firstNamedChild?.text === name && constraint.lastNamedChild)
        bounds.push(constraint.lastNamedChild.text);
    }
    return bounds.length ? name + ': ' + bounds.join(' & ') : name;
  });
  grouped['@declaration.type-parameters'] = { ...header, text: '<' + items.join(', ') + '>' };
}

export const kotlinIterableBases: ReadonlySet<string> = new Set(['Iterable', 'MutableIterable']);

function delegatedIterableArguments(userType: SyntaxNode, name: string): CaptureMatch {
  // In "Iterable<T> by data" the anchor ends in the delegate, so the
  // ordinary heritage parser cannot read the type arguments from it.
  if (!kotlinIterableBases.has(name)) return {};
  return { '@reference.type-arguments': nodeToCapture('@reference.type-arguments', userType) };
}

/**
 * Synthesize `@reference.inherits` captures from Kotlin `class_declaration`
 * delegation specifiers so the registry-primary scope-resolution path emits
 * EXTENDS / IMPLEMENTS edges (mirrors C# `synthesizeCsharpInheritanceReferences`
 * and C++ `emitCppInheritanceCaptures`). Without this, Kotlin inheritance edges
 * came only from the legacy heritage-capture leg (removed in #942), which the
 * worker pipeline drops for registry-primary languages → 0 inheritance edges in
 * worker mode (#1951).
 *
 * Scope mirrors the legacy KOTLIN_QUERIES heritage patterns exactly
 * (the config-driven `kotlinHeritageShapes`: `user_type`,
 * `constructor_invocation`, `explicit_delegation`). Each `delegation_specifier`
 * child of a `class_declaration`, in one of three forms —
 *   - bare interface/superclass: `class Foo : Bar`
 *     `(delegation_specifier (user_type (type_identifier)))`
 *   - constructor-call superclass: `class Foo : Bar()`
 *     `(delegation_specifier (constructor_invocation (user_type (type_identifier))))`
 *   - interface delegation: `class Foo : Bar by delegate`
 *     `(delegation_specifier (explicit_delegation (user_type (type_identifier)) …))`
 *     — the delegated interface is the LEADING `user_type`; the trailing
 *     delegate expression (`by delegate`) is NOT a supertype (#1951). This is
 *     the dropped shape the registry-primary synth previously skipped, leaving
 *     `class F : Iface by d` with no IMPLEMENTS edge in worker mode.
 *
 * Kotlin uses `:` for BOTH superclass and interfaces — the EXTENDS-vs-IMPLEMENTS
 * split is decided downstream from the resolved target's symbol kind
 * (`preEmitInheritanceEdges`), so every base is emitted with the same `inherits`
 * kind here. The bare lookup name is normalized to the simple identifier
 * (`Base()` → `Base`, `Base<T>` → `Base`, `pkg.Base` → `Base`,
 * `Iface by d` → `Iface`) so V1's simple-name `findClassBindingInScope`
 * resolves it. The extracted bare name agrees with the legacy leg's
 * `normalizeSupertypeName` for every shape (verified by real-parse).
 */
function synthesizeKotlinInheritanceReferences(rootNode: SyntaxNode): CaptureMatch[] {
  const out: CaptureMatch[] = [];
  for (const classNode of descendantsOfType(rootNode, 'class_declaration')) {
    for (const child of classNode.namedChildren) {
      if (child.type !== 'delegation_specifier') continue;
      // Three wrappers, all resolving to a leading `user_type` →
      // `type_identifier`:
      //   - `(delegation_specifier (constructor_invocation (user_type …)))` for `Base()`
      //   - `(delegation_specifier (explicit_delegation (user_type …) <delegate>))`
      //     for `Iface by d` — the supertype is the FIRST `user_type`; the
      //     delegate expression that trails `by` is ignored.
      //   - `(delegation_specifier (user_type …))` for a bare interface/superclass.
      const ctor = child.namedChildren.find((n) => n.type === 'constructor_invocation');
      const delegation = child.namedChildren.find((n) => n.type === 'explicit_delegation');
      const userType =
        ctor?.namedChildren.find((n) => n.type === 'user_type') ??
        delegation?.namedChildren.find((n) => n.type === 'user_type') ??
        child.namedChildren.find((n) => n.type === 'user_type');
      if (userType === undefined) continue;
      const nameNode = kotlinUserTypeNameNode(userType);
      if (nameNode === null) continue;
      out.push({
        '@reference.inherits': nodeToCapture('@reference.inherits', child),
        '@reference.name': nodeToCapture('@reference.name', nameNode),
        ...(delegation && delegatedIterableArguments(userType, nameNode.text)),
      });
    }
  }
  return out;
}

/**
 * The enclosing type name for a node nested in a class/object/companion body.
 * Walks up to the first `class_declaration` / `object_declaration` /
 * `companion_object` ancestor and returns its `type_identifier` name node.
 * Used to qualify a secondary-constructor declaration as `<ClassName>.constructor`.
 */
function kotlinEnclosingTypeNameNode(node: SyntaxNode): SyntaxNode | null {
  for (let cur: SyntaxNode | null = node.parent; cur !== null; cur = cur.parent) {
    if (
      cur.type === 'class_declaration' ||
      cur.type === 'object_declaration' ||
      cur.type === 'companion_object'
    ) {
      const nameNode = cur.namedChildren.find((c) => c.type === 'type_identifier');
      return nameNode ?? null;
    }
  }
  return null;
}

/**
 * Synthesize a `@declaration.constructor` capture for each Kotlin
 * `secondary_constructor` (issue #1919 review CF1). The structure phase already
 * materializes a `Constructor` graph node (`Constructor:file:Class.constructor#<arity>`),
 * but the registry-primary scope-resolution path had no Constructor *def* in the
 * scope tree — so a call inside the constructor body resolved its caller anchor
 * up to the enclosing Class def, mis-attributing the CALLS edge to the class.
 *
 * Paired with `(secondary_constructor) @scope.function` in query.ts: that rule
 * makes the constructor body its own Function scope; this declaration places a
 * Constructor def in that scope so `pickCallerCallableDef` anchors calls on the
 * Constructor. The def is keyed to match the structure-phase node id:
 *   - `@declaration.qualified_name` = `<ClassName>.constructor` so the bridge's
 *     qualified key (`<q>:file::Constructor::Class.constructor`) hits the node.
 *   - `@declaration.parameter-types` so two same-name secondary constructors are
 *     disambiguated by the bridge's parameter-types key (`~Int,Int`), matching
 *     the `#<arity>`-suffixed structure node for the overload with the same
 *     parameter shape. (The zero-arg overload carries no parameter types and
 *     resolves via the qualified/simple key to the `#0` node.)
 *
 * The anchor spans the whole `secondary_constructor` node — same range as the
 * `@scope.function` it pairs with — so the def is owned by that Function scope
 * and the constructor name auto-hoists to the enclosing class scope (exactly the
 * binding shape a normal method declaration produces).
 */
function synthesizeKotlinSecondaryConstructorDeclarations(
  rootNode: SyntaxNode,
  lambdaFacts: KotlinLambdaFacts,
): CaptureMatch[] {
  const out: CaptureMatch[] = [];
  for (const ctorNode of descendantsOfType(rootNode, 'secondary_constructor')) {
    const keyword = ctorNode.namedChildren.find((c) => c.type === 'constructor');
    // The `constructor` keyword is an anonymous token; fall back to the node
    // itself for the name capture position when the named-child lookup misses.
    const nameAnchor = keyword ?? ctorNode;
    const classNameNode = kotlinEnclosingTypeNameNode(ctorNode);
    const qualifiedName =
      classNameNode !== null ? `${classNameNode.text}.constructor` : 'constructor';

    const match: Record<string, Capture> = {
      '@declaration.constructor': nodeToCapture('@declaration.constructor', ctorNode),
      '@declaration.name': syntheticCapture('@declaration.name', nameAnchor, 'constructor'),
      '@declaration.qualified_name': syntheticCapture(
        '@declaration.qualified_name',
        ctorNode,
        qualifiedName,
      ),
    };

    const arity = computeKotlinArityMetadata(ctorNode);
    captureParameterBinding(match, ctorNode, arity, lambdaFacts);
    if (arity.parameterCount !== undefined) {
      match['@declaration.parameter-count'] = syntheticCapture(
        '@declaration.parameter-count',
        ctorNode,
        String(arity.parameterCount),
      );
    }
    if (arity.requiredParameterCount !== undefined) {
      match['@declaration.required-parameter-count'] = syntheticCapture(
        '@declaration.required-parameter-count',
        ctorNode,
        String(arity.requiredParameterCount),
      );
    }
    if (arity.parameterTypes !== undefined) {
      match['@declaration.parameter-types'] = syntheticCapture(
        '@declaration.parameter-types',
        ctorNode,
        JSON.stringify(arity.parameterTypes),
      );
    }

    out.push(match);
  }
  return out;
}

/**
 * The bare simple-name `type_identifier` of a `user_type`. Strips generic
 * type arguments (`Base<T>` → `Base`) and qualifier tails (`pkg.Base` → `Base`)
 * by taking the LAST direct `type_identifier` child, matching the legacy
 * heritage capture of a `user_type`'s `type_identifier` and V1's
 * simple-name `findClassBindingInScope` contract.
 */
function kotlinUserTypeNameNode(userType: SyntaxNode): SyntaxNode | null {
  let nameNode: SyntaxNode | null = null;
  for (const child of userType.namedChildren) {
    if (child.type === 'type_identifier') nameNode = child;
  }
  return nameNode;
}

function includedProjectPath(arg: SyntaxNode): string | undefined {
  if (arg.type !== 'value_argument' || arg.firstNamedChild?.type !== 'string_literal') return;
  const name = /^":?([\w.:-]+)"$/.exec(arg.text)?.[1];
  if (!name) return;
  const parts = name.split(':');
  if (parts.some((part) => !part || part === '.' || part === '..')) return;
  return parts.join('/');
}

// Only direct, literal includes establish a project directory. Keep known
// paths even when another include makes the set of roots incomplete.
function gradleProjects(file: string, root: SyntaxNode): (string | null)[] | undefined {
  if (!/(?:^|[/\\])settings\.gradle\.kts$/.test(file)) return;
  const projects = new Set<string | null>();
  for (const call of root.descendantsOfType('call_expression')) {
    const callee = call.firstNamedChild;
    if (callee?.text !== 'include' && callee?.lastNamedChild?.text !== '.include') continue;
    const suffix = call.lastNamedChild;
    const args =
      suffix?.type === 'call_suffix'
        ? suffix.namedChildren.find((child) => child.type === 'value_arguments')
        : undefined;
    if (call.parent?.id !== root.id || !args) {
      projects.add(null);
      continue;
    }
    for (const arg of args.namedChildren) {
      if (!arg.isExtra) projects.add(includedProjectPath(arg) ?? null);
    }
  }
  return [...projects];
}

interface KotlinBinderTypes {
  readonly loops: CaptureMatch[];
  readonly loopReturns: KotlinLoopReturn[];
  readonly lambdas: CaptureMatch[];
  readonly typedLoopVariables: Set<number>;
  readonly argumentTypes: Map<number, string>;
  /** One fact per scope function, an outer lambda before the ones inside it. */
  readonly lambdaReceivers: KotlinLambdaReceiver[];
  readonly indexOperand: ElementIndexEvidence;
  /** Keys of the smart casts emitted for this file. */
  readonly smartCasts: string[];
}

function synthesizeKotlinLoopBindings(
  forNode: SyntaxNode,
  localTypes: KotlinLocals,
  returnTypes: KotlinReturns,
  binders: KotlinBinderTypes,
): string | null {
  const variable = forNode.namedChildren.find((child) => child.type === 'variable_declaration');
  const name = variable?.namedChildren.find((child) => child.type === 'simple_identifier');
  if (variable === undefined || name === undefined) return null;

  const explicitType = variable.namedChildren.find((child) => isKotlinTypeNode(child));
  const iterable = forNode.namedChildren.find(
    (child) => child.id !== variable.id && child.type !== 'control_structure_body',
  );
  const inferred =
    !explicitType && iterable
      ? inferKotlinIterableElementType(iterable, localTypes, returnTypes)
      : null;
  // A callee or custom iterable left for linking is not an element type yet.
  const knownType = explicitType?.text ?? inferred?.element ?? null;
  const rawType = knownType ?? inferred?.container;
  if (!rawType?.trim()) return null;
  binders.typedLoopVariables.add(variable.id);

  const body = forNode.namedChildren.find((child) => child.type === 'control_structure_body');
  const header = kotlinLoopHeaderCapture(forNode, body);
  const position = declarationPosition(header.range);
  if (knownType === null) binders.loopReturns.push(position);
  else if (inferred?.container && !inferred.container.split('<', 1)[0].includes('.'))
    binders.loopReturns.push([position, inferred.container]);
  binders.loops.push({
    '@type-binding.annotation': header,
    '@type-binding.name': syntheticCapture('@type-binding.name', name, name.text),
    '@type-binding.type': syntheticCapture(
      '@type-binding.type',
      explicitType ?? iterable ?? name,
      rawType,
    ),
    // The loop body is not a scope: confine the variable to it so a
    // same-named parameter keeps its type outside the loop (#4483).
    ...(body === undefined
      ? {}
      : { '@type-binding.extent': nodeToCapture('@type-binding.extent', body) }),
  });
  return knownType?.trim() ? knownType : null;
}

/**
 * A loop variable's anchor: the loop header up to the body (`for (l in xs)`),
 * where the variable becomes bound (#4483). Its type binding owns the name
 * from the anchor's end, so the iterable still reads an outer `l`; the body
 * is the extent. Without a body the whole loop is the anchor.
 */
function kotlinLoopHeaderCapture(forNode: SyntaxNode, body: SyntaxNode | undefined): Capture {
  const name = '@type-binding.annotation';
  if (body === undefined) return nodeToCapture(name, forNode);
  const header = body.previousSibling ?? forNode;
  return {
    name,
    range: {
      startLine: forNode.startPosition.row + 1,
      startCol: forNode.startPosition.column,
      endLine: header.endPosition.row + 1,
      endCol: header.endPosition.column,
    },
    text: forNode.text.slice(0, header.endIndex - forNode.startIndex),
  };
}

/**
 * The branch, loop, `try` or `finally` block a local `val`/`var` is declared
 * in, when that block is not itself a scope (#4483). The query makes scopes
 * only for smart-cast bodies, lambdas, catch blocks and accessors, so a local
 * in a plain `if`/`else`/`when`/loop body or `try`/`finally` block lands in
 * the function scope; the extent keeps it from typing a same-named parameter
 * after the block ends.
 */
function kotlinLocalBlockExtent(
  declaration: SyntaxNode,
  scopeNodes: ReadonlySet<number>,
): Capture | null {
  const name = '@type-binding.extent';
  for (let node = declaration.parent; node !== null; node = node.parent) {
    if (scopeNodes.has(node.id)) return null;
    if (node.type === 'control_structure_body') {
      // A `do` body's own locals stay in scope through the trailing `while`
      // condition, which runs after the body. A local of a block nested in
      // the body already stopped at that block's body.
      const loop = node.parent;
      if (loop?.type !== 'do_while_statement') return nodeToCapture(name, node);
      return {
        name,
        range: {
          startLine: node.startPosition.row + 1,
          startCol: node.startPosition.column,
          endLine: loop.endPosition.row + 1,
          endCol: loop.endPosition.column,
        },
        text: loop.text.slice(node.startIndex - loop.startIndex),
      };
    }
    // A `try` or `finally` block has no node of its own: span its braces.
    const block = node.parent;
    if (
      node.type === 'statements' &&
      (block?.type === 'try_expression' || block?.type === 'finally_block')
    ) {
      const open = node.previousSibling;
      const close = node.nextSibling;
      if (open?.type !== '{' || close?.type !== '}') return nodeToCapture(name, node);
      return {
        name,
        range: {
          startLine: open.startPosition.row + 1,
          startCol: open.startPosition.column,
          endLine: close.endPosition.row + 1,
          endCol: close.endPosition.column,
        },
        text: block.text.slice(
          open.startIndex - block.startIndex,
          close.endIndex - block.startIndex,
        ),
      };
    }
  }
  return null;
}

/**
 * Synthesize narrowed type-bindings for Kotlin smart-cast forms — issue #1758.
 *
 * For each `when (x) { is T -> body }` and `if (x is T) body`, emits a
 * `@type-binding.annotation` capture binding `x → T` anchored on the body
 * node. The capture lands in the matching `@scope.block` scope (see query.ts
 * smart-cast scopes), shadowing the outer parameter binding for calls inside
 * the body without leaking across sibling arms or to `else`.
 *
 * Only narrows when:
 *   - the `when` subject is a `simple_identifier` (not a call or field chain);
 *   - the `when_entry` condition is exactly one `type_test` (skips `!is`,
 *     compound conditions, range/`in`/value patterns);
 *   - the `if_expression` condition is a `check_expression` of the form
 *     `<simple_identifier> is <user_type>` and the then-branch is a
 *     `control_structure_body`.
 *
 * `else` arms and non-narrowing conditions emit nothing — the fall-through to
 * the outer scope's declared type is the correct semantic.
 */
function synthesizeKotlinSmartCastBindings(rootNode: SyntaxNode): CaptureMatch[] {
  const out: CaptureMatch[] = [];

  for (const whenNode of descendantsOfType(rootNode, 'when_expression')) {
    const subjectName = extractWhenSubjectIdentifier(whenNode);
    if (subjectName === null) continue;

    for (const entry of whenNode.namedChildren) {
      if (entry.type !== 'when_entry') continue;
      const narrowedType = extractIsTestTargetType(entry);
      if (narrowedType === null) continue;
      const body = entry.namedChildren.find((child) => child.type === 'control_structure_body');
      if (body === undefined) continue;
      out.push(buildNarrowedTypeBindingCapture(subjectName.node, body, narrowedType));
    }
  }

  for (const ifNode of descendantsOfType(rootNode, 'if_expression')) {
    const check = ifNode.namedChildren.find((child) => child.type === 'check_expression');
    if (check === undefined) continue;
    const subject = check.namedChildren.find((child) => child.type === 'simple_identifier');
    const typeNode = check.namedChildren.find((child) => isKotlinTypeNode(child));
    if (subject === undefined || typeNode === undefined) continue;
    // The first control_structure_body sibling is the then-branch; else
    // branches (when present) appear as the second control_structure_body
    // and are intentionally not narrowed.
    const body = ifNode.namedChildren.find((child) => child.type === 'control_structure_body');
    if (body === undefined) continue;
    out.push(buildNarrowedTypeBindingCapture(subject, body, typeNode));
  }

  return out;
}

function extractWhenSubjectIdentifier(whenNode: SyntaxNode): { node: SyntaxNode } | null {
  const subject = whenNode.namedChildren.find((child) => child.type === 'when_subject');
  if (subject === undefined) return null;
  const ident = subject.namedChildren.find((child) => child.type === 'simple_identifier');
  return ident === undefined ? null : { node: ident };
}

function extractIsTestTargetType(whenEntry: SyntaxNode): SyntaxNode | null {
  const condition = whenEntry.namedChildren.find((child) => child.type === 'when_condition');
  if (condition === undefined) return null;
  // Exactly one when_condition child must be a positive type_test.
  // Compound conditions (multiple `when_condition` siblings joined with
  // commas in some grammars) or negated `!is` are not safe to narrow.
  if (condition.namedChildCount !== 1) return null;
  const test = condition.namedChild(0);
  if (test === null || test.type !== 'type_test') return null;
  // `!is` produces a different node (`negated_type_test` in some grammars,
  // or an extra `!` child in others) — defend by checking text prefix.
  if (test.text.trim().startsWith('!')) return null;
  return test.namedChildren.find((child) => isKotlinTypeNode(child)) ?? null;
}

function buildNarrowedTypeBindingCapture(
  subject: SyntaxNode,
  bodyAnchor: SyntaxNode,
  typeNode: SyntaxNode,
): CaptureMatch {
  return {
    '@type-binding.annotation': nodeToCapture('@type-binding.annotation', bodyAnchor),
    '@type-binding.name': syntheticCapture('@type-binding.name', subject, subject.text),
    '@type-binding.type': nodeToCapture('@type-binding.type', typeNode),
    // Marker consumed by `kotlinBindingScopeFor` in simple-hooks.ts to
    // override the scope-extractor's auto-hoist. Unbraced arm bodies
    // (`is User -> obj.save()`) make the body anchor coincide with the
    // Block scope's range; without this marker the binding would hoist
    // to the enclosing function scope and lose its arm-local narrowing.
    '@type-binding.narrowed': syntheticCapture('@type-binding.narrowed', bodyAnchor, '1'),
  };
}

/**
 * Synthesize lambda-body type-bindings — issue #1757.
 *
 * For each `lambda_literal` we emit one or more `@type-binding.annotation`
 * captures anchored INSIDE the lambda body (the lambda's `statements` child
 * — or the `lambda_literal` itself when no statements child exists). The
 * `@scope.block` query rule (see query.ts) makes each `lambda_literal` a
 * Block scope, and the `@type-binding.lambda-scoped` marker forces the
 * scope-extractor to keep the binding at the innermost (lambda body) scope
 * via `kotlinBindingScopeFor`. This guarantees:
 *   - explicit parameter names (`{ user -> ... }`) bind only inside the
 *     body, NOT in the enclosing function scope;
 *   - implicit `it` is visible only inside the lambda body and shadows
 *     any same-named outer binding (`val it = "outer"; users.forEach
 *     { it.save() }` — inner `it` is the lambda parameter);
 *   - nested lambdas shadow deterministically (innermost lambda's `it`
 *     wins; outer lambda's parameters are still visible by their own
 *     names through the parent scope chain).
 *
 * Receiver-type inference is best-effort: the lambda's call-expression
 * parent is inspected; if the receiver has a known local-variable type
 * and the call's member is a well-known stdlib idiom (`forEach`/`map`/
 * `filter` → element type of the collection; `let`/`apply`/`also`/`run`/
 * `takeIf`/`takeUnless`/`use` → receiver type itself), the inferred type
 * is attached. When inference fails (chained receivers, unknown member,
 * non-stdlib idiom), we still emit the binding with a sentinel/erased
 * type so the binding's scope semantics (no leak; no `it` cross-fire) are
 * enforced — call-resolution from the body still falls through to free-
 * call fallback, which is the correct behavior when the type is unknown.
 *
 * Standard-library coverage: `forEach`, `map`, `filter`, `flatMap`,
 * `mapNotNull`, `filterNotNull`, `onEach`, `find`, `firstOrNull`,
 * `lastOrNull`, `any`, `all`, `none`, `count`, `forEachIndexed`,
 * `let`, `apply`, `also`, `run`, `takeIf`, `takeUnless`, `use`, `with`.
 *
 * Lambda-receiver typing for non-stdlib higher-order functions is a
 * follow-up; the binding-existence guarantee above is the minimum
 * acceptance criterion per the U9 plan.
 */
function synthesizeKotlinLambdaBindings(
  lambdaNode: SyntaxNode,
  localTypes: KotlinLocals,
  returnTypes: KotlinReturns,
  classMembers: KotlinClassMembers,
  out: CaptureMatch[],
): ReadonlyMap<string, string> {
  const types = new Map<string, string>();
  const anchor = lambdaBodyAnchor(lambdaNode);
  if (anchor === null) return types;
  const inferredType = inferKotlinLambdaReceiverType(
    lambdaNode,
    localTypes,
    returnTypes,
    classMembers,
  );

  const params = explicitLambdaParameters(lambdaNode);
  if (params.length === 0) {
    // No explicit `(x ->)` parameter list — implicit `it` is in
    // scope inside the body. Synthesize the `it` type-binding so
    // calls like `it.save()` resolve through the typeBinding chain.
    const typeNode = inferredType?.typeNode ?? lambdaNode;
    const typeText = inferredType?.typeText ?? '';
    types.set('it', typeText);
    out.push(buildLambdaTypeBindingCapture(anchor, 'it', typeNode, typeText));
  } else {
    // Explicit parameters: `{ user -> ... }`, `{ (a, b) -> ... }`,
    // `{ key, value -> ... }`. Emit one binding per parameter.
    // For multi-arg lambdas (destructuring, `forEachIndexed { i, x
    // -> ... }`), the per-arg type inference is finer than what we
    // currently support — we bind the FIRST parameter to the
    // inferred receiver type (matches single-arg idioms) and bind
    // additional parameters with an empty/erased type, which still
    // gates leakage but won't drive call resolution for those names.
    for (const [i, param] of params.entries()) {
      const paramName = param.text;
      // A written type (`{ u: User -> ... }`) is the parameter's type.
      const declared = param.parent?.namedChildren.find((child) => isKotlinTypeNode(child));
      const inferred = i === 0 ? inferredType : undefined;
      const typeNode = declared ?? inferred?.typeNode ?? param;
      const typeText = declared?.text ?? inferred?.typeText ?? '';
      types.set(paramName, typeText);
      out.push(buildLambdaTypeBindingCapture(anchor, paramName, typeNode, typeText));
    }
  }
  return types;
}

/** Anchor node used for synthesized lambda-body type-bindings.
 *  Prefers the `statements` child of `lambda_literal` (always strictly
 *  inside the lambda body, so the scope-extractor's `rangesEqual` auto-
 *  hoist check fails — the binding stays in the Block scope). Falls
 *  back to the lambda_literal itself when no statements child exists
 *  (e.g. empty lambda); the `@type-binding.lambda-scoped` marker in
 *  `kotlinBindingScopeFor` then forces no-hoist explicitly. */
function lambdaBodyAnchor(lambdaNode: SyntaxNode): SyntaxNode | null {
  const statements = lambdaNode.namedChildren.find((c) => c.type === 'statements');
  return statements ?? lambdaNode;
}

/** Extract explicit lambda parameter `simple_identifier` nodes from a
 *  `lambda_literal`. Returns an empty array when no `lambda_parameters`
 *  is present (implicit `it` form). */
function explicitLambdaParameters(lambdaNode: SyntaxNode): SyntaxNode[] {
  const params = lambdaNode.namedChildren.find((c) => c.type === 'lambda_parameters');
  if (params === undefined) return [];
  const out: SyntaxNode[] = [];
  for (const child of params.namedChildren) {
    if (child.type !== 'variable_declaration') continue;
    const ident = child.namedChildren.find((c) => c.type === 'simple_identifier');
    if (ident !== undefined) out.push(ident);
  }
  return out;
}

function buildLambdaTypeBindingCapture(
  anchor: SyntaxNode,
  name: string,
  typeNode: SyntaxNode,
  typeText: string,
): CaptureMatch {
  return {
    '@type-binding.annotation': nodeToCapture('@type-binding.annotation', anchor),
    '@type-binding.name': syntheticCapture('@type-binding.name', anchor, name),
    '@type-binding.type': syntheticCapture('@type-binding.type', typeNode, typeText),
    // Marker consumed by `kotlinBindingScopeFor` (simple-hooks.ts) to
    // pin this binding inside the lambda Block scope — without it the
    // scope-extractor would auto-hoist the binding to the enclosing
    // function scope and `it` (or the lambda parameter name) would
    // leak past the closing brace.
    '@type-binding.lambda-scoped': syntheticCapture('@type-binding.lambda-scoped', anchor, '1'),
  };
}

/** Stdlib higher-order functions whose lambda parameter receives the
 *  ELEMENT type of the receiver collection (Map / Iterable element). */
const KOTLIN_ELEMENT_TYPE_LAMBDAS = new Set([
  'forEach',
  'forEachIndexed',
  'map',
  'mapNotNull',
  'mapIndexed',
  'filter',
  'filterNot',
  'filterNotNull',
  'filterIsInstance',
  'flatMap',
  'flatten',
  'onEach',
  'find',
  'findLast',
  'firstOrNull',
  'lastOrNull',
  'singleOrNull',
  'any',
  'all',
  'none',
  'count',
  'partition',
  'sortedBy',
  'sortedByDescending',
  'groupBy',
  'associate',
  'associateBy',
  'associateWith',
  'minByOrNull',
  'maxByOrNull',
  'sumOf',
  'distinctBy',
]);

/** Stdlib functions whose lambda receives the RECEIVER itself as `it`. */
const KOTLIN_SCOPE_FUNCTION_LAMBDAS = new Set(['let', 'also', 'takeIf', 'takeUnless', 'use']);

/** `apply`, `run`, `with` expose the receiver as `this`, see
 *  lambda-receivers.ts. Only a project function of that name can have an
 *  `it`; linking removes the binding when the call is the standard one. */
const KOTLIN_THIS_RECEIVER_LAMBDAS = new Set(['apply', 'run', 'with']);

/** Walk up from `lambdaNode` to the enclosing `call_expression` and
 *  infer the lambda parameter's type from the call's receiver and
 *  member name. Returns null when the inference path is not yet
 *  supported (chained receivers, unknown member, non-stdlib idiom).
 *
 *  Best-effort: a null return is harmless — `synthesizeKotlinLambda
 *  Bindings` still emits the binding with an empty type so the scope
 *  semantics (no leak, no cross-fire) are enforced; only the call-
 *  resolution path from `it.method()` may fall through to free-call
 *  fallback when the type isn't known. */
function inferKotlinLambdaReceiverType(
  lambdaNode: SyntaxNode,
  localTypes: KotlinLocals,
  returnTypes: KotlinReturns,
  classMembers: KotlinClassMembers,
): { typeText: string; typeNode: SyntaxNode } | null {
  const callExpr = findEnclosingCallExpression(lambdaNode);
  if (callExpr === null) return null;
  const callee = callExpr.namedChildren.find(
    (c) => c.type === 'navigation_expression' || c.type === 'simple_identifier',
  );
  if (callee === undefined) return null;

  if (callee.type === 'simple_identifier') {
    // `with(receiver) { ... }` has no `it`; lambda-receivers.ts binds its `this`.
    return null;
  }

  // navigation_expression: <receiver>.<member>
  const receiver = callee.namedChild(0);
  const memberName = callee.namedChildren
    .find((c) => c.type === 'navigation_suffix')
    ?.namedChildren.find((c) => c.type === 'simple_identifier')?.text;
  if (receiver === null || memberName === undefined) return null;

  const receiverType = inferKotlinLambdaReceiverExpressionType(
    receiver,
    localTypes,
    returnTypes,
    classMembers,
  );
  if (receiverType === null) return null;

  if (KOTLIN_ELEMENT_TYPE_LAMBDAS.has(memberName)) {
    const element = kotlinContainerElementType(receiverType, 'entries');
    if (element === null || element === '') return null;
    return { typeText: element, typeNode: lambdaNode };
  }

  if (
    KOTLIN_SCOPE_FUNCTION_LAMBDAS.has(memberName) ||
    KOTLIN_THIS_RECEIVER_LAMBDAS.has(memberName)
  ) {
    // Only a safe call narrows the receiver. A plain let can receive null.
    const safe = receiver.nextNamedSibling?.firstChild?.text === '?.';
    const typeText = safe ? receiverType.replace(/\?$/, '') : receiverType;
    return { typeText, typeNode: lambdaNode };
  }

  return null;
}

/** Infer the static type of the expression that produced the lambda's
 *  enclosing call. Supports: `simple_identifier` (lookup in
 *  `localTypes`), `indexing_expression` on a Map-typed receiver, and
 *  `call_expression` whose callee return type is in `returnTypes`. */
function inferKotlinLambdaReceiverExpressionType(
  receiver: SyntaxNode,
  localTypes: KotlinLocals,
  returnTypes: KotlinReturns,
  classMembers: KotlinClassMembers,
): string | null {
  if (receiver.type === 'simple_identifier') {
    return localTypes.get(receiver.text) ?? null;
  }

  if (receiver.type === 'indexing_expression') {
    // `posts[user]` — the underlying receiver's container type tells
    // us the element/value type.
    const base = receiver.namedChild(0);
    if (base === null) return null;
    const baseType = base.type === 'simple_identifier' ? localTypes.get(base.text) : null;
    if (baseType === undefined || baseType === null) return null;
    // Indexing a Map returns the value type; indexing a List returns
    // the element type. `kotlinContainerElementType` already encodes
    // both via the 'values' tag.
    return kotlinContainerElementType(baseType, 'values');
  }

  if (receiver.type === 'navigation_expression') {
    // `users.map { ... }` chain — receiver is itself a navigation/
    // call. Tier-2 chain inference: try the navigation field/method.
    const navField = inferKotlinNavigationFieldType(receiver, localTypes, classMembers);
    if (navField !== null) return navField;
    const callee = receiver.namedChildren
      .find((c) => c.type === 'navigation_suffix')
      ?.namedChildren.find((c) => c.type === 'simple_identifier');
    if (callee !== undefined) {
      return inferKotlinNavigationCallReturnType(receiver, localTypes, classMembers);
    }
    return null;
  }

  if (receiver.type === 'call_expression') {
    const callee = receiver.namedChildren.find((c) => c.type === 'simple_identifier');
    if (callee === undefined) return null;
    return kotlinCallResult(returnTypes, callee.text, receiver, localTypes) ?? null;
  }

  return null;
}

/** Walk up from `lambdaNode` (lambda_literal) to the enclosing call:
 *  `lambda_literal → annotated_lambda → call_suffix → call_expression`
 *  for trailing lambdas, or `lambda_literal → value_argument →
 *  value_arguments → call_suffix → call_expression` for paren form.
 *  Returns null if the lambda is not inside a call. */
function findEnclosingCallExpression(lambdaNode: SyntaxNode): SyntaxNode | null {
  let current: SyntaxNode | null = lambdaNode.parent;
  while (current !== null) {
    if (current.type === 'call_expression') return current;
    // Don't cross out of the immediate call boundary — if we hit a
    // function_body or function_declaration ancestor, the lambda is
    // not call-bound.
    if (current.type === 'function_body' || current.type === 'function_declaration') {
      return null;
    }
    current = current.parent;
  }
  return null;
}

/** Visit arguments alongside the declarations that can change their bindings. */
const KOTLIN_LOCAL_BINDERS = [
  'property_declaration',
  'control_structure_body',
  'lambda_literal',
  'catch_block',
  'function_declaration',
  'value_argument',
  'as_expression',
];

function kotlinLocalBindings(fnNode: SyntaxNode) {
  // A value can read a parameter: `val user = user ?: return` takes the
  // parameter's type (#4483).
  const localTypes = new Map<string, string>();
  for (const { name, type } of kotlinFunctionParameters(fnNode))
    if (type !== undefined) localTypes.set(name, type);
  // Names still in `localTypes` (or hidden from it) that go out of scope
  // before the function ends, innermost (earliest end) last, with the type
  // each one hid.
  const expiring: { end: Point; name: string; hidden: string | undefined; unknown: boolean }[] = [];
  // Names declared here whose type is not known.
  const unknown = new Set<string>();
  // `name` has `type` (none: it is declared, but its type is not known
  // here) until `end`, the end of its block or scope, if before the
  // function's end; the declaration it hid is in effect again after that.
  const declare = (name: string, type: string | undefined, end: Point | undefined): void => {
    if (end !== undefined)
      expiring.push({ end, name, hidden: localTypes.get(name), unknown: unknown.has(name) });
    if (type === undefined) {
      localTypes.delete(name);
      unknown.add(name);
    } else {
      localTypes.set(name, type);
      unknown.delete(name);
    }
  };
  const expire = (position: Point): void => {
    // A value reads the declaration in effect where it is written (#4483):
    // drop names whose block or scope has ended, so
    // `val copy = l` after `if (c) { val l = KUser() }` does not read the
    // block's `l`; the outer declaration it hid is in effect again.
    while (expiring.length > 0) {
      const top = expiring.at(-1);
      if (!top || comparePoints(top.end, position) > 0) break;
      expiring.pop();
      if (top.hidden === undefined) localTypes.delete(top.name);
      else localTypes.set(top.name, top.hidden);
      if (top.unknown) unknown.add(top.name);
      else unknown.delete(top.name);
    }
  };
  return { localTypes, unknown, declare, expire };
}

interface KotlinLocalContext {
  readonly classMembers: KotlinClassMembers;
  readonly returnTypes: KotlinReturns;
  readonly binderTypes: KotlinBinderTypes;
  readonly scopeNodes: ReadonlySet<number>;
}

function appendKotlinLoopBindings(
  node: SyntaxNode,
  localTypes: KotlinLocals,
  returnTypes: KotlinReturns,
  binderTypes: KotlinBinderTypes,
  declare: ReturnType<typeof kotlinLocalBindings>['declare'],
): void {
  const loop = node.parent;
  if (loop?.type !== 'for_statement') return;
  const names = kotlinDeclaredNames(loop);
  const type =
    names.length === 1
      ? synthesizeKotlinLoopBindings(loop, localTypes, returnTypes, binderTypes)
      : undefined;
  for (const name of names) declare(name.text, type ?? undefined, node.endPosition);
}

// Save the positional argument's type before a later declaration can shadow
// the binding. Named arguments need a parameter mapping first.
function captureKotlinArgumentType(
  node: SyntaxNode,
  localTypes: KotlinLocals,
  argumentTypes: Map<number, string>,
): void {
  const value = node.namedChildCount === 1 ? node.namedChild(0) : null;
  if (value?.type !== 'simple_identifier') return;
  const type = localTypes.get(value.text);
  if (type !== undefined) argumentTypes.set(node.id, type);
}

function captureKotlinParameters(
  node: SyntaxNode,
  { localTypes, declare }: ReturnType<typeof kotlinLocalBindings>,
  { returnTypes, binderTypes, classMembers }: KotlinLocalContext,
): void {
  if (node.type === 'value_argument') {
    captureKotlinArgumentType(node, localTypes, binderTypes.argumentTypes);
    return;
  }
  // A loop variable, lambda parameter or catch parameter hides an outer
  // declaration of its name inside its body, with the type its own
  // binding has: `for (l in us) { val c = l }` types `c` as `l` does.
  if (node.type === 'control_structure_body') {
    appendKotlinLoopBindings(node, localTypes, returnTypes, binderTypes, declare);
  } else if (node.type === 'lambda_literal') {
    const types = synthesizeKotlinLambdaBindings(
      node,
      localTypes,
      returnTypes,
      classMembers,
      binderTypes.lambdas,
    );
    for (const [name, type] of types)
      declare(name, type === '' ? undefined : type, node.endPosition);
  } else if (node.type === 'catch_block') {
    const parameter = kotlinCatchParameter(node);
    if (parameter !== undefined)
      declare(parameter.name.text, parameter.type?.text, node.endPosition);
  } else if (node.type === 'function_declaration') {
    // Inside a local function its own parameters hide outer names.
    for (const { name, type } of kotlinFunctionParameters(node))
      declare(name, type, node.endPosition);
  }
}

/** The names that an assignment in `fnNode` gives a new value. */
function kotlinAssignedNames(fnNode: SyntaxNode): ReadonlySet<string> {
  const names = new Set<string>();
  for (const assignment of fnNode.descendantsOfType('assignment')) {
    const target = assignment.firstNamedChild;
    if (target?.namedChildCount === 1) names.add(target.text);
  }
  return names;
}

function captureKotlinSmartCast(
  cast: SyntaxNode,
  { localTypes, unknown }: ReturnType<typeof kotlinLocalBindings>,
  assigned: () => ReadonlySet<string>,
  smartCasts: string[],
  out: CaptureMatch[],
): void {
  const found = kotlinSmartCastStatement(cast);
  if (!found) return;
  const name = found.name.text;
  // A property can change between two reads, and so can a local that is assigned again.
  if ((!localTypes.has(name) && !unknown.has(name)) || assigned().has(name)) return;
  // `val x = x as Dog` declares another `x`, which its own binding types.
  if (kotlinDeclaredNames(found.statement).some((declared) => declared.text === name)) return;
  const binding = kotlinSmartCastBinding(found);
  smartCasts.push(smartCastKey(name, binding['@type-binding.annotation'].range));
  out.push(binding);
}

function unresolvedKotlinProperty(
  prop: SyntaxNode,
  scopeNodes: ReadonlySet<number>,
  out: CaptureMatch[],
  hides: (name: string) => boolean,
  declare: ReturnType<typeof kotlinLocalBindings>['declare'],
  end: Point | undefined,
): void {
  // Confined like any other local in a nested block (#4483).
  const extent = kotlinLocalBlockExtent(prop, scopeNodes);
  const confined = extent === null ? {} : { '@type-binding.extent': extent };
  const qualified = kotlinPackageQualifiedCallBinding(prop);
  // The query's constructor match or the qualified call types the local.
  const typedElsewhere = qualified !== null || kotlinCallsPlainName(prop);
  if (qualified !== null) out.push({ ...qualified, ...confined });
  for (const name of kotlinDeclaredNames(prop)) {
    // Its type is not known here, unless a destructured variable writes
    // one; either way it hides an outer declaration of its name.
    const written = name.parent?.namedChildren.find((c) => isKotlinTypeNode(c));
    if (hides(name.text)) declare(name.text, written?.text, end);
    if (typedElsewhere) continue;
    // It owns its name over its span, typed or not, so a call on it
    // never reads the type of a parameter it hides (#4483).
    out.push({
      '@type-binding.annotation': nodeToCapture('@type-binding.annotation', prop),
      '@type-binding.name': syntheticCapture('@type-binding.name', name, name.text),
      ...(written === undefined
        ? {
            '@type-binding.type': syntheticCapture('@type-binding.type', name, name.text),
            '@type-binding.untyped': syntheticCapture('@type-binding.untyped', name, ''),
          }
        : { '@type-binding.type': nodeToCapture('@type-binding.type', written) }),
      ...confined,
    });
  }
}

/**
 * Keep the arguments of an inferred collection, and the package name that tells two
 * classes apart. Only a cast as the whole value also keeps its null: for other locals
 * the joined branches of an `if` can add one that the value does not have.
 */
function kotlinLocalSpelling(prop: SyntaxNode, type: string): string {
  if (type.includes('<') || kotlinCastValueType(prop.namedChildren.at(-1))) return type;
  return /^[\w.]+\?*$/.test(type) ? stripKotlinNullable(type) : normalizeKotlinType(type);
}

function captureKotlinLocalProperty(
  prop: SyntaxNode,
  fnNode: SyntaxNode,
  { localTypes, unknown, declare }: ReturnType<typeof kotlinLocalBindings>,
  { returnTypes, classMembers, scopeNodes }: KotlinLocalContext,
  out: CaptureMatch[],
): void {
  const inferred = inferKotlinPropertyType(prop, localTypes, returnTypes, classMembers);
  // A class-body member ends with its class body, so it never reaches a
  // read after the class in the enclosing function.
  const end = kotlinLocalScopeEnd(prop, fnNode, scopeNodes);
  // A member of a local class or object hides no local or parameter of
  // the function around it: a name resolves to the function's first.
  const member = prop.parent?.type === 'class_body';
  const hides = (name: string): boolean => !member || (!localTypes.has(name) && !unknown.has(name));
  if (inferred === null) {
    unresolvedKotlinProperty(prop, scopeNodes, out, hides, declare, end);
    return;
  }
  if (hides(inferred.name.text)) declare(inferred.name.text, inferred.rawType, end);
  if (inferred.synthetic) {
    const extent = kotlinLocalBlockExtent(prop, scopeNodes);
    out.push({
      '@type-binding.annotation': nodeToCapture('@type-binding.annotation', prop),
      '@type-binding.name': syntheticCapture(
        '@type-binding.name',
        inferred.name,
        inferred.name.text,
      ),
      '@type-binding.type': syntheticCapture(
        '@type-binding.type',
        inferred.source,
        kotlinLocalSpelling(prop, inferred.rawType),
      ),
      // Same extent as the query's match for this declaration (#4483).
      ...(extent === null ? {} : { '@type-binding.extent': extent }),
    });
  }
}

function synthesizeKotlinLocalAssignmentBindings(
  rootNode: SyntaxNode,
  returnTypes: KotlinReturns,
  scopeNodes: ReadonlySet<number>,
  binderTypes: KotlinBinderTypes,
): CaptureMatch[] {
  const out: CaptureMatch[] = [];
  const scopeCalls = kotlinScopeFunctionCalls(rootNode);
  const receivers = new Map<number, KotlinLambdaReceiver>();
  const readReceiver = (call: KotlinScopeFunctionCall, localTypes: KotlinLocals) =>
    captureKotlinLambdaReceiver(
      call,
      (value) =>
        inferKotlinValueType(value, localTypes, returnTypes, context.classMembers)?.rawType,
      (callee) => returnTypes.common.get(callee) === null,
      binderTypes.indexOperand,
    );
  const context = {
    classMembers: collectKotlinClassMembers(rootNode),
    returnTypes,
    scopeNodes,
    binderTypes,
  };
  for (const fnNode of descendantsOfType(rootNode, 'function_declaration')) {
    // The enclosing function's walk covers a local function, whose values can
    // read the enclosing function's locals (#4483).
    if (insideKotlinFunction(fnNode)) continue;
    const bindings = kotlinLocalBindings(fnNode);
    // Parameters enter at their body's start. A property enters only after its
    // initializer, which may contain another lambda or loop reading the old value.
    const at = (node: SyntaxNode) =>
      node.type === 'property_declaration' ? node.endIndex : node.startIndex;
    const binders = fnNode.descendantsOfType(KOTLIN_LOCAL_BINDERS);
    let assignedNames: ReadonlySet<string> | undefined;
    const assigned = () => (assignedNames ??= kotlinAssignedNames(fnNode));
    binders.sort((a, b) => at(a) - at(b));
    for (const node of binders) {
      if (node.id === fnNode.id) continue;
      if (node.type === 'property_declaration') {
        bindings.expire(node.endPosition);
        captureKotlinLocalProperty(node, fnNode, bindings, context, out);
      } else {
        bindings.expire(node.startPosition);
        if (node.type === 'as_expression')
          captureKotlinSmartCast(node, bindings, assigned, binderTypes.smartCasts, out);
        else {
          // Read before the lambda's own parameters hide the names around it.
          const call = scopeCalls.get(node.id);
          if (call) receivers.set(node.id, readReceiver(call, bindings.localTypes));
          captureKotlinParameters(node, bindings, context);
        }
      }
    }
  }
  // Property initializers and init blocks are outside every function.
  for (const [lambda, call] of scopeCalls)
    binderTypes.lambdaReceivers.push(receivers.get(lambda) ?? readReceiver(call, new Map()));
  return out;
}

/** Is `node` inside the body of a function declaration? */
function insideKotlinFunction(node: SyntaxNode): boolean {
  for (let parent = node.parent; parent !== null; parent = parent.parent)
    if (parent.type === 'function_declaration') return true;
  return false;
}

type Point = SyntaxNode['startPosition'];

function comparePoints(a: Point, b: Point): number {
  return a.row - b.row || a.column - b.column;
}

/** The name nodes a `val`/`var` or a `for` loop declares, destructured or not. */
function kotlinDeclaredNames(node: SyntaxNode): SyntaxNode[] {
  const names: SyntaxNode[] = [];
  for (const child of node.namedChildren) {
    if (child.type !== 'variable_declaration' && child.type !== 'multi_variable_declaration')
      continue;
    const variables =
      child.type === 'variable_declaration'
        ? [child]
        : child.namedChildren.filter((c) => c.type === 'variable_declaration');
    for (const variable of variables) {
      const name = variable.namedChildren.find((c) => c.type === 'simple_identifier');
      if (name !== undefined && name.text !== '_') names.push(name);
    }
  }
  return names;
}

/** `val x = f(...)`, which the query's constructor match types by the callee `f`. */
function kotlinCallsPlainName(prop: SyntaxNode): boolean {
  return (
    prop.namedChildren.some((c) => c.type === 'variable_declaration') &&
    prop.namedChildren.some(
      (c) =>
        c.type === 'call_expression' && c.namedChildren.some((n) => n.type === 'simple_identifier'),
    )
  );
}

/**
 * The parameters of a function declaration, each with its written type; none
 * for a `vararg` one, whose type is an array of the written element type.
 */
function kotlinFunctionParameters(
  fnNode: SyntaxNode,
): { name: string; type: string | undefined }[] {
  const list = fnNode.namedChildren.find((c) => c.type === 'function_value_parameters');
  const out: { name: string; type: string | undefined }[] = [];
  for (const parameter of list?.namedChildren ?? []) {
    if (parameter.type !== 'parameter') continue;
    const name = parameter.namedChildren.find((c) => c.type === 'simple_identifier');
    if (name === undefined) continue;
    const modifiers = parameter.previousNamedSibling;
    const vararg =
      modifiers?.type === 'parameter_modifiers' &&
      modifiers.namedChildren.some((m) => m.text === 'vararg');
    const type = parameter.namedChildren.find((c) => isKotlinTypeNode(c));
    out.push({ name: name.text, type: vararg ? undefined : type?.text });
  }
  return out;
}

/** The parameter of `catch (e: T)`: its name and its written type. */
function kotlinCatchParameter(
  catchBlock: SyntaxNode,
): { name: SyntaxNode; type: SyntaxNode | undefined } | undefined {
  const name = catchBlock.namedChildren.find((c) => c.type === 'simple_identifier');
  if (name === undefined) return undefined;
  return { name, type: catchBlock.namedChildren.find((c) => isKotlinTypeNode(c)) };
}

/**
 * A catch parameter's type, on the catch block's scope (#4483). Without it the
 * parameter bound no name, so `catch (l: E) { l.m() }` read a parameter or
 * local `l` of the enclosing function. The anchor is the parameter's name,
 * inside the block, so the binding stays on the block's scope; it is the
 * block's parameter, so a later local of the same name in the block takes the
 * name over from its own declaration on.
 */
function synthesizeKotlinCatchParameterBindings(rootNode: SyntaxNode): CaptureMatch[] {
  const out: CaptureMatch[] = [];
  for (const catchBlock of descendantsOfType(rootNode, 'catch_block')) {
    const parameter = kotlinCatchParameter(catchBlock);
    if (parameter?.type === undefined) continue;
    out.push({
      '@type-binding.parameter': nodeToCapture('@type-binding.parameter', parameter.name),
      '@type-binding.name': syntheticCapture(
        '@type-binding.name',
        parameter.name,
        parameter.name.text,
      ),
      '@type-binding.type': nodeToCapture('@type-binding.type', parameter.type),
    });
  }
  return out;
}

/**
 * Where the local `prop` goes out of scope inside `fnNode`: the end of its
 * block (`kotlinLocalBlockExtent`) or of the nearest scope below the function
 * (a lambda, catch block or nested function); `undefined` when it stays in
 * scope to the end of the function.
 */
function kotlinLocalScopeEnd(
  prop: SyntaxNode,
  fnNode: SyntaxNode,
  scopeNodes: ReadonlySet<number>,
): Point | undefined {
  const extent = kotlinLocalBlockExtent(prop, scopeNodes);
  if (extent !== null) return { row: extent.range.endLine - 1, column: extent.range.endCol };
  for (let node = prop.parent; node !== null && node.id !== fnNode.id; node = node.parent) {
    if (scopeNodes.has(node.id)) return node.endPosition;
  }
  return undefined;
}

/** A package name by Kotlin's naming convention: lower-case first letter. Class
 *  and object heads (`Logger.create()`, `Registry.build()`) never match. */
const KOTLIN_PACKAGE_HEAD_RE = /^\p{Ll}/u;

/**
 * Capture a dotted, lower-case-headed call as a deferred value. The syntax
 * alone cannot distinguish a package path from a member call; the semantic
 * qualified-callee hook owns lexical and implicit-receiver visibility.
 *
 * The tag preserves the whole path through interpretation instead of reducing
 * the function name to a constructor type. Existing typed-local and same-file
 * class inference runs first, so its resolved values retain their meaning.
 */
function kotlinPackageQualifiedCallBinding(prop: SyntaxNode): CaptureMatch | null {
  const variable = prop.namedChildren.find((child) => child.type === 'variable_declaration');
  const name = variable?.namedChildren.find((child) => child.type === 'simple_identifier');
  if (variable === undefined || name === undefined) return null;
  const value = prop.namedChildren.find(
    (child) => child.id !== variable.id && child.type !== 'binding_pattern_kind',
  );
  if (value?.type !== 'call_expression') return null;
  const callee = namedNonComments(value)[0];
  if (callee?.type !== 'navigation_expression') return null;
  const path = kotlinDottedPath(callee);
  const head = path?.[0];
  if (path === null || head === undefined || !KOTLIN_PACKAGE_HEAD_RE.test(head)) return null;
  return {
    '@type-binding.constructor': nodeToCapture('@type-binding.constructor', prop),
    '@type-binding.name': syntheticCapture('@type-binding.name', name, name.text),
    '@type-binding.type': syntheticCapture('@type-binding.type', callee, path.join('.')),
    [KOTLIN_QUALIFIED_CALLEE_TAG]: syntheticCapture(KOTLIN_QUALIFIED_CALLEE_TAG, callee, ''),
  };
}

/** `a.b.c` as `['a', 'b', 'c']` when every segment is a plain name joined by
 *  `.`; `null` for a safe call (`a?.b`), a call or index in the chain, `this`,
 *  `super`, or anything else that is not a path. */
function kotlinDottedPath(node: SyntaxNode): string[] | null {
  if (node.type === 'simple_identifier') return [node.text];
  if (node.type !== 'navigation_expression') return null;
  const [receiver, suffix] = namedNonComments(node);
  if (receiver === undefined || suffix?.type !== 'navigation_suffix') return null;
  if (suffix.child(0)?.type !== '.') return null;
  const member = namedNonComments(suffix)[0];
  if (member?.type !== 'simple_identifier') return null;
  const head = kotlinDottedPath(receiver);
  return head === null ? null : [...head, member.text];
}

interface KotlinClassMembers {
  /** className → fieldName → raw type text */
  readonly fields: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /** className → methodName → raw return type text */
  readonly methods: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

/**
 * Per-file class-member index — primary-constructor `val`/`var` params,
 * body property declarations, and method return types. Used by
 * `inferKotlinPropertyType` to walk single-level field and method chains
 * like `val addr = user.address` and `val city = addr.getCity()` (#1760).
 *
 * Indexes by simple class name only. Multi-class collisions inside a
 * single file will pick whichever class was visited last for that name
 * — acceptable because Kotlin forbids same-name top-level classes in
 * one file and per-file resolution is the design boundary here.
 */
function collectKotlinClassMembers(rootNode: SyntaxNode): KotlinClassMembers {
  const fields = new Map<string, Map<string, string>>();
  const methods = new Map<string, Map<string, string>>();
  for (const cls of descendantsOfType(rootNode, 'class_declaration')) {
    const className = cls.namedChildren.find((child) => child.type === 'type_identifier')?.text;
    if (className === undefined) continue;
    const fmap = fields.get(className) ?? new Map<string, string>();
    const mmap = methods.get(className) ?? new Map<string, string>();

    const primary = cls.namedChildren.find((child) => child.type === 'primary_constructor');
    if (primary !== undefined) {
      for (const param of primary.namedChildren) {
        if (param.type !== 'class_parameter') continue;
        // Constructor params are class fields ONLY when prefixed with
        // `val`/`var` (binding_pattern_kind). Plain `fn(x: Int)`-style
        // params remain locals to the constructor.
        if (param.namedChildren.find((c) => c.type === 'binding_pattern_kind') === undefined) {
          continue;
        }
        const fname = param.namedChildren.find((c) => c.type === 'simple_identifier')?.text;
        const ftype = param.namedChildren.find((c) => isKotlinTypeNode(c))?.text;
        if (fname !== undefined && ftype !== undefined) fmap.set(fname, ftype);
      }
    }

    const body = cls.namedChildren.find((child) => child.type === 'class_body');
    if (body !== undefined) {
      for (const member of body.namedChildren) {
        if (member.type === 'property_declaration') {
          const v = member.namedChildren.find((c) => c.type === 'variable_declaration');
          const fname = v?.namedChildren.find((c) => c.type === 'simple_identifier')?.text;
          const ftype = v?.namedChildren.find((c) => isKotlinTypeNode(c))?.text;
          if (fname !== undefined && ftype !== undefined) fmap.set(fname, ftype);
        } else if (member.type === 'function_declaration') {
          collectKotlinFunctionReturn(member, mmap);
        } else if (member.type === 'companion_object') {
          // Companion-object methods (`companion object { fun create() … }`)
          // are addressable via the outer class name (`Logger.create()`).
          // Register them on the outer class so chain-binding for
          // `val x = Logger.create(...)` picks up the return type (#1756).
          // The receiver-side filtering needed to prevent
          // `instance.companionMethod()` crossover is handled elsewhere.
          const compBody = member.namedChildren.find((c) => c.type === 'class_body');
          if (compBody !== undefined) {
            for (const compMember of compBody.namedChildren) {
              if (compMember.type !== 'function_declaration') continue;
              collectKotlinFunctionReturn(compMember, mmap);
            }
          }
        }
      }
    }

    fields.set(className, fmap);
    methods.set(className, mmap);
  }
  return { fields, methods };
}

function collectKotlinFunctionReturn(fnNode: SyntaxNode, target: Map<string, string>): void {
  const mname = fnNode.namedChildren.find((c) => c.type === 'simple_identifier')?.text;
  const paramsIdx = fnNode.namedChildren.findIndex((c) => c.type === 'function_value_parameters');
  const rtype =
    paramsIdx < 0
      ? undefined
      : fnNode.namedChildren.slice(paramsIdx + 1).find((c) => isKotlinTypeNode(c))?.text;
  if (mname !== undefined && rtype !== undefined) target.set(mname, rtype);
}

type KotlinLocals = Pick<ReadonlyMap<string, string>, 'get'>;
interface KotlinReturns {
  readonly byDeclaration: ReadonlyMap<number, string>;
  readonly common: ReadonlyMap<string, string | null>;
  readonly byParameters: ReadonlyMap<string, string | null>;
}

function kotlinReturnKey(name: string, types: readonly (string | undefined)[]): string {
  return JSON.stringify([name, ...types]);
}

function kotlinCallResult(
  returns: KotlinReturns,
  name: string,
  call: SyntaxNode,
  localTypes: KotlinLocals,
): string | null | undefined {
  const common = returns.common.get(name);
  if (common !== null) return common;
  // Distinct return types require a matching positional signature. A named
  // argument, spread or unresolved expression cannot identify an overload.
  const types = [];
  for (const arg of callArguments(call)) {
    if (arg.type !== 'value_argument' || arg.namedChildCount !== 1) return null;
    const value = arg.namedChild(0);
    if (!value) return null;
    const type =
      value.type === 'simple_identifier' ? localTypes.get(value.text) : simpleValue(value);
    if (!type) return null;
    types.push(type);
  }
  return returns.byParameters.get(kotlinReturnKey(name, types)) ?? null;
}

function collectKotlinReturnTypeTexts(rootNode: SyntaxNode): KotlinReturns {
  const byDeclaration = new Map<number, string>();
  const common = new Map<string, string | null>();
  const byParameters = new Map<string, string | null>();
  const record = (map: Map<string, string | null>, key: string, value: string | null) => {
    const existing = map.get(key);
    map.set(key, existing === undefined || existing === value ? value : null);
  };
  for (const fnNode of descendantsOfType(rootNode, 'function_declaration')) {
    const children = fnNode.namedChildren;
    const name = children.find((child) => child.type === 'simple_identifier');
    const paramsIndex = children.findIndex((child) => child.type === 'function_value_parameters');
    const type =
      paramsIndex < 0
        ? undefined
        : children.find((child, i) => i > paramsIndex && isKotlinTypeNode(child));
    const result = type?.text ?? null;
    if (result) byDeclaration.set(fnNode.id, result.trim());
    if (!name) continue;
    record(common, name.text, result);
    const types = kotlinFunctionParameters(fnNode).map((param) => param.type);
    record(byParameters, kotlinReturnKey(name.text, types), result);
  }
  return { byDeclaration, common, byParameters };
}

function inferKotlinPropertyType(
  prop: SyntaxNode,
  localTypes: KotlinLocals,
  returnTypes: KotlinReturns,
  classMembers?: KotlinClassMembers,
): { name: SyntaxNode; rawType: string; source: SyntaxNode; synthetic: boolean } | null {
  const variable = prop.namedChildren.find((child) => child.type === 'variable_declaration');
  const name = variable?.namedChildren.find((child) => child.type === 'simple_identifier');
  if (variable === undefined || name === undefined) return null;

  const explicitType = variable.namedChildren.find((child) => isKotlinTypeNode(child));
  if (explicitType !== undefined) {
    return { name, rawType: explicitType.text, source: explicitType, synthetic: false };
  }

  const value = prop.namedChildren.find(
    (child) => child.id !== variable.id && child.type !== 'binding_pattern_kind',
  );
  if (value === undefined) return null;
  const inferred = inferKotlinValueType(value, localTypes, returnTypes, classMembers);
  return inferred === null ? null : { name, ...inferred, synthetic: true };
}

function kotlinCallValueType(
  value: SyntaxNode,
  localTypes: KotlinLocals,
  returnTypes: KotlinReturns,
  classMembers: KotlinClassMembers | undefined,
): { rawType: string; source: SyntaxNode } | null {
  const callee = value.namedChildren.find(
    (child) => child.type === 'simple_identifier' || child.type === 'navigation_expression',
  );
  if (callee === undefined) return null;
  if (callee.type === 'simple_identifier') {
    const result = kotlinCallResult(returnTypes, callee.text, value, localTypes);
    const rawType =
      result === undefined && isUppercaseName(callee.text) ? callee.text : (result ?? null);
    return rawType === null ? null : { rawType, source: callee };
  }
  // `val city = addr.getCity()` — receiver type → method return on that class (#1760).
  const chained = inferKotlinNavigationCallReturnType(callee, localTypes, classMembers);
  return chained === null ? null : { rawType: chained, source: callee };
}

function kotlinElvisType(
  value: SyntaxNode,
  inner: (node: SyntaxNode | undefined) => ReturnType<typeof inferKotlinValueType>,
): ReturnType<typeof inferKotlinValueType> {
  // `a ?: b` is `a` without its nullable marker, or `b` when `a` is null:
  // the two must agree, unless `b` jumps (`?: return`) or is `null`.
  const [leftNode, rightNode] = namedNonComments(value);
  const left = inner(leftNode);
  if (left === null) return null;
  const type = stripKotlinNullable(left.rawType);
  if (rightNode === undefined || rightNode.type === 'jump_expression' || rightNode.text === 'null')
    return { ...left, rawType: type };
  const right = inner(rightNode);
  return right !== null && stripKotlinNullable(right.rawType) === type
    ? { ...left, rawType: type }
    : null;
}

/**
 * The type of a local's value, when this file tells it: a name in
 * `localTypes`, a field or method chain, or a call. It reads through
 * parentheses, `!!`, the left side of `?:` and the branches of an `if` or
 * `when` (#4483), so `val user = user ?: return` takes the type of the
 * parameter it shadows.
 */
function inferKotlinValueType(
  value: SyntaxNode,
  localTypes: KotlinLocals,
  returnTypes: KotlinReturns,
  classMembers: KotlinClassMembers | undefined,
): { rawType: string; source: SyntaxNode } | null {
  const inner = (node: SyntaxNode | undefined) =>
    node === undefined ? null : inferKotlinValueType(node, localTypes, returnTypes, classMembers);
  switch (value.type) {
    case 'simple_identifier': {
      const rawType = localTypes.get(value.text);
      return rawType === undefined ? null : { rawType, source: value };
    }
    case 'navigation_expression': {
      // `val addr = user.address` — receiver type → field on that class (#1760).
      const chained = inferKotlinNavigationFieldType(value, localTypes, classMembers);
      return chained === null ? null : { rawType: chained, source: value };
    }
    case 'call_expression':
      return kotlinCallValueType(value, localTypes, returnTypes, classMembers);
    case 'parenthesized_expression':
      return inner(namedNonComments(value)[0]);
    case 'postfix_expression': {
      // `a!!` is `a` without its nullable marker; `a++` is not read through.
      if (value.lastChild?.type !== '!!') return null;
      const operand = inner(namedNonComments(value)[0]);
      return operand === null
        ? null
        : { ...operand, rawType: stripKotlinNullable(operand.rawType) };
    }
    case 'elvis_expression':
      return kotlinElvisType(value, inner);
    case 'as_expression': {
      const type = kotlinCastType(value);
      return type ? { rawType: type.text, source: type.node } : null;
    }
    case 'if_expression':
    case 'when_expression':
      return inferKotlinBranchesType(value, localTypes, returnTypes, classMembers);
    default:
      return null;
  }
}

/** Evaluate a branch in source order. An untyped local still hides its outer name. */
function kotlinBranchBindings(
  statements: readonly SyntaxNode[],
  outer: KotlinLocals,
  returns: KotlinReturns,
  classMembers: KotlinClassMembers | undefined,
): KotlinLocals {
  if (statements.length < 2) return outer;
  const declared = new Map<string, string | undefined>();
  const locals: KotlinLocals = {
    get: (name) => (declared.has(name) ? declared.get(name) : outer.get(name)),
  };
  for (const statement of statements.slice(0, -1)) {
    if (statement.type !== 'property_declaration') continue;
    const inferred = inferKotlinPropertyType(statement, locals, returns, classMembers);
    if (inferred) declared.set(inferred.name.text, inferred.rawType);
    else for (const name of kotlinDeclaredNames(statement)) declared.set(name.text, undefined);
  }
  return locals;
}

function kotlinBranchValue(
  body: SyntaxNode | null | undefined,
  localTypes: KotlinLocals,
  returnTypes: KotlinReturns,
  classMembers: KotlinClassMembers | undefined,
): ReturnType<typeof inferKotlinValueType> | 'jump' | 'null' {
  if (body === null || body === undefined) return null;
  // A braced branch yields its last statement, a bare one its expression.
  let values = namedNonComments(body);
  const [block] = values;
  if (values.length === 1 && block?.type === 'statements') values = namedNonComments(block);
  const result = values.at(-1);
  if (result === undefined) return null;
  if (result.type === 'jump_expression') return 'jump';
  if (result.type === 'null_literal') return 'null';
  const locals = kotlinBranchBindings(values, localTypes, returnTypes, classMembers);
  return inferKotlinValueType(result, locals, returnTypes, classMembers);
}

function kotlinBranchValues(expr: SyntaxNode) {
  return expr.type === 'if_expression'
    ? [expr.childForFieldName('consequence'), expr.childForFieldName('alternative')]
    : namedNonComments(expr)
        .filter((entry) => entry.type === 'when_entry')
        .map((entry) => entry.namedChildren.find((c) => c.type === 'control_structure_body'));
}

/**
 * The type the branches of an `if` or `when` agree on. A branch that jumps
 * (`return`, `throw`, `break`, `continue`) has no value, and a `null` branch
 * only makes the type nullable; any other branch whose type is unknown or
 * differs leaves the whole value unknown, as does an `if` without `else`.
 */
function inferKotlinBranchesType(
  expr: SyntaxNode,
  localTypes: KotlinLocals,
  returnTypes: KotlinReturns,
  classMembers: KotlinClassMembers | undefined,
): { rawType: string; source: SyntaxNode } | null {
  const bodies = kotlinBranchValues(expr);
  let joined: string | undefined;
  let nullable = false;
  for (const body of bodies) {
    const inferred = kotlinBranchValue(body, localTypes, returnTypes, classMembers);
    if (inferred === null) return null;
    if (inferred === 'jump') continue;
    if (inferred === 'null') {
      nullable = true;
      continue;
    }
    const type = stripKotlinNullable(inferred.rawType);
    if (type !== inferred.rawType) nullable = true;
    if (joined !== undefined && joined !== type) return null;
    joined = type;
  }
  if (joined === undefined) return null;
  if (!nullable) return { rawType: joined, source: expr };
  // A nullable function type keeps its arrow inside parentheses.
  return { rawType: joined.includes('->') ? `(${joined})?` : `${joined}?`, source: expr };
}

/** A Kotlin type without its trailing nullable marker: `User?` is `User`. */
function stripKotlinNullable(text: string): string {
  let out = text.trim();
  while (out.endsWith('?')) out = out.slice(0, -1).trim();
  return out;
}

/** Resolve `receiver.field` → field's declared type, where `receiver`
 *  is a simple identifier whose type is in `localTypes` and `field`
 *  is declared on that type in `classMembers.fields`. Returns null
 *  when any link in the chain is unknown — safe over-conservative. */
function inferKotlinNavigationFieldType(
  nav: SyntaxNode,
  localTypes: KotlinLocals,
  classMembers: KotlinClassMembers | undefined,
): string | null {
  if (classMembers === undefined) return null;
  const receiver = nav.namedChild(0);
  if (receiver === null || receiver.type !== 'simple_identifier') return null;
  const member = nav.namedChildren
    .find((c) => c.type === 'navigation_suffix')
    ?.namedChildren.find((c) => c.type === 'simple_identifier')?.text;
  if (member === undefined) return null;
  const recvType = localTypes.get(receiver.text);
  if (recvType === undefined) return null;
  return classMembers.fields.get(normalizeKotlinType(recvType))?.get(member) ?? null;
}

/** Resolve `receiver.method()` → method's declared return type. The
 *  `receiver` is a simple identifier; we try two interpretations in
 *  order:
 *
 *    1. `receiver` is a local variable whose type is in `localTypes` —
 *       look up `method` on that type's class members.
 *    2. `receiver` is itself a class name (e.g. `Logger.create("app")`,
 *       a companion-object call via the class) — look up `method` on
 *       `classMembers.methods.get(receiver.text)` directly.
 *
 *  Tier 2 supports `val logger = Logger.create(...)` patterns where the
 *  RHS is a companion-object factory: the loop variable's type is the
 *  factory's return type (#1756). */
function inferKotlinNavigationCallReturnType(
  navCallee: SyntaxNode,
  localTypes: KotlinLocals,
  classMembers: KotlinClassMembers | undefined,
): string | null {
  if (classMembers === undefined) return null;
  const receiver = navCallee.namedChild(0);
  if (receiver === null || receiver.type !== 'simple_identifier') return null;
  const methodName = navCallee.namedChildren
    .find((c) => c.type === 'navigation_suffix')
    ?.namedChildren.find((c) => c.type === 'simple_identifier')?.text;
  if (methodName === undefined) return null;
  const recvType = localTypes.get(receiver.text);
  if (recvType !== undefined) {
    return classMembers.methods.get(normalizeKotlinType(recvType))?.get(methodName) ?? null;
  }
  return classMembers.methods.get(receiver.text)?.get(methodName) ?? null;
}

function inferKotlinIterableElementType(
  iterable: SyntaxNode,
  localTypes: KotlinLocals,
  returnTypes: KotlinReturns,
): { element: string | null; container?: string } | null {
  // Keep the application intact for the linked pass when the element
  // depends on a user class's Iterable declaration.
  const element = (container: string) => ({
    element: kotlinContainerElementType(container, 'entries', null),
    container,
  });
  if (iterable.type === 'simple_identifier') {
    const raw = localTypes.get(iterable.text);
    return raw === undefined ? null : element(raw);
  }

  if (iterable.type === 'navigation_expression') {
    const receiver = iterable.namedChildren[0];
    const member = iterable.namedChildren
      .find((child) => child.type === 'navigation_suffix')
      ?.namedChildren.find((child) => child.type === 'simple_identifier')?.text;
    if (receiver?.type !== 'simple_identifier') return null;
    const raw = localTypes.get(receiver.text);
    return raw === undefined
      ? null
      : { element: kotlinContainerElementType(raw, member ?? 'entries', null) };
  }

  if (iterable.type !== 'call_expression') return null;
  const callee = iterable.namedChildren.find((child) => child.type === 'simple_identifier');
  if (callee === undefined) return null;
  const raw = kotlinCallResult(returnTypes, callee.text, iterable, localTypes);
  if (raw === null) return null;
  if (raw !== undefined) return element(raw);
  // Cross-file fallback (#1759): the callee's return type is unknown
  // locally because the function lives in another file. Emit the
  // callee name so import propagation can supply the return annotation.
  // Only this loop variable takes the element of that return type.
  return { element: null, container: callee.text };
}

// Qualifying a user type as e.g. example.List never gives it List's
// iteration contract. Only strip a package that owns the standard type.
function standardContainerName(name: string): string | undefined {
  const dot = name.lastIndexOf('.');
  if (dot < 0) return name;
  const pkg = name.slice(0, dot);
  const base = name.slice(dot + 1);
  if (base === 'Array') return pkg === 'kotlin' ? base : undefined;
  if (base === 'Sequence') return pkg === 'kotlin.sequences' ? base : undefined;
  if (pkg === 'java.lang' && base === 'Iterable') return base;
  if (
    pkg === 'java.util' &&
    /^(?:List|ArrayList|Set|Collection|Map|HashMap|LinkedHashMap)$/.test(base)
  )
    return base;
  return pkg === 'kotlin.collections' ? base : undefined;
}

export function kotlinContainerElementType(
  rawType: string,
  member: string,
  // An explicit null defers custom iterables until their declarations are linked.
  fallback: string | null = normalizeKotlinType(rawType),
): string | null {
  const parsed = parseKotlinGeneric(rawType);
  if (parsed === null) return fallback;

  const base = standardContainerName(parsed.base);
  if (!base) return null;
  if (isKotlinMapType(base)) {
    if (member === 'keys') return projectedElement(parsed.args[0]);
    if (member === 'values') return projectedElement(parsed.args[1]);
    // A map iterates the same entries as map.entries. Only map.values
    // and indexing select the value on its own.
    if (member !== 'entries' || parsed.args.length !== 2) return null;
    const entry = base === 'Map' ? 'Map.Entry' : 'MutableMap.MutableEntry';
    return `${entry}<${parsed.args.join(', ')}>`;
  }
  if (isKotlinIterableType(base)) return projectedElement(parsed.args[0]);
  return fallback;
}

// Reading a projected standard collection yields its upper bound.
// A star nested in a Map.Entry or another application stays a projection.
function projectedElement(type: string | undefined) {
  const value = kotlinReadProjection(type);
  return value === '*' ? 'Any?' : (value ?? null);
}

function parseKotlinGeneric(text: string): { base: string; args: string[] } | null {
  const trimmed = text.trim().replace(/\?$/, '');
  const open = trimmed.indexOf('<');
  const close = trimmed.lastIndexOf('>');
  if (open < 0 || close < open) return null;
  return {
    base: trimmed.slice(0, open).trim(),
    args: splitTopLevelKotlinArgs(trimmed.slice(open + 1, close)),
  };
}

function splitTopLevelKotlinArgs(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '<') depth++;
    else if (ch === '>') depth--;
    else if (ch === ',' && depth === 0) {
      out.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(text.slice(start).trim());
  return out.filter((arg) => arg.length > 0);
}

function isKotlinMapType(base: string): boolean {
  return ['Map', 'MutableMap', 'HashMap', 'LinkedHashMap'].includes(base);
}

function isKotlinIterableType(base: string): boolean {
  return [
    'List',
    'MutableList',
    'ArrayList',
    'Set',
    'MutableSet',
    'Collection',
    'MutableCollection',
    'Iterable',
    'MutableIterable',
    'Sequence',
    'Array',
  ].includes(base);
}

function isKotlinTypeNode(node: SyntaxNode): boolean {
  return (
    node.type === 'user_type' || node.type === 'nullable_type' || node.type === 'function_type'
  );
}

function descendantsOfType(node: SyntaxNode, type: string): SyntaxNode[] {
  // Search in native code without materializing every unrelated descendant.
  // Unlike our descendant-only helper, tree-sitter also returns a matching root.
  return node.descendantsOfType(type).filter((child) => child.id !== node.id);
}

function shouldEmitReadMember(navNode: SyntaxNode): boolean {
  const parent = navNode.parent;
  if (parent === null) return true;
  if (parent.type === 'call_expression') return false;
  if (parent.type === 'directly_assignable_expression') return false;
  return true;
}

/** True when the given `property_declaration` has a `call_expression`
 *  value sibling (i.e. `val x: T = Foo()`). Used to suppress the
 *  explicit-annotation type-binding capture so the constructor-inferred
 *  binding wins (#1762). */
function propertyDeclHasConstructorValue(propNode: SyntaxNode): boolean {
  const variable = propNode.namedChildren.find((c) => c.type === 'variable_declaration');
  if (variable === undefined) return false;
  const value = propNode.namedChildren.find(
    (c) => c.id !== variable.id && c.type !== 'binding_pattern_kind',
  );
  return value?.type === 'call_expression';
}

function callArguments(callNode: SyntaxNode): SyntaxNode[] {
  const suffix = callNode.namedChildren.find((child) => child.type === 'call_suffix');
  if (suffix === undefined) return [];

  const valueArgs = suffix?.namedChildren.find((child) => child.type === 'value_arguments');
  const args = valueArgs?.namedChildren.filter((child) => child.type === 'value_argument') ?? [];
  const trailingLambdas = suffix.namedChildren.filter((child) => child.type === 'annotated_lambda');
  return [...args, ...trailingLambdas];
}

function captureParameterBinding(
  grouped: Record<string, Capture>,
  fnNode: SyntaxNode,
  {
    parameterNames,
    requiredParameterNames,
    variadicParameter: parameter,
    lambdaTailType,
  }: KotlinArityMetadata,
  lambdaFacts: KotlinLambdaFacts,
): void {
  if (parameterNames) {
    grouped['@declaration.parameter-names'] = syntheticCapture(
      '@declaration.parameter-names',
      fnNode,
      JSON.stringify(parameterNames),
    );
  }
  if (requiredParameterNames) {
    grouped['@declaration.required-parameter-names'] = syntheticCapture(
      '@declaration.required-parameter-names',
      fnNode,
      JSON.stringify(requiredParameterNames),
    );
  }
  const nameRange = grouped['@declaration.name']?.range;
  if (lambdaTailType && nameRange) {
    lambdaFacts.tails.push([declarationPosition(nameRange), lambdaTailType]);
  }
  if (!parameter) return;
  grouped['@declaration.variadic-index'] = syntheticCapture(
    '@declaration.variadic-index',
    fnNode,
    String(parameter.index),
  );
  grouped['@declaration.variadic-name'] = syntheticCapture(
    '@declaration.variadic-name',
    fnNode,
    parameter.name,
  );
  if (parameter.requiredAfter) {
    grouped['@declaration.required-after-vararg'] = syntheticCapture(
      '@declaration.required-after-vararg',
      fnNode,
      JSON.stringify(parameter.requiredAfter),
    );
  }
  if (parameter.trailingLambdaName) {
    grouped['@declaration.trailing-lambda-name'] = syntheticCapture(
      '@declaration.trailing-lambda-name',
      fnNode,
      parameter.trailingLambdaName,
    );
  }
}

function argumentLabel(arg: SyntaxNode): string | undefined {
  if (arg.childCount < 3) return undefined;
  let name: SyntaxNode | undefined;
  for (const child of arg.children) {
    if (child.type === '=') return name && canonicalName(name.text);
    if (child.type === 'simple_identifier') name = child;
  }
  return undefined;
}

function isScalarLiteralArgument(arg: SyntaxNode): boolean {
  if (arg.type !== 'value_argument') return false;
  let value = arg.lastNamedChild;
  while (value?.isExtra) value = value.previousNamedSibling;
  while (value?.type === 'parenthesized_expression') value = value.firstNamedChild;
  if (value?.type === 'prefix_expression') {
    const number = value.lastNamedChild;
    return (
      number !== null &&
      ['integer_literal', 'long_literal', 'unsigned_literal', 'real_literal'].includes(number.type)
    );
  }
  return (
    value !== null &&
    (value.type === 'null_literal' || value.type === 'unsigned_literal' || isLiteralReceiver(value))
  );
}

function captureLambdaArgumentShape(
  grouped: Record<string, Capture>,
  call: SyntaxNode,
  args: readonly SyntaxNode[],
): void {
  if (args.length === 1 && isScalarLiteralArgument(args[0])) {
    grouped['@reference.single-scalar-literal'] = syntheticCapture(
      '@reference.single-scalar-literal',
      call,
      'true',
    );
  }
  if (args.at(-1)?.type === 'annotated_lambda') {
    grouped['@reference.trailing-lambda'] = syntheticCapture(
      '@reference.trailing-lambda',
      call,
      'true',
    );
  }
}

function captureNamedArguments(
  grouped: Record<string, Capture>,
  call: SyntaxNode,
  args: readonly SyntaxNode[],
  names: readonly string[],
  positions: readonly number[],
): void {
  if (!names.length) return;
  grouped['@reference.named-arguments'] = syntheticCapture(
    '@reference.named-arguments',
    call,
    JSON.stringify(names),
  );
  const valueCount = args.length - Number(args.at(-1)?.type === 'annotated_lambda');
  if (positions.length !== valueCount) {
    grouped['@reference.named-argument-positions'] = syntheticCapture(
      '@reference.named-argument-positions',
      call,
      JSON.stringify(positions),
    );
  }
}

function captureArgumentBinding(
  grouped: Record<string, Capture>,
  call: SyntaxNode,
  args: readonly SyntaxNode[],
): void {
  captureLambdaArgumentShape(grouped, call, args);
  let count = 0;
  let firstPositional: number | undefined;
  const names: string[] = [];
  const namedArguments: string[] = [];
  const positions: number[] = [];
  for (const [index, arg] of args.entries()) {
    if (arg.type !== 'value_argument') continue;
    const parts = arg.namedChildren;
    const label = argumentLabel(arg);
    if (label) {
      namedArguments.push(label);
      positions.push(index);
    }
    if (!parts.some((part) => part.type === 'spread_expression')) continue;
    count++;
    if (label) names.push(label);
    else firstPositional ??= index;
  }
  captureNamedArguments(grouped, call, args, namedArguments, positions);
  if (count === 0) return;
  grouped['@reference.spread-count'] = syntheticCapture(
    '@reference.spread-count',
    call,
    String(count),
  );
  if (firstPositional !== undefined)
    grouped['@reference.first-positional-spread'] = syntheticCapture(
      '@reference.first-positional-spread',
      call,
      String(firstPositional),
    );
  if (names.length)
    grouped['@reference.named-spreads'] = syntheticCapture(
      '@reference.named-spreads',
      call,
      JSON.stringify(names),
    );
}

function isLiteralReceiver(node: SyntaxNode): boolean {
  return [
    'integer_literal',
    'long_literal',
    'real_literal',
    'string_literal',
    'line_string_literal',
    'multi_line_string_literal',
    'character_literal',
    'boolean_literal',
  ].includes(node.type);
}
