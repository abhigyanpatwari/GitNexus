import type { FunctionDefUse, ProgramPoint } from '../cfg/reaching-defs.js';
import type { FunctionCfg } from '../cfg/types.js';
import type { BarrierAliasAccess, BarrierPath, BarrierWrite } from './value-refinement.js';

function useKey(block: number, stmt: number, binding: number): string {
  return `${block}:${stmt}:${binding}`;
}

interface AliasOrigins {
  definitions: Map<string, Set<string>>;
  sources: Map<string, AliasSource[]>;
  /** Stores into each binding, which also apply to a binding that nothing in the function defines. */
  stores: Map<number, AliasSource[]>;
  values: Map<string, ValueOrigins | undefined>;
}

interface AliasSource {
  use: string;
  path: BarrierPath;
  targetProperty?: string | null;
  copiedExcept?: ReadonlySet<string>;
  reaches?: boolean;
  within?: boolean;
  store?: boolean;
}

/** Reaching definition → paths to possible values within that object. */
type ValueOrigins = Map<string, BarrierPath[]>;

const originsByDefUse = new WeakMap<FunctionDefUse, AliasOrigins>();

/** Link a use to the definitions that reach it, and each alias definition to its RHS use. */
function aliasSource(use: string, access?: BarrierAliasAccess): AliasSource {
  return {
    use,
    path: access?.path ?? [],
    targetProperty: access?.targetProperty,
    copiedExcept: access?.copiedExcept && new Set(access.copiedExcept),
    reaches: access?.reaches,
    within: access?.within,
  };
}

/**
 * Stores into a binding (`o.k = v`, `o.push(v)`) have no definition of it to hang off, so
 * they apply to every version of it, wherever in the function they stand.
 */
function storedSources(cfg: FunctionCfg): Map<number, AliasSource[]> {
  const stores = new Map<number, AliasSource[]>();
  for (const block of cfg.blocks) {
    for (const [stmt, statement] of (block.statements ?? []).entries()) {
      for (const [target, source, access] of statement?.refinement?.barrier?.aliases ?? []) {
        if (!access?.store) continue;
        const list = stores.get(target) ?? [];
        list.push(aliasSource(useKey(block.index, stmt, source), access));
        stores.set(target, list);
      }
    }
  }
  return stores;
}

function aliasOrigins(cfg: FunctionCfg, defUse: FunctionDefUse): AliasOrigins {
  const cached = originsByDefUse.get(defUse);
  if (cached) return cached;
  const stores = storedSources(cfg);
  const origins: AliasOrigins = {
    definitions: new Map(),
    sources: new Map(),
    stores,
    values: new Map(),
  };
  for (const { bindingIdx, def, use } of defUse.facts) {
    const target = useKey(use.blockIndex, use.stmtIndex, bindingIdx);
    const version = useKey(def.blockIndex, def.stmtIndex, bindingIdx);
    const definitions = origins.definitions.get(target) ?? new Set<string>();
    definitions.add(version);
    origins.definitions.set(target, definitions);
    if (origins.sources.has(version)) continue;
    const aliases =
      cfg.blocks[def.blockIndex]?.statements?.[def.stmtIndex]?.refinement?.barrier?.aliases ?? [];
    origins.sources.set(version, [
      ...aliases
        .filter(([a, , access]) => a === bindingIdx && !access?.store)
        .map(([, source, access]) =>
          aliasSource(useKey(def.blockIndex, def.stmtIndex, source), access),
        ),
      ...(stores.get(bindingIdx) ?? []),
    ]);
  }
  originsByDefUse.set(defUse, origins);
  return origins;
}

/** The paths in the source that a read of `path` through this alias may resolve to. */
function copiedValues(source: AliasSource, path: BarrierPath): BarrierPath[] {
  const slot = path[0];
  let rest = path;
  if (source.targetProperty !== undefined) {
    // Reading the target itself is not reading the value one of its slots holds.
    if (slot === undefined) return [];
    if (source.targetProperty !== null && slot !== null && slot !== source.targetProperty)
      return [];
    rest = path.slice(1);
  } else if (
    // The new object owns its slots. Only reading a copied slot reaches a shared value.
    source.copiedExcept &&
    (slot === undefined || (slot !== null && source.copiedExcept.has(slot)))
  )
    return [];
  if (!source.reaches) return [[...source.path, ...rest]];
  // The value may hold the source at any depth, so any leading part of the read is the walk
  // to it. It may also lie inside the source, as an element a call picks out of it.
  const holding = Array.from({ length: rest.length + 1 }, (_, i) => [
    ...source.path,
    ...rest.slice(i),
  ]);
  if (!source.within) return holding;
  const inside = Array.from({ length: INSIDE_DEPTH }, (_, i) => [
    ...source.path,
    ...new Array<null>(i + 1).fill(null),
    ...rest,
  ]);
  return [...holding, ...inside];
}

/**
 * A binding that nothing in the function defines (a global, an import, a captured
 * variable) has one value for all its uses.
 */
function externalVersion(use: string): string {
  return `external:${use.slice(use.lastIndexOf(':') + 1)}`;
}

function externalSources(origins: AliasOrigins, version: string): AliasSource[] {
  return version.startsWith('external:')
    ? (origins.stores.get(Number(version.slice('external:'.length))) ?? [])
    : [];
}

/** What a read of `path` from one version of a binding goes on to read through its aliases. */
function readThrough(
  origins: AliasOrigins,
  def: string,
  path: BarrierPath,
): { use: string; path: BarrierPath }[] {
  const sources = origins.sources.get(def) ?? externalSources(origins, def);
  return sources.flatMap((source) =>
    copiedValues(source, path).map((next) => ({ use: source.use, path: next })),
  );
}

function traceValue(
  origins: AliasOrigins,
  use: string,
  path: BarrierPath,
): ValueOrigins | undefined {
  const values: ValueOrigins = new Map();
  const stack = [{ use, path }];
  const seen = new Set<string>();
  for (let ref = stack.pop(); ref; ref = stack.pop()) {
    const key = JSON.stringify([ref.use, ref.path]);
    if (seen.has(key)) continue;
    // A loop may keep loading a child of its previous value. Unresolved identity
    // prevents suppression when such a walk exceeds the per-value budget.
    if (ref.path.length > 64 || seen.size >= 1024) return undefined;
    seen.add(key);
    for (const def of origins.definitions.get(ref.use) ?? [externalVersion(ref.use)]) {
      const paths = values.get(def) ?? [];
      paths.push(ref.path);
      values.set(def, paths);
      for (const next of readThrough(origins, def, ref.path)) stack.push(next);
    }
  }
  return values;
}

function valueOrigins(
  origins: AliasOrigins,
  use: string,
  path: BarrierPath,
): ValueOrigins | undefined {
  const key = JSON.stringify([use, path]);
  if (!origins.values.has(key)) origins.values.set(key, traceValue(origins, use, path));
  return origins.values.get(key);
}

function overlaps(left: BarrierPath, right: BarrierPath, includeChildren: boolean): boolean {
  if (left.length > right.length || (!includeChildren && left.length !== right.length))
    return false;
  return left.every((slot, i) => slot === null || right[i] === null || slot === right[i]);
}

function sharesValue(
  checked: ValueOrigins | undefined,
  owner: ValueOrigins | undefined,
  includeChildren = false,
): boolean {
  if (!checked || !owner) return true;
  for (const [def, paths] of checked) {
    const others = owner.get(def);
    if (
      others &&
      paths.some((path) => others.some((other) => overlaps(path, other, includeChildren)))
    )
      return true;
  }
  return false;
}

interface CheckedMember {
  controllerBlock: number;
  statementIndex: number;
  subjectBinding: number;
  /** The validated member; absent when the binding's own value was validated. */
  subjectProperty?: string;
}

/** Where the checked value lies below its binding: the validated member, or the binding itself. */
function valuePath(subject: CheckedMember): BarrierPath {
  return subject.subjectProperty === undefined ? [] : [subject.subjectProperty];
}

function aliasesSubject(
  origins: AliasOrigins,
  key: string,
  subject: CheckedMember,
  write: BarrierWrite,
): boolean {
  const checked = useKey(subject.controllerBlock, subject.statementIndex, subject.subjectBinding);
  const path = [write.property ?? null, ...(write.tail ?? [])];
  const slot = path.at(-1) ?? null;
  const owner = valueOrigins(origins, key, path.slice(0, -1));
  // Replacing the member changes what is read; the binding's own value has no slot to replace.
  if (
    subject.subjectProperty !== undefined &&
    (slot === null || slot === subject.subjectProperty) &&
    sharesValue(valueOrigins(origins, checked, []), owner)
  )
    return true;
  // A mutation inside the checked value can also change the next observed value.
  return sharesValue(valueOrigins(origins, checked, valuePath(subject)), owner, true);
}

/** Slot levels below an `inside` write's object that are followed for objects it can reach. */
const INSIDE_DEPTH = 2;

/**
 * Whether a write below an object can change the checked holder: the holder is that
 * object or lies below it, as reached through the object itself or the values in its
 * slots. A slot level is not a write to its object's own slot, so a checked member
 * read straight off the container is not changed by it.
 */
function reachesHolder(
  origins: AliasOrigins,
  key: string,
  subject: CheckedMember,
  write: BarrierWrite,
): boolean {
  const holder = valueOrigins(
    origins,
    useKey(subject.controllerBlock, subject.statementIndex, subject.subjectBinding),
    valuePath(subject),
  );
  let path: BarrierPath = [write.property ?? null, ...(write.tail ?? [])];
  for (let depth = 0; depth <= INSIDE_DEPTH; depth++) {
    if (sharesValue(valueOrigins(origins, key, path), holder, true)) return true;
    path = [...path, null];
  }
  return false;
}

/** Whether one write, made by statement `stmt` of `block`, can change the checked value. */
function writeChangesSubject(
  cfg: FunctionCfg,
  defUse: FunctionDefUse,
  at: { block: number; stmt: number },
  subject: CheckedMember,
  write: BarrierWrite,
): boolean {
  const key = useKey(at.block, at.stmt, write.binding);
  if (write.inside) return reachesHolder(aliasOrigins(cfg, defUse), key, subject, write);
  if (
    write.binding === subject.subjectBinding &&
    (subject.subjectProperty === undefined ||
      write.property === undefined ||
      write.property === subject.subjectProperty)
  )
    return true;
  return aliasesSubject(aliasOrigins(cfg, defUse), key, subject, write);
}

export function blockWritesCheckedMember(
  cfg: FunctionCfg,
  defUse: FunctionDefUse,
  block: number,
  subject: CheckedMember,
  sink: ProgramPoint,
  sinkEnd: number,
  reenters: boolean,
): boolean {
  const statements = cfg.blocks[block]?.statements ?? [];
  const firstPass = block === sink.blockIndex && !reenters;
  const limit = firstPass ? sink.stmtIndex + 1 : statements.length;
  for (let stmt = 0; stmt < limit; stmt++) {
    const cutoff = firstPass && stmt === sink.stmtIndex ? sinkEnd : Infinity;
    const writes = statements[stmt]?.refinement?.barrier?.writes;
    if (
      writes?.some(
        (write) =>
          write.end < cutoff && writeChangesSubject(cfg, defUse, { block, stmt }, subject, write),
      )
    )
      return true;
  }
  return false;
}
