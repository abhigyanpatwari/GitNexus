import type { ParsedFile, SymbolDefinition } from 'gitnexus-shared';
import { logger } from '../../../logger.js';
import { isClassLike, populateClassOwnedMembers } from '../../scope-resolution/scope/walkers.js';

import { goPackageDir, inferGoPackageName } from './package-clause.js';
import { normalizeGoTypeName } from './interpret.js';
import { stampGoInterfaceTypeParameters } from './generic-type-parameters.js';
import {
  goFileBuildConstraint,
  goBuildConstraintsMayOverlap,
  type GoBuildConstraint,
} from './build-constraints.js';

/** Bound on the sample of no-package-clause paths named in the warning. */
const SKIPPED_SAMPLE_CAP = 5;

/**
 * Populate `ownerId` on Go Method defs by matching receiver types
 * extracted from `@type-binding.self` captures against struct defs in
 * the module scope.
 *
 * Go method declarations are top-level (`func (r *T) M()`), not nested
 * inside a struct body. The generic `populateClassOwnedMembers` requires
 * the method's parent scope to be a `Class` scope, which never matches
 * Go. This pass bridges the gap by reading the self typeBinding that
 * `synthesizeGoReceiverBinding` creates, locating the matching struct
 * def, and stamping `ownerId` onto the Method def.
 */
export function populateGoOwners(parsed: ParsedFile): void {
  // 1. Standard nested-class pass — stamps ownerId on Property/Method defs
  //    inside Class scopes. With Class scopes now created for Go
  //    struct/interface declarations, this handles struct field ownership.
  populateClassOwnedMembers(parsed);

  populateGoOwnersInPackage([parsed]);
}

export function populateGoWorkspaceOwners(
  parsedFiles: readonly ParsedFile[],
  ctx: { readonly fileContents: ReadonlyMap<string, string> },
): void {
  // Generic interfaces get their type-parameter list stamped here rather than at
  // capture time, because this is the first main-thread hook that sees BOTH the
  // parsed scopes and the file text (it already reads `fileContents` for the
  // package clause). `detectGoInterfaceImplementations` runs later in the same
  // pass and is the only reader. See `stampGoInterfaceTypeParameters`.
  stampGoInterfaceTypeParameters(parsedFiles, ctx.fileContents);

  const filesByPackage = new Map<string, ParsedFile[]>();
  // A file with no resolvable package clause is dropped from ownership
  // resolution entirely — its methods never attach to a struct declared in a
  // sibling file. That used to be a bare `continue` with no trace, which is the
  // same false-safe silence #2813 was filed about. Report it once, bounded
  // (mirrors the fan-out-cap warning in scope-resolution/pipeline/run.ts).
  let skippedCount = 0;
  const skippedSample: string[] = [];
  for (const parsed of parsedFiles) {
    const pkgName = inferGoPackageName(ctx.fileContents.get(parsed.filePath) ?? '');
    if (pkgName === null) {
      // Count everything, retain only the sample — a misrouted vendored tree
      // would otherwise accumulate one path reference per file to print five.
      skippedCount += 1;
      if (skippedSample.length < SKIPPED_SAMPLE_CAP) skippedSample.push(parsed.filePath);
      continue;
    }
    const key = `${goPackageDir(parsed.filePath)}\0${pkgName}`;
    const bucket = filesByPackage.get(key) ?? [];
    bucket.push(parsed);
    filesByPackage.set(key, bucket);
  }
  if (skippedCount > 0) {
    logger.warn(
      { skippedFiles: skippedCount, sample: skippedSample },
      'go: files with no resolvable package clause were excluded from method-owner ' +
        'resolution (their methods cannot attach to structs declared in sibling files)',
    );
  }

  for (const bucket of filesByPackage.values()) {
    populateGoOwnersInPackage(bucket, ctx.fileContents);
  }
}

// Structural implementation checks run before the sibling binding pass.
// Keep only package-scope alias declarations from the same package bucket.
// Import resolution copies ParsedFile while preserving its scopes.
const signatureAliases = new WeakMap<
  ParsedFile['scopes'],
  {
    aliases: ReadonlyMap<string, readonly SymbolDefinition[]>;
    constraints: ReadonlyMap<string, GoBuildConstraint>;
  }
>();

function recordGoSignatureAliases(
  files: readonly ParsedFile[],
  constraints: ReadonlyMap<string, GoBuildConstraint>,
): void {
  const aliases = new Map<string, SymbolDefinition[]>();
  for (const file of files) {
    const module = file.scopes.find((scope) => scope.id === file.moduleScope);
    for (const [name, refs] of module?.bindings ?? []) {
      for (const { def } of refs) {
        if (def.type !== 'TypeAlias' || def.filePath !== file.filePath) continue;
        const matches = aliases.get(name) ?? [];
        matches.push(def);
        aliases.set(name, matches);
      }
    }
  }
  const group = { aliases, constraints };
  for (const file of files) signatureAliases.set(file.scopes, group);
}

/** An ordinary source file cannot see an alias declared only in a test.
 * Distinct declarations in potentially active build variants are ambiguous. */
export function goSignatureAlias(
  file: ParsedFile,
  name: string,
): SymbolDefinition | null | undefined {
  const group = signatureAliases.get(file.scopes);
  const aliases = group?.aliases.get(name);
  if (!group || !aliases) return undefined;
  const source = group.constraints.get(file.filePath) ?? null;
  let selected: SymbolDefinition | undefined;
  for (const alias of aliases) {
    if (alias.filePath.endsWith('_test.go') && !file.filePath.endsWith('_test.go')) continue;
    if (!goBuildConstraintsMayOverlap(source, group.constraints.get(alias.filePath) ?? null))
      continue;
    if (selected && selected.nodeId !== alias.nodeId) return null;
    selected = alias;
  }
  return selected;
}

function populateGoOwnersInPackage(
  parsedFiles: readonly ParsedFile[],
  fileContents?: ReadonlyMap<string, string>,
): void {
  // Receiver base types must be declared at package scope. Struct defs live
  // in their own Class scopes; local types below a Function or Block cannot
  // own top-level methods or make a package-level candidate ambiguous.
  // Keep candidates until each method's build constraints are known. Two
  // declarations in disjoint build variants are not competing owners.
  type Owner = { nodeId: string; qualifiedName: string; filePath: string };
  const structByQualifiedName = new Map<string, Map<string, Owner>>();
  const constraints = new Map(
    parsedFiles.map((parsed) => [
      parsed.filePath,
      goFileBuildConstraint(parsed.filePath, fileContents?.get(parsed.filePath)),
    ]),
  );
  if (fileContents) recordGoSignatureAliases(parsedFiles, constraints);
  for (const parsed of parsedFiles) {
    const moduleIds = new Set(
      parsed.scopes.filter((scope) => scope.kind === 'Module').map((scope) => scope.id),
    );
    for (const scope of parsed.scopes) {
      if (
        scope.kind !== 'Module' &&
        !(scope.kind === 'Class' && scope.parent !== null && moduleIds.has(scope.parent))
      ) {
        continue;
      }
      for (const def of scope.ownedDefs) {
        if (isClassLike(def.type) && def.qualifiedName) {
          const candidates =
            structByQualifiedName.get(def.qualifiedName) ?? new Map<string, Owner>();
          candidates.set(def.nodeId, {
            nodeId: def.nodeId,
            qualifiedName: def.qualifiedName,
            filePath: parsed.filePath,
          });
          structByQualifiedName.set(def.qualifiedName, candidates);
        }
      }
    }
  }

  // 2. Go-specific method owner: each Method def lives in a Function
  //    scope whose typeBindings carry the self entry (kept there by
  //    goBindingScopeFor). Match the self rawName against struct defs.
  const candidatesByReceiver = new Map<string, readonly Owner[]>();
  if (structByQualifiedName.size > 0) {
    for (const parsed of parsedFiles) {
      const compatibleFiles = new Map<string, boolean>();
      for (const scope of parsed.scopes) {
        if (scope.kind !== 'Function') continue;
        const methodDefs = scope.ownedDefs.filter((d) => d.type === 'Method');
        if (methodDefs.length === 0) continue;

        // Find the self typeBinding in this Function scope.
        let receiverType: string | undefined;
        let receiverKind: 'value' | 'pointer' = 'value';
        for (const [, tb] of scope.typeBindings) {
          if (tb.source === 'self') {
            receiverType = tb.rawName;
            receiverKind = tb.rawName.trim().startsWith('*') ? 'pointer' : 'value';
            break;
          }
        }
        if (receiverType === undefined) continue;
        receiverType = normalizeGoTypeName(receiverType);

        // The per-file pass may have found a local declaration before the
        // workspace revealed a duplicate. Recompute receiver ownership from
        // the complete package instead of retaining that premature choice.
        for (const def of methodDefs) {
          delete (def as { ownerId?: string }).ownerId;
          delete (def as { goReceiverKind?: 'value' | 'pointer' }).goReceiverKind;
        }

        let candidates = candidatesByReceiver.get(receiverType);
        if (candidates === undefined) {
          const exact = structByQualifiedName.get(receiverType);
          candidates = exact
            ? [...exact.values()]
            : [...structByQualifiedName]
                .filter(([qname]) => qname.endsWith('.' + receiverType))
                .flatMap(([, defs]) => [...defs.values()]);
          candidatesByReceiver.set(receiverType, candidates);
        }
        let owner: Owner | null | undefined;
        for (const candidate of candidates) {
          let compatible = compatibleFiles.get(candidate.filePath);
          if (compatible === undefined) {
            compatible = goBuildConstraintsMayOverlap(
              constraints.get(parsed.filePath) ?? null,
              constraints.get(candidate.filePath) ?? null,
            );
            compatibleFiles.set(candidate.filePath, compatible);
          }
          if (!compatible) continue;
          if (owner !== undefined && owner.nodeId !== candidate.nodeId) {
            owner = null;
            break;
          }
          owner = candidate;
        }
        if (owner !== undefined && owner !== null) {
          for (const def of methodDefs) {
            (def as { ownerId?: string }).ownerId = owner.nodeId;
            (def as { goReceiverKind?: 'value' | 'pointer' }).goReceiverKind = receiverKind;
            const simpleName = def.qualifiedName?.split('.').pop() ?? def.qualifiedName;
            if (simpleName !== undefined && !def.qualifiedName?.includes('.')) {
              (def as { qualifiedName?: string }).qualifiedName =
                `${owner.qualifiedName}.${simpleName}`;
            }
          }
        }
      }
    }
  }
}
