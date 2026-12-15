import type { ParsedFile, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import { declarationPosition } from './package-facts.js';
import { indexAliases, kotlinLambdaFacts, visibleAliases } from './lambda-types.js';

// Keep the original signature and graph ID intact. In particular a caller
// and a declaration can have different bindings for the same spelling.
const parameterViews = new WeakMap<SymbolDefinition, readonly string[]>();

export function integerParameterTypes(def: SymbolDefinition): readonly string[] | undefined {
  return parameterViews.get(def);
}

function integerName(
  file: ParsedFile,
  scopes: ScopeResolutionIndexes,
  aliases: ReturnType<typeof indexAliases>,
): string {
  const claim = lookupNameClaim(file.moduleScope, 'Int', scopes, { purpose: 'type' });
  const defs = claim.bindings.length
    ? claim.bindings.map(({ def }) => def)
    : visibleAliases(file, 'Int', aliases);
  if (!defs.length) return claim.status === 'absent' ? 'kotlin.Int' : '';
  const def = defs[0];
  if (defs.some((other) => other.nodeId !== def.nodeId)) return '';
  if (def.type === 'Class' || def.type === 'Interface') return '<Int:' + def.nodeId + '>';
  if (def.type !== 'TypeAlias' || !def.nameRange) return '';
  const position = declarationPosition(def.nameRange);
  const target = kotlinLambdaFacts
    .get(def.filePath)
    ?.aliases.find(([key]) => key === position)?.[2];
  return target === 'Int' ? '' : (target ?? '');
}

/** Resolve a potentially shadowed default import only after linking. */
export function kotlinIntegerTypes(files: readonly ParsedFile[], scopes: ScopeResolutionIndexes) {
  const aliases = indexAliases(files);
  const names = new Map<string, string>();
  for (const file of files) {
    const name = integerName(file, scopes, aliases);
    if (name === 'kotlin.Int') continue;
    names.set(file.filePath, name);
    for (const scope of file.scopes) {
      for (const def of scope.ownedDefs) {
        const types = def.declaredParameterTypes ?? def.parameterTypes;
        if (types?.includes('Int'))
          parameterViews.set(
            def,
            types.map((type) => (type === 'Int' ? name : type)),
          );
      }
    }
  }
  return names;
}
