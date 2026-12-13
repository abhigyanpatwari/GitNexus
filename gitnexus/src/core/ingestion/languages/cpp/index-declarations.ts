import type { ScopeId, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import { resolveQualifiedClassSpelling } from '../../scope-resolution/scope/walkers.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';

import { hasExplicitSpecifier } from './explicit-specifier.js';
import { CPP_FUNDAMENTAL_POINTEE } from './interpret.js';
import { cppQualifiedTypeLookupSpelling } from './using-bindings.js';

const INDEXABLE_MEMBER_DECLARATIONS = new Set([
  'field_declaration',
  'function_definition',
  'declaration',
]);

type Route = Extract<ElementAccessRoute, { kind: 'index' }>;

interface Subscript {
  readonly key: string;
  readonly result: string;
  readonly isConst: boolean;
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

function singleIndexParameter(member: SyntaxNode): string | undefined {
  let decl = member.childForFieldName('declarator');
  while (decl?.type === 'pointer_declarator' || decl?.type === 'reference_declarator')
    decl = decl.childForFieldName('declarator') ?? decl.firstNamedChild;
  if (decl?.type !== 'function_declarator') return;
  const name = decl.childForFieldName('declarator');
  if (name?.type !== 'operator_name' || name.text.replaceAll(/\s/g, '') !== 'operator[]') return;
  const params = decl.childForFieldName('parameters')?.namedChildren.filter((p) => !p.isExtra);
  if (params?.length !== 1) return '';
  const key = params[0].childForFieldName('type')?.text;
  return key && /^\w+$/.test(key) && !params[0].text.includes('*') ? key : '';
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
  if (!parameter || (declarator && declarator.type !== 'identifier')) return;
  if (!CPP_FUNDAMENTAL_POINTEE.test(key)) return;
  if (
    member.namedChildren.some(
      (n) =>
        n.type === 'delete_method_clause' ||
        n.type === 'storage_class_specifier' ||
        n.type === 'type_qualifier',
    )
  )
    return;
  if (fn.namedChildren.some((n) => n.type === 'ref_qualifier' || n.text === 'volatile')) return;
  return { key, result: result.text, isConst: fn.namedChildren.some((n) => n.text === 'const') };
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
    usable.push({ ...conversion, conditional: explicit === undefined });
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

function indexableMembers(members: SyntaxNode, plain: boolean) {
  const keys: string[] = [];
  const subscripts: Subscript[] = [];
  let accessible = members.parent?.type === 'struct_specifier';
  const conversions: Conversion[] = [];
  for (const member of members.namedChildren) {
    if (member.isExtra) continue;
    if (member.type === 'access_specifier') {
      accessible = member.text === 'public';
      continue;
    }
    if (!INDEXABLE_MEMBER_DECLARATIONS.has(member.type)) return;
    const cast = member.descendantsOfType('operator_cast');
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
  const facts = indexableMembers(members, node.parent?.type !== 'template_declaration');
  if (!facts) return;
  const key = facts.keys.length === 1 ? declaredKey(node, facts.keys[0]) : undefined;
  if (
    facts.plain ||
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
      plain: facts.plain || undefined,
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

// In-class bodies have a class scope. Out-of-line definitions carry the
// owner on the method instead. Friend declarations already make the member
// scan inconclusive, so those classes keep the conservative fallback.
function hasConversionAccess(name: string, via: Route): boolean {
  const ctx = via.declarationContext;
  if (!ctx) return false;
  const tree = ctx.indexes.scopeTree;
  let scope = tree.getScope(ctx.useSite.inScope);
  const visited = new Set<ScopeId>();
  while (scope && scope.kind !== 'Module' && !visited.has(scope.id)) {
    visited.add(scope.id);
    if (
      scope.kind === 'Class' &&
      scope.ownedDefs.some(
        (def) =>
          (def.type === 'Class' || def.type === 'Struct') &&
          def.qualifiedName?.split('.').at(-1) === name,
      )
    )
      return true;
    if (
      scope.kind === 'Function' &&
      scope.ownedDefs.some(
        (def) => def.type === 'Method' && def.qualifiedName?.split('.').at(-2) === name,
      )
    )
      return true;
    scope = scope.parent ? tree.getScope(scope.parent) : undefined;
  }
  return false;
}

/** Opaque enum declarations and their definitions supply the same evidence.
 * Scope lookup must reach a recorded declaration and all kinds must agree. */
function visibleIndexType(sites: readonly IndexSite[], via: Route): boolean {
  const { fact } = sites[0];
  const enumeration = fact.kind === 'enum' || fact.kind === 'scoped-enum';
  if (sites.length > 1 && (!enumeration || sites.some((site) => site.fact.kind !== fact.kind)))
    return false;
  const matches = (def: SymbolDefinition) =>
    (enumeration ? def.type === 'Enum' : def.type === 'Class' || def.type === 'Struct') &&
    def.qualifiedName?.split('.').at(-1) === fact.name &&
    sites.some((site) => site.file === def.filePath);
  return (
    via.hasDeclaration?.(
      fact.name,
      (claim) => claim.bindings.length > 0 && claim.bindings.every(({ def }) => matches(def)),
    ) === true
  );
}

export function cppIndexDeclaration(name: string, via: Route): CppIndexDeclaration | undefined {
  const indexes = via.declarationContext?.indexes;
  const sites =
    indexes &&
    byWorkspace
      .get(indexes)
      ?.get(name)
      ?.filter(({ fact }) => fact.kind !== 'variable');
  if (!sites?.length || !visibleIndexType(sites, via)) return;
  const { fact } = sites[0];
  if (
    !(fact.memberConversions || fact.memberConditionalExplicit) ||
    !hasConversionAccess(name, via)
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

/** Match a qualified container at its declaration. A class with the same
 * short name in another namespace must not supply the subscript. */
export function cppIndexContainer(name: string, via: Route): CppIndexDeclaration | undefined {
  if (!name.includes('::')) return cppIndexDeclaration(name, via);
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
  const def = resolveQualifiedClassSpelling(scope, spelling, indexes);
  if (!def?.nameRange) return;
  const positionOfName = def.nameRange;
  const tail = spelling.slice(spelling.lastIndexOf('::') + 2);
  return byWorkspace
    .get(indexes)
    ?.get(tail)
    ?.find(
      ({ file, fact }) =>
        file === def.filePath &&
        fact.kind === 'class' &&
        fact.line === positionOfName.startLine &&
        fact.column === positionOfName.startCol,
    )?.fact;
}

export function cppDeclaredIndexKey(container: string, via: Route): string | undefined {
  const name = container.split('<', 1)[0].trimEnd();
  if (!name) return;
  const key = cppIndexContainer(name, via)?.key;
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
