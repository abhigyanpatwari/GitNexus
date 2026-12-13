import {
  CLASS_KINDS,
  type ParameterTypeClass,
  type ParsedFile,
  type ReferenceSite,
  type ScopeId,
  type SymbolDefinition,
} from 'gitnexus-shared';
import {
  positionKey,
  type ArgumentFacts,
  type ArgumentValue,
  type MemberExpression,
  type MemberType,
} from './argument-evidence.js';
import { csharpArityCompatibility } from './arity.js';
import { csharpArraySuffix } from './heritage-type-shape.js';
import { arrayConversion } from './array-conversions.js';
import { normalSpanArgument, paramsArrayElement } from './variadic-overloads.js';
import { csharpConversionRank } from './extension-methods.js';
import type { collectExtensionFacts } from './extension-facts.js';
import { canonicalName, isCsharpReservedTypeKeyword } from './identifiers.js';
import type { CsharpResolutionConfig } from './resolution-config.js';
import {
  createCsharpInvocationTypeNames,
  enclosingCsharpTypePath,
  frameworkSpanType,
  csharpTypeDeclarations,
} from './qualified-type-names.js';

type Location = { file: ParsedFile; scope: ScopeId };
type Value = {
  type: string;
  location: Location;
  staticReceiver?: true;
  integer?: string;
  isConstant?: true;
};
type Declaration = { def: SymbolDefinition; location: Location; info?: MemberType };

function canonicalSimpleName(qualifiedName: string): string {
  return canonicalName(qualifiedName.slice(qualifiedName.lastIndexOf('.') + 1));
}

function factsOf(file: ParsedFile): ArgumentFacts | undefined {
  return (file.captureSideChannel as ReturnType<typeof collectExtensionFacts>)?.members;
}

function typeFactsAt(def: SymbolDefinition, location: Location) {
  const pos = def.nameRange;
  const facts = location.file.captureSideChannel as ReturnType<typeof collectExtensionFacts>;
  return pos && facts?.invocations?.[pos.startLine + ':' + pos.startCol];
}

function requiredVariadicArgumentsPresent(
  def: SymbolDefinition,
  file: ParsedFile,
  count: number,
): boolean {
  if (!def.nameRange) return false;
  const { startLine, startCol } = def.nameRange;
  const facts = file.captureSideChannel as ReturnType<typeof collectExtensionFacts>;
  const signature = facts?.invocations?.[startLine + ':' + startCol]?.parameters;
  return signature?.slice(count).every((p) => p.optional || p.variadic) === true;
}

class MemberResults {
  private readonly members = new Map<string, Map<string, Declaration[]>>();
  private readonly typeParts = new Map<string, readonly SymbolDefinition[] | undefined>();
  private readonly typeCounts = new Map<string, number>();
  private readonly typesWithBases = new Set<string>();
  private readonly declaredTypes = new Map<string, Location>();
  private invocationNames?: ReturnType<typeof createCsharpInvocationTypeNames>;

  constructor(
    private readonly files: readonly ParsedFile[],
    private readonly config: unknown,
  ) {
    for (const file of files) this.indexFile(file);
  }

  private indexFile(file: ParsedFile): void {
    for (const site of file.referenceSites) {
      if (site.kind !== 'inherits') continue;
      const owner = enclosingCsharpTypePath(file, site.inScope);
      if (owner) this.typesWithBases.add(owner);
    }
    for (const def of file.localDefs) {
      if (!CLASS_KINDS.includes(def.type) || !def.qualifiedName) continue;
      const name = canonicalSimpleName(def.qualifiedName);
      this.typeCounts.set(name, (this.typeCounts.get(name) ?? 0) + 1);
    }
    this.indexMembers(file);
  }

  private indexMembers(file: ParsedFile): void {
    for (const scope of file.scopes) {
      for (const def of scope.ownedDefs) {
        this.add(def, { file, scope: scope.id });
        if (scope.kind === 'Class' && CLASS_KINDS.includes(def.type))
          this.declaredTypes.set(def.nodeId, { file, scope: scope.parent ?? scope.id });
      }
    }
  }

  private add(def: SymbolDefinition, location: Location): void {
    // The owner pass also qualifies function-scoped locals with their class.
    // Their names are only visible inside the declaring function.
    if (def.type === 'Variable' || def.type === 'Function') return;
    if (!def.ownerId || !def.qualifiedName || !def.nameRange) return;
    let names = this.members.get(def.ownerId);
    if (!names) {
      names = new Map();
      this.members.set(def.ownerId, names);
    }
    const name = canonicalSimpleName(def.qualifiedName);
    const decls = names.get(name) ?? [];
    const info = factsOf(location.file)?.declarations[positionKey(def.nameRange)];
    decls.push({ def, location, info });
    names.set(name, decls);
  }

  private parts(type: string, location: Location): readonly SymbolDefinition[] | undefined {
    const key = location.scope + ':' + type;
    if (!this.typeParts.has(key)) {
      const groups = csharpTypeDeclarations(
        type,
        location.file,
        location.scope,
        this.files,
        this.config,
      );
      this.typeParts.set(key, groups?.length === 1 ? groups[0] : undefined);
    }
    return this.typeParts.get(key);
  }

  private directBases(part: SymbolDefinition, multipart: boolean) {
    const location = this.declaredTypes.get(part.nodeId);
    const facts = location && typeFactsAt(part, location);
    if (!location || !facts || (multipart && !facts.partial)) return undefined;
    const groups: (readonly SymbolDefinition[])[] = [];
    for (const base of facts.bases ?? []) {
      if (base === 'object') continue;
      const group = this.parts(base, location);
      if (!group?.length) return undefined;
      if (part.type !== 'Interface' && group[0].type === 'Interface') continue;
      groups.push(group);
    }
    return groups;
  }

  /** Follow one proven class base, looking up each spelling where that part was declared.
   * A nearer declaration hides deeper members, including when its value is inaccessible. */
  private baseParts(parts: readonly SymbolDefinition[]): readonly SymbolDefinition[] | undefined {
    const parents = new Map<string, readonly SymbolDefinition[]>();
    for (const part of parts) {
      const groups = this.directBases(part, parts.length > 1);
      if (!groups) return undefined;
      for (const group of groups) parents.set(group[0].nodeId, group);
    }
    if (parents.size > 1) return undefined;
    return parents.values().next().value ?? [];
  }

  private declarations(
    parts: readonly SymbolDefinition[],
    name: string,
  ): Declaration[] | undefined {
    const seen = new Set<string>();
    let level: readonly SymbolDefinition[] | undefined = parts;
    while (level?.length) {
      if (seen.has(level[0].nodeId) || level.some((p) => p.typeParameters?.length))
        return undefined;
      seen.add(level[0].nodeId);
      const members = level.flatMap((part) => this.members.get(part.nodeId)?.get(name) ?? []);
      if (members.length) return members;
      level = this.baseParts(level);
    }
    return level && [];
  }

  private resolve(expr: ArgumentValue, at: Location): Value | undefined {
    if (typeof expr === 'string') return { type: expr, location: at };
    const owner = enclosingCsharpTypePath(at.file, at.scope);
    if (!owner) return undefined;
    const baseAccess = expr.receiver === 'base';
    const receiver: Value | undefined =
      baseAccess || expr.receiver === undefined || expr.receiver === 'this'
        ? { type: owner, location: at }
        : this.resolve(expr.receiver, at);
    if (!receiver) return undefined;
    const parts = this.parts(receiver.type, receiver.location);
    if (!parts?.length || parts.some((p) => p.typeParameters?.length)) return undefined;
    const constant = this.enumMemberValue(expr, receiver, parts);
    if (constant) return constant;
    // base.Member starts lookup on the base but still reads the current instance.
    const lookup = baseAccess ? this.baseParts(parts) : parts;
    const decls = lookup && this.declarations(lookup, expr.name);
    if (!decls) return undefined;
    if (!decls.length && expr.typeReceiver && this.canUseStaticName(owner, parts, expr.name, at))
      return { type: expr.name, location: at, staticReceiver: true };
    const caller = this.parts(owner, at);
    return this.commonResult(expr, decls, receiver.staticReceiver, parts, caller, at);
  }

  private enumMemberValue(
    expr: MemberExpression,
    receiver: Value,
    parts: readonly SymbolDefinition[],
  ): Value | undefined {
    if (!receiver.staticReceiver || parts.length !== 1 || expr.args) return;
    const [enumeration] = parts;
    if (enumeration.type !== 'Enum' || !this.stableType(receiver.type, receiver.location)) return;
    const location = this.declaredTypes.get(enumeration.nodeId);
    if (location && typeFactsAt(enumeration, location)?.enumMembers?.includes(expr.name))
      return { type: receiver.type, location: receiver.location };
  }

  private canUseStaticName(
    owner: string,
    parts: readonly SymbolDefinition[],
    name: string,
    at: Location,
  ): boolean {
    if (!this.typesWithBases.has(owner)) return true;
    const target = this.parts(name, at)?.[0];
    return !!target && this.derivesFrom(parts, target.nodeId);
  }

  private derivesFrom(parts: readonly SymbolDefinition[], target: string): boolean {
    const seen = new Set<string>();
    let level: readonly SymbolDefinition[] | undefined = parts;
    while (level?.length && !seen.has(level[0].nodeId)) {
      if (level.some((part) => part.nodeId === target)) return true;
      seen.add(level[0].nodeId);
      level = this.baseParts(level);
    }
    return false;
  }

  /** A derived class may read a protected instance member through itself or
   * a subtype, but not through a value known only as the declaring base. */
  private memberVisible(
    { def, info, location }: Declaration,
    receiver: readonly SymbolDefinition[],
    caller: readonly SymbolDefinition[] | undefined,
    callerFile: string,
  ): boolean {
    const facts = typeFactsAt(def, location);
    if (facts?.event || facts?.getter === null) return false;
    if (caller?.some((part) => part.nodeId === def.ownerId)) return true;
    const access = facts?.getter ?? facts?.visibility;
    if (access === 'public' || (!access && info?.isPublic)) return true;
    // The assembly and family paths for protected internal are independent.
    if (
      (access === 'internal' || access === 'protected internal') &&
      this.typeNames().sameAssembly(def.filePath, callerFile)
    )
      return true;
    if (access !== 'protected' && access !== 'protected internal') return false;
    if (!caller?.length || !def.ownerId || !this.derivesFrom(caller, def.ownerId)) return false;
    return !!info?.isStatic || this.derivesFrom(receiver, caller[0].nodeId);
  }

  private commonResult(
    expr: MemberExpression,
    decls: readonly Declaration[],
    staticReceiver: boolean | undefined,
    receiver: readonly SymbolDefinition[],
    caller: readonly SymbolDefinition[] | undefined,
    at: Location,
  ): Value | undefined {
    const first = decls[0];
    const type = first?.info?.type;
    if (
      !type ||
      !decls.every(
        ({ info, def }) =>
          info?.type === type &&
          !def.typeParameters?.length &&
          !def.parameterTypes?.[0]?.startsWith('this '),
      )
    )
      return undefined;
    const visible = decls.some(
      (decl) =>
        this.memberVisible(decl, receiver, caller, at.file.filePath) &&
        (expr.receiver === undefined || decl.info?.isStatic === Boolean(staticReceiver)) &&
        this.applicable(decl.def, decl.location, expr, at),
    );
    return visible && decls.every(({ location }) => this.stableType(type, location))
      ? {
          type,
          location: first.location,
          integer: first.info?.integer,
          isConstant: first.info?.isConstant,
        }
      : undefined;
  }

  private applicable(
    def: SymbolDefinition,
    location: Location,
    expr: MemberExpression,
    at: Location,
  ): boolean {
    const args = expr.args;
    // Both properties and field declarators are captured as Property.
    if (!args) return def.type === 'Property';
    if (def.type !== 'Method') return false;
    const params = def.declaredParameterTypes ?? def.parameterTypes;
    const tail = params?.at(-1) === 'params' ? params.length - 2 : -1;
    const collection = tail >= 0 ? params?.[tail] : undefined;
    const span = collection?.includes('Span') ? this.spanType(collection, location) : undefined;
    const element = collection && (span?.element ?? paramsArrayElement(collection));
    if (tail >= 0) {
      if (!element || !requiredVariadicArgumentsPresent(def, location.file, args.length))
        return false;
    } else if (csharpArityCompatibility(def, { arity: args.length }) !== 'compatible') {
      return false;
    }
    // A method must be applicable before its result can be used. An extension
    // with a different return type can be selected when the instance method fails.
    return args.every((arg, i) => {
      const index = element && i >= tail ? tail : i;
      const param = params?.[index];
      if (!param || !arg) return false;
      const fits = (to: string) =>
        arg === 'null'
          ? this.acceptsNull(to, location)
          : this.argumentFits(arg, to, at, expr.integers?.[i], def.parameterTypeClasses?.[index]);
      if (element && i >= tail) {
        const normal =
          args.length === tail + 1 &&
          (span ? normalSpanArgument(arg, span, (t) => this.spanType(t, at)) : fits(param));
        return normal || fits(element);
      }
      return fits(param);
    });
  }

  private spanType(type: string, at: Location) {
    return frameworkSpanType(type, at.file, at.scope, this.files, this.config);
  }

  private typeNames() {
    this.invocationNames ??= createCsharpInvocationTypeNames(
      this.files,
      this.config as CsharpResolutionConfig | undefined,
    );
    return this.invocationNames;
  }

  private hasVisibleAlias(type: string, { file, scope }: Location): boolean {
    // An unresolved visible alias returns null. Only undefined proves absence.
    return this.typeNames().receiverAlias(file.filePath, scope, type) !== undefined;
  }

  /** Resolve the formal's spelling where the member was declared. The caller
   * can import a different type with the same name. */
  private acceptsNull(to: string, { file, scope }: Location): boolean {
    if (to === 'object' || to === 'string' || csharpArraySuffix(to)) return true;
    const type = to.replace(/\?$/u, '');
    if (isCsharpReservedTypeKeyword(type)) return type !== to;
    const names = this.typeNames();
    if (names.typeParameterAt(file.filePath, scope, type)) return false;
    const parts = names.sourcePartsAt(file.filePath, scope, type);
    if (!parts?.length) return false;
    return parts.every((part) => {
      if (part.type !== 'Record')
        return part.type === 'Class' || part.type === 'Interface' || part.type === 'Delegate';
      const location = this.declaredTypes.get(part.nodeId);
      return !!location && typeFactsAt(part, location)?.recordKind === 'class';
    });
  }

  private argumentFits(
    arg: string,
    to: string,
    location: Location,
    integer?: string | null,
    formal?: ParameterTypeClass,
  ): boolean {
    const array = arrayConversion(arg, to);
    if (array !== undefined) return array === 'yes';
    if (!this.stableType(arg, location)) return false;
    const shape = {
      base: arg,
      cv: integer ? 'const' : 'none',
      indirection: 'value',
      pointerDepth: 0,
      integer,
    } as const;
    return Number.isFinite(csharpConversionRank(arg, to, shape, formal));
  }

  private stableType(type: string, location: Location): boolean {
    if (isCsharpReservedTypeKeyword(type)) return true;
    // The ranker compares spellings. Require one source type and check
    // aliases in the lexical scope that supplied the spelling.
    if (!this.typeCounts.has(type) || this.hasVisibleAlias(type, location)) return false;
    return this.parts(type, location)?.length === this.typeCounts.get(type);
  }

  argumentType(expr: MemberExpression, at: Location): Value | undefined {
    const value = this.resolve(expr, at);
    if (!value || value.staticReceiver) return;
    if (!isCsharpReservedTypeKeyword(value.type) && this.hasVisibleAlias(value.type, at)) return;
    return value;
  }
}

function enrichSite(
  site: ReferenceSite,
  file: ParsedFile,
  facts: ArgumentFacts,
  members: MemberResults,
): ReferenceSite {
  const paths = facts.calls[positionKey(site.atRange)];
  if (site.kind !== 'call' || !paths || !site.argumentTypes) return site;
  const at = { file, scope: site.inScope };
  const resolved = paths.map((path) => path && members.argumentType(path, at));
  const types = site.argumentTypes.map((type, i) => resolved[i]?.type ?? type);
  const fromMember = (i: number) => types[i] !== site.argumentTypes?.[i];
  if (!types.some((_, i) => fromMember(i))) return site;
  if (!types.some((t, i) => fromMember(i) && (t === 'int' || t === 'long'))) {
    return { ...site, argumentTypes: types };
  }
  const shapes = types.map((base, i): ParameterTypeClass => {
    if (!fromMember(i) && site.argumentTypeClasses?.[i]) return site.argumentTypeClasses[i];
    const integer = resolved[i]?.integer;
    const classification = fromMember(i) ? 'none' : 'unknown';
    return {
      base,
      // The declared type can be certain even when the initializer cannot be folded.
      cv: resolved[i]?.isConstant ? 'const' : classification,
      indirection: 'value',
      pointerDepth: 0,
      ...(integer && { integer }),
    };
  });
  return { ...site, argumentTypes: types, argumentTypeClasses: shapes };
}

export function populateCsharpArgumentTypes(files: ParsedFile[], config: unknown): void {
  let members: MemberResults | undefined;
  for (const [i, file] of files.entries()) {
    const facts = factsOf(file);
    if (!facts || !Object.keys(facts.calls).length) continue;
    const index = (members ??= new MemberResults(files, config));
    files[i] = {
      ...file,
      referenceSites: file.referenceSites.map((site) => enrichSite(site, file, facts, index)),
    };
  }
}
