import type {
  ParameterTypeClass,
  ParsedFile,
  ReferenceSite,
  ScopeId,
  SymbolDefinition,
} from 'gitnexus-shared';
import { recordedCallArguments, type collectExtensionFacts } from './extension-facts.js';
import {
  couldBeFrameworkList,
  frameworkListElement,
  frameworkObjectAt,
  OPEN_LIST_ELEMENT,
} from './qualified-type-names.js';

import { concreteList as FRAMEWORK_LIST } from './constructor-collections.js';
import { isCsharpReservedTypeKeyword } from './identifiers.js';

type ConversionShape = ParameterTypeClass & { integer?: string; rejectsList?: true };

export function integerToken(shape?: ConversionShape): string | undefined {
  return shape?.integer;
}

export function frameworkListRank(
  source: ParameterTypeClass | undefined,
  formal: ConversionShape | undefined,
  target: string,
  actual: string,
): number | null | undefined {
  if (source?.base !== FRAMEWORK_LIST) {
    if (formal?.base !== FRAMEWORK_LIST) return undefined;
    // Neither builtins nor arrays can be or derive from the framework List<T>.
    // A user-defined source can still have a conversion or a constructed base.
    const type = actual.replace(/\?$/u, '');
    return source?.typeIdentity === 'object' ||
      isCsharpReservedTypeKeyword(type) ||
      type.endsWith(']')
      ? Infinity
      : null;
  }
  if (target === 'object' || target === 'object?' || formal?.typeIdentity === 'object') return 14;
  if (formal?.rejectsList) return Infinity;
  if (formal?.base !== FRAMEWORK_LIST) return couldBeFrameworkList(target) ? null : undefined;
  const element = formal.templateArguments?.[0];
  if (source.templateArguments?.[0] === element) return 0;
  // An open formal can depend on method inference or the receiver's type arguments.
  return element?.startsWith(OPEN_LIST_ELEMENT) ? null : Infinity;
}

type ElementLookup = (
  type: string,
  scope: ScopeId,
) =>
  | Pick<ConversionShape, 'typeIdentity' | 'base' | 'templateArguments' | 'rejectsList'>
  | undefined;

function needsConversionShape(type: string): boolean {
  return type.includes('<') || /(?:^|[.:])@?Object\??$/u.test(type);
}

/** A class shadowing System.Object cannot receive a framework list by
 * inheritance. Keep possible user conversions open if the class is incomplete. */
function unrelatedClass(
  def: SymbolDefinition | undefined,
  declarations: ReadonlyMap<string, ParsedFile>,
): boolean {
  if (def?.type !== 'Class' || !def.nameRange) return false;
  const file = declarations.get(def.filePath);
  const facts = file?.captureSideChannel as ReturnType<typeof collectExtensionFacts>;
  const { startLine, startCol } = def.nameRange;
  const type = facts?.invocations?.[startLine + ':' + startCol];
  return type?.partial === false && !type.hasImplicitConversion && !type.bases?.length;
}

function conversionShapes(
  types: readonly string[] | undefined,
  current: readonly ParameterTypeClass[] | undefined,
  lookup: ElementLookup,
  scope: ScopeId,
  recorded?: readonly { integer?: string }[],
): ParameterTypeClass[] | undefined {
  if (!types?.some((type, i) => needsConversionShape(type) || recorded?.[i]?.integer))
    return undefined;
  let updated = false;
  const shapes = types.map((type, i): ConversionShape => {
    const shape: ParameterTypeClass = current?.[i] ?? {
      base: type,
      cv: 'unknown',
      indirection: 'unknown',
      pointerDepth: 0,
    };
    const integer = recorded?.[i]?.integer;
    if ((type === 'int' || type === 'long') && integer) {
      updated = true;
      return { ...shape, cv: 'const', integer };
    }
    const identity = needsConversionShape(type) && lookup(type, scope);
    if (!identity) return shape;
    updated = true;
    return { ...shape, ...identity };
  });
  return updated ? shapes : undefined;
}

function markFormals(def: SymbolDefinition, scope: ScopeId, lookup: ElementLookup): void {
  const params = def.declaredParameterTypes ?? def.parameterTypes;
  const shapes = conversionShapes(params, def.parameterTypeClasses, lookup, scope);
  if (shapes) def.parameterTypeClasses = shapes;
}

function markCallShapes(file: ParsedFile, lookup: ElementLookup): ParsedFile {
  const facts = file.captureSideChannel as ReturnType<typeof collectExtensionFacts>;
  let referenceSites: ReferenceSite[] | undefined;
  for (const [j, site] of file.referenceSites.entries()) {
    if (site.kind !== 'call') continue;
    const shapes = conversionShapes(
      site.argumentTypes,
      site.argumentTypeClasses,
      lookup,
      site.inScope,
      recordedCallArguments(facts, site),
    );
    if (!shapes) continue;
    referenceSites ??= [...file.referenceSites];
    referenceSites[j] = { ...site, argumentTypeClasses: shapes };
  }
  return referenceSites ? { ...file, referenceSites } : file;
}

/** Preserve declaration identities at both ends of a conversion and the value of
 * integer literal arguments. The source facts survive parser-cache replay. */
export function populateCsharpConversionShapes(files: ParsedFile[], config: unknown): void {
  const declarations = new Map(files.map((file) => [file.filePath, file]));
  for (const [i, file] of files.entries()) {
    const lookup: ElementLookup = (type, scope) => {
      if (!type.includes('<')) {
        const target = frameworkObjectAt(type, file, scope, files, config);
        if (target === 'object') return { base: type, typeIdentity: target };
        return unrelatedClass(target, declarations) ? { base: type, rejectsList: true } : undefined;
      }
      const element = frameworkListElement(type, file, scope, files, config);
      return element ? { base: FRAMEWORK_LIST, templateArguments: [element] } : undefined;
    };
    for (const scope of file.scopes) {
      for (const def of scope.ownedDefs) markFormals(def, scope.id, lookup);
    }
    files[i] = markCallShapes(file, lookup);
  }
}
