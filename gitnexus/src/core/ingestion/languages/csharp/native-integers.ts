import {
  CLASS_KINDS,
  type ParameterTypeClass,
  type ParsedFile,
  type ScopeId,
  type SymbolDefinition,
} from 'gitnexus-shared';
import { canonicalName } from './identifiers.js';
import { unclaimedCsharpContextualType } from './qualified-type-names.js';

const RUNTIME_TYPES = new Map([
  ['nint', 'System.IntPtr'],
  ['nuint', 'System.UIntPtr'],
]);

export function isNativeInteger(type: string): boolean {
  return RUNTIME_TYPES.has(type);
}

/** Preserve a proven contextual keyword when ranking ordinary overloads. */
export function nativeArgumentShape(type: string): ParameterTypeClass | undefined {
  const base = RUNTIME_TYPES.get(type.replace(/\?$/u, ''));
  return base ? { base, cv: 'none', indirection: 'value', pointerDepth: 0 } : undefined;
}

export function hasBuiltinParameterIdentity(type: string, shape?: ParameterTypeClass): boolean {
  const native = RUNTIME_TYPES.get(type);
  return native === undefined || shape?.base === native;
}

function nativeParameter(type: string): string | undefined {
  return /^(nuint|nint)(?:\?|\[\])*$/u.exec(type)?.[1];
}

function collectNativeShadows(file: ParsedFile, shadowed: Set<string>): void {
  const record = (spelling: string) => {
    const name = canonicalName(spelling);
    if (isNativeInteger(name)) shadowed.add(name);
  };
  for (const directive of file.parsedImports) {
    if (directive.kind === 'alias') record(directive.localName);
  }
  for (const def of file.localDefs) {
    if (def.qualifiedName && CLASS_KINDS.includes(def.type))
      record(def.qualifiedName.slice(def.qualifiedName.lastIndexOf('.') + 1));
    for (const t of def.typeParameters ?? []) record(t.name);
  }
}

type NativeSite = { file: ParsedFile; def: SymbolDefinition; scope?: ScopeId };

function nativeSites(file: ParsedFile): NativeSite[] {
  const defs = file.localDefs.filter((d) =>
    (d.declaredParameterTypes ?? d.parameterTypes)?.some(nativeParameter),
  );
  if (!defs.length) return [];
  const scopes = new Map<string, ScopeId>();
  for (const scope of file.scopes) {
    for (const def of scope.ownedDefs) scopes.set(def.nodeId, scope.id);
  }
  return defs.map((def) => ({ file, def, scope: scopes.get(def.nodeId) }));
}

function nativeIdentity(
  name: string,
  site: NativeSite,
  files: readonly ParsedFile[],
  config: unknown,
  claims: ReadonlySet<string>,
  contents: ReadonlyMap<string, string>,
): string | undefined {
  if (!claims.has(name)) return RUNTIME_TYPES.get(name);
  if (site.def.typeParameters?.some((t) => canonicalName(t.name) === name)) return undefined;
  return unclaimedCsharpContextualType(name, site.file, site.scope, files, config, contents)
    ? RUNTIME_TYPES.get(name)
    : undefined;
}

/** Resolve native integer aliases in the scope that declares each parameter. */
export function markNativeIntegerParameters(
  files: readonly ParsedFile[],
  config: unknown,
  contents: ReadonlyMap<string, string>,
): void {
  const candidates = files.flatMap(nativeSites);
  if (!candidates.length) return;
  const claims = new Set<string>();
  for (const file of files) collectNativeShadows(file, claims);
  for (const site of candidates) {
    const def = site.def;
    const params = def.declaredParameterTypes ?? def.parameterTypes ?? [];
    def.parameterTypeClasses = params.map((type, i) => {
      const name = nativeParameter(type);
      const shape = def.parameterTypeClasses?.[i] ?? {
        base: type,
        cv: 'unknown',
        indirection: 'unknown',
        pointerDepth: 0,
      };
      if (!name) return shape;
      return {
        ...shape,
        base: nativeIdentity(name, site, files, config, claims, contents) ?? type,
      };
    });
  }
}
