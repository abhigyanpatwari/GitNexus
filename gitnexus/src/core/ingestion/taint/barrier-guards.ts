/**
 * Validating-predicate barrier guards (#3913).
 *
 * Taint is killed by transforming sanitizers today. Patched CVEs often guard
 * a sink with a validating predicate instead (`if (!isValidHostName(x)) return;
 * exec(x)`). When the sink use of binding `b` is control-dependent on such a
 * predicate over `b` on the *validated* branch sense, suppress the finding.
 *
 * Controllers require a *resolved* callee body that proves `param0` lies in a
 * known alphabet (`barrierAlphabet` on {@link FunctionCfg}), and only suppress
 * sink kinds that alphabet covers. Name heuristics alone never kill. Compound
 * validator args and post-check member writes also under-kill.
 *
 * PURE AND DETERMINISTIC: no I/O, no logger. Under-kill only — unknown or
 * non-dominating predicates never kill.
 */
import {
  computeControlDependence,
  type CdgLabel,
  type ControlDepEdge,
} from '../cfg/control-dependence.js';
import type { BindingEntry, FunctionCfg, SiteRecord, StatementFacts } from '../cfg/types.js';
import type { ProgramPoint } from '../cfg/reaching-defs.js';
import type { ParsedImport } from 'gitnexus-shared';
export interface BarrierController {
  readonly controllerBlock: number;
  readonly subjectBinding: number;
  /**
   * When the validator argument is a member-read (`req.body`), the property
   * that was checked. Absent for plain bindings (`hostname`). Matching a sink
   * requires the same property (or both absent) so validating `req.body`
   * cannot suppress `exec(req.query)`.
   */
  readonly subjectProperty?: string;
  /** CDG label on which the subject is considered validated. */
  readonly validatedLabel: CdgLabel;
  readonly siteIndex: number;
  readonly statementIndex: number;
  readonly callee: string;
  /** Proven alphabet from the resolved validator body. */
  readonly alphabet: string;
}

export interface BarrierGuardIndex {
  /** Controllers keyed by the binding they validate. */
  readonly bySubject: ReadonlyMap<number, readonly BarrierController[]>;
  /** CDG edges for this function (empty when CDG is unavailable/empty). */
  readonly cdg: readonly ControlDepEdge[];
}

/** Resolved validator with a harvested alphabet (#3913 body evidence). */
export interface BarrierValidator {
  readonly name: string;
  readonly filePath: string;
  readonly alphabet: string;
  /**
   * Nested same-file validator: {@link cfgAnchor} of the function whose
   * `function name` declaration binds it; bare calls resolve only there.
   * Absent for file-scope and imported validators.
   */
  readonly scope?: string;
}

export interface BarrierGuardOptions {
  /**
   * Same-file affirming `__proto__` reject helpers (from
   * {@link discoverProtoGuardCallees}). Excluded from CDG barriers even when
   * the name matches `isValid*` — rejecting `__proto__` must not kind-blind
   * kill command-injection.
   */
  readonly excludeBarrierCallees?: ReadonlySet<string>;
  /**
   * Validators with proven alphabets visible to this function (same-file and
   * uniquely imported). Unresolved / external / shadowed names never barrier.
   */
  readonly validators?: readonly BarrierValidator[];
  /** Precomputed CDG edges (tests); otherwise computed when needed. */
  readonly cdgEdges?: readonly ControlDepEdge[];
}

/** Safe read of CFG identity fields — throwing getters must not abort discovery. */
function cfgIdentity(
  cfg: FunctionCfg,
): { name: string; filePath: string; alphabet?: string } | undefined {
  try {
    const name = cfg.functionName;
    if (!name) return undefined;
    return {
      name,
      filePath: cfg.filePath,
      ...(cfg.barrierAlphabet ? { alphabet: cfg.barrierAlphabet } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * Importable validators across any number of files: per file, only those a
 * bare call reaches file-wide. One visible only inside a nested function is
 * not what an import of its name binds.
 */
export function discoverBarrierValidators(
  cfgs: readonly FunctionCfg[],
): readonly BarrierValidator[] {
  const byFile = new Map<string, FunctionCfg[]>();
  for (const cfg of cfgs) {
    let filePath: string;
    try {
      filePath = cfg.filePath;
    } catch {
      // A CFG whose path cannot be read could shadow a validator in any file,
      // so none is provably importable (under-kill) — and discovery goes on.
      return [];
    }
    const file = byFile.get(filePath);
    if (file) file.push(cfg);
    else byFile.set(filePath, [cfg]);
  }
  return [...byFile].flatMap(([filePath, fileCfgs]) => fileScopeValidators(fileCfgs, filePath));
}

/** One file's file-scope validators; none when any of its CFGs cannot be read. */
function fileScopeValidators(fileCfgs: FunctionCfg[], filePath: string): BarrierValidator[] {
  try {
    return localBarrierValidators(fileCfgs, filePath).filter((v) => v.scope === undefined);
  } catch {
    return [];
  }
}

/**
 * True when `name` is bound in `cfg` in a way that obscures an imported /
 * outer validator. Bare calls: param/let/const/var always shadow. Function/
 * class bindings also shadow for namespace receivers (`class guards {…}`) and
 * when deciding whether an import may be remapped under a local name — a
 * nested `function isValidHostName() { return true }` must not inherit an
 * imported alphabet. Same-file validators are scoped file-wide by
 * {@link localBarrierValidators}, which also covers shadows declared in an
 * enclosing function (invisible in the caller's own bindings).
 */
function calleeNameShadowed(
  cfg: FunctionCfg,
  name: string,
  opts?: { readonly includeFunctionClass?: boolean },
): boolean {
  for (const b of cfg.bindings ?? []) {
    if (b.name !== name) continue;
    if (b.kind === 'param' || b.kind === 'let' || b.kind === 'const' || b.kind === 'var') {
      return true;
    }
    if (opts?.includeFunctionClass && (b.kind === 'function' || b.kind === 'class')) {
      return true;
    }
  }
  return false;
}

const FILE_SHADOWING_KINDS: ReadonlySet<string> = new Set([
  'param',
  'let',
  'const',
  'var',
  'catch',
  'function',
  'class',
]);

/**
 * Every name any CFG in the file binds as param/local/catch/function/class, collected
 * once per file so each import's shadow check is a set lookup rather than a scan
 * of every binding in the file.
 */
function namesBoundInFile(localCfgs: readonly FunctionCfg[]): ReadonlySet<string> {
  const names = new Set<string>();
  for (const cfg of localCfgs) {
    for (const b of cfg.bindings ?? []) if (FILE_SHADOWING_KINDS.has(b.kind)) names.add(b.name);
  }
  return names;
}

/** Identity of a function CFG within its file (two arrows can share a line). */
function cfgAnchor(cfg: FunctionCfg): string {
  return `${cfg.functionStartLine}:${cfg.functionStartColumn}`;
}

interface NameDeclarations {
  /** CFGs harvested under the name (functions, but also methods and keys). */
  readonly functions: FunctionCfg[];
  /** In-function (non-synthetic) bindings of the name, with the binding CFG. */
  readonly binders: { readonly binding: BindingEntry; readonly scope: string }[];
}

/** One pass over the file: how each of `names` is declared. */
function declarationsOf(
  localCfgs: readonly FunctionCfg[],
  names: ReadonlySet<string>,
): ReadonlyMap<string, NameDeclarations> {
  const out = new Map<string, NameDeclarations>();
  const entry = (name: string): NameDeclarations => {
    let d = out.get(name);
    if (!d) {
      d = { functions: [], binders: [] };
      out.set(name, d);
    }
    return d;
  };
  for (const cfg of localCfgs) {
    const name = cfgIdentity(cfg)?.name;
    if (name !== undefined && names.has(name)) entry(name).functions.push(cfg);
    for (const binding of cfg.bindings ?? []) {
      if (!binding.synthetic && names.has(binding.name)) {
        entry(binding.name).binders.push({ binding, scope: cfgAnchor(cfg) });
      }
    }
  }
  return out;
}

/**
 * The function a `function name` binding declares: the nearest same-named CFG
 * starting before the name on its line (at the `function` keyword).
 */
function declaredFunction(
  functions: readonly FunctionCfg[],
  binding: BindingEntry,
): FunctionCfg | undefined {
  let best: FunctionCfg | undefined;
  for (const f of functions) {
    if (f.functionStartLine !== binding.declLine || f.functionStartColumn > binding.declColumn) {
      continue;
    }
    if (!best || f.functionStartColumn > best.functionStartColumn) best = f;
  }
  return best;
}

/**
 * True when `child`'s start lies inside `parent`'s source span (nested arrow /
 * function expression inside the binder's enclosing CFG).
 */
function cfgNestledIn(parent: FunctionCfg, child: FunctionCfg): boolean {
  if (child.functionStartLine < parent.functionStartLine) return false;
  if (
    child.functionStartLine === parent.functionStartLine &&
    child.functionStartColumn < parent.functionStartColumn
  ) {
    return false;
  }
  return child.functionStartLine <= parent.functionEndLine;
}

/**
 * The function a `const/let/var name = <fn>` binding initializes: the unique
 * same-named CFG nested in the binder's enclosing function and starting after
 * the binding name (`const isValidHostName = h => …`). A same-named top-level
 * `function` later in the file is not nestled and must not match (shadow
 * `const isValidHostName = v` must not borrow that alphabet).
 */
function boundFunction(
  functions: readonly FunctionCfg[],
  binding: BindingEntry,
  parent: FunctionCfg,
): FunctionCfg | undefined {
  let found: FunctionCfg | undefined;
  for (const f of functions) {
    if (!cfgNestledIn(parent, f)) continue;
    const after =
      f.functionStartLine > binding.declLine ||
      (f.functionStartLine === binding.declLine && f.functionStartColumn > binding.declColumn);
    if (!after) continue;
    if (found) return undefined; // two initializers — under-kill
    found = f;
  }
  return found;
}

/**
 * Where a bare call reaches validator `v`. CFGs carry no lexical-scope links,
 * so this is decided file-wide. With no in-function binding of the name, `v`
 * is file scope when it is the only function so named. With exactly one binder:
 * a nested `function` declaring `v`, or a `const`/`let`/`var` whose initializer
 * is `v` (harvested alphabet arrows / function expressions), only calls in the
 * binder's enclosing function reach it. Any other binding (param, catch, class,
 * a second declaration) may shadow `v` on some call path: undefined.
 * Note: scope-blind, so a same-named binding in an unrelated function also
 * drops `v` (under-kill); a span-based scope walk would keep it.
 */
function bareCallReach(
  v: FunctionCfg,
  d: NameDeclarations,
  localCfgs: readonly FunctionCfg[],
): { scope?: string } | undefined {
  if (d.binders.length === 0) return d.functions.length === 1 ? {} : undefined;
  if (d.binders.length > 1) return undefined;
  const [{ binding, scope }] = d.binders;
  if (binding.kind === 'function') {
    if (declaredFunction(d.functions, binding) !== v) return undefined;
    return { scope };
  }
  if (binding.kind === 'const' || binding.kind === 'let' || binding.kind === 'var') {
    const parent = localCfgs.find((c) => cfgAnchor(c) === scope);
    if (!parent || boundFunction(d.functions, binding, parent) !== v) return undefined;
    return { scope };
  }
  return undefined;
}

/** Same-file validators, each scoped to where a bare call reaches it. */
function localBarrierValidators(
  localCfgs: readonly FunctionCfg[],
  filePath: string,
): BarrierValidator[] {
  const found: { cfg: FunctionCfg; name: string; alphabet: string }[] = [];
  for (const cfg of localCfgs) {
    const id = cfgIdentity(cfg);
    if (id?.alphabet) found.push({ cfg, name: id.name, alphabet: id.alphabet });
  }
  if (found.length === 0) return [];
  let decls: ReadonlyMap<string, NameDeclarations>;
  try {
    decls = declarationsOf(localCfgs, new Set(found.map((v) => v.name)));
  } catch {
    // Unreadable bindings: no shadow check is possible, so no same-file
    // validator is provable (under-kill), and repo-wide discovery continues.
    return [];
  }
  const out: BarrierValidator[] = [];
  for (const v of found) {
    const d = decls.get(v.name);
    const reach = d && bareCallReach(v.cfg, d, localCfgs);
    if (reach) out.push({ name: v.name, filePath, alphabet: v.alphabet, ...reach });
  }
  return out;
}

/**
 * Resolve `callee` to exactly one validator alphabet among `validators`
 * already scoped to this file (see {@link resolveVisibleValidators}).
 * Member-receiver forms that are not a namespace-import `ns.name` never match.
 */
export function resolveValidatorAlphabet(
  callee: string,
  cfg: FunctionCfg,
  validators: readonly BarrierValidator[],
): string | undefined {
  if (!callee) return undefined;
  if (callee.includes('.')) {
    // Namespace import form only (`guards.isValidHostName`); other receivers never.
    const receiver = callee.slice(0, callee.indexOf('.'));
    if (!receiver || calleeNameShadowed(cfg, receiver, { includeFunctionClass: true })) {
      return undefined;
    }
    const hits = validators.filter((v) => v.filePath === cfg.filePath && v.name === callee);
    return hits.length === 1 ? hits[0].alphabet : undefined;
  }
  const scope = cfgAnchor(cfg);
  // Nested `const/let/var name = <validator>` (and nested `function name`) are
  // scoped to this CFG. Prefer them before the shadow check: a const binder is
  // otherwise treated as always-shadowing and would hide its own alphabet.
  const scoped = validators.filter(
    (v) => v.filePath === cfg.filePath && v.name === callee && v.scope === scope,
  );
  if (scoped.length === 1) return scoped[0].alphabet;
  if (scoped.length > 1) return undefined;
  // File-scope / imported names: a local param/const/let/var hides them.
  if (calleeNameShadowed(cfg, callee)) return undefined;
  const hits = validators.filter(
    (v) => v.filePath === cfg.filePath && v.name === callee && v.scope === undefined,
  );
  return hits.length === 1 ? hits[0].alphabet : undefined;
}

/**
 * Validators callable from `localCfgs`' file: same-file alphabets, plus
 * uniquely imported named/alias/namespace bindings remapped to local call names.
 */
/** Remap one uniquely resolved import to local callable validator name(s). */
function validatorsFromImport(
  imp: ParsedImport,
  filePath: string,
  file: string,
  repoValidators: readonly BarrierValidator[],
  boundInFile: ReadonlySet<string>,
): BarrierValidator[] {
  if (imp.kind === 'named' || imp.kind === 'alias') {
    const imported = imp.importedName;
    if (!imported) return [];
    const hits = repoValidators.filter((r) => r.name === imported && r.filePath === file);
    if (hits.length !== 1) return [];
    const local = imp.kind === 'alias' ? imp.localName : (imp.localName ?? imported);
    if (!local) return [];
    // Nested `function local() { return true }` / param shadow must not inherit
    // the imported alphabet under the same bare call name.
    if (boundInFile.has(local)) return [];
    return [{ name: local, filePath, alphabet: hits[0].alphabet }];
  }
  if (imp.kind !== 'namespace') return [];
  const ns = imp.localName;
  if (!ns) return [];
  // `class guards` / local `guards` binding: do not remap namespace members.
  if (boundInFile.has(ns)) return [];
  return repoValidators
    .filter((r) => r.filePath === file)
    .map((r) => ({ name: `${ns}.${r.name}`, filePath, alphabet: r.alphabet }));
}

export function resolveVisibleValidators(
  localCfgs: readonly FunctionCfg[],
  imports: readonly ParsedImport[],
  repoValidators?: readonly BarrierValidator[],
  resolveImport?: BarrierImportResolver,
): readonly BarrierValidator[] {
  const filePath = localCfgs[0]?.filePath;
  if (!filePath) return [];
  const out = localBarrierValidators(localCfgs, filePath);
  if (!repoValidators?.length || !resolveImport) return out;
  let boundInFile: ReadonlySet<string> | undefined;
  for (const imp of imports) {
    if (imp.kind !== 'named' && imp.kind !== 'alias' && imp.kind !== 'namespace') continue;
    if (imp.typeOnly === true) continue;
    const resolved = resolveImport(imp);
    const files = typeof resolved === 'string' ? [resolved] : (resolved ?? []);
    if (files.length !== 1) continue;
    boundInFile ??= namesBoundInFile(localCfgs);
    out.push(...validatorsFromImport(imp, filePath, files[0], repoValidators, boundInFile));
  }
  return out;
}

/**
 * Validator-name heuristic (#3913), under-kill only.
 *
 * Accepts `isValid*` / `validate*` / `validX` shapes that vouch for the value.
 * Rejects:
 * - bare `isX` / `checkX` / `hasX` (e.g. `checkToken` must not kill command-injection)
 * - names containing `invalid` (`isInvalid` must not barrier the true branch)
 * - builtins like `isNaN` / `isArray`
 */
export function isBarrierCalleeName(callee: string): boolean {
  const base = calleeLeaf(callee);
  if (!base) return false;
  if (/invalid/i.test(base)) return false;
  if (/^isValid/i.test(base)) return true;
  if (/^validate/i.test(base)) return true;
  // `validHost` / `validKey` — but not substring matches inside unrelated words.
  if (/^valid[A-Z_]/.test(base)) return true;
  return false;
}

export function calleeLeaf(callee: string): string {
  if (!callee) return '';
  return callee.includes('.') ? (callee.split('.').pop() ?? callee) : callee;
}

const PROTO_LIT = `['"]__proto__['"]`;

const RE_PROTO_LIT = new RegExp(PROTO_LIT);
const RE_BANG_INCLUDES_PROTO = new RegExp(
  String.raw`!\s*[\w$.]*\.\s*includes\s*\(\s*` + PROTO_LIT + String.raw`\s*\)`,
);
const RE_BANG_INDEXOF_PROTO = new RegExp(
  String.raw`!\s*[\w$.]*\.\s*indexOf\s*\(\s*` + PROTO_LIT + String.raw`\s*\)`,
);
const RE_INDEXOF_PROTO_MINUS1 = new RegExp(
  String.raw`\.\s*indexOf\s*\(\s*` + PROTO_LIT + String.raw`\s*\)\s*===?\s*-1`,
);
const RE_INDEXOF_PROTO_LT0 = new RegExp(
  String.raw`\.\s*indexOf\s*\(\s*` + PROTO_LIT + String.raw`\s*\)\s*<\s*0`,
);
const RE_NEQ_PROTO = new RegExp(String.raw`!==\s*${PROTO_LIT}`);
const RE_NE_PROTO = new RegExp(String.raw`(?<![=!])!=(?!=)\s*${PROTO_LIT}`);
const RE_PROTO_NEQ = new RegExp(String.raw`${PROTO_LIT}\s*!==`);
const RE_PROTO_NE = new RegExp(String.raw`${PROTO_LIT}\s*!=(?!=)`);
const RE_EQ3_PROTO = new RegExp(String.raw`(?<![=!])===\s*${PROTO_LIT}`);
const RE_EQ2_PROTO = new RegExp(String.raw`(?<![=!])==(?!=)\s*${PROTO_LIT}`);
const RE_PROTO_EQ3 = new RegExp(String.raw`${PROTO_LIT}\s*===`);
const RE_PROTO_EQ2 = new RegExp(String.raw`${PROTO_LIT}\s*==(?!=)`);

/**
 * Denylist haystack: `["__proto__", ...].includes(key)`.
 * Linear scan — avoids nested `[^\]]*` backtracking (S8786).
 */
function rejectsProtoViaDenylistIncludes(text: string): boolean {
  let from = 0;
  while (from < text.length) {
    const open = text.indexOf('[', from);
    if (open < 0) return false;
    const close = text.indexOf(']', open + 1);
    if (close < 0) return false;
    if (RE_PROTO_LIT.test(text.slice(open, close + 1))) {
      const rest = text.slice(close + 1).replace(/^\s*/, '');
      if (/^\.\s*includes\s*\(/.test(rest)) return true;
    }
    from = open + 1;
  }
  return false;
}

/**
 * True when includes/indexOf is used to *reject* `__proto__`
 * (`!key.includes("__proto__")`, `indexOf(...) === -1`, or
 * `["__proto__", ...].includes(key)`). Bare `key.includes("__proto__")` is an
 * acceptor and must not count.
 */
function rejectsProtoViaIncludesOrIndexOf(text: string): boolean {
  return (
    RE_BANG_INCLUDES_PROTO.test(text) ||
    RE_BANG_INDEXOF_PROTO.test(text) ||
    RE_INDEXOF_PROTO_MINUS1.test(text) ||
    RE_INDEXOF_PROTO_LT0.test(text) ||
    rejectsProtoViaDenylistIncludes(text)
  );
}

/** Strip balanced outer parentheses from a condition text. */
function unwrapOuterParens(text: string): string {
  let s = text.trim();
  while (s.startsWith('(') && s.endsWith(')')) s = s.slice(1, -1).trim();
  return s;
}

/** True when `text` has a `!==` / `!=` / includes-reject against `__proto__`. */
function hasProtoInequality(text: string): boolean {
  return (
    RE_NEQ_PROTO.test(text) ||
    RE_NE_PROTO.test(text) ||
    RE_PROTO_NEQ.test(text) ||
    RE_PROTO_NE.test(text) ||
    rejectsProtoViaIncludesOrIndexOf(text)
  );
}

/** True when `text` affirms the key is not `__proto__` (return or expr body). */
function isAffirmingProtoRejectReturn(text: string): boolean {
  if (!RE_PROTO_LIT.test(text) || !hasProtoInequality(text)) return false;
  // Inverted ternary: `return key !== "__proto__" ? false : true` accepts proto.
  if (/\?\s*false\s*:\s*true\b/.test(text)) return false;
  const trueIdx = text.search(/\breturn\s+true\b/);
  const falseIdx = text.search(/\breturn\s+false\b/);
  // Inverted if-body text: `return false` before / without `return true`
  // (e.g. `if (key !== "__proto__") return false; return true`).
  if (falseIdx >= 0 && (trueIdx < 0 || falseIdx < trueIdx)) return false;
  // `return key !== "__proto__"` / affirming `return true` … `return false`.
  if (/\breturn\b/.test(text)) return true;
  // Expression-bodied arrow: `key => key !== "__proto__"`. Parenthesized
  // if-conditions (`(key !== "__proto__")`) are not whole-body predicates —
  // only accept those when compounded / includes-reject.
  const trimmed = text.trim();
  if (trimmed.startsWith('(') && trimmed.endsWith(')')) {
    const compact = unwrapOuterParens(trimmed).replace(/\s+/g, '');
    if (
      !compact.includes('&&') &&
      !compact.includes('||') &&
      !rejectsProtoViaIncludesOrIndexOf(text)
    ) {
      return false;
    }
  }
  return true;
}

/** True when `text` has a real `===`/`==` against `__proto__` (not `!==`/`!=`). */
function hasProtoEquality(text: string): boolean {
  return (
    RE_EQ3_PROTO.test(text) ||
    RE_EQ2_PROTO.test(text) ||
    RE_PROTO_EQ3.test(text) ||
    RE_PROTO_EQ2.test(text)
  );
}

/** True when a block rejects the key via `return false` or `throw`. */
function isProtoRejectAction(text: string): boolean {
  return /\breturn\s+false\b/.test(text) || /\bthrow\b/.test(text);
}

/** True when a block accepts the key via `return true`. */
function isProtoAcceptAction(text: string): boolean {
  return /\breturn\s+true\b/.test(text);
}

/** CDG true-branch dependence from `controller` onto a matching dependent. */
function hasTrueBranchDep(
  cdg: readonly ControlDepEdge[],
  controllerIndex: number,
  depIndex: number,
): boolean {
  return cdg.some(
    (e) =>
      e.controllerBlock === controllerIndex && e.dependentBlock === depIndex && e.label === 'T',
  );
}

/** True when a block satisfying `isAction` sits on some controller's true branch. */
function controllerTrueBranchRuns(
  cfg: FunctionCfg,
  cdg: readonly ControlDepEdge[],
  controllers: readonly FunctionCfg['blocks'][number][],
  isAction: (text: string) => boolean,
): boolean {
  for (const controller of controllers) {
    for (const dep of cfg.blocks) {
      if (!isAction(dep.text)) continue;
      if (hasTrueBranchDep(cdg, controller.index, dep.index)) return true;
    }
  }
  return false;
}

/**
 * True when a function CFG body *rejects* the `__proto__` key.
 * Under-kill: affirming `return … !== "__proto__"`,
 * `if (key !== "__proto__") return true; return false`,
 * or `if (key === "__proto__") return false` / `throw …` on the equality's
 * true branch. Throw and return-false are equivalent rejection forms.
 */
export function functionContainsProtoGuard(cfg: FunctionCfg): boolean {
  for (const block of cfg.blocks) {
    if (isAffirmingProtoRejectReturn(block.text)) return true;
  }
  const equalityControllers = cfg.blocks.filter((b) => hasProtoEquality(b.text));
  const inequalityControllers = cfg.blocks.filter((b) => hasProtoInequality(b.text));
  if (equalityControllers.length === 0 && inequalityControllers.length === 0) return false;
  const cdg = computeControlDependence(cfg).edges;
  if (controllerTrueBranchRuns(cfg, cdg, equalityControllers, isProtoRejectAction)) return true;
  // `if (key !== "__proto__") return true;` — accept on the inequality's T branch.
  return controllerTrueBranchRuns(cfg, cdg, inequalityControllers, isProtoAcceptAction);
}

/** Proto-reject helper keyed by declared name + defining file. */
export interface ProtoGuardRef {
  readonly name: string;
  readonly filePath: string;
}

/**
 * Discover functions whose body guards against `__proto__` (#3913 §2).
 * Per-CFG try: a throwing `block.text` getter must skip that CFG, not abort.
 * Requires `functionName` on the CFG (TS/JS harvest).
 */
export function discoverProtoGuardRefs(cfgs: readonly FunctionCfg[]): readonly ProtoGuardRef[] {
  const out: ProtoGuardRef[] = [];
  for (const cfg of cfgs) {
    const id = cfgIdentity(cfg);
    if (!id) continue;
    try {
      if (functionContainsProtoGuard(cfg)) {
        out.push({ name: id.name, filePath: id.filePath });
      }
    } catch {
      // Malformed CFG — skip (same isolation intent as emit-safe filtering).
    }
  }
  return out;
}

/**
 * Declared names only (same-file / simple callers).
 * When the same name also has a non-proto CFG in this file (lexical shadow /
 * overload), omit it — a file-wide bare-name exclusion would also disable the
 * genuine validator's barrier.
 */
export function discoverProtoGuardCallees(cfgs: readonly FunctionCfg[]): ReadonlySet<string> {
  const proto = new Set<string>();
  const nonProto = new Set<string>();
  for (const cfg of cfgs) {
    const id = cfgIdentity(cfg);
    if (!id) continue;
    try {
      if (functionContainsProtoGuard(cfg)) proto.add(id.name);
      else nonProto.add(id.name);
    } catch {
      // Malformed CFG — skip.
    }
  }
  for (const name of nonProto) proto.delete(name);
  return proto;
}

/**
 * Resolves one of the importing file's imports to workspace file path(s).
 * Supplied by the caller from the owning provider's `resolveImportTarget`, so
 * extensions, directory indexes and path aliases stay language policy.
 */
export type BarrierImportResolver = (
  imp: ParsedImport,
) => string | readonly string[] | null | undefined;

/**
 * True when `callee` is excluded: exact match (qualified namespace form) or
 * bare/leaf match for same-file and named-import exclusions.
 */
export function calleeIsExcludedBarrier(
  callee: string,
  excludeBarrierCallees: ReadonlySet<string>,
): boolean {
  if (excludeBarrierCallees.has(callee)) return true;
  const leaf = calleeLeaf(callee);
  // Bare leaf entries exclude both `isValidKey` and `obj.isValidKey` (local
  // wraps). Qualified entries (`guards.isValidKey`) match only exactly.
  return excludeBarrierCallees.has(leaf);
}

/**
 * Per-file barrier exclusions: same-file proto-reject helpers, plus repo
 * proto helpers this file imports from a module `resolveImport` maps to a
 * single file (named local / alias local only — never the exported name for
 * aliases; namespace as `ns.name` only).
 */
/** Local name a named / alias import binds to a proto helper of `file`, if any. */
function importedProtoGuardLocal(
  imp: Extract<ParsedImport, { kind: 'named' | 'alias' }>,
  file: string,
  repoProtoGuards: readonly ProtoGuardRef[],
): string | undefined {
  const imported = imp.importedName;
  if (!imported) return undefined;
  const hit = repoProtoGuards.some((r) => r.name === imported && r.filePath === file);
  if (!hit) return undefined;
  // Alias: only the local binding is callable here — do not exclude the
  // exported name (a separate local `isValidKey` must remain a barrier).
  return imp.kind === 'alias' ? imp.localName : (imp.localName ?? imported);
}

/** Add exclusion names for one uniquely resolved import of a proto helper. */
function addImportedProtoExclusions(
  out: Set<string>,
  imp: ParsedImport,
  file: string,
  repoProtoGuards: readonly ProtoGuardRef[],
  boundInFile: ReadonlySet<string>,
): void {
  if (imp.kind === 'named' || imp.kind === 'alias') {
    const local = importedProtoGuardLocal(imp, file, repoProtoGuards);
    if (!local) return;
    // Nested `function isValidKey` / param shadow must keep its own barrier —
    // do not file-wide exclude the import's local name over that binding.
    if (boundInFile.has(local)) return;
    out.add(local);
    return;
  }
  if (imp.kind !== 'namespace') return;
  // import * as guards → exclude only `guards.isValidKey`, not bare leaf
  // (a separate validators.isValidKey must remain a barrier).
  const ns = imp.localName;
  if (!ns) return;
  if (boundInFile.has(ns)) return;
  for (const r of repoProtoGuards) {
    if (r.filePath === file) out.add(`${ns}.${r.name}`);
  }
}

export function resolveBarrierExclusions(
  localCfgs: readonly FunctionCfg[],
  imports: readonly ParsedImport[],
  repoProtoGuards?: readonly ProtoGuardRef[],
  resolveImport?: BarrierImportResolver,
): ReadonlySet<string> {
  const out = new Set(discoverProtoGuardCallees(localCfgs));
  if (!repoProtoGuards?.length || !resolveImport) return out;
  let boundInFile: ReadonlySet<string> | undefined;
  for (const imp of imports) {
    if (imp.kind !== 'named' && imp.kind !== 'alias' && imp.kind !== 'namespace') continue;
    if (imp.typeOnly === true) continue;
    const resolved = resolveImport(imp);
    const files = typeof resolved === 'string' ? [resolved] : (resolved ?? []);
    // Unresolved or ambiguous imports exclude nothing.
    if (files.length !== 1) continue;
    boundInFile ??= namesBoundInFile(localCfgs);
    addImportedProtoExclusions(out, imp, files[0], repoProtoGuards, boundInFile);
  }
  return out;
}

/** True when `block` may execute before `sinkPoint` (line, then block index). */
function blockMayPrecedeSink(
  cfg: FunctionCfg,
  block: { index: number; endLine: number },
  sinkPoint: ProgramPoint,
): boolean {
  if (block.endLine < sinkPoint.line) return true;
  // Same-line distinct CFG blocks (e.g. `if (r) req.body = q; exec(req.body)`):
  // endLine alone is not ordered — use block index.
  if (block.endLine === sinkPoint.line && block.index < sinkPoint.blockIndex) return true;
  // A later block that reaches the sink — a loop body's tail runs before the
  // next iteration's sink.
  return blockReaches(cfg, block.index, sinkPoint.blockIndex);
}

/**
 * Blocks on the controller's validated branch, including nested conditions
 * (transitive CDG). A write under `if (rewrite)` after the validator is not
 * a *direct* dependent of the validator — only of `rewrite` — but still
 * executes on the validated path before the sink.
 */
function validatedRegionBlocks(
  index: BarrierGuardIndex,
  controller: BarrierController,
): ReadonlySet<number> {
  const region = new Set<number>();
  for (const e of index.cdg) {
    if (e.controllerBlock === controller.controllerBlock && e.label === controller.validatedLabel) {
      region.add(e.dependentBlock);
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const e of index.cdg) {
      if (region.has(e.controllerBlock) && !region.has(e.dependentBlock)) {
        region.add(e.dependentBlock);
        changed = true;
      }
    }
  }
  return region;
}

/** Optional `qual.qual.` prefix before a callee leaf. */
const QUALIFIED_PREFIX = String.raw`(?:[A-Za-z_$][\w$]*\.)*`;

/** Escape a literal for use inside a RegExp source. */
function escapeRegExpLiteral(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

/**
 * True when the condition is ONLY the validator call (optional parens / !,
 * optional `qual.` chain). Rejects compounds like `isValid(x) || debugMode`
 * that can take the true branch without the validator accepting.
 */
/**
 * True when the call argument is a bare ident or a single-property member
 * (`x` / `req.body`). Multi-segment paths (`req.body.foo`) are refused: the
 * CFG only records the root-most property, so treating them as validating
 * `req.body` would incorrectly barrier `exec(req.body)`.
 */
function isSimpleValidatorArg(arg: string): boolean {
  return /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?$/.test(arg);
}

function compactConditionText(blockText: string): string {
  return unwrapOuterParens(blockText.replace(/\s+/g, ''));
}

export function isSimpleValidatorCondition(blockText: string, callee: string): boolean {
  const leaf = calleeLeaf(callee);
  if (!leaf || !blockText.includes(leaf)) return false;
  if (blockText.includes('||') || blockText.includes('&&') || blockText.includes('??'))
    return false;
  const s = compactConditionText(blockText);
  const escaped = escapeRegExpLiteral(leaf);
  // [!][qual.]*leaf(simpleArg) — supports `!validators.isValidHostName(x)`.
  const m = new RegExp('^!*' + QUALIFIED_PREFIX + escaped + String.raw`\(([^)]*)\)$`).exec(s);
  if (!m) return false;
  return isSimpleValidatorArg(m[1]);
}

/**
 * Which CDG label means "predicate accepted / validated" for a condition
 * block whose text wraps `callee`. Odd leading `!` before the (possibly
 * qualified) call flips true→F. Returns undefined when the condition is not
 * a simple validator expression.
 */
export function validatedLabelForCondition(
  blockText: string,
  callee: string,
): CdgLabel | undefined {
  if (!isSimpleValidatorCondition(blockText, callee)) return undefined;
  const leaf = calleeLeaf(callee);
  const s = compactConditionText(blockText);
  const escaped = escapeRegExpLiteral(leaf);
  // Capture leading bangs before any `qual.` chain + leaf.
  const m = new RegExp('^(!*)' + QUALIFIED_PREFIX + escaped + String.raw`\(`).exec(s);
  if (!m) return undefined;
  return m[1].length % 2 === 0 ? 'T' : 'F';
}

/** Direct binding indices in argument position `pos` only (not thisArg etc.). */
function argPositionBindings(site: SiteRecord, pos: number): number[] {
  const out: number[] = [];
  const entries = site.args?.[pos];
  if (!entries) return out;
  for (const e of entries) {
    if (typeof e === 'number') out.push(e);
  }
  return out;
}

function isFilterCallee(callee: string | undefined): boolean {
  if (!callee) return false;
  return callee === 'filter' || callee.endsWith('.filter');
}

/** Subject(s) of validator arg 0: prefer member-read property when present. */
function primaryArgSubjects(
  sites: readonly SiteRecord[],
  callSiteIndex: number,
  callSite: SiteRecord,
): readonly { binding: number; property?: string }[] {
  const memberSubjects: { binding: number; property?: string }[] = [];
  for (const s of sites) {
    if (s.kind !== 'member-read' || s.object === undefined) continue;
    if (s.parent?.[0] !== callSiteIndex || s.parent?.[1] !== 0) continue;
    memberSubjects.push({ binding: s.object, property: s.property });
  }
  // Compound args do not vouch for any operand individually.
  if (memberSubjects.length > 1) return [];
  // Count occurrences (not unique names) so `isValid(command + command)`
  // is not mistaken for a plain single-binding validator.
  const plainOccs = argPositionBindings(callSite, 0);
  if (memberSubjects.length === 1) {
    // `isValid(req.body + suffix)` lists object + other bindings in arg 0.
    if (plainOccs.length > 1) return [];
    return memberSubjects;
  }
  // Plain bindings: require exactly one occurrence (`isValid(x)`).
  if (plainOccs.length !== 1) return [];
  return [{ binding: plainOccs[0] }];
}

/**
 * Distinct member-read properties feeding call `siteIndex` arg `argPos`.
 * Empty when the arg is a plain binding. Multiple properties (e.g.
 * `exec(p.body + p.query)`) means barrier suppression must under-kill —
 * a single validated property must not clear the whole argument.
 */
export function memberPropertiesAtArg(
  sites: readonly SiteRecord[],
  siteIndex: number,
  argPos: number,
): readonly string[] {
  const props = new Set<string>();
  for (const s of sites) {
    if (s.kind !== 'member-read' || s.property === undefined) continue;
    if (s.parent?.[0] === siteIndex && s.parent?.[1] === argPos) props.add(s.property);
  }
  return [...props];
}

/** True when any member-read into this arg continues past its recorded property. */
function argHasDeeperMemberRead(
  sites: readonly SiteRecord[],
  siteIndex: number,
  argPos: number,
): boolean {
  for (const s of sites) {
    if (s.kind !== 'member-read' || s.deeper !== true) continue;
    if (s.parent?.[0] === siteIndex && s.parent?.[1] === argPos) return true;
  }
  return false;
}

/**
 * Bindings that appear as bare identifiers in call `siteIndex` arg `argPos`
 * (`exec(data)` / `exec(data.host + data)`). Empty when the harvest only saw
 * the binding as a member-read object (`exec(data.host)`), or when the
 * provider does not populate {@link SiteRecord.argBare}.
 */
export function bareBindingsAtArg(
  sites: readonly SiteRecord[],
  siteIndex: number,
  argPos: number,
): readonly number[] {
  const site = sites[siteIndex];
  if (!site || site.kind === 'member-read') return [];
  return site.argBare?.[argPos] ?? [];
}

/**
 * How a sink argument should match a barrier controller for binding `b`.
 * Distinguishes plain binding (no member reads) from under-kill cases that
 * must not fall through as `sinkProperty === undefined` (#4424).
 */
export type SinkBarrierArgMatch =
  | { kind: 'plain' }
  | { kind: 'property'; property: string }
  | { kind: 'underKill' };

/**
 * Classify sink arg `argPos` of `siteIndex` for barrier matching on `bindingIdx`.
 *
 * - `plain` — no member reads (`exec(data)`).
 * - `property` — pure `b.prop` (not deeper, not mixed with bare `b`), only when
 *   the call site tracks {@link SiteRecord.argBare}.
 * - `underKill` — mixed / multi-prop / deeper, or member-read without argBare
 *   metadata (non-TS providers).
 */
export function sinkBarrierArgMatch(
  sites: readonly SiteRecord[],
  siteIndex: number,
  argPos: number,
  bindingIdx: number,
): SinkBarrierArgMatch {
  const props = memberPropertiesAtArg(sites, siteIndex, argPos);
  if (props.length === 0) return { kind: 'plain' };
  if (props.length > 1) return { kind: 'underKill' };
  if (argHasDeeperMemberRead(sites, siteIndex, argPos)) return { kind: 'underKill' };
  const site = sites[siteIndex];
  // Providers that omit argBare cannot prove the arg is a pure property use
  // (`data.host + data` looks like a lone `host` member-read without bare meta).
  if (site?.argBare === undefined) return { kind: 'underKill' };
  if (bareBindingsAtArg(sites, siteIndex, argPos).includes(bindingIdx))
    return { kind: 'underKill' };
  return { kind: 'property', property: props[0] };
}

/**
 * @deprecated Prefer {@link sinkBarrierArgMatch} — `undefined` conflated plain
 * with under-kill. Kept as a thin wrapper for any residual callers.
 */
export function sinkPropertyForBarrierArg(
  sites: readonly SiteRecord[],
  siteIndex: number,
  argPos: number,
  bindingIdx: number,
): string | undefined {
  const m = sinkBarrierArgMatch(sites, siteIndex, argPos, bindingIdx);
  return m.kind === 'property' ? m.property : undefined;
}

interface CallSiteControllerCtx {
  readonly cfg: FunctionCfg;
  readonly block: FunctionCfg['blocks'][number];
  readonly statementIndex: number;
  readonly siteIndex: number;
  readonly site: SiteRecord;
  readonly sites: readonly SiteRecord[];
  readonly excludeBarrierCallees: ReadonlySet<string>;
  readonly validators: readonly BarrierValidator[];
}

/**
 * Try to form barrier controller(s) for one call site. Returns [] when the
 * callee is not a resolved alphabet validator in a simple condition.
 */
function controllersForCallSite(ctx: CallSiteControllerCtx): BarrierController[] {
  const { site } = ctx;
  if (site.kind !== 'call' || !site.callee) return [];
  // Name shape gates cheap rejection; body alphabet is required to kill.
  if (!isBarrierCalleeName(site.callee)) return [];
  if (calleeIsExcludedBarrier(site.callee, ctx.excludeBarrierCallees)) return [];
  // Skip `.filter(…)` — not a CDG validator call (and not a kind-safe kill).
  if (isFilterCallee(site.callee)) return [];
  const alphabet = resolveValidatorAlphabet(site.callee, ctx.cfg, ctx.validators);
  if (!alphabet) return []; // unresolved / external / shadowed / no body evidence
  const subjects = primaryArgSubjects(ctx.sites, ctx.siteIndex, site);
  if (subjects.length === 0) return [];
  const validatedLabel = validatedLabelForCondition(ctx.block.text, site.callee);
  if (validatedLabel === undefined) return []; // compound / non-simple condition
  const callee = site.callee;
  return subjects.map((subject) => ({
    controllerBlock: ctx.block.index,
    subjectBinding: subject.binding,
    ...(subject.property !== undefined ? { subjectProperty: subject.property } : {}),
    validatedLabel,
    siteIndex: ctx.siteIndex,
    statementIndex: ctx.statementIndex,
    callee,
    alphabet,
  }));
}

/** Collect validating-predicate controllers from CFG call sites. */
export function collectBarrierControllers(
  cfg: FunctionCfg,
  excludeBarrierCallees: ReadonlySet<string> = new Set(),
  validators: readonly BarrierValidator[] = [],
): BarrierController[] {
  const out: BarrierController[] = [];
  for (const block of cfg.blocks) {
    const statements = block.statements;
    if (!statements) continue;
    for (let statementIndex = 0; statementIndex < statements.length; statementIndex++) {
      const sites = statements[statementIndex].sites;
      if (!sites) continue;
      for (let siteIndex = 0; siteIndex < sites.length; siteIndex++) {
        out.push(
          ...controllersForCallSite({
            cfg,
            block,
            statementIndex,
            siteIndex,
            site: sites[siteIndex],
            sites,
            excludeBarrierCallees,
            validators,
          }),
        );
      }
    }
  }
  return out;
}

/** Build a per-function barrier index (CDG + resolved alphabet controllers). */
export function buildBarrierGuardIndex(
  cfg: FunctionCfg,
  options?: BarrierGuardOptions,
): BarrierGuardIndex {
  const controllers = collectBarrierControllers(
    cfg,
    options?.excludeBarrierCallees ?? new Set(),
    options?.validators ?? [],
  );
  const bySubject = new Map<number, BarrierController[]>();
  for (const c of controllers) {
    const list = bySubject.get(c.subjectBinding);
    if (list) list.push(c);
    else bySubject.set(c.subjectBinding, [c]);
  }
  const needsCdg = controllers.length > 0;
  const cdg =
    options?.cdgEdges ??
    (needsCdg ? computeControlDependence(cfg).edges : ([] as ControlDepEdge[]));
  return { bySubject, cdg };
}

/** True when statement `stmt` defines binding `b`. */
function statementDefines(
  stmt: { defs: readonly number[]; mayDefs?: readonly number[] },
  b: number,
): boolean {
  if (stmt.defs.includes(b)) return true;
  return stmt.mayDefs?.includes(b) === true;
}

/** Same-leaf call sites in the block: how many precede the sink, and in total. */
function sameLeafCallSites(
  stmts: readonly StatementFacts[],
  leaf: string,
  sinkPoint: ProgramPoint,
  sinkSiteIndex: number,
): { before: number; total: number } {
  let before = 0;
  let total = 0;
  for (let s = 0; s < stmts.length; s++) {
    const sites = stmts[s].sites ?? [];
    for (let k = 0; k < sites.length; k++) {
      const site = sites[k];
      if (site.kind !== 'call' || !site.callee || calleeLeaf(site.callee) !== leaf) continue;
      total += 1;
      if (s < sinkPoint.stmtIndex || (s === sinkPoint.stmtIndex && k < sinkSiteIndex)) before += 1;
    }
  }
  return { before, total };
}

/**
 * Index of the sink call's `(` in `block.text`, or -1 when it cannot be pinned.
 * `block.text` joins statement texts without their columns or the blank and
 * comment lines between them, so the harvested `at` cannot be mapped into it.
 * The sink is the k-th `leaf(` in code (k = same-leaf call sites before it in
 * the block), trusted only when the code holds exactly one `leaf(` per site.
 */
function sinkCallOpenIndex(
  block: FunctionCfg['blocks'][number],
  sinkPoint: ProgramPoint,
  sinkSiteIndex: number,
): number {
  const stmts = block.statements ?? [];
  const call = stmts[sinkPoint.stmtIndex]?.sites?.[sinkSiteIndex];
  if (call?.kind !== 'call' || !call.callee) return -1;
  const leaf = calleeLeaf(call.callee);
  const { before, total } = sameLeafCallSites(stmts, leaf, sinkPoint, sinkSiteIndex);
  const opens = leafCallOpens(block.text, leaf);
  return opens?.length === total ? opens[before] : -1;
}

/** End of the `//` comment at `i`: its newline, or the end of `text`. */
function advancePastLineComment(text: string, i: number): number {
  const end = text.indexOf('\n', i + 2);
  return end < 0 ? text.length : end;
}

/** Index just past the block comment at `i`, or the end of `text`. */
function advancePastBlockComment(text: string, i: number): number {
  const end = text.indexOf('*/', i + 2);
  return end < 0 ? text.length : end + 2;
}

/** Index just past the `'` / `"` string at `i`, or the end of `text`. */
function advancePastQuoted(text: string, i: number): number {
  const quote = text[i];
  let j = i + 1;
  while (j < text.length) {
    if (text[j] === '\\') j += 2;
    else if (text[j] === quote) return j + 1;
    else j += 1;
  }
  return text.length;
}

/** Index just past the template at `i` (`${…}` bodies brace-rescanned), or the end of `text`. */
function advancePastTemplate(text: string, i: number): number {
  let j = i + 1;
  while (j < text.length) {
    if (text[j] === '\\') j += 2;
    else if (text[j] === '`') return j + 1;
    else if (text[j] === '$' && text[j + 1] === '{') j = advancePastTemplateExpression(text, j + 2);
    else j += 1;
  }
  return text.length;
}

/**
 * Advance past a string / template / comment starting at `i`, or return `i`
 * unchanged when `text[i]` is ordinary source. Template `${…}` nests a
 * brace-balanced rescan so parens inside interpolations still count.
 */
function advancePastStringOrComment(text: string, i: number): number {
  const ch = text[i];
  if (ch === '/' && text[i + 1] === '/') return advancePastLineComment(text, i);
  if (ch === '/' && text[i + 1] === '*') return advancePastBlockComment(text, i);
  if (ch === "'" || ch === '"') return advancePastQuoted(text, i);
  if (ch === '`') return advancePastTemplate(text, i);
  return i;
}

/** Brace-balanced scan of a template `${…}` body (parens inside still matter). */
function advancePastTemplateExpression(text: string, start: number): number {
  let depth = 1;
  let i = start;
  while (i < text.length) {
    const next = advancePastStringOrComment(text, i);
    if (next !== i) {
      i = next;
      continue;
    }
    const ch = text[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return text.length;
}

/**
 * Indices of code characters from `from`, past strings, templates and
 * comments ({@link advancePastStringOrComment}). A `/` that starts no comment
 * is a regex literal or division, which this scan cannot tell apart: it
 * yields -1 and stops, and callers then assume the worst (under-kill).
 */
function* codeIndices(text: string, from: number): Generator<number> {
  let i = from;
  while (i < text.length) {
    const next = advancePastStringOrComment(text, i);
    if (next !== i) {
      i = next;
    } else if (text[i] === '/') {
      yield -1;
      return;
    } else {
      yield i;
      i += 1;
    }
  }
}

/** `(` indices of `leaf(` calls in code, or undefined when the text is unreadable. */
function leafCallOpens(text: string, leaf: string): number[] | undefined {
  const out: number[] = [];
  for (const i of codeIndices(text, 0)) {
    if (i < 0) return undefined;
    if (!text.startsWith(leaf, i) || /[\w$]/.test(text[i - 1] ?? '')) continue;
    let j = i + leaf.length;
    while (text[j] === ' ' || text[j] === '\t' || text[j] === '\n') j += 1;
    if (text[j] === '(') out.push(j);
  }
  return out;
}

/**
 * True when `pos` may lie inside the argument list opened at `text[open]`
 * (`exec((req = other, req.body))` — args evaluate before invoke).
 * Strings and comments are skipped so a `)` inside quotes or a block comment
 * cannot close the call early (`exec(")" + (req.body = x, req.body))`); text
 * the scan cannot read (a regex literal or division) counts as inside.
 */
function positionInsideCallArgs(text: string, open: number, pos: number): boolean {
  let depth = 0;
  for (const i of codeIndices(text, open)) {
    if (i < 0 || i >= pos) return true;
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')') {
      depth -= 1;
      if (depth === 0) return false;
    }
  }
  return true;
}

/** True when control can leave `blockIndex` and reach it again (loop body). */
function blockCanReenter(cfg: FunctionCfg, blockIndex: number): boolean {
  return blockReaches(cfg, blockIndex, blockIndex);
}

/** True when a path of one or more CFG edges leads from block `from` to block `to`. */
function blockReaches(cfg: FunctionCfg, from: number, to: number): boolean {
  const seen = new Set<number>();
  const stack: number[] = [];
  for (const e of cfg.edges) {
    if (e.from === from) stack.push(e.to);
  }
  let n = stack.pop();
  while (n !== undefined) {
    if (n === to) return true;
    if (!seen.has(n)) {
      seen.add(n);
      for (const e of cfg.edges) {
        if (e.from === n) stack.push(e.to);
      }
    }
    n = stack.pop();
  }
  return false;
}

/**
 * Same-block write vs sink ordering: invalidate when the write precedes the
 * call, sits inside the call's arguments, or follows the call in a block that
 * can re-enter (next loop iteration sees the write).
 */
function sameBlockWriteInvalidatesBarrier(
  cfg: FunctionCfg,
  block: FunctionCfg['blocks'][number],
  sinkPoint: ProgramPoint,
  sinkSiteIndex: number,
  writeIdx: number,
): boolean {
  if (writeIdx < 0) return false;
  const open = sinkCallOpenIndex(block, sinkPoint, sinkSiteIndex);
  if (open < 0 || writeIdx < open) return true;
  if (positionInsideCallArgs(block.text, open, writeIdx)) return true;
  return blockCanReenter(cfg, block.index);
}

/** Compound / nullish-coalescing assignment operators that rewrite a binding. */
const ASSIGN_OP = String.raw`(?:\+|-|\*|/|%|\*\*|<<|>>>|>>|&|\||\^|&&|\|\||\?\?)?=(?!=)`;

/**
 * True when the subject object binding is redefined on the validated branch
 * before the sink (`req = other` after validating `req.body`).
 *
 * Same-statement comma / sequence forms (`(req = other, exec(req.body))`)
 * share one program point — compare bare-binding assign vs sink-call text
 * order (mirrors {@link memberPropertyAssignedOnValidatedPath}).
 */
/** Earliest index of a bare-binding assign/update for `receiver` in `text`. */
function bareBindingWriteIndex(text: string, receiver: string): number {
  const escaped = escapeRegExpLiteral(receiver);
  // Refuse `req.other =` / `++req.other` — `\b` matches before `.`, which is
  // a member write (handled by memberPropertyWriteIndex), not a rebind of `req`.
  const notMember = String.raw`(?![\w$.\[])`;
  const assignRe = new RegExp(String.raw`(?<![A-Za-z0-9_$])${escaped}\s*${ASSIGN_OP}`);
  const updateRe = new RegExp(
    String.raw`(?:\+\+|--)\s*` +
      escaped +
      notMember +
      '|(?<![A-Za-z0-9_$])' +
      escaped +
      String.raw`\s*(?:\+\+|--)`,
  );
  const a = text.search(assignRe);
  const u = text.search(updateRe);
  if (a < 0) return u;
  if (u < 0) return a;
  return Math.min(a, u);
}

function statementsDefineBinding(
  stmts: readonly { defs: readonly number[]; mayDefs?: readonly number[] }[],
  binding: number,
  untilExclusive?: number,
): boolean {
  const end = untilExclusive ?? stmts.length;
  for (let i = 0; i < end && i < stmts.length; i++) {
    if (statementDefines(stmts[i], binding)) return true;
  }
  return false;
}

/**
 * Same statement as the sink: a bare-binding write to `receiver` before or
 * inside the sink call, or after it in a block that can re-enter.
 */
function sameStatementRebindsReceiver(
  cfg: FunctionCfg,
  block: FunctionCfg['blocks'][number],
  receiver: string | undefined,
  sinkPoint: ProgramPoint,
  sinkSiteIndex: number | undefined,
): boolean {
  if (sinkSiteIndex === undefined || !receiver || !block.text) return false;
  const assignIdx = bareBindingWriteIndex(block.text, receiver);
  return sameBlockWriteInvalidatesBarrier(cfg, block, sinkPoint, sinkSiteIndex, assignIdx);
}

export function subjectBindingAssignedOnValidatedPath(
  cfg: FunctionCfg,
  index: BarrierGuardIndex,
  controller: BarrierController,
  sinkPoint: ProgramPoint,
  sinkSiteIndex?: number,
): boolean {
  const b = controller.subjectBinding;
  const receiver = cfg.bindings?.[b]?.name;

  for (const blockIndex of validatedRegionBlocks(index, controller)) {
    const block = cfg.blocks[blockIndex];
    const stmts = block?.statements;
    if (!stmts) continue;
    if (block.index === sinkPoint.blockIndex) {
      if (
        statementsDefineBinding(stmts, b, sinkPoint.stmtIndex) ||
        // Same statement: rebind before/inside the sink call, or after it in a loop.
        sameStatementRebindsReceiver(cfg, block, receiver, sinkPoint, sinkSiteIndex)
      ) {
        return true;
      }
      continue;
    }
    if (statementsDefineBinding(stmts, b) && blockMayPrecedeSink(cfg, block, sinkPoint))
      return true;
  }
  return false;
}

/**
 * True when a validated member property is assigned on the controller's
 * validated branch *before* the sink (`req.body = …` then `exec(req.body)`).
 * Matches the *receiver binding* plus property (`req.body =`), not a bare
 * `.body =` on a different object. In the sink block, compares assign vs
 * *this* sink-call position in `block.text` (not the first call).
 */
/**
 * Index of the closer that balances `text[open]` (`[`→`]` or `(`→`)`), or -1.
 * Skips strings/comments/templates. A bare `/` (regex vs division — same as
 * {@link codeIndices}) aborts as unreadable → -1 so callers under-kill.
 */
function balancedCloserIndex(
  text: string,
  open: number,
  openCh: '[' | '(',
  closeCh: ']' | ')',
): number {
  if (text[open] !== openCh) return -1;
  let depth = 0;
  for (let i = open; i < text.length; ) {
    const next = advancePastStringOrComment(text, i);
    if (next !== i) {
      i = next;
      continue;
    }
    if (text[i] === '/') return -1; // regex or division — unreadable
    const ch = text[i];
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

/**
 * Record a `recv[…]` write at `at` when the key is not a lone string literal.
 * Covers assign/update and destructuring targets (`{…: recv[k]} = …`).
 */
function pushComputedMemberWrite(
  text: string,
  idxs: number[],
  at: number,
  openFrom: number,
  opts: { requireAssignOrUpdate: boolean },
): void {
  const open = text.indexOf('[', openFrom);
  if (open < 0) return;
  const close = balancedCloserIndex(text, open, '[', ']');
  if (close < 0) {
    // Unreadable key (regex/division) — assume it may name the validated prop.
    idxs.push(at);
    return;
  }
  const inner = text.slice(open + 1, close);
  // Lone string key (`["body"]`) is handled by the exact-prop arm.
  if (/^\s*['"][^'"\]]*['"]\s*$/.test(inner)) return;
  if (!opts.requireAssignOrUpdate) {
    idxs.push(at);
    return;
  }
  const after = text.slice(close + 1);
  if (new RegExp(String.raw`^\s*(?:${ASSIGN_OP}|(?:\+\+|--))`).test(after)) {
    idxs.push(at);
    return;
  }
  // Destructuring: `{body: req[k]} = …` — `]` followed by `}`/`,` then `}=`.
  if (/^\s*[},]/.test(after) && /\}\s*=/.test(text.slice(close))) idxs.push(at);
}

/**
 * Earliest `recv[…]=` / update whose key is not a lone string literal
 * (`req[k]`, `req[a[b]]`, `req[a[b[c]]]` — any depth). Under-kill: the key
 * may evaluate to the validated property name. If brackets cannot be balanced
 * (e.g. a regex literal inside the key), still count the `recv[` as a write.
 * Also covers computed destructuring targets (`{…: req[k]} = …`).
 */
function computedMemberWriteIndex(text: string, receiver: string): number {
  const escapedRecv = escapeRegExpLiteral(receiver);
  const startRe = new RegExp(String.raw`(?<![A-Za-z0-9_$])${escapedRecv}\s*\[`, 'g');
  const idxs: number[] = [];
  for (const m of text.matchAll(startRe)) {
    const recvAt = m.index ?? -1;
    if (recvAt < 0) continue;
    pushComputedMemberWrite(text, idxs, recvAt, recvAt, { requireAssignOrUpdate: true });
  }
  // Prefix update: `++recv[…]` / `--recv[…]`.
  const prefixRe = new RegExp(String.raw`(?:\+\+|--)\s*(?<![A-Za-z0-9_$])${escapedRecv}\s*\[`, 'g');
  for (const m of text.matchAll(prefixRe)) {
    const at = m.index ?? -1;
    if (at < 0) continue;
    pushComputedMemberWrite(text, idxs, at, at, { requireAssignOrUpdate: false });
  }
  return idxs.length === 0 ? -1 : Math.min(...idxs);
}

/** Earliest index of a member assign / update / destructure write in `text`. */
function memberPropertyWriteIndex(text: string, receiver: string, prop: string): number {
  const escapedProp = escapeRegExpLiteral(prop);
  const escapedRecv = escapeRegExpLiteral(receiver);
  // Identifier start boundary — not `\b`, which fails before `$`-prefixed
  // names (`$req.body =` has no word boundary before `$`). Include compound
  // assignments (`+=`, `||=`, …) and updates (`req.body++` / `++req.body`).
  // Computed keys (`req[k]`, nested `req[a[b[c]]]`) use
  // {@link computedMemberWriteIndex} — balanced brackets, any depth (#4399).
  const memberAccess = String.raw`(\.${escapedProp}|\[['"]${escapedProp}['"]\])`;
  const member = String.raw`(?<![A-Za-z0-9_$])${escapedRecv}\s*${memberAccess}`;
  const assignRe = new RegExp(String.raw`${member}\s*${ASSIGN_OP}`);
  const updateRe = new RegExp(
    String.raw`(?:\+\+|--)\s*` + member + '|' + member + String.raw`\s*(?:\+\+|--)`,
  );
  // Destructuring target: `({body: req.body} = …)` writes `req.body` but the
  // member is followed by `}` / `,`, not `=`.
  const destructureRe = new RegExp(
    String.raw`\{[^}]*:\s*` +
      escapedRecv +
      String.raw`\s*` +
      memberAccess +
      String.raw`[^}]*\}\s*=`,
  );
  const idxs = [
    text.search(assignRe),
    text.search(updateRe),
    text.search(destructureRe),
    computedMemberWriteIndex(text, receiver),
  ].filter((i) => i >= 0);
  return idxs.length === 0 ? -1 : Math.min(...idxs);
}

export function memberPropertyAssignedOnValidatedPath(
  cfg: FunctionCfg,
  index: BarrierGuardIndex,
  controller: BarrierController,
  sinkPoint: ProgramPoint,
  sinkSiteIndex: number,
): boolean {
  const prop = controller.subjectProperty;
  if (!prop) return false;
  const receiver = cfg.bindings?.[controller.subjectBinding]?.name;
  if (!receiver) return false;
  for (const blockIndex of validatedRegionBlocks(index, controller)) {
    const block = cfg.blocks[blockIndex];
    if (!block?.text) continue;
    const assignIdx = memberPropertyWriteIndex(block.text, receiver, prop);
    if (assignIdx < 0) continue;
    if (block.index === sinkPoint.blockIndex) {
      // Before/inside the sink call, or after it when the block can re-enter.
      if (sameBlockWriteInvalidatesBarrier(cfg, block, sinkPoint, sinkSiteIndex, assignIdx)) {
        return true;
      }
      continue;
    }
    if (blockMayPrecedeSink(cfg, block, sinkPoint)) return true;
  }
  return false;
}

/**
 * How the broad “call mentioning recv” arm treats calls in this block.
 * - `all` — every matching call counts (non-sink blocks).
 * - `excludeOpens` — skip listed `(` indices (pinned sink / best-effort last
 *   same-leaf open when the sink block is unreadable).
 */
type CallChannelScan = { kind: 'all' } | { kind: 'excludeOpens'; opens: readonly number[] };

/** Identifier boundary match for `receiver` (works for `$req`, not only `\b`). */
function receiverNamePattern(receiver: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExpLiteral(receiver)}(?![A-Za-z0-9_$])`);
}

/**
 * Best-effort `leaf(` opens even when `/` appears in the block (regex vs
 * division). Unlike {@link leafCallOpens}, skips a `/` and continues so an
 * unreadable sink block can still exclude only the last same-leaf call.
 */
function roughLeafCallOpens(text: string, leaf: string): number[] {
  const out: number[] = [];
  let i = 0;
  while (i < text.length) {
    const next = advancePastStringOrComment(text, i);
    if (next !== i) {
      i = next;
      continue;
    }
    if (text[i] === '/') {
      i += 1; // skip; may mis-count — under-approximate opens
      continue;
    }
    if (text.startsWith(leaf, i) && !/[A-Za-z0-9_$]/.test(text[i - 1] ?? '')) {
      let j = i + leaf.length;
      while (text[j] === ' ' || text[j] === '\t' || text[j] === '\n') j += 1;
      if (text[j] === '(') out.push(j);
    }
    i += 1;
  }
  return out;
}

/** Skip ASCII whitespace starting at `i`. */
function skipAsciiWs(text: string, i: number): number {
  while (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r') i += 1;
  return i;
}

/**
 * `recv[…](` / `recv?.['m'](` call opens — computed callees the dotted call
 * regex cannot see (#4424).
 */
function computedReceiverCallIndices(
  text: string,
  receiver: string,
  excludedOpens: Set<number> | null,
): number[] {
  const idxs: number[] = [];
  const idRe = new RegExp(receiverNamePattern(receiver).source, 'g');
  for (const m of text.matchAll(idRe)) {
    const at = m.index ?? -1;
    if (at < 0) continue;
    let i = skipAsciiWs(text, at + receiver.length);
    if (text.startsWith('?.', i)) i = skipAsciiWs(text, i + 2);
    else if (text[i] === '!') i = skipAsciiWs(text, i + 1);
    if (text[i] !== '[') continue;
    const bracketClose = balancedCloserIndex(text, i, '[', ']');
    if (bracketClose < 0) {
      idxs.push(at);
      continue;
    }
    const open = skipAsciiWs(text, bracketClose + 1);
    if (text[open] !== '(') continue;
    if (excludedOpens?.has(open)) continue;
    idxs.push(at);
  }
  return idxs;
}

/** Blank `text[from, to)` in `out`, keeping newlines so line structure survives. */
function blankSpan(out: string[], text: string, from: number, to: number): void {
  for (let k = from; k < to; k++) if (text[k] !== '\n') out[k] = ' ';
}

/**
 * Blank the literal parts of the template at `i`, keeping each `${…}` body
 * (code). Returns the index past the template.
 */
function maskTemplate(text: string, out: string[], i: number): number {
  const end = advancePastTemplate(text, i);
  let j = i + 1;
  while (j < end - 1) {
    if (text[j] === '$' && text[j + 1] === '{') {
      j = advancePastTemplateExpression(text, j + 2);
    } else {
      const width = text[j] === '\\' ? 2 : 1;
      blankSpan(out, text, j, j + width);
      j += width;
    }
  }
  return end;
}

/**
 * `text` with comment text and the contents of strings and templates blanked
 * (quotes and `${…}` code kept, same length), so a mutation named only inside
 * a literal (`const note = "mutate(req)"`) is not read as code. Text this scan
 * cannot read (a regex literal or division) is returned as is: under-kill.
 */
function maskNonCode(text: string): string {
  const out = [...text];
  let i = 0;
  while (i < text.length) {
    const next = advancePastStringOrComment(text, i);
    if (next === i) {
      if (text[i] === '/') return text;
      i += 1;
    } else if (text[i] === '`') {
      i = maskTemplate(text, out, i);
    } else {
      const quoted = text[i] === "'" || text[i] === '"';
      blankSpan(out, text, quoted ? i + 1 : i, quoted ? next - 1 : next);
      i = next;
    }
  }
  return out.join('');
}

/**
 * Indices of calls that mention `receiver` in the callee or args
 * (`mutate(req)`, `mutate(makeArg(), req)`, `req.mutate()`, `req[m]()`).
 * Object.assign is handled separately. Unreadable spans under-kill.
 */
function callIndicesMentioningReceiver(
  text: string,
  receiver: string,
  callChannel: CallChannelScan,
): number[] {
  const recvRe = receiverNamePattern(receiver);
  // Fresh `/g` each call — avoid shared lastIndex across invocations.
  // `?.` / `.` member chains so `req?.mutate(` still starts at `req` (#4424).
  const callStartRe = /(?<![\w$])(?:[A-Za-z_$][\w$]*(?:\?\.|\.)\s*)*[A-Za-z_$][\w$]*\s*\(/g;
  const excludedOpens = callChannel.kind === 'excludeOpens' ? new Set(callChannel.opens) : null;
  const idxs: number[] = [];
  for (const m of text.matchAll(callStartRe)) {
    const at = m.index ?? -1;
    if (at < 0) continue;
    const open = text.indexOf('(', at);
    if (open < 0) continue;
    // Object.assign(recv, …) is the dedicated first-arg arm.
    if (/Object\s*\.\s*assign\s*$/.test(text.slice(Math.max(0, at - 1), open))) continue;
    if (excludedOpens?.has(open)) continue;
    const close = balancedCloserIndex(text, open, '(', ')');
    if (close < 0) {
      // Cannot read the call span — assume recv may be involved (under-kill).
      idxs.push(at);
      continue;
    }
    // Whole call (callee + args): catches `req.mutate()` and `mutate(…, req)`.
    if (recvRe.test(text.slice(at, close))) idxs.push(at);
  }
  idxs.push(...computedReceiverCallIndices(text, receiver, excludedOpens));
  return idxs;
}

/**
 * Earliest index of a post-validation channel that can rewrite the validated
 * object without a direct `recv.prop =` shape (#4399): `Object.assign(recv,…)`,
 * `delete recv.prop` / `delete recv[…]`, a call that takes `recv` as an
 * argument (`mutate(recv)` / `mutate(makeArg(), req)`), or a member write
 * through a same-block alias (`const r = recv; r.prop = …`).
 *
 * Call-channel under-kill is deliberate and broad. The sink’s own call must
 * not count — see `callChannel`.
 */
/** Object.assign / delete / call channels for one name (receiver or alias). */
function pushNameMutationChannels(
  text: string,
  name: string,
  callChannel: CallChannelScan,
  idxs: number[],
): void {
  const recv = escapeRegExpLiteral(name);
  const push = (re: RegExp) => {
    const i = text.search(re);
    if (i >= 0) idxs.push(i);
  };
  // Object.assign(name, …) — first arg is enough (`$req` safe: no leading `\b`).
  push(new RegExp(String.raw`Object\s*\.\s*assign\s*\(\s*${recv}(?![A-Za-z0-9_$])`));
  // delete name / delete name.prop / delete name[…]
  push(new RegExp(String.raw`\bdelete\s+${recv}(?![A-Za-z0-9_$])`));
  idxs.push(...callIndicesMentioningReceiver(text, name, callChannel));
}

function otherChannelMutationIndex(
  text: string,
  receiver: string,
  prop: string | undefined,
  aliasNames: readonly string[],
  callChannel: CallChannelScan,
): number {
  const idxs: number[] = [];
  // Calls, `Object.assign` and `delete` are read from code only; the member
  // writes below keep the literal keys they match (`r['body'] =`).
  const code = maskNonCode(text);
  pushNameMutationChannels(code, receiver, callChannel, idxs);
  // Aliases: same call/assign/delete arms, plus member / bare writes (`r.body =`).
  for (const alias of aliasNames) {
    if (alias === receiver) continue;
    pushNameMutationChannels(code, alias, callChannel, idxs);
    if (prop) {
      const i = memberPropertyWriteIndex(text, alias, prop);
      if (i >= 0) idxs.push(i);
    } else {
      const i = bareBindingWriteIndex(text, alias);
      if (i >= 0) idxs.push(i);
    }
  }
  return idxs.length === 0 ? -1 : Math.min(...idxs);
}

/**
 * Call-channel scan mode for one validated-path block relative to the sink.
 *
 * When the sink `(` cannot be pinned, exclude only the sink's own same-leaf `(`
 * (its ordinal when the rough count agrees with the sites, else the last) so an
 * earlier same-leaf mutation still invalidates while the sink does not
 * self-match (#4424).
 */
function callChannelForBlock(
  block: FunctionCfg['blocks'][number],
  sinkPoint: ProgramPoint,
  sinkSiteIndex: number,
): CallChannelScan {
  if (block.index !== sinkPoint.blockIndex) return { kind: 'all' };
  const sinkOpen = sinkCallOpenIndex(block, sinkPoint, sinkSiteIndex);
  if (sinkOpen >= 0) return { kind: 'excludeOpens', opens: [sinkOpen] };
  const call = block.statements?.[sinkPoint.stmtIndex]?.sites?.[sinkSiteIndex];
  if (call?.kind !== 'call' || !call.callee) return { kind: 'all' };
  const leaf = calleeLeaf(call.callee);
  const candidates = leafCallOpens(block.text, leaf) ?? roughLeafCallOpens(block.text, leaf);
  // The sink is the k-th same-leaf open when the count agrees with the sites;
  // otherwise the last one (a trailing sink is the common shape).
  const { before, total } = sameLeafCallSites(
    block.statements ?? [],
    leaf,
    sinkPoint,
    sinkSiteIndex,
  );
  const sink = candidates.length === total ? candidates[before] : candidates.at(-1);
  if (sink === undefined) return { kind: 'all' };
  return { kind: 'excludeOpens', opens: [sink] };
}

/**
 * Locals assigned from `receiver` in `text` (`const r = req`, `r = (req)`).
 * Optional parentheses around the RHS so parenthesized aliases still count.
 */
function aliasNamesOfReceiver(text: string, receiver: string): string[] {
  const recv = escapeRegExpLiteral(receiver);
  const out: string[] = [];
  const re = new RegExp(
    String.raw`(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*=\s*\(*\s*${recv}(?![A-Za-z0-9_$])\s*\)*`,
    'g',
  );
  for (const m of text.matchAll(re)) {
    const name = m[1];
    if (name && name !== receiver && !out.includes(name)) out.push(name);
  }
  return out;
}

/** One BFS step: aliases of `frontier` names found in `texts`. */
function expandAliasFrontier(
  texts: readonly string[],
  frontier: readonly string[],
  receiver: string,
  aliases: Set<string>,
): string[] {
  const next: string[] = [];
  for (const text of texts) {
    for (const name of frontier) {
      for (const a of aliasNamesOfReceiver(text, name)) {
        if (a === receiver || aliases.has(a)) continue;
        aliases.add(a);
        next.push(a);
      }
    }
  }
  return next;
}

/**
 * Aliases of `receiver` on the validated path, including transitive binds
 * (`const r = req; const s = r` → both `r` and `s`).
 */
function aliasesOnValidatedPath(
  cfg: FunctionCfg,
  index: BarrierGuardIndex,
  controller: BarrierController,
  receiver: string,
): string[] {
  const texts: string[] = [];
  for (const blockIndex of validatedRegionBlocks(index, controller)) {
    const text = cfg.blocks[blockIndex]?.text;
    if (text) texts.push(maskNonCode(text));
  }
  const aliases = new Set<string>();
  let frontier = [receiver];
  while (frontier.length > 0) {
    frontier = expandAliasFrontier(texts, frontier, receiver, aliases);
  }
  return [...aliases];
}

/**
 * True when a non-assign channel can reach the validated object on the
 * validated path before the sink (#4399 item 2). Under-kills: any of these
 * may rewrite the value the barrier thought it proved.
 */
export function subjectMutatedThroughOtherChannels(
  cfg: FunctionCfg,
  index: BarrierGuardIndex,
  controller: BarrierController,
  sinkPoint: ProgramPoint,
  sinkSiteIndex: number,
): boolean {
  const receiver = cfg.bindings?.[controller.subjectBinding]?.name;
  if (!receiver) return false;
  const prop = controller.subjectProperty;
  const aliasList = aliasesOnValidatedPath(cfg, index, controller, receiver);
  for (const blockIndex of validatedRegionBlocks(index, controller)) {
    const block = cfg.blocks[blockIndex];
    if (!block?.text) continue;
    const mutIdx = otherChannelMutationIndex(
      block.text,
      receiver,
      prop,
      aliasList,
      callChannelForBlock(block, sinkPoint, sinkSiteIndex),
    );
    if (mutIdx < 0) continue;
    if (block.index === sinkPoint.blockIndex) {
      if (sameBlockWriteInvalidatesBarrier(cfg, block, sinkPoint, sinkSiteIndex, mutIdx)) {
        return true;
      }
      continue;
    }
    if (blockMayPrecedeSink(cfg, block, sinkPoint)) return true;
  }
  return false;
}

/**
 * True when `sinkBlock` is on a validating predicate's validated branch over
 * `bindingIdx` — including sinks nested under further conditions inside that
 * branch (transitive CDG via {@link validatedRegionBlocks}).
 *
 * `sinkProperty` must match the controller's `subjectProperty` (both absent
 * for plain bindings) so validating `req.body` cannot suppress `req.query`.
 *
 * When `taintDefPoint` is provided, refuse the barrier if that def was itself
 * assigned on the validated branch (value reassigned after the check).
 */
export function isBarrierGuarded(
  index: BarrierGuardIndex,
  bindingIdx: number,
  sinkBlock: number,
  taintDefPoint?: ProgramPoint,
  sinkProperty?: string,
): BarrierController | undefined {
  const controllers = index.bySubject.get(bindingIdx);
  if (!controllers || controllers.length === 0) return undefined;
  for (const c of controllers) {
    if ((c.subjectProperty ?? undefined) !== (sinkProperty ?? undefined)) continue;
    const region = validatedRegionBlocks(index, c);
    if (!region.has(sinkBlock)) continue;
    // Reassignment after validation: def lives on the validated path
    // (direct or nested under a further condition on that path).
    if (taintDefPoint !== undefined && region.has(taintDefPoint.blockIndex)) continue;
    return c;
  }
  return undefined;
}

/** Program point of a barrier controller (for SANITIZES / kill records). */
export function barrierControllerPoint(
  cfg: FunctionCfg,
  controller: BarrierController,
): ProgramPoint {
  const line =
    cfg.blocks[controller.controllerBlock]?.statements?.[controller.statementIndex]?.line ?? 0;
  return {
    blockIndex: controller.controllerBlock,
    stmtIndex: controller.statementIndex,
    line,
  };
}
