import type { ConstraintContext, SymbolDefinition } from 'gitnexus-shared';
import type { ConstraintExpr, CppConstraintPayload } from './constraint-extractor.js';
import { hasUnknownConceptGuard, provenCppConstraints } from './constraint-filter.js';

// A disjunction of conjunctions of named concepts, with template arguments
// represented by position. Never approximate a formula by truncating it.
type Formula = NonNullable<CppConstraintPayload['constraintOrder']>;
type Term = Formula[number];
const MAX_TERMS = 32;
const MAX_ATOMS = 24;

function product(left: Formula, right: Formula): Formula | undefined {
  if (left.length * right.length > MAX_TERMS) return undefined;
  const terms: Term[] = [];
  for (const a of left) {
    for (const b of right) {
      if (a.length + b.length > MAX_ATOMS) return undefined;
      terms.push([...a, ...b]);
    }
  }
  return terms;
}

function atomKey(expr: Extract<ConstraintExpr, { kind: 'atomic' }>, parameters: readonly string[]) {
  // A variable template is not a concept. Compound argument forms cannot
  // establish that the two template-parameter mappings are equivalent.
  if (!expr.args.length || expr.condition?.kind === 'variable') return;
  if (expr.name.endsWith('_v') && !expr.condition) return;
  const slots = expr.args.map((arg) => parameters.indexOf(arg));
  if (slots.includes(-1)) return;
  const key = JSON.stringify([expr.name, ...slots]);
  // A name alone proves identity, never satisfaction. This includes qualified
  // concepts and declarations outside the local concept index.
  return !expr.condition || expr.condition.kind === 'opaque'
    ? { key, opaque: true as const }
    : { key };
}

function normalize(
  expr: ConstraintExpr,
  parameters: readonly string[],
  depth = 0,
): Formula | undefined {
  if (depth > MAX_ATOMS) return undefined;
  if (expr.kind === 'atomic') {
    const atom = atomKey(expr, parameters);
    return atom && [[atom]];
  }
  if (expr.kind !== 'and' && expr.kind !== 'or') return undefined;
  let result: Formula = expr.kind === 'and' ? [[]] : [];
  for (const child of expr.children) {
    const next = normalize(child, parameters, depth + 1);
    if (!next) return undefined;
    const terms = expr.kind === 'and' ? product(result, next) : [...result, ...next];
    if (!terms || terms.length > MAX_TERMS) return undefined;
    result = terms;
  }
  return result;
}

/** Associated constraints only. A substitution default never participates
 * in partial ordering. Normalization carries no satisfaction verdict. */
export function associatedConstraintOrder(
  parameters: readonly string[],
  clauses: readonly ConstraintExpr[],
): Pick<CppConstraintPayload, 'constraintOrder'> {
  if (!clauses.length || !parameters.length) return {};
  const order = normalize({ kind: 'and', children: clauses }, parameters);
  return order ? { constraintOrder: order } : {};
}

function covers(term: Term, other: Term): boolean {
  return other.every((atom) => term.some(({ key }) => atom.key === key));
}

function subsumes(stronger: Formula, weaker: Formula): boolean {
  return stronger.every((term) => weaker.some((other) => covers(term, other)));
}

/** A subsumes (A || B), but the call may only satisfy B. If the candidate
 * isn't independently proven, every competing path must rely on the same
 * opaque requirements before their identity can break a tie. */
function sharedRequirements(winner: Formula, alternatives: readonly Formula[]): boolean {
  const opaque = winner.flat().filter((atom) => atom.opaque);
  return !opaque.length || alternatives.every((form) => form.every((term) => covers(term, opaque)));
}

function comparable(def: SymbolDefinition, ctx: ConstraintContext) {
  const data = def.templateConstraints as CppConstraintPayload | undefined;
  if (!data?.constraintOrder) return;
  // The extractor permits a pack only for a bare trailing expansion.
  // Its slot has no single argument class and cannot bind a concept atom.
  const pack = def.parameterCount === undefined && def.parameterTypes?.at(-1) === '...';
  const fixed = pack ? data.templateParams.slice(0, -1) : data.templateParams;
  if (fixed.length !== (pack ? def.requiredParameterCount : def.parameterCount)) return;
  if (hasUnknownConceptGuard(def, data, ctx)) return;
  const signature = [];
  for (const param of fixed) {
    if (!Object.hasOwn(data.paramArgIndex, param)) return;
    const index = data.paramArgIndex[param];
    const shape = def.parameterTypeClasses?.[index];
    if (shape?.base !== param || shape.indirection === 'unknown') return;
    signature.push([index, shape.indirection, shape.pointerDepth, shape.cv]);
  }
  return { signature: JSON.stringify([pack, signature]), formula: data.constraintOrder };
}

/** Syntactic subsumption for otherwise tied templates. A unique strict winner
 * must dominate every candidate, including those skipped by the first pass. */
export function preferCppConstraint(
  candidates: readonly SymbolDefinition[],
  ctx: ConstraintContext = {},
): SymbolDefinition | undefined {
  if (candidates.length < 2) return;
  const first = candidates[0];
  const forms: Formula[] = [];
  let signature: string | undefined;
  let best = 0;
  for (const def of candidates) {
    if (
      def.qualifiedName !== first.qualifiedName ||
      def.ownerId !== first.ownerId ||
      def.type !== first.type
    )
      return;
    const order = comparable(def, ctx);
    if (!order || (signature !== undefined && order.signature !== signature)) return;
    signature = order.signature;
    if (forms.length && !subsumes(forms[best], order.formula)) best = forms.length;
    forms.push(order.formula);
  }
  const winner = forms[best];
  const strict = forms.every(
    (other, i) => i === best || (subsumes(winner, other) && !subsumes(other, winner)),
  );
  if (!strict) return;
  const selected = candidates[best];
  if (sharedRequirements(winner, forms) || provenCppConstraints(selected, ctx)) return selected;
}
