/** Compare function templates whose declarations name their parameters differently. */
import type { SymbolDefinition } from 'gitnexus-shared';
import type { CppConstraintPayload } from './constraint-extractor.js';
import { syntaxOffsets } from '../../utils/type-parameters.js';
import { CPP_FUNDAMENTAL_POINTEE } from './interpret.js';

type TemplateFunction = Pick<
  SymbolDefinition,
  'parameterTypeClasses' | 'typeParameters' | 'templateConstraints'
>;

// Non-type parameters keep their declared type and position. Only omit
// simple literal defaults. Preserve packs, constraints and complex defaults.
function readValueSlot(tokens: readonly string[], start: number, name: string) {
  const index = tokens.indexOf(name, start);
  if (index <= start) return;
  const kind = tokens.slice(start, index).join(' ');
  if (!CPP_FUNDAMENTAL_POINTEE.test(kind) && !['class', 'typename', 'auto'].includes(kind)) return;
  let end = index + 1;
  if (tokens[end] === '=') {
    if (!/^(?:\d+|true|false)$/.test(tokens[end + 1])) return;
    end += 2;
  }
  return { kind: kind === 'class' ? 'typename' : kind, end };
}

function valueTemplateSlots(def: TemplateFunction, tokens: readonly string[]) {
  if (tokens[0] !== '<' || !def.typeParameters?.length) return;
  const kinds: string[] = [];
  let start = 1;
  for (const param of def.typeParameters) {
    const slot = readValueSlot(tokens, start, param.name);
    if (!slot) return;
    kinds.push(slot.kind);
    if (tokens[slot.end] !== (kinds.length === def.typeParameters.length ? '>' : ',')) return;
    start = slot.end + 1;
  }
  if (start === tokens.length) return kinds;
}

// The L in L'a' is part of the literal.
const NAME = /(?<![\p{XID_Continue}#])\p{XID_Start}\p{XID_Continue}*(?![\p{XID_Continue}'"])/gu;

/** In Flags::T the name belongs to Flags, and not to the parameter T. */
function isMemberName(text: string, start: number): boolean {
  const before = text
    .slice(0, start)
    .trimEnd()
    .replace(/\btemplate$/, '')
    .trimEnd();
  return /(?:::|->|(?<!\.)\.)$/.test(before);
}

// These hold words of our own, such as "value". A parameter can have the same name.
const OWN_WORDS = new Set([
  'kind',
  'cv',
  'cvLevels',
  'indirection',
  'pointerCv',
  'pointeeKind',
  'referenceKind',
  'valueCategory',
]);
// Only the keys of these two are names of template parameters.
const KEYED_BY_PARAMETER = new Set(['paramArgIndex', 'paramUnwraps']);

/** Whether an offset is outside of every string and character literal. */
function outsideLiterals(text: string): (offset: number) => boolean {
  if (!/['"]/.test(text)) return () => true;
  const code = new Set(syntaxOffsets(text));
  return (offset) => code.has(offset);
}

/** Replace the name of each template parameter by its position. */
function withPositions(value: unknown, names: readonly string[]): unknown {
  const positions = new Map(names.map((name, i) => [name, '#' + i]));
  const rename = (item: unknown, field = ''): unknown => {
    if (OWN_WORDS.has(field)) return item;
    if (typeof item === 'string') {
      const isCode = outsideLiterals(item);
      return item.replace(NAME, (name, start: number) =>
        isCode(start) && !isMemberName(item, start) ? (positions.get(name) ?? name) : name,
      );
    }
    // The token before a name can be the "::" in front of it.
    if (Array.isArray(item))
      return item.every((part) => typeof part === 'string')
        ? rename(item.join('\n'))
        : item.map((part) => rename(part));
    if (!item || typeof item !== 'object') return item;
    const keys = KEYED_BY_PARAMETER.has(field) ? positions : undefined;
    return Object.fromEntries(
      Object.entries(item).map(([key, part]) => [keys?.get(key) ?? key, rename(part, key)]),
    );
  };
  return rename(value);
}

/** Parameter names can differ between a template prototype and its body. */
export function cppTemplateSignature(def: TemplateFunction, types: readonly string[]) {
  const template = def.templateConstraints as CppConstraintPayload | undefined;
  // The constraint payload omits unnamed parameters and values such as N in Array<T, N>.
  const names = def.typeParameters?.map(({ name }) => name) ?? template?.templateParams ?? [];
  const parameters = template?.parameterListTokens
    ? valueTemplateSlots(def, template.parameterListTokens)
    : // The payload has no name for the last parameter of <class T, class = void>.
      (def.typeParameters ?? template?.templateParams)?.length;
  if (
    !parameters ||
    template?.expr?.kind !== 'unknown' ||
    template.paramUnwraps ||
    template.emptyPackNeedsSelection !== undefined ||
    template.deducedPackSource !== undefined ||
    // A default can appear on just one declaration of the same function.
    def.typeParameters?.some((p) =>
      Object.keys(p).some((key) => key !== 'name' && key !== 'defaultType'),
    )
  ) {
    const slots = def.typeParameters?.map((parameter) => ({
      ...parameter,
      name: undefined,
      defaultType: undefined,
    }));
    const payload = slots ? { ...template, templateParams: undefined } : template;
    return withPositions([types, def.parameterTypeClasses, slots, payload], names);
  }
  // Defaults, including expressions such as Box<T>, can be supplied
  // by a different declaration. The default alone is not a constraint.
  return withPositions(
    [
      types,
      def.parameterTypeClasses,
      parameters,
      { ...template.expr, defaultType: undefined },
      template.constraintOrder,
      template.leadingClauseTokens,
      template.trailingClause?.tokens,
    ],
    names,
  );
}
