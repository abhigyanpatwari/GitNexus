import { kotlinLambdaFacts, type KotlinLambdaFacts } from './lambda-types.js';
import {
  clearKotlinClassifierEntries,
  getKotlinClassifierEntries,
  setKotlinClassifierEntries,
  type KotlinClassifierEntry,
} from './classes.js';
/**
 * Kotlin capture-time side-channel serialization (#1983).
 *
 * `emitKotlinScopeCaptures` populates one MODULE-LEVEL, per-file map as a side
 * effect that is NOT part of the returned `ParsedFile`'s scopes/defs:
 *
 *   - `companionScopesByFile`  (companion-scopes.ts) — the `ScopeId`s that came
 *     from a `companion_object` AST node, recorded via `markCompanionScope`
 *     from the `@scope.companion` marker capture.
 *   - Spring Bean class-annotation facts collected during the same scope-query
 *     traversal, consumed only after imports and package visibility finalize.
 *   - Spring DI class facts (constructor/property/method injection syntax),
 *     resolved and attached only after imports finalize.
 *   - A JVM package fact read from the already-parsed root, so package-sibling
 *     visibility never re-parses Kotlin source on the main thread.
 *
 * On the worker path that map is filled in the WORKER process and lost across
 * the worker→main MessageChannel (and the disk-backed parsedfile-store),
 * because scope-resolution reuses the serialized `ParsedFile` and SKIPS the
 * main-thread re-extraction (the #1983 fix that avoids a main-thread
 * tree-sitter re-parse / OOM on huge repos). The main thread then reads the map
 * empty in `isKotlinStaticOnly` / `populateCompanionMembersOnEnclosingClass`
 * (owners.ts) — so companion methods aren't identified as static and
 * companion/static dispatch emits no CALLS edges.
 *
 * This module snapshots the per-file slice of that map into a plain,
 * JSON-serializable object (carried on `ParsedFile.captureSideChannel`) and
 * restores it on the main thread WITHOUT any parse. It mirrors the C++ pattern
 * in `cpp/capture-side-channel.ts`.
 *
 * The single generic `ParsedFile.captureSideChannel` field is shared with C++,
 * which is safe because each file is one language (a `.kt` file uses the kotlin
 * provider, a `.cpp` file the cpp provider). The payload is self-describing
 * (`{ kind: 'kotlin', companionScopes, packageFact, classAnnotations,
 * springDiFacts }`) so
 * `applyKotlinCaptureSideChannel` only restores kotlin state and ignores a
 * foreign-shaped snapshot.
 */

import {
  clearKotlinIndexDeclarations,
  kotlinIndexDeclarations,
  setKotlinIndexDeclarations,
  type KotlinIndexDeclarations,
} from './index-operators.js';
import type { ParsedFile, Range, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import {
  kotlinMemberExtensions,
  setKotlinMemberExtensions,
  type KotlinMemberExtensions,
} from './receiver-binding.js';
import {
  createClassAnnotationFactStore,
  type ClassAnnotationFact,
} from '../../frameworks/spring/bean-candidates.js';
import {
  isJvmPackageFact,
  UNKNOWN_JVM_PACKAGE_FACT,
  type JvmPackageFact,
} from '../jvm/package-facts.js';
import {
  getCompanionScopesForFile,
  getCompanionScopesWithoutSupertypesForFile,
  markCompanionScope,
} from './companion-scopes.js';
import type { JvmFunctionVisibility } from '../jvm/source-visibility.js';
import {
  declarationPosition,
  getKotlinPackageFact,
  setKotlinPackageFact,
} from './package-facts.js';
import type { SpringDynamicLookupFact } from '../../frameworks/spring/dynamic-lookups.js';
import type { SpringMessageProducerFact } from '../../frameworks/spring/message-producers.js';
import type { KotlinLambdaReceiver } from './lambda-receivers.js';
import type { KotlinReceiverFacts } from './implicit-receivers.js';
import type { KotlinSpringAopFact } from './spring-aop.js';
import type { KotlinSpringConditionalFact } from './spring-conditionals.js';
import type { KotlinSpringDiClassFact } from './spring-di.js';
import type { KotlinSpringNonHttpHandlerFact } from './spring-non-http-handlers.js';
import type { KotlinSpringConfigConsumerFact } from './spring-config-bindings.js';

const ordinaryGetters = new Map<string, ReadonlySet<string>>();
export type PackageFunctions = Readonly<Record<string, JvmFunctionVisibility>>;
const packageFunctions = new Map<string, PackageFunctions>();
/** A bare position awaits a linked return type. A pair retains a possible
 * standard container until imports can rule out a same-named class. */
export type KotlinLoopReturn = string | readonly [position: string, container: string];
export const kotlinLoopReturns = new Map<string, readonly KotlinLoopReturn[]>();
// A null entry means an include could not be assigned a project directory.
export const kotlinGradleProjects = new Map<string, readonly (string | null)[]>();
const literalReceivers = new Map<string, Readonly<Record<string, string>>>();
const safeCalls = new Map<string, ReadonlySet<string>>();
/** Keys of the statements whose cast types its operand from there on. */
export const kotlinSmartCasts = new Map<string, readonly string[]>();
/** Scope functions whose lambda has the receiver as `this`, outer lambdas first. */
export const kotlinLambdaReceivers = new Map<string, readonly KotlinLambdaReceiver[]>();
export const kotlinReceiverFacts = new Map<string, KotlinReceiverFacts>();
type ArgumentCalls = Readonly<Record<string, readonly string[]>>;
const argumentCalls = new Map<
  string,
  Pick<KotlinCaptureSideChannel, 'argumentCalls' | 'namedArgumentTypes' | 'receiverCalls'>
>();
const classAnnotations = createClassAnnotationFactStore();
const springAopFacts = new Map<string, readonly KotlinSpringAopFact[]>();
const springConditionalFacts = new Map<string, readonly KotlinSpringConditionalFact[]>();
const springDiFacts = new Map<string, readonly KotlinSpringDiClassFact[]>();
const springDynamicLookupFacts = new Map<string, readonly SpringDynamicLookupFact[]>();
const springNonHttpHandlerFacts = new Map<string, readonly KotlinSpringNonHttpHandlerFact[]>();
const springConfigConsumerFacts = new Map<string, readonly KotlinSpringConfigConsumerFact[]>();
const springMessageProducerFacts = new Map<string, readonly SpringMessageProducerFact[]>();

/**
 * Plain JSON-serializable snapshot of the per-file Kotlin capture-time
 * side-channel. Carried opaquely on `ParsedFile.captureSideChannel`. The
 * `kind` tag makes the payload self-describing so `apply` can distinguish a
 * kotlin snapshot from another language's (C++ shares the same field).
 */
export interface KotlinCaptureSideChannel {
  readonly kind: 'kotlin';
  /** Companion-object scope ids recorded for this file. */
  readonly companionScopes: readonly ScopeId[];
  /** Name positions of get functions declared without an extension receiver. */
  readonly ordinaryGetters?: readonly string[];
  readonly indexDeclarations?: KotlinIndexDeclarations;
  /** Absent in older carriers, which cannot prove companion header visibility. */
  readonly companionScopesWithoutSupertypes?: readonly ScopeId[];
  /** Package visibility captured from the existing Kotlin AST. */
  readonly packageFact: JvmPackageFact;
  /** Package-visible top-level functions, keyed by the name's position. */
  readonly packageFunctions?: PackageFunctions;
  /** Loop headers whose element type depends on linked declarations. */
  readonly loopReturns?: readonly KotlinLoopReturn[];
  /** Known project paths and any unresolved include, preserved on replay. */
  readonly gradleProjects?: readonly (string | null)[];
  /** Literal types by call range. Never retain the source string itself. */
  readonly literalReceivers?: Readonly<Record<string, string>>;
  /** The member sees a non-null receiver through ?. or a local smart cast. */
  readonly safeCalls?: readonly string[];
  /** Statements such as `x as Dog` that type `x` from there on. */
  readonly smartCasts?: readonly string[];
  /** Receivers of `with`, `run` and `apply` lambdas, typed after linking. */
  readonly lambdaReceivers?: readonly KotlinLambdaReceiver[];
  /** Declared receivers, protected methods and anonymous objects. */
  readonly receiverFacts?: KotlinReceiverFacts;
  /** Visibility by name position for methods with a declared extension receiver. */
  readonly memberExtensions?: KotlinMemberExtensions;
  /** Inner call ranges or loop:line:column origins, indexed by outer call and slot. */
  readonly argumentCalls?: ArgumentCalls;
  /** Member call range to the exact call expression used as its receiver. */
  readonly receiverCalls?: Readonly<Record<string, string>>;
  /** Source-order types kept apart from positional evidence until labels bind. */
  readonly namedArgumentTypes?: ArgumentCalls;
  /** Class annotation syntax collected by the existing scope traversal. */
  readonly classAnnotations: readonly ClassAnnotationFact[];
  /** Spring proxy/advice syntax captured per class or callable owner. */
  readonly springAopFacts?: readonly KotlinSpringAopFact[];
  /** Profile, conditional, and auto-configuration syntax captured per owner. */
  readonly springConditionalFacts?: readonly KotlinSpringConditionalFact[];
  /** Constructor, property, and method injection syntax captured per class. */
  readonly springDiFacts?: readonly KotlinSpringDiClassFact[];
  /** Programmatic Spring bean lookups captured per callable. */
  readonly springDynamicLookupFacts?: readonly SpringDynamicLookupFact[];
  /** Scheduled, event, messaging, and managed-job handler syntax captured per callable. */
  readonly springNonHttpHandlerFacts?: readonly KotlinSpringNonHttpHandlerFact[];
  /** `@Value` / `@ConfigurationProperties` syntax captured per owner. */
  readonly springConfigConsumerFacts?: readonly KotlinSpringConfigConsumerFact[];
  /** Messaging-template publish syntax captured per callable. */
  readonly springMessageProducerFacts?: readonly SpringMessageProducerFact[];
  /** Nominal callback declarations and required vararg tails, linked after imports. */
  readonly lambdaTypes?: KotlinLambdaFacts;
  /** Constructor arities for classifiers that may take precedence over a package star. */
  readonly classifiers?: readonly KotlinClassifierEntry[];
}

export function clearKotlinClassAnnotationFacts(): void {
  ordinaryGetters.clear();
  packageFunctions.clear();
  kotlinLoopReturns.clear();
  kotlinGradleProjects.clear();
  literalReceivers.clear();
  safeCalls.clear();
  kotlinSmartCasts.clear();
  kotlinLambdaReceivers.clear();
  kotlinReceiverFacts.clear();
  kotlinMemberExtensions.clear();
  argumentCalls.clear();
  clearKotlinIndexDeclarations();
  classAnnotations.clear();
  springAopFacts.clear();
  springConditionalFacts.clear();
  springDiFacts.clear();
  springDynamicLookupFacts.clear();
  springNonHttpHandlerFacts.clear();
  springConfigConsumerFacts.clear();
  springMessageProducerFacts.clear();
  clearKotlinClassifierEntries();
  kotlinLambdaFacts.clear();
}

export function literalReceiverKey(range: Range): string {
  return `${range.startLine}:${range.startCol}-${range.endLine}:${range.endCol}`;
}

export function setKotlinLiteralReceivers(
  file: string,
  entries?: Readonly<Record<string, string>>,
) {
  if (entries && Object.keys(entries).length) literalReceivers.set(file, entries);
  else literalReceivers.delete(file);
}

export function kotlinLiteralReceiver(file: string, range: Range) {
  return literalReceivers.get(file)?.[literalReceiverKey(range)];
}

export function setKotlinSafeCalls(file: string, ranges?: readonly string[]): void {
  if (ranges?.length) safeCalls.set(file, new Set(ranges));
  else safeCalls.delete(file);
}

export function isKotlinSafeCall(file: string, range: Range): boolean {
  return safeCalls.get(file)?.has(literalReceiverKey(range)) === true;
}

export function setKotlinSmartCasts(file: string, keys?: readonly string[]): void {
  if (Array.isArray(keys) && keys.length) kotlinSmartCasts.set(file, keys);
  else kotlinSmartCasts.delete(file);
}

export function setKotlinLambdaReceivers(
  file: string,
  facts?: readonly KotlinLambdaReceiver[],
): void {
  if (Array.isArray(facts) && facts.length) kotlinLambdaReceivers.set(file, facts);
  else kotlinLambdaReceivers.delete(file);
}

export function setKotlinReceiverFacts(file: string, facts?: KotlinReceiverFacts): void {
  if (facts && (Object.keys(facts.declarations).length || Object.keys(facts.objects).length))
    kotlinReceiverFacts.set(file, facts);
  else kotlinReceiverFacts.delete(file);
}

export function setKotlinArgumentCalls(
  file: string,
  calls?: ArgumentCalls,
  named?: ArgumentCalls,
  receivers?: KotlinCaptureSideChannel['receiverCalls'],
): void {
  const facts = {
    ...(calls && Object.keys(calls).length && { argumentCalls: calls }),
    ...(named && Object.keys(named).length && { namedArgumentTypes: named }),
    ...(receivers && Object.keys(receivers).length && { receiverCalls: receivers }),
  };
  if (facts.argumentCalls || facts.namedArgumentTypes || facts.receiverCalls)
    argumentCalls.set(file, facts);
  else argumentCalls.delete(file);
}

export function setKotlinWorkspaceFacts(
  file: string,
  loops?: readonly KotlinLoopReturn[],
  projects?: readonly (string | null)[],
  extensions?: KotlinMemberExtensions,
) {
  if (Array.isArray(loops) && loops.length) kotlinLoopReturns.set(file, loops);
  else kotlinLoopReturns.delete(file);
  if (Array.isArray(projects)) kotlinGradleProjects.set(file, projects);
  else kotlinGradleProjects.delete(file);
  setKotlinMemberExtensions(file, extensions);
}

export function setKotlinPackageFunctions(
  file: string,
  entries: PackageFunctions | undefined,
): void {
  if (entries && Object.keys(entries).length) packageFunctions.set(file, entries);
  else packageFunctions.delete(file);
}

export function kotlinPackageFunctionVisibility(def: SymbolDefinition) {
  const range = def.nameRange;
  return range ? packageFunctions.get(def.filePath)?.[declarationPosition(range)] : undefined;
}

export function setKotlinOrdinaryGetters(filePath: string, names: readonly string[]): void {
  if (names.length === 0) ordinaryGetters.delete(filePath);
  else ordinaryGetters.set(filePath, new Set(names));
}

function kotlinGetterFacts(
  filePath: string,
): Pick<KotlinCaptureSideChannel, 'ordinaryGetters' | 'indexDeclarations'> {
  const getters = ordinaryGetters.get(filePath);
  return {
    ...(getters && { ordinaryGetters: [...getters] }),
    indexDeclarations: kotlinIndexDeclarations(filePath),
  };
}

export function isKotlinOrdinaryGetter(def: SymbolDefinition): boolean {
  const pos = def.nameRange;
  return (
    !!pos && ordinaryGetters.get(def.filePath)?.has(`${pos.startLine}:${pos.startCol}`) === true
  );
}

export function setKotlinSpringAopFacts(
  filePath: string,
  facts: readonly KotlinSpringAopFact[],
): void {
  if (facts.length === 0) springAopFacts.delete(filePath);
  else springAopFacts.set(filePath, facts);
}

export function getKotlinSpringAopFacts(filePath: string): readonly KotlinSpringAopFact[] {
  return springAopFacts.get(filePath) ?? [];
}

export function setKotlinClassAnnotationFacts(
  filePath: string,
  facts: readonly ClassAnnotationFact[],
): void {
  classAnnotations.set(filePath, facts);
}

export function getKotlinClassAnnotationFacts(filePath: string): readonly ClassAnnotationFact[] {
  return classAnnotations.get(filePath);
}

export function setKotlinSpringConditionalFacts(
  filePath: string,
  facts: readonly KotlinSpringConditionalFact[],
): void {
  if (facts.length === 0) springConditionalFacts.delete(filePath);
  else springConditionalFacts.set(filePath, facts);
}

export function getKotlinSpringConditionalFacts(
  filePath: string,
): readonly KotlinSpringConditionalFact[] {
  return springConditionalFacts.get(filePath) ?? [];
}

export function setKotlinSpringDiFacts(
  filePath: string,
  facts: readonly KotlinSpringDiClassFact[],
): void {
  if (facts.length === 0) springDiFacts.delete(filePath);
  else springDiFacts.set(filePath, facts);
}

export function getKotlinSpringDiFacts(filePath: string): readonly KotlinSpringDiClassFact[] {
  return springDiFacts.get(filePath) ?? [];
}

export function setKotlinSpringDynamicLookupFacts(
  filePath: string,
  facts: readonly SpringDynamicLookupFact[],
): void {
  if (facts.length === 0) springDynamicLookupFacts.delete(filePath);
  else springDynamicLookupFacts.set(filePath, facts);
}

export function getKotlinSpringDynamicLookupFacts(
  filePath: string,
): readonly SpringDynamicLookupFact[] {
  return springDynamicLookupFacts.get(filePath) ?? [];
}

export function setKotlinSpringNonHttpHandlerFacts(
  filePath: string,
  facts: readonly KotlinSpringNonHttpHandlerFact[],
): void {
  if (facts.length === 0) springNonHttpHandlerFacts.delete(filePath);
  else springNonHttpHandlerFacts.set(filePath, facts);
}

export function getKotlinSpringNonHttpHandlerFacts(
  filePath: string,
): readonly KotlinSpringNonHttpHandlerFact[] {
  return springNonHttpHandlerFacts.get(filePath) ?? [];
}

export function setKotlinSpringConfigConsumerFacts(
  filePath: string,
  facts: readonly KotlinSpringConfigConsumerFact[],
): void {
  if (facts.length === 0) springConfigConsumerFacts.delete(filePath);
  else springConfigConsumerFacts.set(filePath, facts);
}

export function getKotlinSpringConfigConsumerFacts(
  filePath: string,
): readonly KotlinSpringConfigConsumerFact[] {
  return springConfigConsumerFacts.get(filePath) ?? [];
}

export function setKotlinSpringMessageProducerFacts(
  filePath: string,
  facts: readonly SpringMessageProducerFact[],
): void {
  if (facts.length === 0) springMessageProducerFacts.delete(filePath);
  else springMessageProducerFacts.set(filePath, facts);
}

export function getKotlinSpringMessageProducerFacts(
  filePath: string,
): readonly SpringMessageProducerFact[] {
  return springMessageProducerFacts.get(filePath) ?? [];
}

// Older snapshots stored positions or [position, visibility] pairs. A
// position alone does not establish visibility outside the module.
function restoredPackageFunctions(
  entries: PackageFunctions | undefined,
): PackageFunctions | undefined {
  if (!Array.isArray(entries)) return entries;
  const restored: Record<string, JvmFunctionVisibility> = {};
  for (const entry of entries) {
    if (typeof entry === 'string') restored[entry] = 'internal';
    else if (
      Array.isArray(entry) &&
      typeof entry[0] === 'string' &&
      (entry[1] === 'internal' || entry[1] === 'public')
    )
      restored[entry[0]] = entry[1];
  }
  return restored;
}

function kotlinCallableFacts(filePath: string) {
  const functions = packageFunctions.get(filePath);
  const extensions = kotlinMemberExtensions.get(filePath);
  const literals = literalReceivers.get(filePath);
  const safe = safeCalls.get(filePath);
  const smartCasts = kotlinSmartCasts.get(filePath);
  const lambdaReceivers = kotlinLambdaReceivers.get(filePath);
  const receiverFacts = kotlinReceiverFacts.get(filePath);
  const calls = argumentCalls.get(filePath);
  const lambdaTypes = kotlinLambdaFacts.get(filePath);
  const classifiers = getKotlinClassifierEntries(filePath);
  if (
    !functions &&
    !extensions &&
    !literals &&
    !safe &&
    !smartCasts &&
    !lambdaReceivers &&
    !receiverFacts &&
    !calls &&
    !lambdaTypes &&
    !classifiers.length
  )
    return undefined;
  return {
    ...(functions && { packageFunctions: functions }),
    ...(extensions && { memberExtensions: extensions }),
    ...(literals && { literalReceivers: literals }),
    ...(safe && { safeCalls: [...safe] }),
    ...(smartCasts && { smartCasts }),
    ...(lambdaReceivers && { lambdaReceivers }),
    ...(receiverFacts && { receiverFacts }),
    ...calls,
    ...(lambdaTypes && { lambdaTypes }),
    ...(classifiers.length ? { classifiers } : {}),
  };
}

/**
 * `LanguageProvider.collectCaptureSideChannel` implementation for Kotlin.
 * Returns `undefined` when this file recorded no side-channel state at all, so
 * the produced `ParsedFile` carries the field only when there's data to ship.
 */
export function collectKotlinCaptureSideChannel(
  filePath: string,
): KotlinCaptureSideChannel | undefined {
  const companionScopes = getCompanionScopesForFile(filePath);
  const getterFacts = kotlinGetterFacts(filePath);
  const annotationFacts = classAnnotations.get(filePath);
  const aopFacts = springAopFacts.get(filePath) ?? [];
  const conditionFacts = springConditionalFacts.get(filePath) ?? [];
  const diFacts = springDiFacts.get(filePath) ?? [];
  const dynamicLookupFacts = springDynamicLookupFacts.get(filePath) ?? [];
  const nonHttpHandlerFacts = springNonHttpHandlerFacts.get(filePath) ?? [];
  const configConsumerFacts = springConfigConsumerFacts.get(filePath) ?? [];
  const messageProducerFacts = springMessageProducerFacts.get(filePath) ?? [];
  const packageFact = getKotlinPackageFact(filePath);
  const loopReturns = kotlinLoopReturns.get(filePath);
  const gradleProjects = kotlinGradleProjects.get(filePath);
  const callableFacts = kotlinCallableFacts(filePath);
  if (
    companionScopes.length === 0 &&
    getterFacts.ordinaryGetters === undefined &&
    getterFacts.indexDeclarations === undefined &&
    annotationFacts.length === 0 &&
    aopFacts.length === 0 &&
    conditionFacts.length === 0 &&
    diFacts.length === 0 &&
    dynamicLookupFacts.length === 0 &&
    nonHttpHandlerFacts.length === 0 &&
    configConsumerFacts.length === 0 &&
    messageProducerFacts.length === 0 &&
    packageFact === undefined &&
    loopReturns === undefined &&
    gradleProjects === undefined &&
    !callableFacts
  ) {
    return undefined;
  }
  return {
    kind: 'kotlin',
    companionScopes,
    ...(companionScopes.length > 0
      ? { companionScopesWithoutSupertypes: getCompanionScopesWithoutSupertypesForFile(filePath) }
      : {}),
    packageFact: packageFact ?? UNKNOWN_JVM_PACKAGE_FACT,
    ...(loopReturns && { loopReturns }),
    ...(gradleProjects && { gradleProjects }),
    ...callableFacts,
    classAnnotations: annotationFacts,
    ...getterFacts,
    ...(aopFacts.length > 0 ? { springAopFacts: aopFacts } : {}),
    ...(conditionFacts.length > 0 ? { springConditionalFacts: conditionFacts } : {}),
    ...(diFacts.length > 0 ? { springDiFacts: diFacts } : {}),
    ...(dynamicLookupFacts.length > 0 ? { springDynamicLookupFacts: dynamicLookupFacts } : {}),
    ...(nonHttpHandlerFacts.length > 0 ? { springNonHttpHandlerFacts: nonHttpHandlerFacts } : {}),
    ...(configConsumerFacts.length > 0 ? { springConfigConsumerFacts: configConsumerFacts } : {}),
    ...(messageProducerFacts.length > 0
      ? { springMessageProducerFacts: messageProducerFacts }
      : {}),
  };
}

/**
 * `ScopeResolver.applyCaptureSideChannel` implementation for Kotlin. Reads the
 * worker-serialized snapshot from `parsed.captureSideChannel` and re-populates
 * the module-level companion-scope map via `markCompanionScope`. Tolerant of
 * `undefined` (file carried no data) and of an unexpected / foreign shape
 * (defensive — the `kind` tag guards against restoring a non-kotlin payload).
 * Does NO tree-sitter parse.
 */
export function applyKotlinCaptureSideChannel(parsed: ParsedFile): void {
  const data = parsed.captureSideChannel as KotlinCaptureSideChannel | undefined;
  if (
    data === undefined ||
    data === null ||
    typeof data !== 'object' ||
    data.kind !== 'kotlin' ||
    !Array.isArray(data.companionScopes) ||
    !Array.isArray(data.classAnnotations)
  ) {
    setKotlinOrdinaryGetters(parsed.filePath, []);
    setKotlinPackageFunctions(parsed.filePath, undefined);
    setKotlinWorkspaceFacts(parsed.filePath);
    setKotlinLiteralReceivers(parsed.filePath);
    setKotlinSafeCalls(parsed.filePath);
    setKotlinSmartCasts(parsed.filePath);
    setKotlinLambdaReceivers(parsed.filePath);
    setKotlinReceiverFacts(parsed.filePath);
    setKotlinArgumentCalls(parsed.filePath);
    setKotlinIndexDeclarations(parsed.filePath);
    classAnnotations.set(parsed.filePath, []);
    setKotlinSpringAopFacts(parsed.filePath, []);
    setKotlinSpringConditionalFacts(parsed.filePath, []);
    setKotlinSpringDiFacts(parsed.filePath, []);
    setKotlinSpringDynamicLookupFacts(parsed.filePath, []);
    setKotlinSpringNonHttpHandlerFacts(parsed.filePath, []);
    setKotlinSpringConfigConsumerFacts(parsed.filePath, []);
    setKotlinSpringMessageProducerFacts(parsed.filePath, []);
    setKotlinClassifierEntries(parsed.filePath, []);
    kotlinLambdaFacts.delete(parsed.filePath);
    setKotlinPackageFact(parsed.filePath, UNKNOWN_JVM_PACKAGE_FACT);
    return;
  }
  const scopesWithoutSupertypes = new Set(
    Array.isArray(data.companionScopesWithoutSupertypes)
      ? data.companionScopesWithoutSupertypes
      : [],
  );
  setKotlinIndexDeclarations(parsed.filePath, data.indexDeclarations);
  setKotlinPackageFunctions(parsed.filePath, restoredPackageFunctions(data.packageFunctions));
  setKotlinWorkspaceFacts(
    parsed.filePath,
    data.loopReturns,
    data.gradleProjects,
    data.memberExtensions,
  );
  setKotlinLiteralReceivers(parsed.filePath, data.literalReceivers);
  setKotlinSafeCalls(parsed.filePath, data.safeCalls);
  setKotlinSmartCasts(parsed.filePath, data.smartCasts);
  setKotlinLambdaReceivers(parsed.filePath, data.lambdaReceivers);
  setKotlinReceiverFacts(parsed.filePath, data.receiverFacts);
  setKotlinArgumentCalls(
    parsed.filePath,
    data.argumentCalls,
    data.namedArgumentTypes,
    data.receiverCalls,
  );
  setKotlinOrdinaryGetters(
    parsed.filePath,
    Array.isArray(data.ordinaryGetters) ? data.ordinaryGetters : [],
  );
  for (const scopeId of data.companionScopes) {
    markCompanionScope(parsed.filePath, scopeId, scopesWithoutSupertypes.has(scopeId));
  }
  classAnnotations.set(parsed.filePath, data.classAnnotations);
  setKotlinSpringAopFacts(
    parsed.filePath,
    Array.isArray(data.springAopFacts) ? data.springAopFacts : [],
  );
  setKotlinSpringConditionalFacts(
    parsed.filePath,
    Array.isArray(data.springConditionalFacts) ? data.springConditionalFacts : [],
  );
  setKotlinSpringDiFacts(
    parsed.filePath,
    Array.isArray(data.springDiFacts) ? data.springDiFacts : [],
  );
  setKotlinSpringDynamicLookupFacts(
    parsed.filePath,
    Array.isArray(data.springDynamicLookupFacts) ? data.springDynamicLookupFacts : [],
  );
  setKotlinSpringNonHttpHandlerFacts(
    parsed.filePath,
    Array.isArray(data.springNonHttpHandlerFacts) ? data.springNonHttpHandlerFacts : [],
  );
  setKotlinSpringConfigConsumerFacts(
    parsed.filePath,
    Array.isArray(data.springConfigConsumerFacts) ? data.springConfigConsumerFacts : [],
  );
  setKotlinSpringMessageProducerFacts(
    parsed.filePath,
    Array.isArray(data.springMessageProducerFacts) ? data.springMessageProducerFacts : [],
  );
  setKotlinClassifierEntries(
    parsed.filePath,
    Array.isArray(data.classifiers) ? data.classifiers : [],
  );
  if (data.lambdaTypes) kotlinLambdaFacts.set(parsed.filePath, data.lambdaTypes);
  else kotlinLambdaFacts.delete(parsed.filePath);
  setKotlinPackageFact(
    parsed.filePath,
    isJvmPackageFact(data.packageFact) ? data.packageFact : UNKNOWN_JVM_PACKAGE_FACT,
  );
}
