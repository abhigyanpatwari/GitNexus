import type {
  BindingRef,
  ParsedFile,
  ReferenceSite,
  SymbolDefinition,
  TypeRef,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ReceiverMemberResolution } from '../../scope-resolution/contract/scope-resolver.js';
import { bindsTypeParameter, lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import { sourceRangeKey } from '../../utils/ast-helpers.js';
import { kotlinArityCompatibility } from './arity.js';
import type { KotlinCaptureSideChannel } from './capture-side-channel.js';
import {
  excludesCall,
  resolveKotlinClassifierFactory,
  selectFactory,
} from './classifier-factories.js';
import { setKotlinNamedArgumentTypes } from './conversion-rank.js';
import { KOTLIN_INT_REFERENCE, KOTLIN_LOCAL_INT } from './argument-types.js';
import { extensionReceiver } from './receiver-binding.js';
import { kotlinIntegerTypes, nullableIntegerType } from './integer-types.js';

// Box() and Box(1) may select a factory and a constructor respectively.
// The package's functions are visible only after sibling and import binding.
export function kotlinFactoryOrConstructor(
  bindings: readonly BindingRef[],
  call: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  implicitCall?: ImplicitCall,
): SymbolDefinition | undefined {
  // Only receiver lookup can select an extension. A matching name and
  // argument list do not make it a factory for the sibling class.
  if (implicitCall && bindings.some(({ def }) => extensionReceiver(def, scopes))) {
    const member = implicitCall(call, scopes);
    if (member) return member.kind === 'resolved' ? member.definition : undefined;
  }
  const classes = bindings.filter(({ def }) => def.type === 'Class');
  // The caller has already ruled out incompatible constructors. An
  // applicable explicit import precedes functions from the same package.
  const importedClass = classes.some(({ origin }) => origin === 'import');
  const functions = bindings.filter(
    ({ def, origin }) =>
      !(importedClass && origin === 'namespace') &&
      (def.type === 'Function' || def.type === 'Method') &&
      !extensionReceiver(def, scopes) &&
      kotlinArityCompatibility(def, call) !== 'incompatible',
  );
  // A named import can contain a classifier and same-arity factories.
  // If argument conversions rule out every factory, keep the constructor.
  if (
    classes.length === 1 &&
    (!functions.length ||
      selectFactory(
        functions.map(({ def }) => def),
        call,
      ).kind === 'inapplicable')
  )
    return classes[0].def;
  if (functions.length !== 1) return;
  const fn = functions[0].def;
  // Without constructor signatures, an argument-taking factory can compete
  // with a same-arity constructor. Do not guess which overload won.
  if (classes.length && fn.parameterCount !== 0) return;
  return fn;
}

type IntegerType = ReturnType<typeof kotlinIntegerTypes>;
type ImplicitCall = (
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
) => ReceiverMemberResolution | undefined;

function argumentCallType(
  call: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  integer: IntegerType,
  implicitCall: ImplicitCall,
): string {
  // A star-imported factory hidden by a classifier lives outside the ordinary
  // binding table. Use the same winner as the call itself.
  const factory = resolveKotlinClassifierFactory(call, scopes);
  if (factory)
    return factory.kind === 'resolved'
      ? factoryReturnType(factory.definition, scopes, integer)
      : '';
  const file = scopes.scopeTree.getScope(call.inScope)?.filePath;
  const claim = lookupNameClaim(call.inScope, call.name, scopes, {
    position: call.atRange,
    purpose: 'value',
    callee: true,
    classCandidateFilter: (def) => !file || !excludesCall(def, call, file, scopes),
  });
  // The standard StringBuilder constructor is outside the indexed sources.
  // An in-scope factory or class with this name still owns the call.
  if (claim.status === 'absent' && call.name === 'StringBuilder') return call.name;
  if (claim.status !== 'resolved') return '';
  const def = kotlinFactoryOrConstructor(
    claim.bindings,
    call,
    scopes,
    claim.scope?.kind === 'Module' ? implicitCall : undefined,
  );
  if (!def) return '';
  if (def.type === 'Class') return call.name === 'Int' ? integer(call.inScope) : call.name;
  return factoryReturnType(def, scopes, integer);
}

function factoryReturnType(
  def: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
  integer: IntegerType,
): string {
  const module = scopes.moduleScopes.get(def.filePath);
  const name = def.qualifiedName;
  if (!module || !name) return '';
  const result = scopes.scopeTree.getScope(module)?.typeBindings.get(name);
  if (result?.source !== 'return-annotation' || result.declaredSpelling) return '';
  // An overload with the same name can own the binding in this scope.
  if (
    result.bindingRange.startLine !== def.declarationRange?.startLine ||
    result.bindingRange.startCol !== def.declarationRange.startCol
  )
    return '';
  return result.rawName === 'Int' ? integer(module) : result.rawName;
}

// Bare Int is an integer literal. Only a declared type can carry '?'.
function needsIntegerBinding(type: string): boolean {
  return (
    type === KOTLIN_INT_REFERENCE ||
    type === 'Int?' ||
    type === KOTLIN_LOCAL_INT ||
    type === KOTLIN_LOCAL_INT + '?'
  );
}

const receivers = new WeakMap<ReferenceSite, ReferenceSite>();

// In A.B().f(), B and f share a start position. Index each file once,
// using the actual B call for argument evidence, including named arguments.
function linkReceiverCalls(sites: readonly ReferenceSite[]): void {
  if (!sites.some((site) => site.receiverChain)) return;
  const key = (site: ReferenceSite) =>
    site.inScope + ':' + site.atRange.startLine + ':' + site.atRange.startCol;
  const direct = new Map<string, ReferenceSite>();
  for (const site of sites) {
    if (site.kind === 'call' && site.callForm === 'member' && !site.receiverChain)
      direct.set(key(site), site);
  }
  for (const site of sites) {
    if (!site.receiverChain) continue;
    const receiver = direct.get(key(site));
    if (receiver) receivers.set(site, receiver);
  }
}

export function kotlinReceiverCall(site: ReferenceSite): ReferenceSite | undefined {
  return receivers.get(site);
}

// Import propagation refines the loop binding after argument sites have
// been copied. Update only the new arrays, leaving cached arguments intact.
type LoopSlot = { types: string[]; index: number };
const loopSlots = new WeakMap<
  ScopeResolutionIndexes['bindingAugmentations'],
  {
    byOrigin: Map<string, LoopSlot[]>;
    integers: IntegerType;
  }
>();

export function bindKotlinLoopArguments(scopes: ScopeResolutionIndexes) {
  const pending = loopSlots.get(scopes.bindingAugmentations);
  // The range pass consumes these slots once. Some loops already had a
  // fully qualified standard type and need no refinement.
  loopSlots.delete(scopes.bindingAugmentations);
  return (file: string, position: string, element?: TypeRef) => {
    const slots = pending?.byOrigin.get(file + ':loop:' + position);
    if (!slots) return;
    const spelling = element?.declaredSpelling ?? element?.rawName ?? '';
    let type = spelling;
    // Linking can recover the spelling Int even when the declaration
    // binds it as a type parameter. Keep such arguments opaque.
    if (
      element &&
      bindsTypeParameter(element.declaredAtScope, spelling.replace(/\?$/, ''), scopes)
    ) {
      type = '';
    } else if (element && (spelling === 'Int' || spelling === 'Int?')) {
      const name = pending.integers(element.declaredAtScope);
      type = spelling === 'Int?' ? nullableIntegerType(name) : name;
    }
    for (const { types, index } of slots) types[index] = type;
  };
}

export function resolveKotlinArgumentCalls(
  files: readonly ParsedFile[],
  scopes: ScopeResolutionIndexes,
  implicitCall: ImplicitCall,
  allFilePaths: ReadonlySet<string>,
) {
  const replacements = new Map<string, readonly ReferenceSite[]>();
  const integerTypes = kotlinIntegerTypes(files, scopes, allFilePaths);
  const loops = new Map<string, LoopSlot[]>();
  for (const file of files) {
    const data = file.captureSideChannel as KotlinCaptureSideChannel | undefined;
    const sources = data?.argumentCalls;
    const named = data?.namedArgumentTypes;
    if (
      !sources &&
      !named &&
      !file.referenceSites.some((site) => site.argumentTypes?.some(needsIntegerBinding))
    ) {
      linkReceiverCalls(file.referenceSites);
      continue;
    }
    const calls = new Map<string, ReferenceSite>();
    for (const site of file.referenceSites) {
      if (site.kind === 'call' && site.callForm === 'free')
        calls.set(sourceRangeKey(site.atRange), site);
    }
    const sites = file.referenceSites.map((site) => {
      if (!site.argumentTypes?.length) return site;
      const inputs = sources?.[sourceRangeKey(site.atRange)];
      const values = named?.[sourceRangeKey(site.atRange)];
      if (!inputs && !values && !site.argumentTypes.some(needsIntegerBinding)) return site;
      const argumentTypes = (values ?? site.argumentTypes).map((type, index) => {
        if (needsIntegerBinding(type)) {
          const name = integerTypes(site.inScope, !type.startsWith(KOTLIN_LOCAL_INT));
          return type.endsWith('?') ? nullableIntegerType(name) : name;
        }
        const inner = inputs && calls.get(inputs[index]);
        return inner ? argumentCallType(inner, scopes, integerTypes, implicitCall) : type;
      });
      inputs?.forEach((source, index) => {
        if (!source.startsWith('loop:')) return;
        const key = file.filePath + ':' + source;
        const slots = loops.get(key) ?? [];
        slots.push({ types: argumentTypes, index });
        loops.set(key, slots);
      });
      if (values) {
        // Rename indexes bindings by the original site. Keep named values
        // separate so positional ranking and the cached snapshot stay intact.
        setKotlinNamedArgumentTypes(site, argumentTypes);
        return site;
      }
      return { ...site, argumentTypes };
    });
    linkReceiverCalls(sites);
    replacements.set(file.filePath, sites);
  }
  if (loops.size)
    loopSlots.set(scopes.bindingAugmentations, { byOrigin: loops, integers: integerTypes });
  return replacements;
}
