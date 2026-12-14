import type {
  BindingRef,
  CallableFlowOperand,
  CallableFlowSite,
  ParsedFile,
  ParsedImport,
  Scope,
  SymbolDefinition,
  TypeBindingTakeover,
  TypeRef,
} from 'gitnexus-shared';
import { indexExportsByName } from 'gitnexus-shared';
import { decodeReceiverChain, encodeReceiverChain } from '../../utils/receiver-chain-codec.js';

/** Normalize lexical names while letting providers preserve their import key semantics. */
export function canonicalizeBindings(
  parsed: ParsedFile,
  canonicalName: (name: string) => string,
  canonicalImport: (entry: ParsedImport) => ParsedImport = (entry) => ({
    ...entry,
    ...('localName' in entry ? { localName: canonicalName(entry.localName) } : {}),
    ...('importedName' in entry ? { importedName: canonicalName(entry.importedName) } : {}),
    ...('alias' in entry && entry.alias ? { alias: canonicalName(entry.alias) } : {}),
  }),
): ParsedFile {
  const bindingsOf = (scope: ParsedFile['scopes'][number]) => {
    const bindings = new Map<string, BindingRef[]>();
    for (const [name, values] of scope.bindings) {
      const key = canonicalName(name);
      bindings.set(key, [...(bindings.get(key) ?? []), ...values]);
    }
    return bindings;
  };
  const canonicalType = (type: TypeRef): TypeRef => ({
    ...type,
    rawName: canonicalName(type.rawName),
    ...(type.declaredSpelling ? { declaredSpelling: canonicalName(type.declaredSpelling) } : {}),
  });
  const operand = (value: CallableFlowOperand): CallableFlowOperand => ({
    ...value,
    // Qualified designators retain their written member identity, just like
    // rawQualifiedName on a reference; plain operands are lexical scope keys.
    name: value.qualifiedName ? value.name : canonicalName(value.name),
  });
  const flow = (site: CallableFlowSite): CallableFlowSite => {
    switch (site.kind) {
      case 'seed':
        return {
          ...site,
          destination: operand(site.destination),
          targetName: site.targetQualifiedName ? site.targetName : canonicalName(site.targetName),
        };
      case 'copy':
      case 'alias':
      case 'address':
        return { ...site, source: operand(site.source), destination: operand(site.destination) };
      case 'store':
        return { ...site, source: operand(site.source), pointer: operand(site.pointer) };
      case 'load':
        return { ...site, pointer: operand(site.pointer), destination: operand(site.destination) };
      case 'formal':
        // ownerName joins the written definition/graph identity, not a binding.
        return { ...site, binding: operand(site.binding) };
      case 'argument':
        return {
          ...site,
          source: operand(site.source),
          ...(site.directCalleeName
            ? { directCalleeName: canonicalName(site.directCalleeName) }
            : {}),
        };
      case 'invoke':
        return {
          ...site,
          callee: operand(site.callee),
          ...(site.receiver ? { receiver: operand(site.receiver) } : {}),
        };
    }
  };
  // Two spellings of one name (`l`, `` `l` ``) can each carry takeovers: keep
  // both lists, still ordered by `from` (#4483). The extractor gives every
  // spelling of one variable the same spans; keep each span once.
  const canonicalTakeovers = (
    takeoversByName: NonNullable<Scope['typeBindingTakeovers']>,
  ): Map<string, TypeBindingTakeover[]> => {
    const out = new Map<string, TypeBindingTakeover[]>();
    const seen = new Map<string, Set<string>>();
    for (const [name, takeovers] of takeoversByName) {
      const key = canonicalName(name);
      const list = out.get(key) ?? [];
      let spans = seen.get(key);
      if (spans === undefined) {
        spans = new Set();
        seen.set(key, spans);
      }
      for (const takeover of takeovers) {
        const { from, until, declaration: d } = takeover;
        const span =
          `${from.startLine}:${from.startCol}-${until?.startLine}:${until?.startCol}` +
          `@${d.startLine}:${d.startCol}-${d.endLine}:${d.endCol}`;
        if (spans.has(span)) continue;
        spans.add(span);
        list.push(
          takeover.type === undefined
            ? takeover
            : { ...takeover, type: canonicalType(takeover.type) },
        );
      }
      out.set(key, list);
    }
    for (const list of out.values())
      list.sort((a, b) => a.from.startLine - b.from.startLine || a.from.startCol - b.from.startCol);
    return out;
  };
  const receiverChain = (value: string): string | undefined => {
    const decoded = decodeReceiverChain(value);
    if (!decoded) return value;
    return encodeReceiverChain(
      canonicalName(decoded.baseReceiverName),
      decoded.steps.map((step) => {
        if (step.kind !== 'index' || step.operand?.kind !== 'binding') return step;
        return { ...step, operand: { ...step.operand, value: canonicalName(step.operand.value) } };
      }),
      { truncated: decoded.truncated },
    );
  };
  return {
    ...parsed,
    ...(parsed.callableFlowSites ? { callableFlowSites: parsed.callableFlowSites.map(flow) } : {}),
    ...(parsed.callResultAssignmentSites
      ? {
          callResultAssignmentSites: parsed.callResultAssignmentSites.map((site) => ({
            ...site,
            lhs: canonicalName(site.lhs),
          })),
        }
      : {}),
    scopes: parsed.scopes.map((scope) => ({
      ...scope,
      bindings: bindingsOf(scope),
      lexicalNames: scope.lexicalNames && new Set([...scope.lexicalNames].map(canonicalName)),
      nameClaims: scope.nameClaims?.map((claim) => ({ ...claim, name: canonicalName(claim.name) })),
      typeBindings: new Map(
        [...scope.typeBindings].map(([name, type]) => [canonicalName(name), canonicalType(type)]),
      ),
      ...(scope.typeBindingTakeovers
        ? { typeBindingTakeovers: canonicalTakeovers(scope.typeBindingTakeovers) }
        : {}),
    })),
    parsedImports: parsed.parsedImports.map(canonicalImport),
    referenceSites: parsed.referenceSites.map((site) => {
      // Member registries use the written declaration name. Receiver bases
      // and free names instead address the canonical lexical binding maps.
      const name =
        site.explicitReceiver || site.callForm === 'member' ? site.name : canonicalName(site.name);
      const receiverName = site.explicitReceiver && canonicalName(site.explicitReceiver.name);
      const chain = site.receiverChain && receiverChain(site.receiverChain);
      // Rename occurrences retain these objects as keys in referenceBindings.
      // A second, already-normalized workspace pass must preserve that identity.
      if (
        name === site.name &&
        receiverName === site.explicitReceiver?.name &&
        chain === site.receiverChain
      )
        return site;
      return {
        ...site,
        name,
        ...(site.receiverChain ? { receiverChain: chain } : {}),
        ...(site.explicitReceiver ? { explicitReceiver: { name: receiverName! } } : {}),
      };
    }),
  };
}

/** Use the same semantic spellings for ordinary indexing and rename planning. */
export function canonicalizeWorkspaceBindings(
  parsedFiles: ParsedFile[],
  canonicalName: (name: string) => string,
): void {
  for (let index = 0; index < parsedFiles.length; index++) {
    parsedFiles[index] = canonicalizeBindings(parsedFiles[index], canonicalName);
  }
}

/** Preserve the default export winner policy while exposing semantic name keys. */
export function canonicalModuleExports(
  parsed: ParsedFile,
  canonicalName: (name: string) => string,
): ReadonlyMap<string, SymbolDefinition> {
  const exports = new Map<string, SymbolDefinition>();
  const ambiguous = new Set<string>();
  for (const [spelling, definition] of indexExportsByName(parsed.localDefs)) {
    const name = canonicalName(spelling);
    const previous = exports.get(name);
    if (previous && previous.nodeId !== definition.nodeId) ambiguous.add(name);
    else exports.set(name, definition);
  }
  for (const name of ambiguous) exports.delete(name);
  return exports;
}
