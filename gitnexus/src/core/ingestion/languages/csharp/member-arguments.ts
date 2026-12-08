import type {
  ParameterTypeClass,
  ParsedFile,
  ReferenceSite,
  ScopeId,
  SymbolDefinition,
} from 'gitnexus-shared';
import { CLASS_KINDS } from 'gitnexus-shared';
import {
  positionKey,
  type ArgumentFacts,
  type ArgumentValue,
  type MemberExpression,
  type MemberType,
} from './argument-evidence.js';
import { csharpArityCompatibility } from './arity.js';
import { csharpConversionRank } from './extension-methods.js';
import type { collectExtensionFacts } from './extension-facts.js';
import { canonicalName, isCsharpReservedTypeKeyword } from './identifiers.js';
import {
  enclosingCsharpTypePath,
  resolveCsharpQualifiedConstructor,
} from './qualified-type-names.js';

type Location = { file: ParsedFile; scope: ScopeId };
type Value = { type: string; location: Location; staticReceiver?: true };
type Declaration = { def: SymbolDefinition; location: Location; info?: MemberType };

function factsOf(file: ParsedFile): ArgumentFacts | undefined {
  return (file.captureSideChannel as ReturnType<typeof collectExtensionFacts>)?.members;
}

class MemberResults {
  private readonly members = new Map<string, Map<string, Declaration[]>>();
  private readonly typeParts = new Map<string, readonly SymbolDefinition[] | undefined>();
  private readonly typeCounts = new Map<string, number>();
  private readonly aliases = new Set<string>();
  private readonly typesWithBases = new Set<string>();

  constructor(
    private readonly files: readonly ParsedFile[],
    private readonly config: unknown,
  ) {
    for (const file of files) this.indexFile(file);
  }

  private indexFile(file: ParsedFile): void {
    for (const directive of file.parsedImports) {
      if (directive.kind === 'alias') this.aliases.add(canonicalName(directive.localName));
    }
    for (const site of file.referenceSites) {
      if (site.kind !== 'inherits') continue;
      const owner = enclosingCsharpTypePath(file, site.inScope);
      if (owner) this.typesWithBases.add(owner);
    }
    for (const def of file.localDefs) {
      if (!CLASS_KINDS.includes(def.type) || !def.qualifiedName) continue;
      const name = canonicalName(def.qualifiedName.split('.').at(-1)!);
      this.typeCounts.set(name, (this.typeCounts.get(name) ?? 0) + 1);
    }
    for (const scope of file.scopes) {
      for (const def of scope.ownedDefs) this.add(def, { file, scope: scope.id });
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
    const name = canonicalName(def.qualifiedName.split('.').at(-1)!);
    const decls = names.get(name) ?? [];
    const info = factsOf(location.file)?.declarations[positionKey(def.nameRange)];
    decls.push({ def, location, info });
    names.set(name, decls);
  }

  private parts(type: string, location: Location): readonly SymbolDefinition[] | undefined {
    const key = location.scope + ':' + type;
    if (!this.typeParts.has(key)) {
      const groups = resolveCsharpQualifiedConstructor({
        callerParsed: location.file,
        callerScope: location.scope,
        rawQualifiedName: type,
        workspaceParsedFiles: this.files,
        resolutionConfig: this.config,
      });
      this.typeParts.set(key, groups?.length === 1 ? groups[0] : undefined);
    }
    return this.typeParts.get(key);
  }

  private resolve(expr: ArgumentValue, at: Location): Value | undefined {
    if (typeof expr === 'string') return { type: expr, location: at };
    const owner = enclosingCsharpTypePath(at.file, at.scope);
    if (!owner) return undefined;
    const receiver: Value | undefined =
      expr.receiver === undefined || expr.receiver === 'this'
        ? { type: owner, location: at }
        : this.resolve(expr.receiver, at);
    if (!receiver) return undefined;
    const parts = this.parts(receiver.type, receiver.location);
    if (!parts?.length || parts.some((p) => p.typeParameters?.length)) return undefined;
    const decls = parts.flatMap((part) => this.members.get(part.nodeId)?.get(expr.name) ?? []);
    if (!decls.length && expr.typeReceiver && !this.typesWithBases.has(owner))
      return { type: expr.name, location: at, staticReceiver: true };
    const sameOwner = this.parts(owner, at)?.some((p) => p.nodeId === parts[0].nodeId);
    return this.commonResult(expr, decls, receiver.staticReceiver, sameOwner);
  }

  private commonResult(
    expr: MemberExpression,
    decls: readonly Declaration[],
    staticReceiver: boolean | undefined,
    sameOwner: boolean | undefined,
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
      ({ info, def, location }) =>
        (sameOwner || info?.isPublic) &&
        (expr.receiver === undefined || info?.isStatic === Boolean(staticReceiver)) &&
        this.applicable(def, location, expr.args),
    );
    return visible && this.stableType(type, first.location)
      ? { type, location: first.location }
      : undefined;
  }

  private applicable(def: SymbolDefinition, location: Location, args?: string[]): boolean {
    // Both properties and field declarators are captured as Property.
    if (!args) return def.type === 'Property';
    if (
      def.type !== 'Method' ||
      csharpArityCompatibility(def, { arity: args.length }) !== 'compatible'
    )
      return false;
    const params = def.declaredParameterTypes ?? def.parameterTypes;
    // Prove ordinary applicability: an extension may win if the method
    // cannot take these arguments, even if it is the only method by this name.
    return args.every((arg, i) => {
      const param = params?.[i];
      if (!param || !this.stableType(arg, location)) return false;
      const rank = csharpConversionRank(arg, param, undefined, def.parameterTypeClasses?.[i]);
      return rank !== undefined && Number.isFinite(rank);
    });
  }

  private stableType(type: string, location: Location): boolean {
    if (isCsharpReservedTypeKeyword(type)) return true;
    // The ranker compares spellings. Only pass a class name when that spelling
    // identifies the same workspace type even in a different overload's file.
    if (!this.typeCounts.has(type) || this.aliases.has(type)) return false;
    return this.parts(type, location)?.length === this.typeCounts.get(type);
  }

  argumentType(expr: MemberExpression, at: Location): string | undefined {
    const value = this.resolve(expr, at);
    return value?.staticReceiver ? undefined : value?.type;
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
  const types = site.argumentTypes.map((type, i) => {
    const path = paths[i];
    return path ? (members.argumentType(path, at) ?? type) : type;
  });
  const fromMember = (i: number) => types[i] !== site.argumentTypes?.[i];
  if (!types.some((_, i) => fromMember(i))) return site;
  if (!types.some((t, i) => fromMember(i) && (t === 'int' || t === 'long'))) {
    return { ...site, argumentTypes: types };
  }
  const shapes = types.map((base, i): ParameterTypeClass => {
    if (!fromMember(i) && site.argumentTypeClasses?.[i]) return site.argumentTypeClasses[i];
    return { base, cv: fromMember(i) ? 'none' : 'unknown', indirection: 'value', pointerDepth: 0 };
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
