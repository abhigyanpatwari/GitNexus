import type { ParsedFile, SymbolDefinition } from 'gitnexus-shared';
import {
  exactPositionKey,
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
  const tokens: string[] = [];
  for (const [token, bindable] of cppTemplateTokens(def.returnType)) {
    // The T in lib::T is not the parameter T, and a literal can hold any word.
    const slot = bindable ? names.indexOf(token) : -1;
    if (!bindable || token !== 'typename') tokens.push(slot < 0 ? token : `$${slot}`);
  }
  return tokens.join(' ');
}

/** The templates with one name and the same parameters. */
interface TemplateOverloads {
  /** The first declaration for each return type. */
  readonly first: Map<string | undefined, SymbolDefinition>;
  /** Those with a node that no other declaration has used yet. */
  readonly single: Set<SymbolDefinition>;
  /** Declarations without a node, and with a return type that no earlier one has. */
  readonly open: SymbolDefinition[];
}

function anchorAt(def: SymbolDefinition, prior: SymbolDefinition) {
  const { startLine = 0, startCol = 0 } = prior.declarationRange ?? {};
  def.graphPosition ??= { startLine, startCol };
}

/** A prototype and its body in one file share a graph node, which has the
 * position of the first. Overloads that differ only in an enable_if return
 * type have the same name and parameters, so the other declaration can only
 * find its node through the first one. */
export function anchorCppTemplateRedeclarations(parsed: ParsedFile, lookup: GraphNodeLookup): void {
  const nodeAt = ({ filePath, declarationRange, qualifiedName }: SymbolDefinition) => {
    const line = (declarationRange?.startLine ?? 0) - 1;
    const name = qualifiedName?.split('.').at(-1) ?? '';
    // Two prototypes can share a line.
    return (
      lookup.get(exactPositionKey(filePath, 'Function', line, declarationRange?.startCol ?? 0)) ??
      lookup.get(positionKey(filePath, 'Function', line, name))
    );
  };
  const signatures = new Map<string, TemplateOverloads>();
  for (const def of parsed.localDefs) {
    if (def.type !== 'Function' || !def.templateConstraints || !def.declarationRange) continue;
    const key = JSON.stringify([
      def.namespacePrefix,
      def.qualifiedName,
      cppTemplateSignature(def, def.parameterTypes ?? []),
    ]);
    const overloads = signatures.get(key) ?? { first: new Map(), single: new Set(), open: [] };
    signatures.set(key, overloads);
    const { first, single, open } = overloads;
    const hasNode = nodeAt(def) !== undefined;
    const returnType = numberedReturnType(def);
    const prior = first.get(returnType);
    if (!prior) {
      first.set(returnType, def);
      if (nodeAt(def)) single.add(def);
      else if (!hasNode) open.push(def);
    } else if (!hasNode && nodeAt(prior)) {
      anchorAt(def, prior);
      single.delete(prior);
    }
  }
  // The names in "Number make(T)" and "int make(T)" can stand for one type. If one
  // declaration and one body are left, they belong together.
  for (const { single, open } of signatures.values()) {
    const [prior] = single;
    if (single.size === 1 && open.length === 1) anchorAt(open[0], prior);
  }
}
