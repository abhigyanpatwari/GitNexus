import type { ParsedFile, Range, ReferenceSite, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import type {
  ReceiverMemberResolution,
  ScopeResolver,
} from '../../scope-resolution/contract/scope-resolver.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { findClassBindingInScope, isClassLike } from '../../scope-resolution/scope/walkers.js';
import { contains as containsPosition } from './array-identity.js';
import { swiftTypeVisibility } from './extension-owner-visibility.js';
import { swiftConditionalLines } from './conditional-directive-preprocess.js';
import { canonicalName, SWIFT_TYPE_IDENT } from './identifiers.js';
import { type SwiftCaptureSideChannel, type SwiftIndexSignature } from './name-facts.js';
import { swiftExtensionOwnerReader } from './target-siblings.js';
import { swiftPackageDirectory, swiftPackageRoots } from './declared-access.js';
import { swiftModuleKeysOf, swiftModuleSpecOf } from './target-grouping.js';

type SubscriptCheck = (
  owner: SymbolDefinition,
  members: readonly SymbolDefinition[],
  declaredAt: ScopeId,
  site: ReferenceSite,
) => RankedSubscript | undefined;
type Access = 'visible' | 'hidden' | 'unknown';
const LOCAL_SCOPES = new Set(['Function', 'Block', 'Expression', 'Object']);
const FILE_LOCAL = new Set(['private', 'fileprivate']);
const FORM_RANK = { ordinary: 0, defaulted: 1, variadic: 2 } as const;

const checks = new WeakMap<ScopeResolutionIndexes, SubscriptCheck>();
const NOMINAL_RESULT = new RegExp(String.raw`^${SWIFT_TYPE_IDENT}(?:\.${SWIFT_TYPE_IDENT})*$`, 'u');

// Platform-sized integers use the native target when the workspace supplies no target triple.
export const NATIVE_INTEGER_WIDTH = new Set<string>([
  'ia32',
  'arm',
  'mips',
  'mipsel',
  'ppc',
  's390',
]).has(process.arch)
  ? 32
  : 64;

/** Actual argument values matter for Int8 etc. The receiver-chain capture
 *  already proved every index step is an integer literal. Only the operand
 *  at this step must fit the selected type. Other steps can use different widths.
 *  Overload resolution ignores the range: a literal that overflows the chosen
 *  overload is an error there, not a reason to pick another one. */
function integerOperandsFit(
  type: string,
  receiver: string,
  ordinal: number | undefined,
): 'fits' | 'overflows' | undefined {
  const match = /^(?:Swift\.)?(U?)Int(8|16|32|64|128)?$/.exec(type);
  if (match === null) return undefined;
  const bits = Number(match[2] ?? NATIVE_INTEGER_WIDTH) - (match[1] === 'U' ? 0 : 1);
  const limit = 1n << BigInt(bits);
  const brackets = receiver.split('[').slice(1);
  if (ordinal === undefined && brackets.length !== 1) return undefined;
  const suffix = brackets[ordinal ?? 0];
  if (!suffix) return undefined;
  const end = suffix.indexOf(']');
  if (end < 0) return undefined;
  const value = suffix.slice(0, end).trim().replaceAll('_', '');
  if (value.length > 130 || !/^(?:\d+|0x[0-9a-f]+|0b[01]+|0o[0-7]+)$/i.test(value))
    return undefined;
  return BigInt(value) < limit ? 'fits' : 'overflows';
}

/** An alias may be declared in a sibling file. A subscript written in an
 *  extension of that alias can compete on any of its possible underlying
 *  types. Keep all of them until its declaration identity can be established. */
function collectAliasTargets(parsedFiles: readonly ParsedFile[]) {
  const targets = new Map<string, Set<string>>();
  const add = (name: string, names: readonly string[]): void => {
    const bucket = targets.get(name) ?? new Set<string>();
    for (const other of names) bucket.add(canonicalName(other));
    targets.set(name, bucket);
  };
  for (const parsed of parsedFiles) {
    const payload = parsed.captureSideChannel as Partial<SwiftCaptureSideChannel> | undefined;
    for (const alias of payload?.indexAliases ?? []) add(alias.name, alias.of);
  }
  return targets;
}

export function prepareSwiftSubscriptChecks(
  parsedFiles: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
  ctx: { readonly fileContents: ReadonlyMap<string, string>; readonly resolutionConfig?: unknown },
): void {
  if (
    !parsedFiles.some((file) =>
      file.localDefs.some((def) => def.qualifiedName?.endsWith('.subscript')),
    )
  )
    return;
  const aliases = collectAliasTargets(parsedFiles);
  const packageRoots = swiftPackageRoots(ctx.fileContents.keys());
  const incompleteOwners = new Set<string>();
  const conditionalDefs = new Set<string>();
  const conditionalTypes = new Set<string>();
  const shadowedOperands = new Set<string>();
  const memberScopes = new Map<string, ScopeId>();
  const localTypeScopes = new Map<string, ScopeId>();
  const declaringScopes = new Map<string, ScopeId>();
  const extensionOwners = new Map<ScopeId, string>();
  const nominalAccess = new Map<string, string>();
  const typeParameters = new Map<string, Range[]>();
  const signatures = new Map<string, SwiftIndexSignature>();
  function collectScopes(parsed: ParsedFile): void {
    const enclosingLocal = (id: ScopeId) =>
      indexes.scopeTree
        .getAncestors(id)
        .find((parent) => LOCAL_SCOPES.has(indexes.scopeTree.getScope(parent)?.kind ?? ''));
    for (const scope of parsed.scopes) {
      if (scope.kind !== 'Class') continue;
      const local = scope.parent === parsed.moduleScope ? undefined : enclosingLocal(scope.id);
      for (const def of scope.ownedDefs) {
        if (def.qualifiedName?.endsWith('.subscript')) memberScopes.set(def.nodeId, scope.id);
        if (isClassLike(def.type)) recordTypeScopes(def.nodeId, scope.parent, local);
      }
    }
  }

  function recordTypeScopes(
    id: string,
    parent: ScopeId | null | undefined,
    local: ScopeId | undefined,
  ): void {
    if (parent) declaringScopes.set(id, parent);
    if (local) localTypeScopes.set(id, local);
  }

  function collectDeclarations(parsed: ParsedFile, conditional: ReadonlySet<number>): void {
    for (const def of parsed.localDefs) {
      const name = canonicalName(def.qualifiedName?.split('.').at(-1) ?? '');
      if (isClassLike(def.type) && /^(?:Swift|String|U?Int(?:8|16|32|64|128)?)$/.test(name)) {
        shadowedOperands.add(name);
      }
      if (!conditional.has(def.declarationRange?.startLine ?? -1)) continue;
      conditionalDefs.add(def.nodeId);
      if (isClassLike(def.type) && name) conditionalTypes.add(name);
    }
  }

  function collectExtensions(parsed: ParsedFile, source: string): void {
    if (!source.includes('extension')) return;
    const extendedType = swiftExtensionOwnerReader(source);
    const inherits = new Set(
      parsed.referenceSites.filter((r) => r.kind === 'inherits').map((r) => r.inScope),
    );
    for (const scope of parsed.scopes) {
      if (scope.kind !== 'Class') continue;
      const addsConformance = inherits.has(scope.id);
      if (scope.ownedDefs.some((d) => isClassLike(d.type))) continue;
      const written = extendedType(scope);
      if (written === undefined) continue;
      extensionOwners.set(scope.id, written);
      if (!addsConformance && !scope.ownedDefs.some((d) => d.qualifiedName?.endsWith('.subscript')))
        continue;
      const tail = written.slice(written.lastIndexOf('.') + 1);
      if (addsConformance || aliases.has(tail)) incompleteOwners.add(tail);
    }
  }

  function collectFile(parsed: ParsedFile): void {
    const evidence = parsed.captureSideChannel as Partial<SwiftCaptureSideChannel> | undefined;
    for (const [scope, parameters] of evidence?.indexTypeParameters ?? []) {
      for (const name of parameters) {
        const key = `${parsed.filePath}:${name}`;
        const scopes = typeParameters.get(key) ?? [];
        scopes.push(scope);
        typeParameters.set(key, scopes);
      }
    }
    for (const [line, column, access] of evidence?.indexTypeAccess ?? []) {
      nominalAccess.set(`${parsed.filePath}:${line}:${column}`, access);
    }
    for (const signature of evidence?.indexSignatures ?? []) {
      signatures.set(`${parsed.filePath}:${signature.line}:${signature.column}`, signature);
    }
    const source = ctx.fileContents.get(parsed.filePath) ?? '';
    collectScopes(parsed);
    collectDeclarations(parsed, swiftConditionalLines(source));
    collectExtensions(parsed, source);
  }
  for (const parsed of parsedFiles) collectFile(parsed);
  // An extension of Alias can add an overload to Table, also through Alias2.
  for (const owner of incompleteOwners) {
    for (const target of aliases.get(owner) ?? []) incompleteOwners.add(target);
  }

  const files = new Map(parsedFiles.map((file) => [file.filePath, file]));
  const typeVisible = swiftTypeVisibility(parsedFiles, ctx.resolutionConfig, {
    exactImports: true,
  });
  const extensionVisible = swiftTypeVisibility(parsedFiles, ctx.resolutionConfig);
  function visibleNominalAccess(
    type: SymbolDefinition,
    parsed: ParsedFile,
    sameModule: boolean,
    testable: boolean,
  ): boolean {
    const at = type.declarationRange;
    const access = nominalAccess.get(`${type.filePath}:${at?.startLine}:${at?.startCol}`);
    if (!access || FILE_LOCAL.has(access)) return false;
    if (sameModule || access === 'public' || access === 'open') return true;
    if (access === 'internal') return testable;
    if (access !== 'package') return false;
    const declaring = swiftPackageDirectory(parsed.filePath, packageRoots, ctx.resolutionConfig);
    return (
      declaring !== undefined &&
      declaring === swiftPackageDirectory(type.filePath, packageRoots, ctx.resolutionConfig)
    );
  }

  function localOwner(id: ScopeId): string | undefined {
    const scope = indexes.scopeTree.getScope(id);
    if (scope?.kind !== 'Class') return undefined;
    const owner = scope.ownedDefs.find((d) => isClassLike(d.type));
    if (owner) return owner.nodeId;
    const written = extensionOwners.get(id);
    return written && scope.parent
      ? findClassBindingInScope(scope.parent, written, indexes, undefined, {
          purpose: 'type',
          uniqueQualifiedNameFallback: false,
        })?.nodeId
      : undefined;
  }

  function sameFileTypeVisible(
    target: SymbolDefinition,
    parsed: ParsedFile,
    useScope: ScopeId,
  ): boolean {
    const ancestry = [useScope, ...indexes.scopeTree.getAncestors(useScope)];
    let nominal: SymbolDefinition | undefined = target;
    while (nominal) {
      const parent = declaringScopes.get(nominal.nodeId);
      if (!parent || parent === parsed.moduleScope) return true;
      const at = nominal.declarationRange;
      const access = nominalAccess.get(`${parsed.filePath}:${at?.startLine}:${at?.startCol}`);
      if (access === 'private' && !ancestry.includes(parent)) {
        const owner = localOwner(parent);
        if (!owner || !ancestry.some((scope) => localOwner(scope) === owner)) return false;
      }
      const enclosing = localOwner(parent);
      nominal = enclosing ? indexes.defs.get(enclosing) : undefined;
    }
    return true;
  }

  function nominalAccessible(
    target: SymbolDefinition,
    parsed: ParsedFile,
    scope: ScopeId,
  ): boolean {
    if (target.filePath === parsed.filePath) return sameFileTypeVisible(target, parsed, scope);
    if (!typeVisible(parsed, target)) return false;
    const targetKeys = swiftModuleKeysOf(target.filePath, ctx.resolutionConfig);
    const ownKeys = new Set(swiftModuleKeysOf(parsed.filePath, ctx.resolutionConfig));
    const sameModule = targetKeys.some((key) => ownKeys.has(key));
    const imports = new Set(
      (parsed.captureSideChannel as SwiftCaptureSideChannel | undefined)?.testableModules,
    );
    const testable = targetKeys.some((key) =>
      imports.has(swiftModuleSpecOf(key, ctx.resolutionConfig)?.name ?? ''),
    );
    for (
      let type: SymbolDefinition | undefined = target;
      type;
      type = type.ownerId ? indexes.defs.get(type.ownerId) : undefined
    ) {
      if (!visibleNominalAccess(type, parsed, sameModule, testable)) return false;
    }
    return true;
  }

  function returnTypeVisible(declaration: SymbolDefinition, spelling: string): boolean {
    const parsed = files.get(declaration.filePath);
    const scope = memberScopes.get(declaration.nodeId);
    if (!parsed || !scope) return false;
    const bound = findClassBindingInScope(scope, spelling, indexes, undefined, {
      purpose: 'type',
      uniqueQualifiedNameFallback: false,
    });
    const candidates = bound
      ? [bound]
      : [...indexes.qualifiedNames.get(spelling)]
          .map((id) => indexes.defs.get(id))
          .filter(
            (d): d is SymbolDefinition => !!d && isClassLike(d.type) && typeVisible(parsed, d),
          );
    if (candidates.length !== 1) return false;
    const target = candidates[0];
    const local = localTypeScopes.get(target.nodeId);
    if (local && scope !== local && !indexes.scopeTree.getAncestors(scope).includes(local))
      return false;
    return nominalAccessible(target, parsed, scope);
  }
  const resultSpellings = new Map<string, string | undefined>();
  function writtenResult(
    declaration: SymbolDefinition,
    signature: SwiftIndexSignature,
  ): string | undefined {
    if (!signature.extensionResult) return declaration.returnType;
    const owner = declaration.ownerId ? indexes.defs.get(declaration.ownerId) : undefined;
    if (!owner?.declarationRange) return undefined;
    const key = `${owner.filePath}:${owner.declarationRange.startLine}:${owner.declarationRange.startCol}`;
    const head = signature.extensionResult.split('.')[0];
    const payload = files.get(owner.filePath)?.captureSideChannel as
      | SwiftCaptureSideChannel
      | undefined;
    if (!payload?.indexTypeParameters) return undefined;
    const generic = typeParameters.get(`${owner.filePath}:${head}`);
    if (
      !nominalAccess.has(key) ||
      head === 'Self' ||
      generic?.some((scope) => containsPosition(scope, owner.declarationRange))
    )
      return undefined;
    return signature.extensionResult;
  }

  function resultOf(
    declaration: SymbolDefinition,
    signature: SwiftIndexSignature,
  ): string | undefined {
    if (!resultSpellings.has(declaration.nodeId)) {
      const result = writtenResult(declaration, signature);
      const resultSpelling =
        result &&
        NOMINAL_RESULT.test(result) &&
        !result.split('.').some((part) => aliases.has(part) || conditionalTypes.has(part)) &&
        returnTypeVisible(declaration, result)
          ? result
          : undefined;
      resultSpellings.set(declaration.nodeId, resultSpelling);
    }
    return resultSpellings.get(declaration.nodeId);
  }
  function privateAccess(declaration: SymbolDefinition, site: ReferenceSite): Access {
    const classes = [site.inScope, ...indexes.scopeTree.getAncestors(site.inScope)]
      .map((id) => indexes.scopeTree.getScope(id))
      .filter((scope) => scope?.kind === 'Class');
    if (!classes.length) return 'hidden';
    return classes.some((scope) => scope?.ownedDefs.some((d) => d.nodeId === declaration.ownerId))
      ? 'visible'
      : 'unknown';
  }

  function importedAccess(access: string, from: ParsedFile, declaration: SymbolDefinition): Access {
    if (access === 'package') {
      const caller = swiftPackageDirectory(from.filePath, packageRoots, ctx.resolutionConfig);
      const declared = swiftPackageDirectory(
        declaration.filePath,
        packageRoots,
        ctx.resolutionConfig,
      );
      if (caller === undefined || declared === undefined) return 'unknown';
      return caller === declared ? 'visible' : 'hidden';
    }
    const testable = (from.captureSideChannel as SwiftCaptureSideChannel | undefined)
      ?.testableModules;
    return testable?.length ||
      from.parsedImports.some((imp) => imp.restrictedVisibility === 'testable')
      ? 'unknown'
      : 'hidden';
  }

  function accessFrom(
    signature: SwiftIndexSignature,
    declaration: SymbolDefinition,
    from: ParsedFile,
    site: ReferenceSite,
  ): Access {
    if (signature.extensionResult && !extensionVisible(from, declaration)) return 'hidden';
    const sameFile = from.filePath === declaration.filePath;
    if (FILE_LOCAL.has(signature.access)) {
      if (!sameFile) return 'hidden';
      return signature.access === 'fileprivate' ? 'visible' : privateAccess(declaration, site);
    }
    if (signature.access === 'public' || sameFile) return 'visible';
    const ownKeys = new Set(swiftModuleKeysOf(from.filePath, ctx.resolutionConfig));
    if (
      swiftModuleKeysOf(declaration.filePath, ctx.resolutionConfig).some((key) => ownKeys.has(key))
    )
      return 'visible';
    return importedAccess(signature.access, from, declaration);
  }

  function rank(
    declaration: SymbolDefinition,
    from: ParsedFile,
    receiver: string,
    site: ReferenceSite,
  ): RankedSubscript | 'hidden' | undefined {
    const at = declaration.declarationRange;
    const signature = signatures.get(`${declaration.filePath}:${at?.startLine}:${at?.startCol}`);
    if (!signature || conditionalDefs.has(declaration.nodeId)) return undefined;
    const access = accessFrom(signature, declaration, from, site);
    if (access === 'hidden') return 'hidden';
    if (access === 'unknown' || signature.contextual) return undefined;
    const operand = signature.operand;
    if (
      !operand ||
      operand.split('.').some((part) => aliases.has(part) || shadowedOperands.has(part))
    )
      return undefined;
    const simpleOperand = operand.replace(/^Swift\./, '');
    if (simpleOperand === 'String' && !incompleteOwners.has('String')) return 'hidden';
    const fit = integerOperandsFit(operand, receiver, site.indexOrdinal);
    if (!fit) return undefined;
    return {
      overflows: fit === 'overflows',
      declaration,
      signature,
      resultSpelling: resultOf(declaration, signature),
      resultScope: signature.extensionResult ? memberScopes.get(declaration.nodeId) : undefined,
      literalRank: simpleOperand === 'Int' ? 0 : 1,
      formRank: FORM_RANK[signature.form],
    };
  }

  function selectSubscript(
    owner: SymbolDefinition,
    members: readonly SymbolDefinition[],
    declaredAt: ScopeId,
    site: ReferenceSite,
  ): RankedSubscript | undefined {
    const declared = files.get(indexes.scopeTree.getScope(declaredAt)?.filePath ?? '');
    const from = files.get(indexes.scopeTree.getScope(site.inScope)?.filePath ?? '');
    const receiver = site.explicitReceiver?.name;
    if (!declared || !from || !receiver || !typeVisible(declared, owner)) return undefined;
    if (
      [owner.nodeId, ...indexes.methodDispatch.mroFor(owner.nodeId)].some((id) => {
        const name = indexes.defs.get(id)?.qualifiedName?.split('.').at(-1);
        return (
          name === undefined || incompleteOwners.has(canonicalName(name)) || conditionalDefs.has(id)
        );
      })
    )
      return undefined;
    const viable: RankedSubscript[] = [];
    for (const declaration of members) {
      const candidate = rank(declaration, from, receiver, site);
      if (!candidate) return undefined;
      if (candidate !== 'hidden') viable.push(candidate);
    }
    const chosen = preferredSubscript(viable);
    return chosen?.overflows ? undefined : chosen;
  }
  checks.set(indexes, selectSubscript);
}

function preferredSubscript(viable: readonly RankedSubscript[]): RankedSubscript | undefined {
  const best = viable.filter(
    (a) =>
      !viable.some(
        (b) =>
          b.literalRank <= a.literalRank &&
          b.formRank <= a.formRank &&
          (b.literalRank < a.literalRank || b.formRank < a.formRank),
      ),
  );
  const [first] = best;
  if (first?.resultSpelling === undefined) return undefined;
  if (best.length === 1) return first;
  // Overrides of one signature are one dispatch family. Equal-ranked
  // unrelated signatures (e.g. Int8 and UInt8) can be ambiguous in Swift.
  if (
    best.every(
      (item) =>
        item.signature.form === 'ordinary' && item.signature.operand === first.signature.operand,
    ) &&
    best.filter((item) => !item.signature.overrides).length === 1 &&
    new Set(best.map((item) => item.declaration.ownerId)).size === best.length
  ) {
    // The candidates follow the receiver's MRO, so the first declaration
    // is the most-derived override visible at this statically typed use.
    return best.every((item) => item.resultSpelling !== undefined) ? first : undefined;
  }
  return undefined;
}

interface RankedSubscript {
  readonly declaration: SymbolDefinition;
  readonly overflows: boolean;
  readonly resultSpelling?: string;
  readonly resultScope?: ScopeId;
  readonly signature: SwiftIndexSignature;
  readonly literalRank: number;
  readonly formRank: number;
}

export const resolveSwiftSubscriptMember: NonNullable<ScopeResolver['resolveReceiverMember']> = (
  owner,
  name,
  site,
  indexes,
  model,
): ReceiverMemberResolution | undefined => {
  if (site.callForm !== 'index' || name !== 'subscript') return undefined;
  const members = [
    ...new Set([owner.nodeId, ...indexes.methodDispatch.mroFor(owner.nodeId)]),
  ].flatMap((ownerId) => model.methods.lookupAllByOwner(ownerId, name));
  const selected = checks.get(indexes)?.(owner, members, site.lookupScope ?? site.inScope, site);
  if (!selected) return { kind: 'unknown', candidateIds: members.map((member) => member.nodeId) };
  const resultType =
    selected.resultScope && selected.resultSpelling
      ? { spelling: selected.resultSpelling, scope: selected.resultScope }
      : undefined;
  return { kind: 'resolved', definition: selected.declaration, ...(resultType && { resultType }) };
};
