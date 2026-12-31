import type { ScopeId, SourcePosition, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import {
  findClassBindingInScope,
  lookupNameClaim,
  moduleScopeIdOf,
  resolveQualifiedClassSpelling,
} from '../../scope-resolution/scope/walkers.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';

import { formatMemberOrParamSpelling } from './ctad.js';
import { hasExplicitSpecifier } from './explicit-specifier.js';
import {
  CPP_FUNDAMENTAL_POINTEE,
  CPP_STANDARD_INDEX_CONTAINER,
  isCppIndexContainerLookalike,
  stripCppSpecifiers,
} from './interpret.js';
import { cppSubscriptAlias, cppSubscriptApplication } from './type-aliases.js';
import { cppClassScopeId, cppQualifiedTypeLookupSpelling } from './using-bindings.js';

const INDEXABLE_MEMBER_DECLARATIONS = new Set([
  'field_declaration',
  'function_definition',
  'declaration',
]);

type Route = Extract<ElementAccessRoute, { kind: 'index' }>;

interface Subscript {
  readonly key: string;
  readonly result: string;
  readonly resultAt?: SourcePosition;
  readonly isConst: boolean;
}

/** The declaring class is only needed for a fixed template result.
 * Keep workspace-specific evidence out of the cached subscript facts. */
interface CppIndexSubscript extends Subscript {
  readonly fixedScope?: ScopeId;
}

export interface CppIndexDeclaration {
  readonly name: string;
  readonly kind: 'class' | 'scoped-enum' | 'enum' | 'specialization' | 'variable';
  readonly scalar?: string;
  readonly line?: number;
  readonly column?: number;
  readonly plain?: true;
  readonly arithmeticConversion?: true;
  readonly pointerConversionsOnly?: true;
  readonly explicitConversionsOnly?: true;
  /** An unresolved explicit condition can add a conversion of another kind. */
  readonly conditionalExplicit?: true;
  readonly memberConditionalExplicit?: true;
  readonly conversionAccess?: 'member' | 'deleted';
  readonly memberConversions?: 'arithmetic' | 'pointer' | 'mixed';
  readonly key?: string | number;
  readonly subscripts?: readonly Subscript[];
}

const byFile = new Map<string, CppIndexDeclaration[]>();
type IndexSite = { file: string; fact: CppIndexDeclaration };
const byWorkspace = new WeakMap<ScopeResolutionIndexes, Map<string, IndexSite[]>>();

export function resetCppIndexDeclarations(file: string): void {
  byFile.delete(file);
}

export function cppIndexDeclarations(file: string): readonly CppIndexDeclaration[] {
  return byFile.get(file) ?? [];
}

/** Retain the pointee's qualifiers for exact string-literal matches. A
 * nested pointer, function or array declarator needs a richer key shape. */
function pointerIndexParameter(parameter: SyntaxNode, type: SyntaxNode): string {
  const decl = parameter.childForFieldName('declarator');
  if (decl?.type !== 'pointer_declarator' && decl?.type !== 'abstract_pointer_declarator')
    return '';
  if (!CPP_FUNDAMENTAL_POINTEE.test(type.text)) return '';
  if (decl.namedChildren.some((child) => !child.isExtra && child.type !== 'identifier')) return '';
  return formatMemberOrParamSpelling(parameter, type, decl);
}

function singleIndexParameter(member: SyntaxNode): string | undefined {
  let decl = member.childForFieldName('declarator');
  while (decl?.type === 'pointer_declarator' || decl?.type === 'reference_declarator')
    decl = decl.childForFieldName('declarator') ?? decl.firstNamedChild;
  if (decl?.type !== 'function_declarator') return;
  const name = decl.childForFieldName('declarator');
  if (name?.type !== 'operator_name' || name.text.replaceAll(/\s/g, '') !== 'operator[]') return;
  const params = decl.childForFieldName('parameters')?.namedChildren.filter((p) => !p.isExtra);
  if (params?.length !== 1) return '';
  const type = params[0].childForFieldName('type');
  if (!type || !/^\w+$/.test(type.text)) return '';
  return params[0].text.includes('*') ? pointerIndexParameter(params[0], type) : type.text;
}

function declaredKey(node: SyntaxNode, key: string): string | number | undefined {
  if (!key) return;
  const parameters =
    node.parent?.type === 'template_declaration'
      ? node.parent.childForFieldName('parameters')?.namedChildren.filter((p) => !p.isExtra)
      : undefined;
  const index = parameters?.findIndex((p) => p.lastNamedChild?.text === key) ?? -1;
  return index < 0 ? key : index;
}

/** A conversion from a class to a scalar is already the one user-defined
 * conversion permitted in an implicit conversion sequence. */
function onlyArithmeticConversion(node: SyntaxNode): boolean {
  const type = node.childForFieldName('type');
  const fn = node.childForFieldName('declarator');
  return (
    (type?.type === 'primitive_type' || type?.type === 'sized_type_specifier') &&
    type.text !== 'void' &&
    CPP_FUNDAMENTAL_POINTEE.test(type.text) &&
    fn?.type === 'abstract_function_declarator' &&
    !fn.childForFieldName('declarator')
  );
}

/** Only public, non-template operators returning a named value. A private,
 * deleted or reference overload may be a better match, so a partially
 * understood overload set cannot establish a result type. */
function valueSubscript(member: SyntaxNode, key: string): Subscript | undefined {
  const fn = member.childForFieldName('declarator');
  const result = member.childForFieldName('type');
  if (fn?.type !== 'function_declarator' || result?.type !== 'type_identifier') return;
  const parameter = fn.childForFieldName('parameters')?.namedChildren.find((n) => !n.isExtra);
  const declarator = parameter?.childForFieldName('declarator');
  if (!key.endsWith('*')) {
    if (!parameter || (declarator && declarator.type !== 'identifier')) return;
    if (!CPP_FUNDAMENTAL_POINTEE.test(key)) return;
  }
  if (
    member.namedChildren.some(
      (n) =>
        n.type === 'delete_method_clause' ||
        n.type === 'storage_class_specifier' ||
        (n.type === 'type_qualifier' && n.text !== 'constexpr'),
    )
  )
    return;
  if (fn.namedChildren.some((n) => n.type === 'ref_qualifier' || n.text === 'volatile')) return;
  const { row, column } = result.startPosition;
  return {
    key,
    result: result.text,
    resultAt: { startLine: row + 1, startCol: column },
    isConst: fn.namedChildren.some((n) => n.text === 'const'),
  };
}

function collectSubscript(
  member: SyntaxNode,
  accessible: boolean,
  keys: string[],
  results: Subscript[],
) {
  const key = singleIndexParameter(member);
  if (key === undefined) return;
  keys.push(key);
  const result = accessible && valueSubscript(member, key);
  if (result) results.push(result);
}

type Conversion = { cast: SyntaxNode; accessible: boolean };

function conversionKinds(
  candidates: readonly Conversion[],
): CppIndexDeclaration['memberConversions'] {
  if (!candidates.length) return undefined;
  if (candidates.every(({ cast }) => onlyArithmeticConversion(cast))) return 'arithmetic';
  if (
    candidates.every(
      ({ cast }) => cast.childForFieldName('declarator')?.type === 'abstract_pointer_declarator',
    )
  )
    return 'pointer';
  return 'mixed';
}

type PotentialConversion = Conversion & { conditional: boolean };

function conversionSummary(candidates: readonly PotentialConversion[]) {
  const known = candidates.filter((entry) => !entry.conditional);
  const kind = conversionKinds(known);
  // A second operator in the same family cannot change the classification.
  const conditional = known.length < candidates.length && conversionKinds(candidates) !== kind;
  return { kind, conditional };
}

function implicitConversionFacts(conversions: readonly Conversion[]) {
  const usable: PotentialConversion[] = [];
  let deleted = false;
  for (const conversion of conversions) {
    const declaration = conversion.cast.parent;
    const explicit = declaration ? hasExplicitSpecifier(declaration) : undefined;
    if (explicit) continue;
    if (
      declaration?.namedChildren.some(
        (child) => child.type === 'delete_method_clause' || child.type === 'delete_expression',
      )
    ) {
      deleted = true;
      continue;
    }
    // A conversion template can also depend on argument deduction.
    usable.push({
      ...conversion,
      conditional: explicit === undefined || declaration?.parent?.type === 'template_declaration',
    });
  }
  const external = usable.filter((entry) => entry.accessible);
  const outside = conversionSummary(external);
  const inside = external.length < usable.length ? conversionSummary(usable) : undefined;
  let conversionAccess: CppIndexDeclaration['conversionAccess'];
  if (!external.length && usable.length) conversionAccess = 'member';
  else if (!usable.length && deleted) conversionAccess = 'deleted';
  return {
    conversionAccess,
    arithmeticConversion: outside.kind === 'arithmetic',
    pointerConversionsOnly: outside.kind === 'pointer',
    memberConversions: inside?.kind,
    memberConditionalExplicit: inside?.conditional,
    explicitConversionsOnly: !deleted && conversions.length > 0 && usable.length === 0,
    conditionalExplicit: outside.conditional,
  };
}

function conversionCasts(member: SyntaxNode) {
  if (member.type === 'template_declaration') {
    const cast = member.lastNamedChild?.childForFieldName('declarator');
    return cast?.type === 'operator_cast' ? [cast] : undefined;
  }
  return INDEXABLE_MEMBER_DECLARATIONS.has(member.type)
    ? member.descendantsOfType('operator_cast')
    : undefined;
}

function indexableMembers(members: SyntaxNode) {
  let plain = true;
  const keys: string[] = [];
  const subscripts: Subscript[] = [];
  let accessible = members.parent?.type === 'struct_specifier';
  const conversions: Conversion[] = [];
  for (const member of members.namedChildren) {
    // A type declaration contributes neither a conversion nor a subscript.
    if (member.isExtra || member.type === 'alias_declaration' || member.type === 'type_definition')
      continue;
    if (member.type === 'access_specifier') {
      accessible = member.text === 'public';
      continue;
    }
    const cast = conversionCasts(member);
    if (!cast) return;
    for (const operator of cast) conversions.push({ cast: operator, accessible });
    if (!member.childForFieldName('type') || cast.length) plain = false;
    collectSubscript(member, accessible, keys, subscripts);
  }
  return {
    plain,
    keys,
    subscripts: plain && keys.length && keys.length === subscripts.length ? subscripts : undefined,
    ...implicitConversionFacts(conversions),
  };
}

function classDeclaration(node: SyntaxNode, name: string): CppIndexDeclaration | undefined {
  const members = node.childForFieldName('body');
  if (!members || node.namedChildren.some((n) => n.type === 'base_class_clause')) return;
  const facts = indexableMembers(members);
  if (!facts) return;
  const plain = facts.plain && node.parent?.type !== 'template_declaration';
  const key = facts.keys.length === 1 ? declaredKey(node, facts.keys[0]) : undefined;
  if (
    plain ||
    facts.subscripts ||
    facts.arithmeticConversion ||
    facts.pointerConversionsOnly ||
    facts.explicitConversionsOnly ||
    facts.conditionalExplicit ||
    facts.conversionAccess ||
    key !== undefined
  )
    return {
      name,
      kind: 'class',
      plain: plain || undefined,
      arithmeticConversion: facts.arithmeticConversion || undefined,
      pointerConversionsOnly: facts.pointerConversionsOnly || undefined,
      explicitConversionsOnly: facts.explicitConversionsOnly || undefined,
      conditionalExplicit: facts.conditionalExplicit || undefined,
      memberConditionalExplicit: facts.memberConditionalExplicit || undefined,
      conversionAccess: facts.conversionAccess,
      memberConversions: facts.memberConversions,
      subscripts: facts.subscripts,
      key,
    };
}

function scalarVariable(nodes: Record<string, SyntaxNode>): CppIndexDeclaration | undefined {
  const node = nodes['@declaration.variable'];
  const name = nodes['@declaration.name'];
  const type = node?.childForFieldName('type');
  if (!name || type?.type !== 'primitive_type') return;
  const declarators = node.childrenForFieldName('declarator');
  const direct = declarators.some((decl) => {
    const id = decl.type === 'init_declarator' ? decl.childForFieldName('declarator') : decl;
    return id?.type === 'identifier' && id.startIndex === name.startIndex;
  });
  if (direct)
    return {
      kind: 'variable',
      name: name.text,
      scalar: type.text,
      line: name.startPosition.row + 1,
      column: name.startPosition.column,
    };
}

function indexDeclaration(node: SyntaxNode): CppIndexDeclaration | undefined {
  const id = node.childForFieldName('name');
  if (!id) return;
  const name = id.text;
  if (node.type === 'enum_specifier') {
    const scoped = node.children.some((c) => c.type === 'class' || c.type === 'struct');
    // An elaborated use such as `enum Mode key` can name a scoped enum.
    // A real opaque declaration of an unscoped enum specifies its base.
    if (!scoped && !node.childForFieldName('base') && !node.childForFieldName('body')) return;
    return { name, kind: scoped ? 'scoped-enum' : 'enum' };
  }
  if (name.includes('<'))
    return { name: name.split('<', 1)[0].split('::').at(-1), kind: 'specialization' };
  const fact = classDeclaration(node, name);
  if (fact) return { ...fact, line: id.startPosition.row + 1, column: id.startPosition.column };
}

export function recordCppIndexDeclaration(nodes: Record<string, SyntaxNode>, file: string): void {
  const node = nodes['@scope.class'] ?? nodes['@declaration.enum'];
  const fact = node ? indexDeclaration(node) : scalarVariable(nodes);
  if (!fact) return;
  const list = byFile.get(file) ?? [];
  list.push(fact);
  byFile.set(file, list);
}

export function registerCppIndexDeclarations(
  indexes: ScopeResolutionIndexes,
  file: string,
  facts: readonly CppIndexDeclaration[],
): void {
  const names = byWorkspace.get(indexes) ?? new Map();
  for (const fact of facts) {
    const entries = names.get(fact.name) ?? [];
    entries.push({ file, fact });
    names.set(fact.name, entries);
  }
  byWorkspace.set(indexes, names);
}

function sameIndexSite(site: IndexSite, def: SymbolDefinition | undefined): boolean {
  return (
    (def?.type === 'Class' || def?.type === 'Struct') &&
    def.filePath === site.file &&
    def.nameRange !== undefined &&
    def.nameRange.startLine === site.fact.line &&
    def.nameRange.startCol === site.fact.column
  );
}

// Out-of-line method definitions may carry the owner only in the method's
// qualified name. Resolve the entire path before granting member access.
function conversionOwner(def: SymbolDefinition, scope: ScopeId, indexes: ScopeResolutionIndexes) {
  if (def.type !== 'Method') return;
  if (def.ownerId) return indexes.defs.get(def.ownerId);
  const owner = def.qualifiedName?.split('.').slice(0, -1).join('::');
  if (!owner) return;
  return owner.includes('::')
    ? resolveQualifiedClassSpelling(scope, owner, indexes)
    : findClassBindingInScope(scope, owner, indexes);
}

function hasConversionAccess(site: IndexSite, via: Route): boolean {
  const ctx = via.declarationContext;
  if (!ctx) return false;
  const tree = ctx.indexes.scopeTree;
  let scope = tree.getScope(ctx.useSite.inScope);
  const visited = new Set<ScopeId>();
  while (scope && scope.kind !== 'Module' && !visited.has(scope.id)) {
    const { id, kind, ownedDefs } = scope;
    visited.add(id);
    if (kind === 'Class' && ownedDefs.some((def) => sameIndexSite(site, def))) return true;
    if (
      kind === 'Function' &&
      ownedDefs.some((def) => sameIndexSite(site, conversionOwner(def, id, ctx.indexes)))
    )
      return true;
    scope = scope.parent ? tree.getScope(scope.parent) : undefined;
  }
  return false;
}

/** Opaque enum declarations and their definitions supply the same evidence.
 * For classes all bindings must select the very same declaration. */
function visibleIndexSite(sites: readonly IndexSite[], via: Route): IndexSite | undefined {
  const { fact } = sites[0];
  if (sites.some((site) => site.fact.kind !== fact.kind) || fact.kind === 'specialization') return;
  let selected: IndexSite | undefined;
  const visible = via.hasDeclaration?.(fact.name, (claim) => {
    if (!claim.bindings.length) return false;
    if (fact.kind !== 'class') {
      selected = sites[0];
      return claim.bindings.every(
        ({ def }) =>
          def.type === 'Enum' &&
          def.qualifiedName?.split('.').at(-1) === fact.name &&
          sites.some((site) => site.file === def.filePath),
      );
    }
    selected = sites.find((site) => sameIndexSite(site, claim.bindings[0].def));
    const match = selected;
    return match !== undefined && claim.bindings.every(({ def }) => sameIndexSite(match, def));
  });
  return visible ? selected : undefined;
}

function qualifiedIndexSite(name: string, via: Route) {
  const context = via.declarationContext;
  if (!context) return;
  const { indexes, scope, position } = context;
  const rawName = name
    .split('::')
    .map((part) => part.trim())
    .join('::');
  const expanded = cppQualifiedTypeLookupSpelling(
    { rawName, declaredAtScope: scope, lookupPosition: position, source: 'annotation' },
    indexes,
  );
  if (expanded === null) return;
  const spelling = expanded ?? rawName;
  const separator = spelling.lastIndexOf('::');
  const tail = spelling.slice(separator + 2);
  // A leading :: with no namespace selects the global binding directly.
  // Normalizing it as a qualified path would leave only the leaf.
  if (separator === 0) {
    const root = moduleScopeIdOf(scope, indexes);
    if (!root) return;
    const def = findClassBindingInScope(root, tail, indexes, undefined, {
      purpose: 'type',
      position,
      uniqueQualifiedNameFallback: false,
    });
    return classIndexSite(tail, def, indexes);
  }
  const def = resolveQualifiedClassSpelling(scope, spelling, indexes);
  return classIndexSite(tail, def, indexes);
}

function classIndexSite(
  name: string,
  def: SymbolDefinition | undefined,
  indexes: ScopeResolutionIndexes,
) {
  if (!def?.nameRange) return;
  const site = byWorkspace
    .get(indexes)
    ?.get(name)
    ?.find((site) => site.fact.kind === 'class' && sameIndexSite(site, def));
  return site && { ...site, def };
}

function indexTemplateBinding(head: string, via: Route) {
  const context = via.declarationContext;
  if (!context) return;
  const { scope, indexes, position } = context;
  return lookupNameClaim(scope, head, indexes, { purpose: 'type', position });
}

/** A blocked external using-declaration (e.g. using std::vector) has no
 * workspace definition. Only a real binding displaces the standard reading. */
export function shadowsCppIndexContainer(type: string, via: Route): boolean {
  const qualified = 'std::' + type;
  const head = CPP_STANDARD_INDEX_CONTAINER.exec(qualified)?.[1];
  if (!head) return isCppIndexContainerLookalike(type);
  const claim = indexTemplateBinding(head, via);
  return !!claim?.bindings.length || claim?.typeBinding !== undefined;
}

function templateIndexSite(head: string, via: Route, indexes: ScopeResolutionIndexes) {
  if (head.includes('::')) return qualifiedIndexSite(head, via);
  if (!byWorkspace.get(indexes)?.has(head)) return;
  const bindings = indexTemplateBinding(head, via)?.bindings;
  const def = bindings?.[0]?.def;
  if (!def || bindings?.some((entry) => entry.def.nodeId !== def.nodeId)) return;
  return classIndexSite(head, def, indexes);
}

/** A fixed result has to name the same class at both sites. A bare template
 * parameter instead takes the argument written on this specialization. */
export function cppIndexSubscripts(
  name: string,
  via: Route,
): readonly CppIndexSubscript[] | undefined {
  const open = name.indexOf('<');
  if (open < 0) {
    const declaration = cppIndexDeclaration(name, via);
    return declaration?.plain ? declaration.subscripts : undefined;
  }
  const head = name.slice(0, open).trimEnd();
  const indexes = via.declarationContext?.indexes;
  if (!indexes) return;
  const site = templateIndexSite(head, via, indexes);
  const methods = site?.fact.subscripts;
  const parameters = site?.def.typeParameters;
  if (!methods?.length || !parameters?.length) return;
  const args = typeApplicationArguments(name);
  if (parameters.length !== args?.length) return;
  const entries = byWorkspace.get(indexes)?.get(site.fact.name);
  if (entries?.some((entry) => entry.fact.kind === 'specialization')) return;
  const scope = cppClassScopeId(indexes, site.def.nodeId);
  if (!scope) return;
  return methods.map((method) => {
    const slot = parameters.findIndex((param) => param.name === method.result);
    return slot < 0 ? { ...method, fixedScope: scope } : { ...method, result: args[slot] };
  });
}

// Forward only a primary with a usable operator[]. Otherwise the generic
// element heuristic could mistake the last argument for the return type.
function indexApplication(
  alias: NonNullable<ReturnType<typeof cppSubscriptAlias>>,
  indexes: ScopeResolutionIndexes,
) {
  const { target, template, cv } = alias;
  if (!template || target.templateArguments || cv?.includes('volatile')) return;
  const application = cppSubscriptApplication(template, indexes);
  if (!application) return;
  const { scope, type } = application;
  const open = type.indexOf('<');
  if (open < 0) return;
  const head = stripCppSpecifiers(type.slice(0, open));
  const name = head.slice(head.lastIndexOf(':') + 1);
  const methods = classIndexSite(name, target, indexes)?.fact.subscripts;
  if (!methods?.some((entry) => cv !== 'const' || entry.isConst)) return;
  const prefix = cv === 'const' ? 'const ' : '';
  return { definition: target, scope, type: prefix + head + type.slice(open) };
}

// A following subscript needs the application as written at the alias.
// For the final member, keep the concrete class even if a namesake is
// visible at the call or the template argument was explicitly qualified.
function indexValueBinding(
  name: string,
  alias: ReturnType<typeof cppSubscriptAlias>,
  via: Route,
  indexes: ScopeResolutionIndexes,
) {
  if (!via.selectedMember && alias?.template) return indexApplication(alias, indexes);
  const definition = alias?.target ?? qualifiedIndexSite(name, via)?.def;
  if (!definition) return;
  const id = cppClassScopeId(indexes, definition.nodeId);
  const scope = id && indexes.scopeTree.getScope(id)?.parent;
  const type = definition.qualifiedName ?? name;
  if (scope) return { definition, scope, type: type.slice(type.lastIndexOf('.') + 1) };
}

/** A fixed result is looked up at the selected overload's declaration.
 * Spelling-only consumers still need proof at the container binding. */
export function cppIndexValueType(
  container: string,
  name: string,
  selected: CppIndexSubscript,
  via: Route,
) {
  const ctx = via.declarationContext;
  if (!ctx) return;
  const { fixedScope, resultAt } = selected;
  const alias = cppSubscriptAlias(name, container, fixedScope, ctx, resultAt);
  if (alias === null || alias?.indirection) return;
  if (via.elementResult && (alias || name.includes('::'))) {
    const binding = indexValueBinding(name, alias, via, ctx.indexes);
    if (!binding) return;
    via.elementResult.binding = binding;
    return { type: binding.type, cv: alias?.cv };
  }
  const type = alias?.target.qualifiedName ?? name;
  const visible = resolveIndexSite(type, via);
  if (visible?.fact.kind !== 'class') return;
  if (alias) return sameIndexSite(visible, alias.target) ? { type, cv: alias.cv } : undefined;
  if (fixedScope && !sameIndexSite(visible, findClassBindingInScope(fixedScope, name, ctx.indexes)))
    return;
  return { type };
}

function resolveIndexSite(name: string, via: Route): IndexSite | undefined {
  if (name.includes('::')) return qualifiedIndexSite(name, via);
  const indexes = via.declarationContext?.indexes;
  const sites =
    indexes &&
    byWorkspace
      .get(indexes)
      ?.get(name)
      ?.filter(({ fact }) => fact.kind !== 'variable');
  if (sites?.length) return visibleIndexSite(sites, via);
}

export function cppIndexDeclaration(name: string, via: Route): CppIndexDeclaration | undefined {
  const site = resolveIndexSite(name, via);
  if (!site) return;
  const { fact } = site;
  if (
    !(fact.memberConversions || fact.memberConditionalExplicit) ||
    !hasConversionAccess(site, via)
  )
    return fact;
  // Members can see both private and public operators. A public pointer
  // operator alone cannot rule out a private arithmetic conversion here.
  return {
    ...fact,
    conversionAccess: undefined,
    conditionalExplicit: fact.memberConditionalExplicit,
    arithmeticConversion: fact.memberConversions === 'arithmetic' || undefined,
    pointerConversionsOnly: fact.memberConversions === 'pointer' || undefined,
  };
}

export function cppDeclaredIndexKey(container: string, via: Route): string | undefined {
  const name = container.split('<', 1)[0].trimEnd();
  if (!name) return;
  const key = cppIndexDeclaration(name, via)?.key;
  return typeof key === 'number' ? typeApplicationArguments(container)?.[key] : key;
}

function declaredScalar(def: SymbolDefinition, name: string, via: Route): string | undefined {
  const indexes = via.declarationContext?.indexes;
  const sites = indexes && byWorkspace.get(indexes)?.get(name);
  return sites?.find(
    ({ file, fact }) =>
      file === def.filePath &&
      fact.kind === 'variable' &&
      fact.line === def.nameRange?.startLine &&
      fact.column === def.nameRange?.startCol,
  )?.fact.scalar;
}

export function cppLexicalOperand(name: string, via: Route, call: boolean): string | undefined {
  let type: string | undefined;
  const match = (def: SymbolDefinition) => {
    if (def.type === 'Function') return call ? def.returnType : '<function>';
    if (!call) return def.declaredType ?? declaredScalar(def, name, via);
  };
  const visible = via.hasDeclaration?.(name, (claim) => {
    const types = new Set(claim.bindings.map(({ def }) => match(def)));
    if (types.size !== 1) return false;
    [type] = types;
    return type !== undefined;
  });
  return visible ? type : undefined;
}

export function cppExpressionOperand(node: SyntaxNode): string | undefined {
  if (node.type === 'qualified_identifier') {
    const owner = node.childForFieldName('scope')?.text;
    if (owner && /^\w+$/.test(owner)) return '<member>.' + owner;
  }
  if (node.type === 'compound_literal_expression') return node.childForFieldName('type')?.text;
  if (node.type !== 'call_expression') return;
  const callee = node.childForFieldName('function');
  if (callee?.type === 'identifier') return '<call>.' + callee.text;
  const spelling = callee?.text;
  if (spelling === 'std::to_string' || spelling === '::std::to_string') return '<std-string>';
  const cast = /^(?:static_cast|const_cast|reinterpret_cast)<([\w *]+)>$/
    .exec(spelling ?? '')?.[1]
    .trim();
  if (cast) return '<cast>.' + cast.replaceAll(/\s+/g, '.');
}
