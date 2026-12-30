/**
 * Last-resort property resolution by UNIQUE NAME (A1/A5).
 *
 * Idiomatic JS reads configuration off a plain object whose receiver cannot be
 * typed — an options bag passed as a parameter, a destructured handle, an
 * imported literal. The precise passes resolve none of those, so a field read
 * and written across a live code path produced no `ACCESSES` edge at all and
 * "who reads this setting?" answered a confident zero.
 *
 * This pass runs AFTER every precise pass and only sees what they left behind.
 * For each still-unresolved read/write site it asks one question: does exactly
 * ONE `Property` node in the graph carry this name? If so the read almost
 * certainly means it, and an edge is emitted at REDUCED CONFIDENCE with a
 * reason that names the inference. If two or more carry the name, nothing is
 * emitted — a guess between them would be a coin flip, and a wrong edge in the
 * pre-edit safety gate is worse than a missing one.
 *
 * Why uniqueness is the right gate: the names this recovers are the ones worth
 * recovering. Distinctive domain fields (`exitMinAtrMult`, `bookNotionalUsdt`)
 * are unique in a repo and resolve; generic keys (`id`, `name`, `data`) are not
 * and are skipped, which is exactly where name matching would over-connect.
 * That is the `fieldFallbackOnMethodLookup` trade this codebase already accepts
 * for dynamic languages, bounded so it cannot fire on the ambiguous majority.
 *
 * Confidence is 0.5 — the same tier the 3-tier import resolver assigns its
 * global fallback, because this is the same kind of claim: a name matched
 * workspace-wide with no scope evidence behind it.
 *
 * ── R2: workspace uniqueness is too blunt on its own ────────────────────────
 *
 * Measured on the repo this pass was written for: `exitMinAtrMult` has 26
 * `Property` definitions — 16 of them in one-off `scripts/`, 7 in the frontend,
 * one in a test, and exactly ONE in the backend that actually reads it. Strict
 * uniqueness declined every backend read because research scripts the backend
 * has no relationship with each carry a same-named key. The gate was not
 * wrong, it was scope-blind: it compared against the whole workspace when the
 * reader can only plausibly mean something it can SEE.
 *
 * So a name with several definitions is now narrowed before being abandoned:
 *   Tier 1 — a definition in the READING FILE itself.
 *   Tier 2 — a definition in a file the reading file DIRECTLY IMPORTS.
 * Exactly one survivor at the first non-empty tier resolves; anything else is
 * still refused. Narrowing uses the finalized import graph, so it is real
 * evidence rather than a path-shape heuristic, and it is language-neutral.
 *
 * A tier that finds SEVERAL candidates stops the walk instead of falling
 * through to the next one. Two same-named keys in the reading file mean the
 * read is genuinely ambiguous where the reader is standing; reaching past them
 * to an imported file would answer a question the local evidence already
 * contradicts.
 *
 * Confidence stays 0.5 for every tier. Narrowing improves which candidate is
 * chosen, not the kind of claim being made — it is still a name match, and the
 * round-1 contract is that a consumer filtering on confidence can drop all
 * name inference without dropping scope-resolved edges. The reason string
 * records which tier fired.
 *
 * WHY GRAPH NODES, NOT SCOPE DEFS: an object-literal key mints a `Property`
 * NODE (parse query) but no scope-resolution DEF, so `scope.bindings` and
 * `localDefs` are both empty for exactly the population this pass exists to
 * serve. Indexing the graph is therefore not a shortcut — it is the only place
 * these symbols exist. It also means the pass emits straight to the graph
 * rather than through `tryEmitEdge`, whose target side takes a def.
 */

import { skipsReferenceSite } from '../reference-site-skip.js';
import type { ImportVisibility, ParsedFile, ReferenceSite, ScopeId } from 'gitnexus-shared';
import { compareCodeUnits } from '../../../../lib/utils.js';
import type { KnowledgeGraph } from '../../../graph/types.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { GraphNodeLookup } from '../graph-bridge/node-lookup.js';
import { resolveCallerGraphId } from '../graph-bridge/ids.js';
import { referenceEdgeKey } from '../graph-bridge/edges.js';
import { callableFlowSiteKey } from './callable-value-flow.js';
import { isTestFile } from '../../entry-point-scoring.js';
import { answeredSiteKey } from '../resolution-outcome.js';
import { EdgeConfidence, getLanguageFromFilename } from 'gitnexus-shared';

/** Language a definition lives in, for reporting which anchor a reader cannot reach. */
function languageOf(filePath: string): string {
  return getLanguageFromFilename(filePath) ?? 'unknown';
}

/**
 * Confidence for a workspace-unique name match. Deliberately the global tier's
 * 0.5 and not the 0.85 default: a consumer filtering on confidence must be able
 * to drop these without dropping scope-resolved edges.
 */
const UNIQUE_NAME_CONFIDENCE = EdgeConfidence.uniquePropertyName;

const EDGE_REASON = 'scope-resolution: unique-name property';

/**
 * Most candidates any one name will keep for narrowing. A name carried by more
 * definitions than this is a generic key (`id`, `type`, `value`) that no tier
 * is going to disambiguate, so the candidate list is dropped and the name is
 * treated as ambiguous outright. This is what keeps the index from
 * materializing a long array per generic key in a large repo — the concern
 * that made the original implementation store a sentinel instead of a list.
 */
const MAX_TRACKED_CANDIDATES = 32;

/** Sentinel for "too many nodes carry this name to narrow" — never resolved. */
const OVERSATURATED = null;

interface PropertyCandidate {
  readonly id: string;
  readonly filePath: string;
  /**
   * True when this definition is the RETURN SHAPE of a function (R3-4) rather
   * than a declared surface — a named object literal, a class field, an
   * interface or alias member.
   *
   * Return shapes are the weaker anchor and are ranked below declared ones, so
   * adding them cannot change an answer that already resolved. That is what
   * reconciles this with R2-1b, which deliberately modelled returned keys as
   * WRITES to avoid adding same-named competitors to narrowing: they are
   * definitions now, but they never outrank a real declaration, so the
   * competitor problem it was avoiding does not come back.
   */
  readonly fromReturnShape: boolean;
  /**
   * True when every `HAS_PROPERTY` owner of this node is an `Enum`. A provider
   * that sets `excludeEnumMembersFromNameFallback` skips these (#4216).
   */
  readonly enumMember: boolean;
}

/**
 * The only part of the finalized scope model this pass reads. Narrowed to a
 * structural type so the pass does not depend on the full finalize result.
 */
interface FinalizedImportView {
  readonly imports: ImportVisibility;
}

/** The files one file imports. Only membership is ever asked. */
interface ImportedFiles {
  has(filePath: string): boolean;
}

/** Most distinct names reported back; enough to act on, bounded for logs. */
const MAX_REPORTED_AMBIGUOUS_NAMES = 25;

/** Keep the lexically first names without sorting the entire diagnostic population. */
function firstReportedNames(names: Iterable<string>): string[] {
  const sample: string[] = [];
  for (const name of names) {
    sample.push(name);
    // A name outside the first 25 in this batch cannot enter the global first 25.
    if (sample.length === 2 * MAX_REPORTED_AMBIGUOUS_NAMES) {
      sample.sort(compareCodeUnits);
      sample.length = MAX_REPORTED_AMBIGUOUS_NAMES;
    }
  }
  sample.sort(compareCodeUnits);
  return sample.slice(0, MAX_REPORTED_AMBIGUOUS_NAMES);
}

export interface UniqueNamePropertyStats {
  /** Edges emitted from a name match at any tier. */
  readonly emitted: number;
  /**
   * Sites skipped because the name could not be narrowed to one definition,
   * so a match would have been a coin flip. Reported rather than silently
   * dropped: this is the population a receiver-typing improvement would
   * convert into precise edges.
   */
  readonly ambiguous: number;
  /**
   * Of {@link emitted}, how many needed scope narrowing — the name carried
   * several definitions and same-file or direct-import evidence picked one.
   * Strict workspace uniqueness would have refused every one of these.
   */
  readonly narrowed: number;
  /**
   * The distinct names behind {@link ambiguous}, capped. A bare count says a
   * gap exists; the names say WHICH fields are unanswerable, which is the
   * difference between a metric and something a reader can act on.
   */
  readonly ambiguousNames: readonly string[];
  /**
   * Read/write sites whose name IS defined in the workspace, but only in
   * ANOTHER language — so per-language inference correctly declined, and the
   * caller got an empty result byte-identical to "this field is unused".
   *
   * Keeping this separate from {@link ambiguous} matters: ambiguity means the
   * analyzer saw several candidates and refused to choose, while this means it
   * saw candidates it was not allowed to consider. The remedies differ — one
   * wants better receiver typing, the other wants an anchor in this language
   * (or a text search) — so collapsing them would tell a reader the wrong thing
   * to do.
   */
  readonly crossLanguageOnly: number;
  /**
   * The distinct names behind {@link crossLanguageOnly}, capped, each with the
   * languages its definitions actually live in. That is the actionable half:
   * "wickRatio is defined only in TypeScript" tells a reader why their
   * JavaScript query came back empty and what to do about it.
   */
  readonly crossLanguageOnlyNames: readonly {
    readonly name: string;
    readonly languages: string[];
  }[];
}

function enumOnlyPropertyIds(graph: KnowledgeGraph): Set<string> {
  // Enum-owned members. An id another owner also claims stays out of this set:
  // that owner's field is a real candidate.
  const enumMembers = new Set<string>();
  const otherMembers = new Set<string>();
  for (const rel of graph.iterRelationshipsByType('HAS_PROPERTY')) {
    const owners = graph.getNode(rel.sourceId)?.label === 'Enum' ? enumMembers : otherMembers;
    owners.add(rel.targetId);
  }
  for (const id of otherMembers) enumMembers.delete(id);
  return enumMembers;
}

/**
 * Every `Property` node in the graph, grouped by name.
 *
 * WHOLE-GRAPH AND LANGUAGE-AGNOSTIC, so it is built ONCE by the caller and
 * shared across every language pass — the same treatment `sharedNodeLookup` and
 * `sharedFnNodeIndex` already get in `phase.ts`, and for the same reason: a
 * per-language rebuild scans every node in the repo N times, and on a large
 * repo a small language's full copy overlaps the next language's.
 *
 * Deliberately NOT capped here. The cap belongs after the language filter (see
 * {@link candidatesForLanguage}) — a name carried by forty properties across a
 * polyglot monorepo but only two in the language being resolved is answerable,
 * and capping globally would refuse it. One entry per Property node is the same
 * order as the node-lookup map built beside it.
 */
export type PropertyNameIndex = ReadonlyMap<string, readonly PropertyCandidate[]>;

export function buildPropertyNameIndex(graph: KnowledgeGraph): PropertyNameIndex {
  const byName = new Map<string, PropertyCandidate[]>();
  const enumMembers = enumOnlyPropertyIds(graph);
  // A node's id fixes its name, so one id set stands in for a per-name scan.
  const indexed = new Set<string>();
  for (const node of graph.iterNodes()) {
    if (node.label !== 'Property') continue;
    const name = node.properties.name;
    if (typeof name !== 'string' || name.length === 0) continue;
    const filePath = node.properties.filePath;
    if (typeof filePath !== 'string') continue;
    if (indexed.has(node.id)) continue;
    indexed.add(node.id);
    const candidate: PropertyCandidate = {
      id: node.id,
      filePath,
      fromReturnShape: node.properties.fromReturnShape === true,
      enumMember: enumMembers.has(node.id),
    };
    const existing = byName.get(name);
    if (existing === undefined) byName.set(name, [candidate]);
    else existing.push(candidate);
  }
  return byName;
}

/**
 * The candidates a read in THIS language may consider, or {@link OVERSATURATED}
 * when there are too many to disambiguate.
 *
 * SAME LANGUAGE ONLY. The graph is shared across every language in the repo, and
 * `fieldFallbackOnMethodLookup` only decides whether this pass RUNS for a
 * language — it never restricted which nodes could be TARGETS. So a Java backend
 * declaring `private int loyaltyPoints` was the unique carrier of that name, and
 * a JS frontend writing `cfg.loyaltyPoints` on an untyped parameter got an edge
 * to it: no owner, file, or language evidence, and inference across a language
 * boundary that has no call path at all. The confidence tier does not save it,
 * since `minConfidence` defaults to 0.
 *
 * `parsedFiles` is exactly this language's file set, so matching on it is a
 * precise restriction rather than a heuristic — no node property needed.
 *
 * The cap is applied HERE, to the filtered set, so it means what it says: this
 * many same-named keys IN THE LANGUAGE BEING RESOLVED is a generic name no tier
 * can disambiguate.
 */
function candidatesForLanguage(
  all: readonly PropertyCandidate[],
  ownFilePaths: ReadonlySet<string>,
): readonly PropertyCandidate[] | null | undefined {
  const mine: PropertyCandidate[] = [];
  for (const candidate of all) {
    if (!ownFilePaths.has(candidate.filePath)) continue;
    if (mine.length >= MAX_TRACKED_CANDIDATES) return OVERSATURATED;
    mine.push(candidate);
  }
  // Three outcomes, and they are not interchangeable: `undefined` means no
  // property of this name exists in this language (nothing to say HERE, though
  // see `crossLanguageAnchors` for why the CALLER still needs to know), `null`
  // means too many to choose between (reportable), and a list means proceed to
  // narrowing.
  return mine.length === 0 ? undefined : mine;
}

/**
 * Classify each name once for this language pass. The shared index is read-only;
 * enum policy and the language's file set stay fixed across all its read sites.
 * Import visibility and same-file preference still depend on the reader.
 */
function languageCandidateLookup(ownFilePaths: ReadonlySet<string>, excludeEnumMembers: boolean) {
  interface Classification {
    candidates: ReturnType<typeof candidatesForLanguage>;
    foreignLanguages?: Set<string>;
  }
  const cache = new WeakMap<readonly PropertyCandidate[], Classification>();
  return (indexed: readonly PropertyCandidate[]): Classification => {
    const cached = cache.get(indexed);
    if (cached !== undefined) return cached;
    const eligible = excludeEnumMembers
      ? indexed.filter((candidate) => !candidate.enumMember)
      : indexed;
    const candidates = candidatesForLanguage(eligible, ownFilePaths);
    const classification: Classification = { candidates };
    if (candidates === undefined && eligible.length > 0) {
      classification.foreignLanguages = new Set(
        eligible.map((candidate) => languageOf(candidate.filePath)),
      );
    }
    cache.set(indexed, classification);
    return classification;
  };
}

/**
 * Which files each file directly imports, from the FINALIZED import graph.
 *
 * Asked through `finalized.imports` rather than the raw per-scope edges because
 * only the finalized form has `targetFile` linked — pre-finalize the field is
 * still null for anything the resolver had to look up, which would silently
 * narrow every read to nothing.
 *
 * Returns a lookup: the imports of `readingFile`, or `undefined` when the file
 * imports no file but itself. A file's imports are those of every scope it
 * owns, so the answer joins the memberships of those scopes. Nothing is copied:
 * each scope's membership is the finalized model's own view.
 */
function directImportsByFile(
  indexes: ScopeResolutionIndexes,
  finalized: FinalizedImportView,
): (readingFile: string) => ImportedFiles | undefined {
  // Resolve each importing scope to its file by POINT LOOKUP on the scope tree,
  // not by walking `parsed.scopes`.
  //
  // The out-of-core seal replaces `emitParsedFiles` with a scope-STRIPPED copy —
  // `scopes: []` for every file — and that is the documented contract: after the
  // seal, scopes are reachable only via `scopeTree.getScope`. Building the map
  // from `parsed.scopes` therefore produced an EMPTY map under
  // `GITNEXUS_DISK_SCOPE_INDEX=1`, every `directImports` lookup returned
  // undefined, tier-2 narrowing died, and — worst of it — the loss was
  // misreported as `ambiguous`: "several candidates, refused to choose" when the
  // truth was "the evidence was discarded one function earlier". Same commit,
  // same repo, two different graphs depending on an env var.
  //
  // This is the SECOND consumer of `parsed.scopes` on this branch to hit the
  // seal. The first was hoisted above it; this one is converted to the point
  // lookup instead, which is stronger — there is no ordering left to get wrong.
  const scopesByFile = new Map<string, ScopeId[]>();
  for (const scopeId of finalized.imports.scopes()) {
    const fromFile = indexes.scopeTree.getScope(scopeId)?.filePath;
    if (fromFile === undefined) continue;
    const scopes = scopesByFile.get(fromFile);
    if (scopes === undefined) scopesByFile.set(fromFile, [scopeId]);
    else scopes.push(scopeId);
  }
  const byFile = new Map<string, ImportedFiles | undefined>();
  return (readingFile) => {
    if (byFile.has(readingFile)) return byFile.get(readingFile);
    const memberships = (scopesByFile.get(readingFile) ?? []).map((scopeId) =>
      finalized.imports.membership(scopeId),
    );
    const imported: ImportedFiles | undefined = memberships.some((membership) =>
      membership.hasOtherThan(readingFile),
    )
      ? {
          has: (filePath) =>
            filePath !== readingFile && memberships.some((membership) => membership.has(filePath)),
        }
      : undefined;
    byFile.set(readingFile, imported);
    return imported;
  };
}

/**
 * Pick the single candidate a read in `readingFile` can plausibly mean.
 *
 * Tiers are tried in order and the FIRST non-empty one decides — including
 * deciding to refuse. A tier holding several candidates returns null rather
 * than falling through, because local evidence that is itself ambiguous is
 * still evidence: reaching past two same-named keys in the reading file to an
 * imported third would answer a question the reader's own file contradicts.
 */
function narrowToSingleCandidate(
  candidatesIn: readonly PropertyCandidate[],
  workspaceUnique: boolean,
  readingFile: string,
  importedFiles: ImportedFiles | undefined,
  site: ReferenceSite,
): { readonly id: string; readonly tier: string } | null {
  // DECLARED ANCHORS FIRST. A return shape is a real definition but a weaker
  // one: it says "some function builds an object with this key", where a named
  // literal or a class/interface member says "this IS the field". Whenever both
  // exist, the declared one is what a reader means — and ranking it first is
  // what guarantees R3-4 cannot change an answer that already resolved before
  // return shapes were indexed at all.
  let candidates = candidatesIn;

  // Only the key's declaration WRITE proves ownership. Other accesses inside
  // the producer still use ordinary ranking, even when they share its key name.
  if (site.kind === 'write') {
    const position = `@${site.atRange.startLine - 1}:${site.atRange.startCol}`;
    const own = candidates.filter(
      (c) => c.fromReturnShape && c.filePath === readingFile && c.id.endsWith(position),
    );
    if (own.length === 1) return { id: own[0]!.id, tier: 'own-return-shape' };
  }

  // PRODUCTION CODE FIRST. A test constructs throwaway shapes with the same
  // field names as the thing it exercises — measured on the reporting repo,
  // four of the seven JavaScript anchors for `wickRatio` are in `tests/` — and
  // a read in production code cannot mean any of them. Applied before the
  // declared/return-shape split because "is this the shipped program" is the
  // stronger signal: a declaration in a test fixture is still a test fixture.
  //
  // Only when the READER is production. A read inside a test legitimately means
  // the test's own shape, so this must not fire there.
  if (!isTestFile(readingFile)) {
    const production = candidates.filter((c) => !isTestFile(c.filePath));
    if (production.length > 0) candidates = production;
  }

  const declared = candidates.filter((c) => !c.fromReturnShape);
  const ranked = declared.length > 0 ? declared : candidates;

  if (ranked.length === 1) {
    // TIER HONESTY. `workspace-unique` is a claim that exactly one node in the
    // workspace carries this name — a fact about the graph. Reaching one
    // survivor by FILTERING (tests out, return shapes down-ranked) is a
    // different and weaker claim, and reporting it under the same label told a
    // reader "unambiguous workspace-wide match" for an answer that was
    // narrowed. The edge is the same; what it is allowed to say about itself is
    // not. `narrowed` counts it correctly now too, since that keys off the tier.
    const tier = workspaceUnique ? 'workspace-unique' : 'ranked';
    return { id: ranked[0]!.id, tier };
  }
  candidates = ranked;

  const sameFile = candidates.filter((c) => c.filePath === readingFile);
  if (sameFile.length > 0) {
    return sameFile.length === 1 ? { id: sameFile[0]!.id, tier: 'same-file' } : null;
  }

  if (importedFiles === undefined) return null;
  const imported = candidates.filter((c) => importedFiles.has(c.filePath));
  if (imported.length > 0) {
    return imported.length === 1 ? { id: imported[0]!.id, tier: 'imported-file' } : null;
  }

  return null;
}

export function emitUniqueNamePropertyAccesses(
  graph: KnowledgeGraph,
  indexes: ScopeResolutionIndexes,
  parsedFiles: readonly ParsedFile[],
  nodeLookup: GraphNodeLookup,
  /** Sites a precise pass already owns — never second-guessed here. */
  skipSites: ReadonlySet<string>,
  /** Finalized import graph; narrows a name carried by several definitions. */
  finalized?: FinalizedImportView,
  /**
   * Whole-graph `Property`-by-name index built ONCE by the caller and shared
   * across every language pass. It is a full node scan and language-agnostic,
   * so rebuilding it per language repeats that scan N times — the pattern
   * `phase.ts` already hoisted out for `sharedNodeLookup`. Built locally when
   * omitted (tests / isolated calls).
   */
  prebuiltPropertyNameIndex?: PropertyNameIndex,
  /**
   * DETECT WITHOUT EMITTING. A language that sets
   * `fieldFallbackOnMethodLookup: false` (TypeScript) opts out of name
   * inference because a real type system should answer precisely — that opt-out
   * is right and stays. But skipping the pass wholesale also skipped its
   * REPORTING, so a TypeScript read whose only anchor is JavaScript got the
   * same silent empty answer R3-1 exists to remove, just in the other
   * direction. Detection is not inference: counting what could not be linked
   * asserts nothing about what it means.
   */
  reportOnly = false,
  /**
   * Receives the {@link answeredSiteKey} of every site this pass emitted an edge
   * for, so the caller can withdraw a `receiver-unresolved` drop the
   * receiver-bound pass recorded for it earlier. Never written in `reportOnly`
   * mode: a site that was only counted still has no edge.
   */
  answeredSink?: Set<string>,
  /** `ScopeResolver.excludeEnumMembersFromNameFallback` of the reading language. */
  excludeEnumMembers = false,
): UniqueNamePropertyStats {
  const byName = prebuiltPropertyNameIndex ?? buildPropertyNameIndex(graph);
  const classify = languageCandidateLookup(
    new Set(parsedFiles.map((p) => p.filePath)),
    excludeEnumMembers,
  );
  if (byName.size === 0) {
    return {
      emitted: 0,
      ambiguous: 0,
      narrowed: 0,
      ambiguousNames: [],
      crossLanguageOnly: 0,
      crossLanguageOnlyNames: [],
    };
  }
  const directImports =
    finalized === undefined ? () => undefined : directImportsByFile(indexes, finalized);

  let emitted = 0;
  let ambiguous = 0;
  let narrowed = 0;
  let crossLanguageOnly = 0;
  const ambiguousNames = new Set<string>();
  /** name -> the languages its definitions actually live in. */
  const crossLanguageAnchors = new Map<string, Set<string>>();
  const seen = new Set<string>();

  for (const parsed of parsedFiles) {
    for (const site of parsed.referenceSites) {
      if (site.kind !== 'read' && site.kind !== 'write') continue;
      // A bare identifier is not a property access — without a receiver there
      // is no object whose member this could be, and matching one by name
      // would link a local variable to an unrelated object's key.
      if (site.explicitReceiver === undefined) continue;
      const siteKey = callableFlowSiteKey(parsed.filePath, site.atRange);
      if (skipsReferenceSite(skipSites, siteKey, site)) continue;

      const indexedWithName = byName.get(site.name);
      if (indexedWithName === undefined) continue;
      const { candidates, foreignLanguages } = classify(indexedWithName);
      if (candidates === undefined) {
        if (foreignLanguages !== undefined) {
          crossLanguageOnly++;
          crossLanguageAnchors.set(site.name, foreignLanguages);
        }
        continue;
      }
      if (candidates === OVERSATURATED) {
        ambiguous++;
        ambiguousNames.add(site.name);
        continue;
      }

      const callerGraphId = resolveCallerGraphId(
        site.callerScope ?? site.inScope,
        indexes,
        nodeLookup,
        site.atRange,
      );
      if (callerGraphId === undefined) continue;

      const choice = narrowToSingleCandidate(
        candidates,
        indexedWithName.length === 1,
        parsed.filePath,
        directImports(parsed.filePath),
        site,
      );
      if (choice === null) {
        ambiguous++;
        ambiguousNames.add(site.name);
        continue;
      }
      const targetId = choice.id;
      if (choice.tier !== 'workspace-unique') narrowed++;

      // A property reading itself is not a fact about anything.
      if (callerGraphId === targetId) continue;

      const dedupKey = referenceEdgeKey('ACCESSES', callerGraphId, targetId, site);
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      if (reportOnly) continue;
      // `addRelationship` is first-write-wins, so a precise edge already
      // emitted for this exact id keeps ownership over the inference.
      graph.addRelationship({
        id: `rel:${dedupKey}`,
        sourceId: callerGraphId,
        targetId,
        type: 'ACCESSES',
        confidence: UNIQUE_NAME_CONFIDENCE,
        reason: `${EDGE_REASON} (${choice.tier}): ${site.kind}`,
        evidence: [],
      });
      answeredSink?.add(answeredSiteKey(parsed.filePath, site.atRange, site.kind, site.name));
      emitted++;
    }
  }

  return {
    emitted,
    ambiguous,
    narrowed,
    ambiguousNames: firstReportedNames(ambiguousNames),
    crossLanguageOnly,
    crossLanguageOnlyNames: firstReportedNames(crossLanguageAnchors.keys()).map((name) => ({
      name,
      languages: Array.from(crossLanguageAnchors.get(name)!).sort(compareCodeUnits),
    })),
  };
}
