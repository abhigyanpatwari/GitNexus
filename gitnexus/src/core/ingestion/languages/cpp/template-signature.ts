/** Compare function templates whose declarations name their parameters differently. */
import type { SymbolDefinition } from 'gitnexus-shared';
import type { CppConstraintPayload } from './constraint-extractor.js';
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

/** Parameter names can differ between a template prototype and its body.
 * Only rebind direct type slots. Keep richer substitution evidence intact. */
export function cppTemplateSignature(def: TemplateFunction, types: readonly string[]) {
  const template = def.templateConstraints as CppConstraintPayload | undefined;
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
  )
    return [types, def.parameterTypeClasses, def.typeParameters, template];
  // The constraint payload lists only type parameters. A validated value
  // parameter list also has positions for N in Array<T, N>.
  const names =
    template.parameterListTokens && def.typeParameters
      ? def.typeParameters.map((param) => param.name)
      : template.templateParams;
  const slots = new Map(names.map((name, i) => [name, i]));
  const canonical = (token: string) => slots.get(token) ?? token;
  // In Flags::T the name belongs to Flags, not to the parameter T.
  const clause = (tokens?: readonly string[]) =>
    tokens?.map((token, i) => {
      const before = tokens[tokens[i - 1] === 'template' ? i - 2 : i - 1];
      return ['::', '.', '->'].includes(before) ? token : canonical(token);
    });
  // Defaults, including expressions such as Box<T>, can be supplied
  // by a different declaration. The default alone is not a constraint.
  const { parameters: declared, requirements } = template.expr;
  const expr = {
    ...template.expr,
    defaultType: undefined,
    parameters: clause(declared),
    requirements: requirements?.map((item) => ({ ...item, tokens: clause(item.tokens) })),
  };
  return [
    types.map(canonical),
    def.parameterTypeClasses?.map((shape) => ({ ...shape, base: canonical(shape.base) })),
    parameters,
    expr,
    template.constraintOrder,
    clause(template.leadingClauseTokens),
    clause(template.trailingClause?.tokens),
  ];
}
