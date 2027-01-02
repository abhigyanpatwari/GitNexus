import { parameterTypes } from './method-signatures.js';
import { javaTrailingDimensions, javaTypeTextWithoutTrivia } from './type-spelling.js';
import type { CaptureMatch, Range } from 'gitnexus-shared';
import { synthesizeJavaTypeIdentity, type SyntaxNode } from '../../utils/ast-helpers.js';
import { synthesizeJavaRecordComponentAccessorCaptures } from './record-components.js';
import { implicitParameterNames } from './sam-lambda-captures.js';
import { visibleSpans } from './variable-scopes.js';

/** Written types retain their declaration context; a caller's imports cannot
 * reinterpret a parameter declared in another file. These are capture facts,
 * not the receiver-oriented (container-unwrapped) TypeRef hints. */
export type JavaArgumentFact =
  | { readonly kind: 'typed'; readonly spelling: string; readonly at: Range }
  | { readonly kind: 'implicit-void-lambda'; readonly arity: number }
  | {
      readonly kind: 'invocation';
      readonly name: string;
      readonly at: Range;
      readonly qualifierShadowed: boolean;
    }
  | { readonly kind: 'null' }
  | {
      readonly kind: 'factory';
      readonly owner: string;
      readonly name: 'asList' | 'singletonList';
      readonly arguments: readonly JavaArgumentFact[];
      readonly typeArguments: readonly string[];
      readonly at: Range;
      readonly shadowed: boolean;
    }
  | { readonly kind: 'unknown' };

export interface JavaOverloadTypeFact {
  readonly name: string;
  readonly simpleName: string;
  readonly kind: string;
  readonly range: Range;
  readonly visible: Range;
  readonly bases: readonly string[];
  readonly typeParameters: readonly string[];
  readonly modifiers?: readonly string[];
}

export interface JavaOverloadMethodFact {
  readonly name: string;
  readonly owner: string;
  readonly range: Range;
  readonly parameterTypes: readonly string[];
  readonly modifiers: readonly string[];
  readonly typeParameters: readonly string[];
}

export interface JavaOverloadCallFact {
  readonly name: string;
  readonly constructorForm?: 'new' | 'anonymous' | 'super' | 'this';
  readonly range: Range;
  readonly arguments: readonly JavaArgumentFact[];
  readonly receiver?: JavaArgumentFact;
  readonly receiverSpelling?: string;
  readonly receiverCall?: { readonly name: string; readonly range: Range };
  readonly receiverIsValue: boolean;
  readonly staticContext: boolean;
}

export interface JavaOverloadFileFacts {
  readonly version: 1;
  readonly packageName: string;
  readonly imports: readonly {
    readonly name: string;
    readonly wildcard: boolean;
    readonly static: boolean;
  }[];
  readonly types: readonly JavaOverloadTypeFact[];
  readonly methods: readonly JavaOverloadMethodFact[];
  readonly calls: readonly JavaOverloadCallFact[];
  readonly enhancedFor?: readonly {
    readonly name: string;
    readonly body: Range;
    readonly value: JavaArgumentFact;
  }[];
}

const files = new Map<string, JavaOverloadFileFacts>();
const callIndexes = new Map<string, ReadonlyMap<string, JavaOverloadCallFact>>();
const UNKNOWN: JavaArgumentFact = { kind: 'unknown' };
const statementExpressions = new Set([
  'assignment_expression',
  'update_expression',
  'method_invocation',
  'object_creation_expression',
]);
const typeNodes = new Set([
  'class_declaration',
  'interface_declaration',
  'enum_declaration',
  'record_declaration',
  'annotation_type_declaration',
]);
const callableNodes = new Set([
  'method_declaration',
  'constructor_declaration',
  'compact_constructor_declaration',
  'lambda_expression',
]);
const lexicalScopes = new Set([
  'block',
  'constructor_body',
  'for_statement',
  'enhanced_for_statement',
  'catch_clause',
  'lambda_expression',
  'switch_block',
]);

export const javaOverloadRangeKey = (range: Range): string =>
  `${range.startLine}:${range.startCol}:${range.endLine}:${range.endCol}`;

/** JLS 15.27.2: a void-compatible block has no value-returning statement
 * belonging to this lambda. Nested class and lambda returns have their own target. */
function implicitVoidLambda(lambda: SyntaxNode): JavaArgumentFact {
  const parameters = implicitParameterNames(lambda);
  const body = lambda.childForFieldName('body');
  if (!parameters || !body || body.hasError) return UNKNOWN;
  if (body.type === 'block') {
    const pending = [...body.namedChildren];
    while (pending.length) {
      const node = pending.pop()!;
      if (
        node.type === 'return_statement' &&
        node.namedChildren.some(
          (child) => child.type !== 'line_comment' && child.type !== 'block_comment',
        )
      )
        return UNKNOWN;
      if (
        node.type !== 'lambda_expression' &&
        node.type !== 'class_body' &&
        !typeNodes.has(node.type)
      )
        pending.push(...node.namedChildren);
    }
  } else if (!statementExpressions.has(body.type)) return UNKNOWN;
  return { kind: 'implicit-void-lambda', arity: parameters.length };
}

export function setJavaOverloadFacts(
  filePath: string,
  facts: JavaOverloadFileFacts | undefined,
): void {
  if (facts === undefined) files.delete(filePath);
  else files.set(filePath, facts);
  callIndexes.delete(filePath);
}

export function clearJavaOverloadFacts(): void {
  files.clear();
  callIndexes.clear();
}

export function getJavaOverloadFacts(filePath: string): JavaOverloadFileFacts | undefined {
  return files.get(filePath);
}

export function getJavaOverloadCall(
  filePath: string,
  range: Range,
  name?: string,
): JavaOverloadCallFact | undefined {
  let index = callIndexes.get(filePath);
  if (index === undefined) {
    const facts = files.get(filePath);
    if (facts === undefined) return undefined;
    // Two calls never share a whole source range.
    index = new Map(facts.calls.map((call) => [javaOverloadRangeKey(call.range), call]));
    callIndexes.set(filePath, index);
  }
  const call = index.get(javaOverloadRangeKey(range));
  return name === undefined || call?.name === name ? call : undefined;
}

export function startsAtOrBefore(range: Range, at: Range): boolean {
  return (
    range.startLine < at.startLine ||
    (range.startLine === at.startLine && range.startCol <= at.startCol)
  );
}

export function endsAtOrAfter(range: Range, at: Range): boolean {
  return range.endLine > at.endLine || (range.endLine === at.endLine && range.endCol >= at.endCol);
}

export function javaRangeContains(outer: Range, inner: Range): boolean {
  return startsAtOrBefore(outer, inner) && endsAtOrAfter(outer, inner);
}

function constructorInvocationForm(node: SyntaxNode): JavaOverloadCallFact['constructorForm'] {
  if (node.type === 'explicit_constructor_invocation') {
    const keyword = node.childForFieldName('constructor')?.type;
    if (keyword === 'super' || keyword === 'this') return keyword;
  } else {
    return node.lastNamedChild?.type === 'class_body' ? 'anonymous' : 'new';
  }
  return undefined;
}

function rangeOf(node: SyntaxNode): Range {
  return {
    startLine: node.startPosition.row + 1,
    startCol: node.startPosition.column,
    endLine: node.endPosition.row + 1,
    endCol: node.endPosition.column,
  };
}

function enclosing(
  node: SyntaxNode,
  predicate: (node: SyntaxNode) => boolean,
): SyntaxNode | undefined {
  let parent = node.parent;
  while (parent !== null) {
    if (predicate(parent)) return parent;
    parent = parent.parent;
  }
  return undefined;
}

function isType(node: SyntaxNode): boolean {
  return (
    typeNodes.has(node.type) ||
    ((node.type === 'object_creation_expression' || node.type === 'enum_constant') &&
      node.namedChildren.some((child) => child.type === 'class_body'))
  );
}

function typeIdentity(node: SyntaxNode): string | undefined {
  return synthesizeJavaTypeIdentity(node)?.name ?? node.childForFieldName('name')?.text;
}

function typeParameters(node: SyntaxNode): string[] {
  const parameters = node.childForFieldName('type_parameters');
  return (
    parameters?.namedChildren.flatMap((parameter) => {
      const name = parameter.namedChildren.find((child) => child.type === 'type_identifier');
      return name === undefined ? [] : [name.text];
    }) ?? []
  );
}

/** The type a `var` local takes from `new T(...)` (JLS 14.4.1). An anonymous
 * class, a diamond and a qualified `outer.new T()` do not spell that type. */
function constructedType(value: SyntaxNode | null): string | undefined {
  if (value?.type !== 'object_creation_expression' || value.child(0)?.type !== 'new')
    return undefined;
  if (constructorInvocationForm(value) !== 'new') return undefined;
  const type = value.childForFieldName('type');
  if (type === null) return undefined;
  const diamond = type.namedChildren.some(
    (child) =>
      child.type === 'type_arguments' && !child.namedChildren.some((argument) => !argument.isExtra),
  );
  return diamond ? undefined : javaTypeTextWithoutTrivia(type);
}

function modifiers(node: SyntaxNode): string[] {
  return (
    node.namedChildren
      .find((child) => child.type === 'modifiers')
      ?.children.filter((child) => !child.isNamed)
      .map((child) => child.text) ?? []
  );
}

interface Binding {
  readonly type?: string;
  readonly at: Range;
  readonly scope: Range;
  readonly depth: number;
  readonly available: number;
  /** Where a pattern variable leaves scope before its enclosing block ends. */
  readonly end?: number;
  readonly owner?: SyntaxNode;
  readonly inheritable: boolean;
}

/** One AST walk records declarations and lexical bindings. Calls are evaluated
 * against those bindings after the walk, so fields are visible before their
 * declaration while local declarations retain their source-order boundary. */
export function captureJavaOverloadFacts(
  root: SyntaxNode,
  accessorCaptures: readonly CaptureMatch[] = synthesizeJavaRecordComponentAccessorCaptures(root),
): JavaOverloadFileFacts | undefined {
  const types: JavaOverloadTypeFact[] = [];
  const typeFactsByNode = new Map<number, JavaOverloadTypeFact>();
  const typeNodesByFact = new Map<JavaOverloadTypeFact, SyntaxNode>();
  const methods: JavaOverloadMethodFact[] = [];
  // Reuse the scope synthesizer's validated component names and explicit
  // accessor suppression so generated declarations have the same evidence as
  // source-written methods without creating a second accessor authority.
  const implicitAccessors = new Map(
    accessorCaptures.flatMap((capture) => {
      const declaration = capture['@declaration.method'];
      const name = capture['@declaration.name'];
      return declaration === undefined || name === undefined
        ? []
        : [[javaOverloadRangeKey(declaration.range), name.text] as const];
    }),
  );
  const callNodes: SyntaxNode[] = [];
  const enhancedForNodes: { name: string; body: Range; value: SyntaxNode }[] = [];
  const bindings = new Map<string, Binding[]>();
  const localBindings = new Map<number, Map<string, Binding[]>>();
  const imports: { name: string; wildcard: boolean; static: boolean }[] = [];
  let packageName = '';
  const stack = [{ node: root, depth: 0 }];
  const addBinding = (
    name: string | undefined,
    type: string | undefined,
    node: SyntaxNode,
    scope: SyntaxNode,
    depth: number,
    available: number,
    field = false,
    visibleRange?: Range,
    end?: number,
  ) => {
    if (name === undefined) return;
    const binding: Binding = {
      type,
      at: rangeOf(node),
      scope: visibleRange ?? rangeOf(scope),
      depth,
      available,
      ...(end === undefined ? {} : { end }),
      owner: enclosing(node, isType),
      inheritable: !field || node.parent === null || !modifiers(node.parent).includes('private'),
    };
    if (field) {
      const list = bindings.get(name) ?? [];
      list.push(binding);
      bindings.set(name, list);
    } else {
      const scoped = localBindings.get(scope.id) ?? new Map<string, Binding[]>();
      const locals = scoped.get(name) ?? [];
      locals.push(binding);
      scoped.set(name, locals);
      localBindings.set(scope.id, scoped);
    }
  };
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (node.type === 'package_declaration') {
      packageName =
        node.namedChildren.find(
          (child) => child.type === 'scoped_identifier' || child.type === 'identifier',
        )?.text ?? '';
    } else if (node.type === 'import_declaration') {
      const name = node.namedChildren.find(
        (child) => child.type === 'scoped_identifier' || child.type === 'identifier',
      )?.text;
      if (name !== undefined)
        imports.push({
          name,
          wildcard: node.namedChildren.some((child) => child.type === 'asterisk'),
          static: node.children.some((child) => child.type === 'static'),
        });
    }
    if (isType(node)) {
      const identity = typeIdentity(node);
      const simpleName =
        node.type === 'enum_constant'
          ? identity
          : (node.childForFieldName('name')?.text ?? identity);
      if (identity !== undefined && simpleName !== undefined) {
        const visibilityScope =
          enclosing(
            node,
            (parent) => lexicalScopes.has(parent.type) || parent.type === 'class_body',
          ) ?? root;
        const visible = lexicalScopes.has(visibilityScope.type)
          ? {
              ...rangeOf(visibilityScope),
              startLine: node.startPosition.row + 1,
              startCol: node.startPosition.column,
            }
          : rangeOf(visibilityScope);
        const bases: string[] = [];
        for (const child of node.namedChildren) {
          let clause = child;
          if (child.type === 'super_interfaces' || child.type === 'extends_interfaces') {
            clause = child.namedChildren.find((part) => part.type === 'type_list') ?? child;
          } else if (child.type !== 'superclass') continue;
          for (const base of clause.namedChildren) {
            if (!base.isExtra) bases.push(javaTypeTextWithoutTrivia(base));
          }
        }
        if (node.type === 'object_creation_expression') {
          const base = node.childForFieldName('type');
          if (base !== null) bases.push(javaTypeTextWithoutTrivia(base));
        } else if (node.type === 'enum_constant') {
          const host = enclosing(node, (parent) => parent.type === 'enum_declaration');
          const base = host?.childForFieldName('name');
          if (base !== undefined && base !== null) bases.push(base.text);
        }
        const flags = modifiers(node);
        if (
          (node.parent?.type === 'interface_body' ||
            node.parent?.type === 'annotation_type_body') &&
          !flags.some((flag) => ['public', 'protected', 'private'].includes(flag))
        )
          flags.push('public');
        const fact: JavaOverloadTypeFact = {
          name: identity,
          simpleName,
          kind: node.type,
          range: rangeOf(node),
          visible,
          bases,
          typeParameters: typeParameters(node),
          modifiers: flags,
        };
        types.push(fact);
        typeFactsByNode.set(node.id, fact);
        typeNodesByFact.set(fact, node);
      }
    }
    const implicitAccessor =
      node.type === 'formal_parameter' || node.type === 'spread_parameter'
        ? implicitAccessors.get(javaOverloadRangeKey(rangeOf(node)))
        : undefined;
    if (
      (callableNodes.has(node.type) && node.type !== 'lambda_expression') ||
      implicitAccessor !== undefined
    ) {
      const owner = enclosing(node, isType);
      const ownerIdentity = owner === undefined ? undefined : typeIdentity(owner);
      const name = implicitAccessor ?? node.childForFieldName('name')?.text;
      if (ownerIdentity !== undefined && name !== undefined) {
        const flags = implicitAccessor === undefined ? modifiers(node) : ['public'];
        if (
          owner?.type === 'interface_declaration' &&
          !flags.includes('private') &&
          !flags.includes('public')
        )
          flags.push('public');
        methods.push({
          name,
          owner: ownerIdentity,
          range: rangeOf(node),
          parameterTypes: implicitAccessor === undefined ? parameterTypes(node) : [],
          modifiers: flags,
          typeParameters: typeParameters(node),
        });
      }
    }
    if (
      node.type === 'method_invocation' ||
      node.type === 'object_creation_expression' ||
      node.type === 'explicit_constructor_invocation'
    )
      callNodes.push(node);
    if (
      node.type === 'formal_parameter' ||
      node.type === 'spread_parameter' ||
      node.type === 'catch_formal_parameter'
    ) {
      const scope = enclosing(
        node,
        (parent) => callableNodes.has(parent.type) || parent.type === 'catch_clause',
      );
      const declarator = node.namedChildren.find((child) => child.type === 'variable_declarator');
      const name = node.childForFieldName('name') ?? declarator?.childForFieldName('name');
      const type =
        node.childForFieldName('type') ??
        node.namedChildren.find(
          (child) =>
            !child.isExtra &&
            child.type !== 'modifiers' &&
            child.type !== 'variable_declarator' &&
            child.id !== name?.id,
        );
      const dimensions = javaTrailingDimensions(node) || javaTrailingDimensions(declarator);
      if (scope !== undefined)
        addBinding(
          name?.text,
          type === undefined || type === null
            ? undefined
            : javaTypeTextWithoutTrivia(type) +
                dimensions +
                (node.type === 'spread_parameter' ? '[]' : ''),
          node,
          scope,
          depth,
          scope.startIndex,
        );
    } else if (
      node.type === 'variable_declarator' &&
      (node.parent?.type === 'field_declaration' ||
        node.parent?.type === 'constant_declaration' ||
        node.parent?.type === 'local_variable_declaration')
    ) {
      const declaration = node.parent;
      const field = declaration.type !== 'local_variable_declaration';
      const scope = enclosing(node, (parent) =>
        field
          ? ['class_body', 'interface_body', 'enum_body'].includes(parent.type)
          : lexicalScopes.has(parent.type),
      );
      const type = declaration.childForFieldName('type');
      if (scope !== undefined)
        addBinding(
          node.childForFieldName('name')?.text,
          type?.text === 'var'
            ? constructedType(node.childForFieldName('value'))
            : type
              ? javaTypeTextWithoutTrivia(type) + javaTrailingDimensions(node)
              : undefined,
          node,
          scope,
          depth,
          field ? scope.startIndex : node.startIndex,
          field,
        );
    } else if (node.type === 'resource') {
      const statement = enclosing(node, (parent) => parent.type === 'try_with_resources_statement');
      const body = statement?.childForFieldName('body');
      const type = node.childForFieldName('type');
      if (statement !== undefined && body !== null && body !== undefined) {
        addBinding(
          node.childForFieldName('name')?.text,
          type === null || type.text === 'var' ? undefined : javaTypeTextWithoutTrivia(type),
          node,
          statement,
          depth,
          node.startIndex,
          false,
          { ...rangeOf(node), endLine: body.endPosition.row + 1, endCol: body.endPosition.column },
        );
      }
    } else if (node.type === 'enhanced_for_statement') {
      const type = node.childForFieldName('type');
      const body = node.childForFieldName('body');
      const value = node.childForFieldName('value');
      const name = node.childForFieldName('name')?.text;
      if (type?.text === 'var' && body && value && name)
        enhancedForNodes.push({ name, body: rangeOf(body), value });
      if (body !== null)
        addBinding(
          node.childForFieldName('name')?.text,
          type ? javaTypeTextWithoutTrivia(type) + javaTrailingDimensions(node) : undefined,
          node,
          body,
          depth + 1,
          body.startIndex,
        );
    } else if (
      node.type === 'instanceof_expression' ||
      node.type === 'type_pattern' ||
      node.type === 'record_pattern_component'
    ) {
      // A pattern variable hides a field of its name only where it matched.
      const named = node.type === 'instanceof_expression';
      const parts = named ? [] : node.namedChildren.filter((child) => !child.isExtra);
      const name = named ? node.childForFieldName('name') : parts.at(-1);
      const type = named ? node.childForFieldName('right') : parts.at(-2);
      if (name?.type === 'identifier' && type) {
        const spelling = type.text === 'var' ? undefined : javaTypeTextWithoutTrivia(type);
        for (const { start, end } of visibleSpans(node, name.endIndex))
          addBinding(
            name.text,
            spelling,
            node,
            // A loop condition also binds after the loop, outside the loop's own scope.
            enclosing(node, (parent) => lexicalScopes.has(parent.type) && parent.endIndex >= end) ??
              root,
            depth,
            start,
            false,
            undefined,
            end,
          );
      }
    } else if (node.type === 'lambda_expression') {
      const parameters = node.childForFieldName('parameters');
      if (parameters?.type === 'identifier')
        addBinding(parameters.text, undefined, parameters, node, depth + 1, node.startIndex);
      else if (parameters?.type === 'inferred_parameters') {
        for (const parameter of parameters.namedChildren)
          addBinding(parameter.text, undefined, parameter, node, depth + 1, node.startIndex);
      }
    }
    const children = node.namedChildren;
    for (let i = children.length - 1; i >= 0; i--)
      stack.push({ node: children[i]!, depth: depth + 1 });
  }
  if (types.length === 0 && methods.length === 0 && callNodes.length === 0) return undefined;

  // Resolve only inheritance visible in this AST. A missing superclass or a
  // generic substitution is an uncertainty barrier, never permission to bind
  // an enclosing instance's same-named field instead (JLS 6.5.6.1, 8.3).
  // Include traversal depth so a cached shallow proof cannot bypass the bound
  // on a longer path. Caching unknown results also bounds repeated failures.
  const fieldLookupCache = new Map<string, readonly Binding[] | undefined>();
  const fieldsFor = (
    owner: SyntaxNode,
    name: string,
    inherited: boolean,
    seen = new Set<number>(),
  ): readonly Binding[] | undefined => {
    if (seen.has(owner.id) || seen.size >= 64) return undefined;
    const cacheKey = `${owner.id}:${name}:${inherited}:${seen.size}`;
    if (fieldLookupCache.has(cacheKey)) return fieldLookupCache.get(cacheKey);
    fieldLookupCache.set(cacheKey, undefined);
    seen.add(owner.id);
    const fact = typeFactsByNode.get(owner.id);
    if (fact === undefined) return undefined;
    const own = (bindings.get(name) ?? []).filter((binding) => binding.owner?.id === owner.id);
    if (own.length > 0) {
      if (inherited && fact.typeParameters.length > 0) return undefined;
      const result = inherited ? own.filter((binding) => binding.inheritable) : own;
      fieldLookupCache.set(cacheKey, result);
      return result;
    }
    if (fact.kind !== 'class_declaration' && fact.kind !== 'interface_declaration')
      return undefined;
    const found = new Map<string, Binding>();
    for (const spelling of fact.bases) {
      let nameOfBase = spelling.split('<')[0]!.trim();
      if (packageName !== '' && nameOfBase.startsWith(`${packageName}.`))
        nameOfBase = nameOfBase.slice(packageName.length + 1);
      const visible = types.filter(
        (candidate) =>
          candidate.simpleName === nameOfBase && javaRangeContains(candidate.visible, fact.range),
      );
      let nearest: JavaOverloadTypeFact | undefined;
      for (const candidate of visible) {
        if (nearest === undefined || javaRangeContains(nearest.visible, candidate.visible))
          nearest = candidate;
      }
      if (nearest === undefined) {
        if (nameOfBase === 'java.lang.Object') continue;
        return undefined;
      }
      if (
        visible.some(
          (candidate) =>
            candidate !== nearest &&
            javaOverloadRangeKey(candidate.visible) === javaOverloadRangeKey(nearest!.visible),
        )
      )
        return undefined;
      const base = typeNodesByFact.get(nearest);
      const inheritedFields =
        base === undefined ? undefined : fieldsFor(base, name, true, new Set(seen));
      if (inheritedFields === undefined) return undefined;
      for (const binding of inheritedFields) found.set(javaOverloadRangeKey(binding.at), binding);
    }
    const result = [...found.values()];
    fieldLookupCache.set(cacheKey, result);
    return result;
  };
  const bindingAt = (name: string, node: SyntaxNode, fieldOnly = false): Binding | undefined => {
    const at = rangeOf(node);
    const locals: Binding[] = [];
    if (!fieldOnly) {
      // Every recorded local scope is an AST ancestor of its uses. Restrict
      // candidates before applying the existing shadowing and owner checks.
      for (let scope: SyntaxNode | null = node; scope !== null; scope = scope.parent)
        locals.push(...(localBindings.get(scope.id)?.get(name) ?? []));
    }
    let owner = enclosing(node, isType);
    while (owner !== undefined) {
      if (!fieldOnly) {
        let local: Binding | undefined;
        for (const binding of locals) {
          if (
            binding.owner?.id !== owner.id ||
            binding.available > node.startIndex ||
            (binding.end !== undefined && binding.end <= node.startIndex) ||
            !javaRangeContains(binding.scope, at)
          )
            continue;
          if (
            local === undefined ||
            binding.depth > local.depth ||
            (binding.depth === local.depth && binding.available > local.available)
          )
            local = binding;
        }
        if (local !== undefined) return local;
      }
      const fields = fieldsFor(owner, name, false);
      if (fields === undefined || fields.length > 1) return undefined;
      if (fields.length === 1) return fields[0];
      if (fieldOnly || modifiers(owner).includes('static')) return undefined;
      owner = enclosing(owner, isType);
    }
    return undefined;
  };
  const valueQualifier = (owner: SyntaxNode): boolean => {
    // Only a name can denote either a value or a type. Roots such as this,
    // super and call expressions need no lexical search (JLS 6.5.2).
    let root: SyntaxNode | null = owner;
    while (root?.type === 'field_access') root = root.childForFieldName('object');
    return root?.type !== 'identifier' || bindingAt(root.text, root) !== undefined;
  };
  const expression = (node: SyntaxNode, depth = 0): JavaArgumentFact => {
    if (depth > 12) return UNKNOWN;
    const typed = (spelling: string, at = rangeOf(node)): JavaArgumentFact => ({
      kind: 'typed',
      spelling,
      at,
    });
    switch (node.type) {
      case 'lambda_expression':
        return implicitVoidLambda(node);
      case 'decimal_integer_literal':
      case 'hex_integer_literal':
      case 'octal_integer_literal':
      case 'binary_integer_literal':
        return typed(/[lL]$/.test(node.text) ? 'long' : 'int');
      case 'decimal_floating_point_literal':
      case 'hex_floating_point_literal':
        return typed(/[fF]$/.test(node.text) ? 'float' : 'double');
      case 'string_literal':
        return typed('java.lang.String');
      case 'character_literal':
        return typed('char');
      case 'true':
      case 'false':
        return typed('boolean');
      case 'null_literal':
        return { kind: 'null' };
      case 'identifier': {
        const binding = bindingAt(node.text, node);
        return binding?.type === undefined ? UNKNOWN : typed(binding.type, binding.at);
      }
      case 'field_access': {
        if (node.childForFieldName('object')?.type !== 'this') return UNKNOWN;
        const name = node.childForFieldName('field')?.text;
        const binding = name === undefined ? undefined : bindingAt(name, node, true);
        return binding?.type === undefined ? UNKNOWN : typed(binding.type, binding.at);
      }
      case 'parenthesized_expression':
        return node.namedChildren[0] === undefined
          ? UNKNOWN
          : expression(node.namedChildren[0], depth + 1);
      case 'array_access': {
        // JLS 15.10.3: the element type is the operand's component type. Peel
        // exactly one written dimension per index, read in the declaration's
        // own type context; anything else (a call, a `var`) stays unknown.
        const array = node.childForFieldName('array');
        const value = array === null ? UNKNOWN : expression(array, depth + 1);
        if (value.kind !== 'typed') return UNKNOWN;
        const component = /^(.*\S)\s*\[\s*\]\s*$/s.exec(value.spelling)?.[1];
        return component === undefined ? UNKNOWN : typed(component, value.at);
      }
      case 'cast_expression':
      case 'object_creation_expression': {
        const type = node.childForFieldName('type');
        return type === null ? UNKNOWN : typed(javaTypeTextWithoutTrivia(type));
      }
      case 'array_creation_expression': {
        const type = node.childForFieldName('type');
        const dimensions =
          node.namedChildren.filter((child) => child.type === 'dimensions_expr').length +
          (node.namedChildren.find((child) => child.type === 'dimensions')?.text.match(/\[/g)
            ?.length ?? 0);
        return type === null || dimensions === 0
          ? UNKNOWN
          : typed(javaTypeTextWithoutTrivia(type) + '[]'.repeat(dimensions));
      }
      case 'unary_expression': {
        const operand = node.childForFieldName('operand') ?? node.namedChildren[0];
        if (operand === undefined || operand === null) return UNKNOWN;
        const value = expression(operand, depth + 1);
        if (
          value.kind !== 'typed' ||
          !['byte', 'short', 'char', 'int', 'long', 'float', 'double', 'boolean'].includes(
            value.spelling,
          )
        )
          return UNKNOWN;
        return typed(['byte', 'short', 'char'].includes(value.spelling) ? 'int' : value.spelling);
      }
      case 'method_invocation': {
        const name = node.childForFieldName('name')?.text;
        const owner = node.childForFieldName('object');
        if (name === undefined) return UNKNOWN;
        if ((name !== 'asList' && name !== 'singletonList') || owner === null)
          return {
            kind: 'invocation',
            name,
            at: rangeOf(node),
            qualifierShadowed: owner !== null && valueQualifier(owner),
          };
        const args =
          node
            .childForFieldName('arguments')
            ?.namedChildren.filter(
              (child) => child.type !== 'line_comment' && child.type !== 'block_comment',
            ) ?? [];
        return {
          kind: 'factory',
          owner: owner.text,
          name,
          arguments: args.map((arg) => expression(arg, depth + 1)),
          typeArguments:
            node
              .childForFieldName('type_arguments')
              ?.namedChildren.filter((type) => !type.isExtra)
              .map((type) => javaTypeTextWithoutTrivia(type)) ?? [],
          at: rangeOf(node),
          shadowed: valueQualifier(owner),
        };
      }
      default:
        return UNKNOWN;
    }
  };
  const calls = callNodes.map((node): JavaOverloadCallFact => {
    const args = (node.childForFieldName('arguments')?.namedChildren ?? [])
      .filter((arg) => arg.type !== 'line_comment' && arg.type !== 'block_comment')
      .map((arg) => expression(arg));
    if (node.type !== 'method_invocation') {
      return {
        name: '<init>',
        constructorForm: constructorInvocationForm(node),
        range: rangeOf(node),
        arguments: args,
        receiverIsValue: false,
        staticContext: false,
      };
    }
    const receiver = node.childForFieldName('object');
    let directReceiver = receiver;
    while (
      directReceiver?.type === 'parenthesized_expression' ||
      directReceiver?.type === 'array_access'
    )
      directReceiver =
        directReceiver.type === 'array_access'
          ? directReceiver.childForFieldName('array')
          : (directReceiver.namedChildren[0] ?? null);
    const receiverName =
      directReceiver?.type === 'method_invocation'
        ? directReceiver.childForFieldName('name')?.text
        : undefined;
    const callable = enclosing(
      node,
      (parent) => callableNodes.has(parent.type) && parent.type !== 'lambda_expression',
    );
    return {
      name: node.childForFieldName('name')?.text ?? '',
      range: rangeOf(node),
      arguments: args,
      ...(receiver === null
        ? {}
        : { receiver: expression(receiver), receiverSpelling: receiver.text }),
      ...(receiverName === undefined || directReceiver === null
        ? {}
        : { receiverCall: { name: receiverName, range: rangeOf(directReceiver) } }),
      receiverIsValue:
        receiver !== null &&
        (receiver.type !== 'identifier' || bindingAt(receiver.text, receiver) !== undefined),
      staticContext: callable !== undefined && modifiers(callable).includes('static'),
    };
  });
  return {
    version: 1,
    packageName,
    imports,
    types,
    methods,
    calls,
    ...(enhancedForNodes.length && {
      enhancedFor: enhancedForNodes.map(({ name, body, value }) => ({
        name,
        body,
        value: expression(value),
      })),
    }),
  };
}

/** Side-channel revival is fail-closed: malformed data never revives stale
 * facts from a preceding file generation in a long-lived process. */
export function isJavaOverloadFileFacts(value: unknown): value is JavaOverloadFileFacts {
  if (value === null || typeof value !== 'object') return false;
  const facts = value as JavaOverloadFileFacts;
  const range = (r: Range): boolean =>
    r !== null &&
    typeof r === 'object' &&
    [r.startLine, r.startCol, r.endLine, r.endCol].every(Number.isSafeInteger);
  const strings = (items: readonly string[]): boolean =>
    Array.isArray(items) && items.every((item) => typeof item === 'string');
  const argument = (arg: JavaArgumentFact, depth = 0): boolean => {
    if (depth > 12 || arg === null || typeof arg !== 'object') return false;
    if (arg.kind === 'null' || arg.kind === 'unknown') return true;
    if (arg.kind === 'implicit-void-lambda')
      return Number.isSafeInteger(arg.arity) && arg.arity > 0;
    if (arg.kind === 'typed') return typeof arg.spelling === 'string' && range(arg.at);
    if (arg.kind === 'invocation')
      return (
        typeof arg.name === 'string' && typeof arg.qualifierShadowed === 'boolean' && range(arg.at)
      );
    return (
      arg.kind === 'factory' &&
      typeof arg.owner === 'string' &&
      ['asList', 'singletonList'].includes(arg.name) &&
      typeof arg.shadowed === 'boolean' &&
      range(arg.at) &&
      strings(arg.typeArguments) &&
      Array.isArray(arg.arguments) &&
      arg.arguments.every((item) => argument(item, depth + 1))
    );
  };
  return (
    facts.version === 1 &&
    (facts.enhancedFor === undefined ||
      (Array.isArray(facts.enhancedFor) &&
        facts.enhancedFor.every(
          (loop) =>
            loop && typeof loop.name === 'string' && range(loop.body) && argument(loop.value),
        ))) &&
    typeof facts.packageName === 'string' &&
    Array.isArray(facts.imports) &&
    facts.imports.every(
      (item) =>
        item !== null &&
        typeof item === 'object' &&
        typeof item.name === 'string' &&
        typeof item.wildcard === 'boolean' &&
        typeof item.static === 'boolean',
    ) &&
    Array.isArray(facts.types) &&
    facts.types.every(
      (type) =>
        type !== null &&
        typeof type === 'object' &&
        typeof type.name === 'string' &&
        typeof type.simpleName === 'string' &&
        typeof type.kind === 'string' &&
        range(type.range) &&
        range(type.visible) &&
        strings(type.bases) &&
        strings(type.typeParameters) &&
        (type.modifiers === undefined || strings(type.modifiers)),
    ) &&
    Array.isArray(facts.methods) &&
    facts.methods.every(
      (method) =>
        method !== null &&
        typeof method === 'object' &&
        typeof method.name === 'string' &&
        typeof method.owner === 'string' &&
        range(method.range) &&
        strings(method.parameterTypes) &&
        strings(method.modifiers) &&
        strings(method.typeParameters),
    ) &&
    Array.isArray(facts.calls) &&
    facts.calls.every(
      (call) =>
        call !== null &&
        typeof call === 'object' &&
        typeof call.name === 'string' &&
        (call.constructorForm === undefined ||
          ['new', 'anonymous', 'super', 'this'].includes(call.constructorForm)) &&
        range(call.range) &&
        typeof call.receiverIsValue === 'boolean' &&
        typeof call.staticContext === 'boolean' &&
        Array.isArray(call.arguments) &&
        call.arguments.every((arg) => argument(arg)) &&
        (call.receiver === undefined || argument(call.receiver)) &&
        (call.receiverSpelling === undefined || typeof call.receiverSpelling === 'string') &&
        (call.receiverCall === undefined ||
          (call.receiverCall !== null &&
            typeof call.receiverCall === 'object' &&
            typeof call.receiverCall.name === 'string' &&
            range(call.receiverCall.range))),
    )
  );
}
