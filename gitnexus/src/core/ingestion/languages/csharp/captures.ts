/**
 * `emitScopeCaptures` for C#.
 *
 * Drives the C# scope query against tree-sitter-c-sharp and groups raw
 * matches into `CaptureMatch[]` for the central extractor. Layers one
 * synthesized stream on top today:
 *
 *   1. **Decomposed using directives** — each `using_directive` is
 *      re-emitted with `@import.kind/source/name/alias` markers so
 *      `interpretCsharpImport` can recover the ParsedImport shape
 *      without re-parsing raw text (see `import-decomposer.ts`).
 *
 * Receiver-binding synthesis (`this` / `base` type anchors) and arity
 * metadata synthesis (Unit 5) layer on top later.
 *
 * Pure given the input source text. No I/O, no globals consulted.
 */

import { SupportedLanguages, type Capture, type CaptureMatch } from 'gitnexus-shared';
import { csharpMethodConfig } from '../../method-extractors/configs/csharp.js';
import { declarationParameterTypes } from '../../method-extractors/declaration-facts.js';
import type { ParameterInfo } from '../../method-types.js';
import { withoutTypeComments } from '../../utils/type-parameters.js';
import {
  nodeIfType,
  nodeToCapture,
  syntheticCapture,
  walkNamedTree,
} from '../../utils/ast-helpers.js';
import { splitUsingDirective } from './import-decomposer.js';
import { canonicalName, isCsharpReservedTypeKeyword } from './identifiers.js';
import { csharpNominalConstraint, csharpNullableConstraints } from './nullable-heritage.js';
import { computeCsharpArityMetadata } from './arity-metadata.js';
import {
  CsharpConstructorArguments,
  hasUtf8LiteralArgument,
  inferArgType,
  namedTupleConstruction,
} from './constructor-arguments.js';
import { synthesizeCsharpReceiverBinding } from './receiver-binding.js';
import { getCsharpParser, getCsharpScopeQuery } from './query.js';
import { recordCacheHit, recordCacheMiss } from './cache-stats.js';
import { getTreeSitterBufferSize } from '../../constants.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { synthesizeCallableFlowCaptures } from '../../utils/callable-flow-captures.js';
import { synthesizeReceiverChainCapture } from '../../utils/receiver-chain-captures.js';

/** Declaration anchors that carry function-like arity metadata. */
const FUNCTION_DECL_TAGS = [
  '@declaration.method',
  '@declaration.constructor',
  '@declaration.function',
] as const;

/** tree-sitter-c-sharp node types that the method extractor accepts. */
const FUNCTION_NODE_TYPES = [
  'method_declaration',
  'constructor_declaration',
  'destructor_declaration',
  'operator_declaration',
  'conversion_operator_declaration',
  'local_function_statement',
] as const;

const CSHARP_CALLABLE_CAPTURE_OPTIONS = {
  functionNodeTypes: new Set([
    ...FUNCTION_NODE_TYPES,
    'lambda_expression',
    'anonymous_method_expression',
  ]),
  callNodeTypes: new Set(['invocation_expression']),
  parameterListNodeTypes: new Set(['parameter_list', 'argument_list']),
  parameterNodeTypes: new Set(['parameter']),
  bindingNodeTypes: new Set(['variable_declarator']),
  assignmentNodeTypes: new Set(['assignment_expression']),
  identifierNodeTypes: new Set(['identifier', 'generic_name']),
  callableProtocolMethods: new Set(['Invoke']),
  extractAssignment: (node: SyntaxNode) => {
    if (node.type !== 'variable_declarator') return undefined;
    const destination = node.childForFieldName('name');
    const source = node.lastNamedChild;
    if (destination === null || source === null || source.id === destination.id) return undefined;
    return { destination, source };
  },
} as const;

const simpleTypeConstraints = new Set(['class', 'struct', 'constructor_constraint']);
const constructionModifiers = new Set([
  'public',
  'private',
  'protected',
  'internal',
  'file',
  'static',
  'abstract',
]);
const constructionDeclarations = new Set([
  'class_declaration',
  'interface_declaration',
  'struct_declaration',
  'record_declaration',
  'enum_declaration',
  'constructor_declaration',
  'conversion_operator_declaration',
]);

function captureParameterNames(
  group: Record<string, Capture>,
  owner: SyntaxNode,
  names: readonly string[],
): void {
  const tag = '@declaration.parameter-names';
  group[tag] = syntheticCapture(tag, owner, JSON.stringify(names.map(canonicalName)));
}

function captureConstructorParameterTypes(
  group: Record<string, Capture>,
  owner: SyntaxNode,
  params: readonly ParameterInfo[],
): void {
  const variadic = params.some((p) => p.isVariadic);
  const count = '@declaration.parameter-count';
  const required = '@declaration.required-parameter-count';
  if (!variadic) group[count] = syntheticCapture(count, owner, String(params.length));
  group[required] = syntheticCapture(
    required,
    owner,
    String(params.filter((p) => !p.isOptional && !p.isVariadic).length),
  );
  if (params.length === 0) return;
  const list = owner.type === 'parameter_list' ? owner : owner.childForFieldName('parameters');
  const readonlyRefs = new Set(
    list?.namedChildren
      .filter((p) => p.namedChildren.some((c) => c.type === 'modifier' && c.text === 'readonly'))
      .map((p) => p.childForFieldName('name')?.text),
  );
  const types = params.map((p) => {
    const mode = /^(?:ref|in|out)\s+/u.exec(p.type ?? '')?.[0] ?? '';
    const prefix = mode === 'ref ' && readonlyRefs.has(p.name) ? 'ref readonly ' : mode;
    return prefix + withoutTypeComments(p.rawType ?? p.type ?? '').trim();
  });
  const tag = '@declaration.declared-parameter-types';
  group[tag] = syntheticCapture(tag, owner, JSON.stringify(types));
  captureParameterNames(
    group,
    owner,
    params.map((p) => p.name),
  );
  const coarse = declarationParameterTypes(params);
  const coarseTag = '@declaration.parameter-types';
  group[coarseTag] = syntheticCapture(
    coarseTag,
    owner,
    JSON.stringify(variadic ? [...coarse, 'params'] : coarse),
  );
}

function hasRequiredMember(owner: SyntaxNode): boolean {
  return (
    owner
      .childForFieldName('body')
      ?.namedChildren.some(
        (member) =>
          (member.type === 'field_declaration' || member.type === 'property_declaration') &&
          member.namedChildren.some(
            (child) => child.type === 'modifier' && child.text === 'required',
          ),
      ) === true
  );
}

function captureEnumMembers(grouped: Record<string, Capture>, owner: SyntaxNode): void {
  const baseList = owner.namedChildren.find((child) => child.type === 'base_list');
  const base = baseList?.namedChildren.find((child) => child.type === 'predefined_type');
  const underlying = baseList ? base?.text : 'int';
  if (!owner.hasError && underlying && /^(?:s?byte|u?(?:short|int|long))$/u.test(underlying)) {
    const tag = '@declaration.field-type';
    grouped[tag] = syntheticCapture(tag, base ?? owner, underlying);
  }
  const names = owner
    .childForFieldName('body')
    ?.namedChildren.filter((member) => member.type === 'enum_member_declaration')
    .map((member) => canonicalName(member.childForFieldName('name')?.text ?? ''));
  if (names) {
    const tag = '@declaration.enum-members';
    grouped[tag] = syntheticCapture(tag, owner, JSON.stringify(names));
  }
}

/** Keep the declaration facts needed at a construction site across worker/cache boundaries. */
function captureConstructionModifiers(
  grouped: Record<string, Capture>,
  owner?: SyntaxNode | null,
): void {
  if (!owner || !constructionDeclarations.has(owner.type)) return;
  const modifiers = owner.namedChildren
    .filter((child) => child.type === 'modifier' && constructionModifiers.has(child.text))
    .map((child) => child.text);
  if (hasRequiredMember(owner)) modifiers.push('required members');
  if (owner.type === 'enum_declaration') captureEnumMembers(grouped, owner);
  if (owner.type === 'conversion_operator_declaration') {
    const operation = owner.children.find(
      (child) => child.type === 'implicit' || child.type === 'explicit',
    );
    const target = owner.childForFieldName('type');
    if (operation && target) {
      modifiers.push(operation.type + ' conversion');
      const returns = '@declaration.return-type';
      grouped[returns] = syntheticCapture(returns, target, withoutTypeComments(target.text).trim());
      const source = csharpMethodConfig.extractParameters(owner);
      const types = '@declaration.declared-parameter-types';
      grouped[types] = syntheticCapture(
        types,
        owner,
        JSON.stringify(source.map((p) => withoutTypeComments(p.rawType ?? p.type ?? '').trim())),
      );
    }
  }
  if (
    owner.type === 'struct_declaration' &&
    owner.children.some((c) => c.type === 'ref' || (c.type === 'modifier' && c.text === 'ref'))
  )
    modifiers.push('ref');
  if (owner.type === 'record_declaration' && owner.children.some((c) => c.type === 'struct'))
    modifiers.push('struct');
  if (
    owner.namedChildren.some(
      (clause) =>
        clause.type === 'type_parameter_constraints_clause' &&
        clause.namedChildren.some(
          (constraint) =>
            constraint.type === 'type_parameter_constraint' &&
            !simpleTypeConstraints.has(constraint.firstChild?.type ?? '') &&
            !csharpNominalConstraint(constraint),
        ),
    )
  )
    modifiers.push('other generic constraints');
  if (modifiers.length) {
    const tag = '@declaration.value-namespace-restrictions';
    grouped[tag] = syntheticCapture(tag, owner, JSON.stringify(modifiers));
  }
}

function unreadableStaticProperty(owner: SyntaxNode): boolean {
  const accessors = owner.childForFieldName('accessors');
  if (!accessors) return false;
  const getter = accessors.namedChildren.find((c) => c.childForFieldName('name')?.text === 'get');
  return getter?.namedChildren.every((c) => c.type !== 'modifier') !== true;
}

function captureConstantValue(
  group: Record<string, Capture>,
  owner: SyntaxNode,
  argumentsOf: CsharpConstructorArguments,
): void {
  const value = argumentsOf.fieldConstant(owner);
  if (value === undefined) return;
  const tag = '@declaration.constant-value';
  group[tag] = syntheticCapture(tag, owner, value);
}

/** An imported static operand must name a readable declaration on its owner. */
function captureStaticArgumentSource(
  group: Record<string, Capture>,
  owner: SyntaxNode,
  argumentsOf: CsharpConstructorArguments,
): void {
  const variables = owner.type === 'variable_declarator' ? owner.parent : null;
  const outer = variables?.parent;
  const field = outer?.type === 'field_declaration';
  const method = owner.type === 'method_declaration';
  if (!field && !method && owner.type !== 'property_declaration') return;
  const declaration = field ? outer : owner;
  const modifiers = declaration.namedChildren
    .filter(
      (child) =>
        child.type === 'modifier' &&
        (constructionModifiers.has(child.text) || child.text === 'const'),
    )
    .map((child) => child.text);
  if (!method && !modifiers.includes('static') && !modifiers.includes('const')) return;
  if (modifiers.includes('const')) {
    modifiers.push('static');
    captureConstantValue(group, owner, argumentsOf);
  }
  if (owner.type === 'property_declaration' && unreadableStaticProperty(owner))
    modifiers.push('unreadable');
  const visibility = '@declaration.value-namespace-restrictions';
  group[visibility] = syntheticCapture(visibility, owner, JSON.stringify(modifiers));
  if (method && !modifiers.includes('static')) return;
  const typeOwner = variables ?? owner;
  const type = typeOwner.childForFieldName(method ? 'returns' : 'type');
  if (type) {
    const tag = method ? '@declaration.return-type' : '@declaration.field-type';
    group[tag] = syntheticCapture(tag, type, withoutTypeComments(type.text).trim());
  }
}

function shouldEmitReadMember(memberNode: SyntaxNode): boolean {
  const parent = memberNode.parent;
  if (parent === null) return true;

  switch (parent.type) {
    case 'invocation_expression':
      return parent.childForFieldName('function')?.id !== memberNode.id;
    case 'assignment_expression':
      return parent.childForFieldName('left')?.id !== memberNode.id;
    default:
      return true;
  }
}

export function emitCsharpScopeCaptures(
  sourceText: string,
  _filePath: string,
  cachedTree?: unknown,
): readonly CaptureMatch[] {
  // Reuse a pre-parsed Tree when the caller passes one via `cachedTree`; a
  // miss re-parses. (The cache is currently always empty — its only producer,
  // the sequential parser, was removed — so this re-parses in practice.) The
  // cachedTree parameter is typed `unknown` at the LanguageProvider contract
  // layer; cast here at the use site.
  let tree = cachedTree as ReturnType<ReturnType<typeof getCsharpParser>['parse']> | undefined;
  if (tree === undefined) {
    tree = parseSourceSafe(getCsharpParser(), sourceText, undefined, {
      bufferSize: getTreeSitterBufferSize(sourceText),
    });
    recordCacheMiss();
  } else {
    recordCacheHit();
  }

  const rawMatches = getCsharpScopeQuery().matches(tree.rootNode);
  const out: CaptureMatch[] = [];
  const constructorArguments = new CsharpConstructorArguments(
    CSHARP_CALLABLE_CAPTURE_OPTIONS.functionNodeTypes,
  );

  for (const m of rawMatches) {
    // Group captures by their tag name. Tree-sitter strips the leading
    // `@`; we put it back so the central extractor's prefix lookups
    // (`@scope.`, `@declaration.`, …) work.
    const grouped: Record<string, Capture> = {};
    // Parallel tag -> captured SyntaxNode map: the query hands us each matched
    // node as c.node, so anchors resolve via a type-guarded lookup (nodeIfType)
    // instead of re-deriving them with findNodeAtRange(tree.rootNode, ...) per
    // match — the O(matches x rootChildren) root-walk fixed for go #1915 /
    // python #1918, mirrored here.
    const nodeMap: Record<string, SyntaxNode> = {};
    for (const c of m.captures) {
      const tag = '@' + c.name;
      grouped[tag] = nodeToCapture(tag, c.node);
      nodeMap[tag] = c.node;
    }
    if (Object.keys(grouped).length === 0) continue;
    // The grammar ends this node at the semicolon. Its lexical scope includes
    // the declarations and usings that follow it in the compilation unit.
    const namespace = grouped['@scope.namespace'];
    if (namespace && nodeMap['@scope.namespace']?.type === 'file_scoped_namespace_declaration') {
      grouped['@scope.namespace'] = {
        ...namespace,
        range: {
          ...namespace.range,
          endLine: tree.rootNode.endPosition.row + 1,
          endCol: tree.rootNode.endPosition.column,
        },
      };
    }

    // Decompose each `using_directive` so `interpretCsharpImport` sees
    // the kind/source/name/alias markers it consumes. Raw query match
    // only carries the @import.statement anchor.
    if (grouped['@import.statement'] !== undefined) {
      const stmtNode = nodeIfType(nodeMap['@import.statement'], 'using_directive');
      if (stmtNode !== null) {
        const decomposed = splitUsingDirective(stmtNode);
        if (decomposed !== null) {
          out.push(decomposed);
          continue;
        }
      }
      // Defensive fallback: emit the raw match so the extractor at
      // least sees an anchor, even without markers.
      // Structural receiver chain for a call whose receiver is itself an
      // expression, so resolution can type it by folding over structure
      // instead of re-parsing the receiver's source text. Self-gating: a
      // non-call match, an absent receiver, or a chain with no nameable base
      // all leave `grouped` untouched.
      synthesizeReceiverChainCapture(grouped, nodeMap['@reference.receiver']);
      out.push(grouped);
      continue;
    }

    if (grouped['@reference.read.member'] !== undefined) {
      const memberNode = nodeIfType(nodeMap['@reference.read.member'], 'member_access_expression');
      if (memberNode === null || !shouldEmitReadMember(memberNode)) {
        continue;
      }
    }

    // Synthesize `this` / `base` receiver type-bindings on every
    // instance method-like. Tree-sitter can't cleanly express "the
    // implicit receiver of a non-static member of a class/struct/
    // record/interface" via a static `.scm` pattern, so we walk up
    // the AST in code. Mirrors Python's `self`/`cls` synthesis on
    // `@scope.function` matches.
    if (grouped['@scope.function'] !== undefined) {
      // Structural receiver chain for a call whose receiver is itself an
      // expression, so resolution can type it by folding over structure
      // instead of re-parsing the receiver's source text. Self-gating: a
      // non-call match, an absent receiver, or a chain with no nameable base
      // all leave `grouped` untouched.
      synthesizeReceiverChainCapture(grouped, nodeMap['@reference.receiver']);
      out.push(grouped);
      const fnNode = nodeIfType(nodeMap['@scope.function'], ...FUNCTION_NODE_TYPES);
      if (fnNode !== null) {
        for (const synth of synthesizeCsharpReceiverBinding(fnNode)) {
          out.push(synth);
        }
      }
      continue;
    }

    // Synthesize arity metadata on function-like declarations so the
    // registry can narrow overloads (C# relies heavily on this). Mirrors
    // Python's captures.ts pattern — one anchor per match, so we find
    // the first tag that matches.
    const declaration = nodeMap['@declaration.name']?.parent;
    captureConstructionModifiers(grouped, declaration);
    if (declaration) captureStaticArgumentSource(grouped, declaration, constructorArguments);
    const constructor = nodeMap['@declaration.constructor'];
    if (constructor)
      captureConstructorParameterTypes(
        grouped,
        constructor,
        csharpMethodConfig.extractParameters?.(constructor) ?? [],
      );
    const formals = nodeMap['@declaration.type-parameters'];
    if (formals?.parent && !grouped['@declaration.method']) {
      const constraints = csharpNullableConstraints(
        formals.parent,
        constructionDeclarations.has(formals.parent.type),
      );
      if (constraints) {
        grouped['@declaration.template-constraints'] = syntheticCapture(
          '@declaration.template-constraints',
          formals,
          JSON.stringify(constraints),
        );
      }
    }

    const declTag = FUNCTION_DECL_TAGS.find((t) => grouped[t] !== undefined);
    if (declTag !== undefined) {
      const fnNode = nodeIfType(nodeMap[declTag], ...FUNCTION_NODE_TYPES);
      if (fnNode !== null && !constructor) {
        const arity = computeCsharpArityMetadata(fnNode);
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
        if (arity.parameterNames) captureParameterNames(grouped, fnNode, arity.parameterNames);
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

    // Qualified constructor calls — `new Ns.Foo()`, `new A.B.Foo()`,
    // `new Ns.Box<int>()` — bind only `@reference.call.constructor.qualified`
    // with NO `@reference.name`, so the central extractor falls back to the
    // whole-expression anchor and the reference name becomes the raw
    // `new Ns.Foo()` text (never resolves). Derive the bare simple-name tail via
    // the same `terminalTypeNameNode` helper the inheritance synth uses — it
    // handles qualified_name, a generic tail (`Ns.Box<int>` → `Box`), and
    // alias_qualified_name (`global::Ns.Foo`). Mirrors Java F35 (#1928).
    if (
      grouped['@reference.call.constructor.qualified'] !== undefined &&
      grouped['@reference.name'] === undefined
    ) {
      const qNode = nodeMap['@reference.call.constructor.qualified'];
      const nameNode = qNode === undefined ? null : terminalTypeNameNode(qNode);
      if (nameNode !== null) {
        grouped['@reference.name'] = nodeToCapture('@reference.name', nameNode);
        const qText = qNode.text.trim();
        if (qText.length > 0 && qText !== nameNode.text) {
          grouped['@reference.qualified-name'] = syntheticCapture(
            '@reference.qualified-name',
            qNode,
            qText,
          );
        }
      }
    }

    // Synthesize `@reference.arity` on every callsite so the
    // registry's arity filter can narrow overloads. Count the
    // `argument` named children of the backing `argument_list`.
    // Python doesn't synthesize this today; C# needs it because the
    // language has method overloading and the suite asserts overload
    // resolution.
    const callTag = (
      ['@reference.call.free', '@reference.call.member', '@reference.call.constructor'] as const
    ).find((t) => grouped[t] !== undefined);
    if (callTag !== undefined && grouped['@reference.arity'] === undefined) {
      const callNode = nodeIfType(
        nodeMap[callTag],
        'invocation_expression',
        'object_creation_expression',
      );
      if (callNode !== null) {
        const recovered =
          callTag === '@reference.call.constructor' ? namedTupleConstruction(callNode) : undefined;
        if (recovered) {
          grouped[callTag] = nodeToCapture(callTag, recovered.whole);
          grouped['@reference.qualified-name'] = syntheticCapture(
            '@reference.qualified-name',
            callNode,
            recovered.type,
          );
        }
        const argList = callNode.childForFieldName('arguments');
        const args =
          recovered?.args ??
          argList?.namedChildren.filter((child) => child.type === 'argument') ??
          [];
        captureCallArguments(
          grouped,
          callNode,
          args,
          constructorArguments,
          callTag === '@reference.call.constructor',
        );
      }
    }

    // Structural receiver chain for a call whose receiver is itself an
    // expression, so resolution can type it by folding over structure
    // instead of re-parsing the receiver's source text. Self-gating: a
    // non-call match, an absent receiver, or a chain with no nameable base
    // all leave `grouped` untouched.
    synthesizeReceiverChainCapture(grouped, nodeMap['@reference.receiver']);
    out.push(grouped);

    // Both extraction paths need a constructor declaration for the type's parameter list.
    const typeNode = nodeIfType(
      nodeMap['@declaration.class'] ??
        nodeMap['@declaration.struct'] ??
        nodeMap['@declaration.record'],
      'class_declaration',
      'struct_declaration',
      'record_declaration',
    );
    if (typeNode) {
      const constructor = synthesizePrimaryConstructor(typeNode, _filePath);
      if (constructor) out.push(constructor);
    }
  }

  out.push(
    ...synthesizeGenericTypeArgumentReferences(tree.rootNode),
    ...synthesizeCsharpInheritanceReferences(tree.rootNode),
    ...synthesizeCsharpConstructorInitializerReferences(tree.rootNode, constructorArguments),
    ...synthesizeCallableFlowCaptures(tree.rootNode, CSHARP_CALLABLE_CAPTURE_OPTIONS),
  );

  return out;
}

function captureCallArguments(
  match: Record<string, Capture>,
  node: SyntaxNode,
  args: readonly SyntaxNode[],
  constructors: CsharpConstructorArguments,
  construction = true,
): void {
  match['@reference.arity'] = syntheticCapture('@reference.arity', node, String(args.length));
  const detailed =
    construction ||
    args.some((arg) => hasUtf8LiteralArgument(arg) || arg.childForFieldName('name') !== null);
  const evidence = detailed ? args.map((arg) => constructors.argument(arg)) : undefined;
  const types = evidence?.map((item) => item.type) ?? args.map(inferArgType);
  match['@reference.parameter-types'] = syntheticCapture(
    '@reference.parameter-types',
    node,
    JSON.stringify(types),
  );
  const details = evidence?.map((item) => item.details);
  if (details?.some((item) => Object.keys(item).length > 0)) {
    const tag = '@reference.argument-details';
    match[tag] = syntheticCapture(tag, node, JSON.stringify(details));
  }
}

/** A base initializer uses the type written on the declaration, including any
 * qualifier or type arguments. Only the first base-list entry can be a class. */
function firstBaseType(baseList?: SyntaxNode | null): SyntaxNode | null {
  const base = baseList?.namedChildren.find((child) => child.type !== 'comment');
  return base?.type === 'primary_constructor_base_type'
    ? base.childForFieldName('type')
    : (base ?? null);
}

function initializerReference(
  node: SyntaxNode,
  target: SyntaxNode | null,
  form: 'base' | 'self',
  argList: SyntaxNode,
  constructors: CsharpConstructorArguments,
): CaptureMatch | undefined {
  const name = target?.type === 'base' ? target : target && terminalTypeNameNode(target);
  if (!target || !name || isCsharpReservedTypeKeyword(name.text)) return undefined;
  const match: Record<string, Capture> = {
    '@reference.call.constructor': nodeToCapture('@reference.call.constructor', node),
    '@reference.name': nodeToCapture('@reference.name', name),
    '@reference.constructor-initializer': syntheticCapture(
      '@reference.constructor-initializer',
      node,
      form,
    ),
  };
  if (target.id !== name.id)
    match['@reference.qualified-name'] = nodeToCapture('@reference.qualified-name', target);
  captureCallArguments(
    match,
    node,
    argList.namedChildren.filter((child) => child.type === 'argument'),
    constructors,
  );
  return match;
}

function explicitInitializer(
  node: SyntaxNode,
  constructors: CsharpConstructorArguments,
): CaptureMatch | undefined {
  const type = findEnclosingTypeDeclaration(node);
  const argList = findNamedChild(node, 'argument_list');
  const keyword = node.children.find((child) => child.type === 'this' || child.type === 'base');
  if (!type || !argList || !keyword) return undefined;
  const self = keyword.type === 'this';
  // Another part may declare the base of a partial type.
  const target = self
    ? type.childForFieldName('name')
    : (firstBaseType(findNamedChild(type, 'base_list')) ?? keyword);
  return initializerReference(node, target, self ? 'self' : 'base', argList, constructors);
}

function primaryBaseInitializer(
  baseList: SyntaxNode,
  constructors: CsharpConstructorArguments,
): CaptureMatch[] {
  const primary = baseList.parent && findNamedChild(baseList.parent, 'parameter_list');
  if (!primary) return [];
  // The grammar puts the arguments directly on a class base list and inside
  // a primary_constructor_base_type on a record base list.
  const entry = findNamedChild(baseList, 'primary_constructor_base_type') ?? baseList;
  const args = findNamedChild(entry, 'argument_list');
  if (!args) return [];
  const reference = initializerReference(args, firstBaseType(baseList), 'base', args, constructors);
  if (!reference) return [];
  // A primary constructor executes the base arguments. Its callable scope
  // starts at its parameter declaration and ends before the type body.
  const scope = nodeToCapture('@scope.function', primary);
  return [
    {
      '@scope.function': {
        ...scope,
        range: {
          ...scope.range,
          endLine: args.endPosition.row + 1,
          endCol: args.endPosition.column,
        },
      },
    },
    reference,
  ];
}

function synthesizeCsharpConstructorInitializerReferences(
  root: SyntaxNode,
  constructors: CsharpConstructorArguments,
): CaptureMatch[] {
  const out: CaptureMatch[] = [];
  walkNamedTree(root, (node) => {
    if (node.type === 'base_list') out.push(...primaryBaseInitializer(node, constructors));
    if (node.type !== 'constructor_initializer') return;
    const match = explicitInitializer(node, constructors);
    if (match) out.push(match);
  });
  return out;
}

function findEnclosingTypeDeclaration(node: SyntaxNode): SyntaxNode | null {
  let cur: SyntaxNode | null = node.parent;
  while (cur !== null) {
    if (
      cur.type === 'class_declaration' ||
      cur.type === 'struct_declaration' ||
      cur.type === 'record_declaration'
    ) {
      return cur;
    }
    cur = cur.parent;
  }
  return null;
}

/**
 * Synthesize `@reference.inherits` captures from C# base lists so the
 * registry-primary scope-resolution path emits EXTENDS / IMPLEMENTS edges
 * (mirrors C++ `emitCppInheritanceCaptures`). Without this, C# inheritance
 * edges came only from the legacy heritage-capture leg (removed in #942),
 * which is dropped for registry-primary languages in the worker pipeline
 * (issue #1951).
 *
 * Scope covers every `base_list`-bearing declaration the legacy heritage
 * leg matched: `class_declaration`, `interface_declaration`,
 * `record_declaration`, and `struct_declaration`. Records and structs were
 * dropped before (#1951): a `record R(...) : Base(args), IFoo` or
 * `struct S : IFoo, ns.IBar` produced no registry-primary inheritance edge
 * even though the legacy heritage query covered them. The
 * EXTENDS-vs-IMPLEMENTS split is decided downstream from the resolved target's
 * symbol kind (`preEmitInheritanceEdges`), so all bases are emitted with the
 * same `inherits` kind here; the base lookup name is normalized to its bare
 * simple identifier (`IRepository<T>` → `IRepository`, `A.B.IFace` → `IFace`,
 * `Base(args)` primary-ctor base → `Base`, `MyAlias::Foo` → `Foo`) to match
 * the V1 simple-name `findClassBindingInScope` contract — exactly the bare
 * text `normalizeSupertypeName` (supertype-alternation.ts) reduces each shape
 * to on the legacy leg.
 */
function synthesizeCsharpInheritanceReferences(root: SyntaxNode): CaptureMatch[] {
  const out: CaptureMatch[] = [];
  walkNamedTree(root, (node) => {
    if (
      node.type !== 'class_declaration' &&
      node.type !== 'interface_declaration' &&
      node.type !== 'record_declaration' &&
      node.type !== 'struct_declaration'
    ) {
      return;
    }
    const baseList = findNamedChild(node, 'base_list');
    if (baseList === null) return;
    const partial = node.namedChildren.some(
      (child) => child.type === 'modifier' && child.text === 'partial',
    );
    for (const base of baseList.namedChildren) {
      if (base === null) continue;
      const nameNode = terminalTypeNameNode(base);
      if (nameNode === null) continue;
      if (isCsharpReservedTypeKeyword(nameNode.text)) continue;
      const match: Record<string, Capture> = {
        '@reference.inherits': nodeToCapture('@reference.inherits', base),
        '@reference.name': nodeToCapture('@reference.name', nameNode),
      };
      // A constructor in a different part must recover this written type,
      // including its qualifier, generic arguments and the scope binding them.
      const written =
        base.type === 'primary_constructor_base_type' ? base.childForFieldName('type') : base;
      if (partial && written !== null && written.id !== nameNode.id)
        match['@reference.qualified-name'] = nodeToCapture('@reference.qualified-name', written);
      out.push(match);
    }
  });
  return out;
}

function synthesizeGenericTypeArgumentReferences(root: SyntaxNode): CaptureMatch[] {
  const out: CaptureMatch[] = [];
  // Treat all generic type arguments as static type references, including
  // declaration signatures and call-site generic instantiations.
  walkNamedTree(root, (node) => {
    if (node.type !== 'generic_name') return;
    const args = findNamedChild(node, 'type_argument_list');
    if (args === null) return;

    for (const arg of args.namedChildren) {
      if (arg === null) continue;
      const nameNode = terminalTypeNameNode(arg);
      if (nameNode === null) continue;
      if (isCsharpReservedTypeKeyword(nameNode.text)) continue;
      out.push({
        '@reference.type': nodeToCapture('@reference.type', nameNode),
        '@reference.name': nodeToCapture('@reference.name', nameNode),
      });
    }
  });
  return out;
}

function terminalTypeNameNode(node: SyntaxNode): SyntaxNode | null {
  switch (node.type) {
    case 'identifier':
      return node;
    case 'nullable_type':
      return node.firstNamedChild === null ? null : terminalTypeNameNode(node.firstNamedChild);
    case 'qualified_name': {
      // `A.B.Base` -> tail identifier `Base`; `A.B.Base<T>` -> the tail is a
      // `generic_name`, so recurse to drop the type arguments and reach the
      // bare base identifier (#1951).
      const tail = node.lastNamedChild;
      return tail === null ? null : terminalTypeNameNode(tail);
    }
    case 'alias_qualified_name': {
      // `MyAlias::Foo` / `global::IDisposable` -> the `name` field is the bare
      // identifier (the `alias` is the qualifier). Mirrors
      // normalizeSupertypeName's `name`-field reduction for this shape (#1951).
      const name = node.childForFieldName('name');
      return name === null ? null : terminalTypeNameNode(name);
    }
    case 'primary_constructor_base_type': {
      // record base with a constructor call: `Base(args)` / `pkg.Base(id)` /
      // `Box<int>(id)`. The `type` field holds the supertype (identifier /
      // qualified_name / generic_name); the trailing argument_list is dropped.
      // Mirrors normalizeSupertypeName's `type`-field reduction (#1951).
      const type = node.childForFieldName('type');
      return type === null ? null : terminalTypeNameNode(type);
    }
    case 'generic_name':
      // generic_name has no `name` field (verified by real parse, #1920); the
      // base identifier is the first named child.
      return node.firstNamedChild;
    default:
      return null;
  }
}

function findNamedChild(node: SyntaxNode, type: string): SyntaxNode | null {
  for (const child of node.namedChildren) {
    if (child !== null && child.type === type) return child;
  }
  return null;
}

/** C# 12 primary constructor: `class X(a, b) { }` / `record X(a, b)`.
 *  The parameters are a bare `parameter_list` named child of the type
 *  declaration (no `constructor_declaration` node). Emit a synthetic
 *  @declaration.constructor match so the extractor creates a
 *  Constructor def in memberByOwner — free-call-fallback's
 *  `pickConstructorOrClass` then targets it for `new X(...)` calls. */
function synthesizePrimaryConstructor(typeNode: SyntaxNode, filePath: string): CaptureMatch | null {
  const paramList = findNamedChild(typeNode, 'parameter_list');
  if (paramList === null) return null;

  const nameNode = typeNode.childForFieldName('name');
  if (nameNode === null) return null;

  const primary = csharpMethodConfig.extractPrimaryConstructor?.(typeNode, {
    filePath,
    language: SupportedLanguages.CSharp,
  });
  if (!primary) return null;
  const params = primary.parameters;

  const m: Record<string, Capture> = {
    '@declaration.constructor': nodeToCapture('@declaration.constructor', paramList),
    '@declaration.name': syntheticCapture('@declaration.name', nameNode, nameNode.text),
  };
  captureConstructorParameterTypes(m, paramList, params);
  const visibility = '@declaration.value-namespace-restrictions';
  // The abstract modifier may be on a different declaration of this type.
  const defer =
    primary.visibility === 'public' &&
    typeNode.type !== 'struct_declaration' &&
    csharpMethodConfig.isPartial?.(typeNode);
  const access = defer ? 'partial-primary' : primary.visibility;
  m[visibility] = syntheticCapture(visibility, paramList, JSON.stringify([access]));
  return m;
}

type SyntaxNode = ReturnType<ReturnType<typeof getCsharpParser>['parse']>['rootNode'];
