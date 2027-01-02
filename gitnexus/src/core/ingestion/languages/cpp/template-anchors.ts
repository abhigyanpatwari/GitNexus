import type { ParsedFile, SymbolDefinition } from 'gitnexus-shared';
import {
  positionKey,
  type GraphNodeLookup,
} from '../../scope-resolution/graph-bridge/node-lookup.js';
import { cppTemplateTokens } from './template-parameters.js';
import { cppTemplateSignature } from './template-signature.js';

/** The tokens of the return type, with its template parameters numbered as in the
 * signature. A definition can have other spaces, and C++20 lets it omit typename. */
function numberedReturnType(def: SymbolDefinition): string | undefined {
  const names = def.typeParameters?.map(({ name }) => name) ?? [];
  if (!def.returnType) return;
  const tokens = Array.from(cppTemplateTokens(def.returnType), ([token, bindable]) => {
    // The T in lib::T is not the parameter T.
    const slot = bindable ? names.indexOf(token) : -1;
    return slot < 0 ? token : `$${slot}`;
  });
  return tokens.filter((token) => token !== 'typename').join(' ');
}

/** A prototype and its body in one file share a graph node, which has the
 * position of the first. Overloads that differ only in an enable_if return
 * type have the same name and parameters, so the other declaration can only
 * find its node through the first one. */
export function anchorCppTemplateRedeclarations(parsed: ParsedFile, lookup: GraphNodeLookup): void {
  const nodeAt = (def: SymbolDefinition) =>
    lookup.get(
      positionKey(
        def.filePath,
        'Function',
        (def.declarationRange?.startLine ?? 0) - 1,
        def.qualifiedName?.split('.').at(-1) ?? '',
      ),
    );
  const first = new Map<string, SymbolDefinition>();
  for (const def of parsed.localDefs) {
    if (def.type !== 'Function' || !def.templateConstraints || !def.declarationRange) continue;
    const key = JSON.stringify([
      def.namespacePrefix,
      def.qualifiedName,
      cppTemplateSignature(def, def.parameterTypes ?? []),
      numberedReturnType(def),
    ]);
    const prior = first.get(key);
    if (!prior) first.set(key, def);
    else if (!def.graphPosition && nodeAt(def) === undefined && nodeAt(prior)) {
      const { startLine, startCol } = prior.declarationRange!;
      def.graphPosition = { startLine, startCol };
    }
  }
}
