import type { ParsedFile, ReferenceSite, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import type {
  ReceiverMemberResolution,
  ScopeResolver,
} from '../../scope-resolution/contract/scope-resolver.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { findClassBindingInScope, isClassLike } from '../../scope-resolution/scope/walkers.js';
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
) => SymbolDefinition | undefined;
const checks = new WeakMap<ScopeResolutionIndexes, SubscriptCheck>();
const NOMINAL_RESULT = new RegExp(`^${SWIFT_TYPE_IDENT}(?:\\.${SWIFT_TYPE_IDENT})*$`, 'u');

/** Actual argument values matter for Int8 etc. The receiver-chain capture
 *  already proved every index step is an integer literal. Require each written
 *  operand to fit the selected type, and decline more complicated spellings. */
function integerOperandsFit(type: string, receiver: string): boolean {
  const match = /^(?:Swift\.)?(U?)Int(8|16|32|64|128)?$/.exec(type);
  if (match === null) return false;
  const bits = Number(match[2] ?? 32) - (match[1] === 'U' ? 0 : 1);
  const limit = 1n << BigInt(bits);
  const brackets = receiver.split('[').slice(1);
  return (
    brackets.length !== 0 &&
    brackets.every((suffix) => {
      const end = suffix.indexOf(']');
      if (end < 0) return false;
      const value = suffix.slice(0, end).trim().replaceAll('_', '');
      return (
        value.length <= 130 &&
        /^(?:[0-9]+|0x[0-9a-f]+|0b[01]+|0o[0-7]+)$/i.test(value) &&
        BigInt(value) < limit
      );
    })
  );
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
  const nominalAccess = new Map<string, string>();
  const signatures = new Map<string, SwiftIndexSignature>();
  for (const parsed of parsedFiles) {
    const evidence = parsed.captureSideChannel as Partial<SwiftCaptureSideChannel> | undefined;
    for (const [line, column, access] of evidence?.indexTypeAccess ?? []) {
      nominalAccess.set(`${parsed.filePath}:${line}:${column}`, access);
    }
    for (const scope of parsed.scopes) {
      if (scope.kind !== 'Class') continue;
      for (const def of scope.ownedDefs) {
        if (def.qualifiedName?.endsWith('.subscript')) memberScopes.set(def.nodeId, scope.id);
        if (isClassLike(def.type) && scope.parent !== parsed.moduleScope) {
          const local = indexes.scopeTree.getAncestors(scope.id).find((id) => {
            const kind = indexes.scopeTree.getScope(id)?.kind;
            return (
              kind === 'Function' || kind === 'Block' || kind === 'Expression' || kind === 'Object'
            );
          });
          if (local) localTypeScopes.set(def.nodeId, local);
        }
      }
    }
    for (const signature of evidence?.indexSignatures ?? []) {
      signatures.set(`${parsed.filePath}:${signature.line}:${signature.column}`, signature);
    }
    const source = ctx.fileContents.get(parsed.filePath);
    for (const def of parsed.localDefs) {
      if (!isClassLike(def.type)) continue;
      const name = canonicalName(def.qualifiedName?.split('.').at(-1) ?? '');
      if (/^(?:Swift|String|U?Int(?:8|16|32|64|128)?)$/.test(name)) shadowedOperands.add(name);
    }
    if (source === undefined) continue;
    const conditional = swiftConditionalLines(source);
    if (conditional.size !== 0) {
      for (const def of parsed.localDefs) {
        if (!conditional.has(def.declarationRange?.startLine ?? -1)) continue;
        conditionalDefs.add(def.nodeId);
        if (isClassLike(def.type) && def.qualifiedName)
          conditionalTypes.add(
            canonicalName(def.qualifiedName.slice(def.qualifiedName.lastIndexOf('.') + 1)),
          );
      }
    }
    if (!source.includes('extension')) continue;
    const extendedType = swiftExtensionOwnerReader(source);
    const inherits = new Set(
      parsed.referenceSites.filter((r) => r.kind === 'inherits').map((r) => r.inScope),
    );
    for (const scope of parsed.scopes) {
      if (scope.kind !== 'Class') continue;
      const addsConformance = inherits.has(scope.id);
      if (!addsConformance && !scope.ownedDefs.some((d) => d.qualifiedName?.endsWith('.subscript')))
        continue;
      const written = extendedType(scope);
      if (written === undefined) continue;
      const tail = written.slice(written.lastIndexOf('.') + 1);
      if (addsConformance || aliases.has(tail)) incompleteOwners.add(tail);
    }
  }
  // An extension of Alias can add an overload to Table, also through Alias2.
  for (const owner of incompleteOwners) {
    for (const target of aliases.get(owner) ?? []) incompleteOwners.add(target);
  }

  const files = new Map(parsedFiles.map((file) => [file.filePath, file]));
  const typeVisible = swiftTypeVisibility(parsedFiles, ctx.resolutionConfig, {
    exactImports: true,
  });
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
            (def): def is SymbolDefinition =>
              !!def && isClassLike(def.type) && typeVisible(parsed, def),
          );
    if (candidates.length !== 1) return false;
    const [target] = candidates;
    const local = localTypeScopes.get(target.nodeId);
    if (local && scope !== local && !indexes.scopeTree.getAncestors(scope).includes(local))
      return false;
    if (target.filePath === declaration.filePath) return true;
    if (!typeVisible(parsed, target)) return false;
    const ownKeys = swiftModuleKeysOf(declaration.filePath, ctx.resolutionConfig);
    const targetKeys = swiftModuleKeysOf(target.filePath, ctx.resolutionConfig);
    const sameModule = ownKeys.some((key) => targetKeys.includes(key));
    const testable = (
      parsed.captureSideChannel as { testableModules?: readonly string[] } | undefined
    )?.testableModules;
    for (
      let type: SymbolDefinition | undefined = target;
      type;
      type = type.ownerId ? indexes.defs.get(type.ownerId) : undefined
    ) {
      const at = type.declarationRange;
      const access = nominalAccess.get(`${type.filePath}:${at?.startLine}:${at?.startCol}`);
      if (access === undefined || access === 'private' || access === 'fileprivate') return false;
      if (sameModule || access === 'public' || access === 'open') continue;
      if (access === 'package') {
        const declaring = swiftPackageDirectory(declaration.filePath, packageRoots);
        if (
          declaring !== undefined &&
          declaring === swiftPackageDirectory(type.filePath, packageRoots)
        )
          continue;
      }
      if (
        access !== 'internal' ||
        !targetKeys.some((key) => {
          const name = swiftModuleSpecOf(key, ctx.resolutionConfig)?.name;
          return name !== undefined && testable?.includes(name);
        })
      )
        return false;
    }
    return true;
  }
  const resultSpellings = new Map<string, string | undefined>();
  function resultOf(declaration: SymbolDefinition): string | undefined {
    if (!resultSpellings.has(declaration.nodeId)) {
      const result = declaration.returnType;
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
  checks.set(indexes, (owner, members, declaredAt, site) => {
    const fromDeclaration = files.get(indexes.scopeTree.getScope(declaredAt)?.filePath ?? '');
    const from = indexes.scopeTree.getScope(site.inScope)?.filePath;
    const receiver = site.explicitReceiver?.name;
    if (
      fromDeclaration === undefined ||
      from === undefined ||
      receiver === undefined ||
      !typeVisible(fromDeclaration, owner)
    )
      return undefined;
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
      const at = declaration.declarationRange;
      const signature = signatures.get(`${declaration.filePath}:${at?.startLine}:${at?.startCol}`);
      if (signature === undefined || conditionalDefs.has(declaration.nodeId)) return undefined;
      if (signature.access === 'fileprivate' || signature.access === 'private') {
        if (from !== declaration.filePath) continue;
        if (signature.access === 'private') {
          const ancestors = [site.inScope, ...indexes.scopeTree.getAncestors(site.inScope)];
          const classes = ancestors
            .map((id) => indexes.scopeTree.getScope(id))
            .filter((scope) => scope?.kind === 'Class');
          if (classes.length === 0) continue;
          if (
            !classes.some((scope) =>
              scope?.ownedDefs.some((def) => def.nodeId === declaration.ownerId),
            )
          )
            return undefined;
        }
      } else if (signature.access !== 'public' && from !== declaration.filePath) {
        const callerModules = swiftModuleKeysOf(from, ctx.resolutionConfig);
        if (
          !swiftModuleKeysOf(declaration.filePath, ctx.resolutionConfig).some((key) =>
            callerModules.includes(key),
          )
        ) {
          if (signature.access === 'package') {
            const callerPackage = swiftPackageDirectory(from, packageRoots);
            const declaringPackage = swiftPackageDirectory(declaration.filePath, packageRoots);
            if (callerPackage === undefined || declaringPackage === undefined) return undefined;
            if (callerPackage !== declaringPackage) continue;
          } else {
            const testable = (
              files.get(from)?.captureSideChannel as
                | { testableModules?: readonly string[] }
                | undefined
            )?.testableModules;
            if (
              testable?.length ||
              files.get(from)?.parsedImports.some((imp) => imp.restrictedVisibility === 'testable')
            )
              return undefined;
            continue;
          }
        }
      }
      if (signature.contextual) return undefined;
      const operand = signature.operand;
      if (
        operand === undefined ||
        operand.split('.').some((part) => aliases.has(part) || shadowedOperands.has(part))
      )
        return undefined;
      const simpleOperand = operand.replace(/^Swift\./, '');
      // A standard String cannot consume an integer literal unless a program
      // extension supplies a literal conformance.
      if (simpleOperand === 'String' && !incompleteOwners.has('String')) continue;
      if (!integerOperandsFit(operand, receiver)) return undefined;
      const resultSpelling = resultOf(declaration);
      viable.push({
        declaration,
        resultSpelling,
        signature,
        literalRank: simpleOperand === 'Int' ? 0 : 1,
        formRank: signature.form === 'ordinary' ? 0 : signature.form === 'defaulted' ? 1 : 2,
      });
    }
    if (!viable.length) return undefined;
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
    if (first === undefined || first.resultSpelling === undefined) return undefined;
    if (best.length === 1) return first.declaration;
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
      return best.every((item) => item.resultSpelling !== undefined)
        ? first.declaration
        : undefined;
    }
    return undefined;
  });
}

interface RankedSubscript {
  readonly declaration: SymbolDefinition;
  readonly resultSpelling?: string;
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
  return selected === undefined
    ? { kind: 'unknown', candidateIds: members.map((member) => member.nodeId) }
    : { kind: 'resolved', definition: selected };
};
