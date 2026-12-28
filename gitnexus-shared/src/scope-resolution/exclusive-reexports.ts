/** Compute each module's public names from its local and forwarded declarations. */
import type { SymbolDefinition } from './symbol-definition.js';
import type { ImportEdge, ParsedImport } from './types.js';

export interface PublishedExport {
  readonly bindingKey?: string;
  readonly def: SymbolDefinition;
  readonly via: readonly string[];
  readonly typeOnly?: true;
  readonly namespaceTargetFile?: string;
}

interface AmbiguousExport {
  readonly candidates: readonly [PublishedExport, PublishedExport];
  readonly typeOnly?: true;
}

/** An opaque export can hide one known binding without proving a collision. */
interface UnresolvedExport {
  readonly candidates: readonly [] | readonly [PublishedExport];
  readonly typeOnly?: true;
}

type ExportState = PublishedExport | AmbiguousExport | UnresolvedExport;
type Exports = ReadonlyMap<string, SymbolDefinition>;

export interface ExclusiveModuleExports {
  get(file: string, name: string): PublishedExport | undefined;
  isReexported(file: string, name: string): boolean;
  values(file: string): Exports;
  readonly ambiguities: ReadonlyArray<{
    readonly filePath: string;
    readonly name: string;
    /** Up to two distinct declaration IDs. Separate bindings can refer to one declaration. */
    readonly candidateDefIds: readonly string[];
  }>;
}

interface ExportDraft {
  readonly source: ParsedImport;
  readonly targetFile: string | null;
  readonly base: Pick<ImportEdge, 'kind' | 'typeOnly'>;
}

interface Forwarding {
  readonly bindingKey?: string;
  readonly file: string;
  readonly typeOnly?: true;
}

interface NamedForwarding extends Forwarding {
  readonly exported: string;
}

const EMPTY_VIA: readonly string[] = Object.freeze([]);
const EMPTY_EXPORTS: Exports = new Map();
function compareCodeUnits(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function getOrCreate<K, V>(map: Map<K, V>, key: K, create: () => V): V {
  const existing = map.get(key);
  if (existing !== undefined) return existing;
  const value = create();
  map.set(key, value);
  return value;
}

function isWeakVariable(state: ExportState, sameBinding = false): state is PublishedExport {
  return (
    !('candidates' in state) &&
    (sameBinding || !state.bindingKey) &&
    state.def.type === 'Variable' &&
    state.def.isExported === undefined
  );
}

function witnessesOf(state: ExportState): readonly PublishedExport[] {
  return 'candidates' in state ? state.candidates : [state];
}

function exportBindingKey(file: string, name: string): string {
  return JSON.stringify([file, name]);
}

function localBinding(
  file: string,
  name: string,
  def: SymbolDefinition,
  definitions: Exports,
): PublishedExport | undefined {
  if (def.typeOnlyExports?.includes(name)) return { def, via: EMPTY_VIA, typeOnly: true };
  const key = def.independentExport;
  if (key === undefined) return;
  const owner = definitions.get(key);
  if (owner?.independentExport !== key) return;
  // The initializer keeps its own named exports. A second declaration
  // identifying the same binding supplies additional names of the copy.
  if (key !== name && owner.nodeId === def.nodeId) return;
  return { def: owner, via: EMPTY_VIA, bindingKey: exportBindingKey(file, key) };
}

function identity(exported: PublishedExport): string {
  if (exported.bindingKey) return exported.bindingKey;
  return exported.namespaceTargetFile === undefined
    ? exported.def.nodeId
    : `namespace:${exported.namespaceTargetFile}`;
}

/** A copy keeps its identity when a longer path improves its declaration.
 * Equal weak claims choose a stable owner, even across repeated cycles. */
function preferredDeclaration(previous: PublishedExport, next: PublishedExport) {
  if (!isWeakVariable(previous, true)) return previous;
  if (!isWeakVariable(next, true)) return next;
  return compareCodeUnits(previous.def.nodeId, next.def.nodeId) <= 0 ? previous : next;
}

function merge(
  previous: ExportState | undefined,
  next: ExportState,
  conflictedCopies?: ReadonlySet<string>,
): ExportState {
  if (previous === undefined) return next;
  if (!!previous.typeOnly !== !!next.typeOnly) return previous.typeOnly ? next : previous;
  if (
    !('candidates' in previous) &&
    !('candidates' in next) &&
    identity(previous) === identity(next)
  )
    return preferredDeclaration(previous, next);

  // A distinct independent binding is explicit, even if its initializer is weak.
  const weakPrevious = isWeakVariable(previous);
  const weakNext = isWeakVariable(next);
  if (weakPrevious && weakNext) return preferredDeclaration(previous, next);
  if (weakPrevious || weakNext) return weakPrevious ? next : previous;

  return mergeAmbiguity(previous, next, conflictedCopies);
}

/** A copied name can become ambiguous upstream. Prefer the source's
 * final declarations over an earlier weak value or copies of that value. */
function compareWitnesses(a: PublishedExport, b: PublishedExport): number {
  return (
    Number(isWeakVariable(a, true)) - Number(isWeakVariable(b, true)) ||
    Number(!!a.bindingKey) - Number(!!b.bindingKey) ||
    compareCodeUnits(identity(a), identity(b))
  );
}

function hasOpaqueExport(state: ExportState) {
  return 'candidates' in state && state.candidates.length < 2;
}

/** Keep two binding identities until their declarations have converged. */
function mergeAmbiguity(
  previous: ExportState,
  next: ExportState,
  conflictedCopies?: ReadonlySet<string>,
): ExportState {
  // Queued updates can deliver the same final state more than once.
  if (previous === next && !conflictedCopies) return previous;
  const witnesses = new Map<string, PublishedExport>();
  for (const value of [...witnessesOf(previous), ...witnessesOf(next)]) {
    const key = identity(value);
    const known = witnesses.get(key);
    witnesses.set(key, known ? preferredDeclaration(known, value) : value);
  }
  // A provisional copy can already be downstream when its source conflicts.
  // Prefer live witnesses, retaining two identities even in a cycle.
  const ranked = [...witnesses.values()].sort(compareWitnesses);
  const current =
    conflictedCopies &&
    ranked.filter((value) => !value.bindingKey || !conflictedCopies.has(value.bindingKey));
  // An opaque source may retract the copy's sole witness. The provisional
  // binding and that witness cannot prove a second, independent export.
  const candidates =
    current && (current.length >= 2 || hasOpaqueExport(previous) || hasOpaqueExport(next))
      ? current
      : ranked;
  const [first, fallback] = candidates;
  const second = candidates.find((value) => value.def.nodeId !== first.def.nodeId) ?? fallback;
  if (
    'candidates' in previous &&
    previous.candidates[0] === first &&
    previous.candidates[1] === second
  )
    return previous;
  if (!second) return { candidates: first ? [first] : [], typeOnly: previous.typeOnly };
  return { candidates: [first, second], typeOnly: previous.typeOnly };
}

/**
 * Compute the export surface for providers with exclusive wildcard exports.
 * Named exports reserve their names before any stars are followed. Resolve a
 * name to its terminal declaration or module object, so diamonds agree and
 * ambiguous origins propagate through cycles without selecting a winner.
 *
 * The queue sends changes only to directives that consume the name. A known
 * export can gain a value route or more precise ambiguity witnesses. Path construction is bounded by the caller's provenance limit.
 */
export function buildExclusiveModuleExports(
  locals: ReadonlyMap<string, Exports>,
  draftsByFile: ReadonlyMap<string, readonly ExportDraft[]>,
  excluded: ReadonlySet<string> | undefined,
  extendVia: (head: string, tail: readonly string[]) => readonly string[],
): ExclusiveModuleExports {
  const explicit = new Map<string, Set<string>>();
  const byStar = new Map<string, Forwarding[]>();
  const byName = new Map<string, Map<string, NamedForwarding[]>>();
  const states = new Map<string, Map<string, ExportState>>();
  const changes: Array<readonly [string, string]> = [];
  let conflictedCopies: Set<string> | undefined;

  const read = (file: string, name: string): ExportState | undefined => {
    const state = states.get(file)?.get(name);
    if (state !== undefined || explicit.get(file)?.has(name)) return state;
    const def = locals.get(file)?.get(name);
    return def === undefined ? undefined : { def, via: EMPTY_VIA };
  };
  const publish = (file: string, name: string, next: ExportState) => {
    const names = getOrCreate(states, file, () => new Map<string, ExportState>());
    const previous = names.get(name);
    const picked = merge(previous, next, conflictedCopies);
    if (picked === previous) return;
    names.set(name, picked);
    if (byStar.has(file) || byName.get(file)?.has(name)) changes.push([file, name]);
  };

  const namespaceSeeds: Array<readonly [string, string, PublishedExport]> = [];
  function registerDraft(file: string, { source, targetFile, base }: ExportDraft): void {
    const typeOnly = base.typeOnly || undefined;
    if (source.kind === 'wildcard' && source.reexportsName !== false) {
      if (targetFile !== null && targetFile !== file && locals.has(targetFile)) {
        getOrCreate(byStar, targetFile, () => []).push({ file, typeOnly });
      }
      return;
    }
    const namespace = source.kind === 'namespace' && source.exportsOnly === true;
    const named =
      base.kind !== 'namespace' &&
      (source.kind === 'reexport' ||
        ((source.kind === 'named' || source.kind === 'alias') && source.reexportsName === true));
    if (!namespace && !named) return;
    const exported = source.localName;
    getOrCreate(explicit, file, () => new Set<string>()).add(exported);
    if (targetFile === null || !locals.has(targetFile)) return;
    const bindingKey = source.createsExportBinding ? exportBindingKey(file, exported) : undefined;
    if (namespace) {
      const def = locals.get(file)?.get(exported);
      if (def?.type === 'Namespace') {
        namespaceSeeds.push([
          file,
          exported,
          { def, via: [targetFile], namespaceTargetFile: targetFile, typeOnly, bindingKey },
        ]);
      }
      return;
    }
    const names = getOrCreate(byName, targetFile, () => new Map<string, NamedForwarding[]>());
    getOrCreate(names, source.importedName, () => []).push({
      file,
      exported,
      typeOnly,
      bindingKey,
    });
  }

  for (const [file, drafts] of draftsByFile) {
    for (const draft of drafts) registerDraft(file, draft);
  }

  function seedExplicitExports(): void {
    // Reserve explicit local bindings before propagating stars. Independent
    // bindings preserve the value's declaration for calls and get their own
    // identity for conflicts, just like expressions initialized by imports.
    for (const [file, definitions] of locals) {
      for (const [name, def] of definitions) {
        const binding = localBinding(file, name, def, definitions);
        if (!binding) continue;
        getOrCreate(explicit, file, () => new Set<string>()).add(name);
        publish(file, name, binding);
      }
    }
    for (const [file, name, seed] of namespaceSeeds) publish(file, name, seed);
  }

  function queueLocalExports(): void {
    for (const file of new Set([...byStar.keys(), ...byName.keys()])) {
      const namedReads = byName.get(file);
      for (const name of byStar.has(file)
        ? (locals.get(file)?.keys() ?? [])
        : (namedReads?.keys() ?? [])) {
        if (locals.get(file)?.has(name) && !explicit.get(file)?.has(name))
          changes.push([file, name]);
      }
    }
  }

  // A name excluded from stars can only come from a local or an explicit
  // forward. A request for an opaque expression still reserves its new
  // spelling, even when we cannot publish a declaration for that value.
  function reserveUnresolvedForwards() {
    if (!excluded?.size) return;
    for (const [file, names] of byName) {
      for (const name of excluded) {
        const readers = names.get(name);
        if (!readers || locals.get(file)?.has(name) || explicit.get(file)?.has(name)) continue;
        for (const reader of readers)
          publish(reader.file, reader.exported, { candidates: [], typeOnly: reader.typeOnly });
      }
    }
  }

  seedExplicitExports();
  reserveUnresolvedForwards();
  queueLocalExports();
  function forwardName(source: string, name: string): void {
    const state = read(source, name);
    if (state === undefined) return;
    // All readers share the same terminal declaration and provenance.
    const forwarded =
      'candidates' in state
        ? state
        : { ...state, via: extendVia(source, state.via), typeOnly: state.typeOnly };
    const deliver = (reader: Forwarding, exported: string) => {
      let next = forwarded;
      if (reader.typeOnly && !forwarded.typeOnly) next = { ...next, typeOnly: true };
      if (reader.bindingKey) {
        if ('candidates' in next) {
          conflictedCopies ??= new Set();
          conflictedCopies.add(reader.bindingKey);
        } else {
          conflictedCopies?.delete(reader.bindingKey);
          next = { ...next, bindingKey: reader.bindingKey };
        }
      }
      publish(reader.file, exported, next);
    };
    for (const reader of byName.get(source)?.get(name) ?? []) deliver(reader, reader.exported);
    if (excluded?.has(name)) return;
    for (const reader of byStar.get(source) ?? []) {
      if (explicit.get(reader.file)?.has(name) || locals.get(reader.file)?.has(name)) continue;
      deliver(reader, name);
    }
  }

  // Publishing can append more names to the live queue during iteration.
  for (const [source, name] of changes) forwardName(source, name);

  const values = new Map<string, Exports>();
  const valuesFor = (file: string): Exports => {
    const own = locals.get(file) ?? EMPTY_EXPORTS;
    const forwarded = states.get(file);
    const reserved = explicit.get(file);
    if (forwarded === undefined && reserved === undefined) return own;
    const exports = values.get(file);
    if (exports !== undefined) return exports;
    const published = new Map(own);
    for (const name of reserved ?? []) published.delete(name);
    for (const [name, state] of forwarded ?? []) {
      if ('candidates' in state || state.typeOnly) continue;
      published.set(name, state.def);
    }
    values.set(file, published);
    return published;
  };

  return {
    get(file, name) {
      const state = read(file, name);
      return state === undefined || 'candidates' in state ? undefined : state;
    },
    values: valuesFor,
    isReexported(file, name) {
      return explicit.get(file)?.has(name) === true || states.get(file)?.has(name) === true;
    },
    ambiguities: collectAmbiguities(states, explicit),
  };
}

function collectAmbiguities(
  states: ReadonlyMap<string, ReadonlyMap<string, ExportState>>,
  explicit: ReadonlyMap<string, ReadonlySet<string>>,
): ExclusiveModuleExports['ambiguities'] {
  const ambiguities: ExclusiveModuleExports['ambiguities'][number][] = [];
  for (const [filePath, names] of states) {
    for (const [name, state] of names) {
      if (
        'candidates' in state &&
        state.candidates.length === 2 &&
        !explicit.get(filePath)?.has(name)
      ) {
        ambiguities.push({
          filePath,
          name,
          candidateDefIds: [...new Set(state.candidates.map(({ def }) => def.nodeId))].sort(
            compareCodeUnits,
          ),
        });
      }
    }
  }
  ambiguities.sort(
    (a, b) => compareCodeUnits(a.filePath, b.filePath) || compareCodeUnits(a.name, b.name),
  );

  return ambiguities;
}
