import type { ParameterTypeClass, ReferenceSite, SymbolDefinition } from 'gitnexus-shared';
import { sourceRangeKey, type SyntaxNode } from '../../utils/ast-helpers.js';

type KnownCv = Exclude<ParameterTypeClass['cv'], 'unknown'>;
type Category = NonNullable<ParameterTypeClass['valueCategory']>;

/** A member's trailing cv/ref qualifiers, or the cv and value category of its receiver. */
export interface CppImplicitObject {
  readonly cv: KnownCv;
  readonly category?: Category;
}

/** Per-file capture ranges survive worker transfer without retaining syntax trees. */
export interface CppImplicitObjectFacts {
  readonly methods: Record<string, CppImplicitObject>;
  readonly receivers: Record<string, CppImplicitObject>;
}

const factsByFile = new Map<string, CppImplicitObjectFacts>();

export function clearCppImplicitObjects(): void {
  factsByFile.clear();
}

export function setCppImplicitObjects(file: string, facts?: CppImplicitObjectFacts): void {
  if (
    facts?.methods &&
    facts.receivers &&
    (Object.keys(facts.methods).length || Object.keys(facts.receivers).length)
  ) {
    factsByFile.set(file, facts);
  } else {
    factsByFile.delete(file);
  }
}

export function cppImplicitObjectFacts(file: string): CppImplicitObjectFacts | undefined {
  return factsByFile.get(file);
}

export function cppMethodObject(def: SymbolDefinition): CppImplicitObject | undefined {
  return (
    def.declarationRange &&
    factsByFile.get(def.filePath)?.methods[sourceRangeKey(def.declarationRange)]
  );
}

export function cppCallObject(
  file: string | undefined,
  site: ReferenceSite,
): CppImplicitObject | undefined {
  return file === undefined
    ? undefined
    : factsByFile.get(file)?.receivers[sourceRangeKey(site.atRange)];
}

function cvOf(isConst: boolean, isVolatile: boolean): KnownCv {
  if (isConst && isVolatile) return 'const volatile';
  if (isConst) return 'const';
  return isVolatile ? 'volatile' : 'none';
}

function refQualifierCategory(text: string): Category | undefined {
  if (text === '&') return 'lvalue';
  if (text === '&&') return 'rvalue';
  return undefined;
}

export function cppMethodQualifiers(declarator: SyntaxNode): CppImplicitObject {
  const qualifiers = new Set<string>();
  let category: Category | undefined;
  for (const child of declarator.namedChildren) {
    if (child?.type === 'type_qualifier') {
      qualifiers.add(child.text);
    } else if (child?.type === 'ref_qualifier') {
      category = refQualifierCategory(child.text) ?? category;
    }
  }
  const cv = cvOf(qualifiers.has('const'), qualifiers.has('volatile'));
  return { cv, ...(category && { category }) };
}

function includesCv(target: KnownCv, source: KnownCv): boolean {
  return target === source || source === 'none' || target === 'const volatile';
}

export function cppObjectCanBind(
  method: CppImplicitObject | undefined,
  receiver: CppImplicitObject | undefined,
): boolean {
  if (!method || !receiver) return true;
  if (!includesCv(method.cv, receiver.cv)) return false;
  if (!method.category || !receiver.category || method.category === receiver.category) return true;
  // An explicitly lvalue-qualified const member can bind a temporary through const X&.
  return method.category === 'lvalue' && method.cv === 'const';
}

/** Check the implicit argument before accepting a winner found from its explicit arguments. */
export function cppObjectNoWorse(
  selected: CppImplicitObject | undefined,
  other: CppImplicitObject | undefined,
  receiver: CppImplicitObject | undefined,
): boolean {
  if (!selected || !other) return true;
  if (!includesCv(other.cv, selected.cv)) return false;
  return !(
    receiver?.category === 'rvalue' &&
    selected.category === 'lvalue' &&
    other.category === 'rvalue'
  );
}
