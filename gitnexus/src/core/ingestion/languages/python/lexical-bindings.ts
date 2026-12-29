/** Compiler binding ownership, kept separate from successful symbol extraction. */
import { globalAliasActivations } from './global-aliases.js';
import {
  makeScopeId,
  type Capture,
  type CaptureMatch,
  type NameClaim,
  type Range,
  type ScopeKind,
  type SourcePosition,
} from 'gitnexus-shared';
import { nodeToCapture, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import { splitImportStatement } from './import-decomposer.js';
import { interpretPythonImport, interpretPythonTypeBinding, PY_NAME } from './interpret.js';
import { reconcilePythonImportClaims, type PythonImportClaim } from './import-claims.js';
import { pythonAnnotationNames, pythonSelfReturnClassName } from './receiver-binding.js';
import { guardedCapture } from './branch-flow.js';
import { parameterBranchArms } from './branch-arms.js';

const COMPREHENSIONS = new Set([
  'list_comprehension',
  'set_comprehension',
  'dictionary_comprehension',
  'generator_expression',
]);
const TYPING_MODULES = new Set(['typing', 'typing_extensions']);
const CONDITIONAL = new Set([
  'if_statement',
  'for_statement',
  'while_statement',
  'try_statement',
  'match_statement',
]);
/** A string annotation (PEP 484 forward reference): Python evaluates it later. */
const isQuoted = (text: string): boolean => /^(["']).*\1$/s.test(text);

const DEFERRED_NAME_RE = new RegExp(PY_NAME, 'gu');

/** Deferred unions look up their arms and any enclosing typing constructors. */
function deferredUnionNames(spelling: string): readonly string[] {
  if (!spelling.includes('|') && !spelling.includes(',')) return [];
  return Array.from(spelling.matchAll(DEFERRED_NAME_RE), (found) => found[0]);
}

interface Environment {
  node: SyntaxNode;
  kind: ScopeKind;
  parent?: Environment;
  claims: NameClaim[];
  directives: Map<string, 'module' | 'enclosing-function'>;
  imports: Map<string, PythonImportClaim[]>;
}
interface Event {
  env: Environment;
  node: SyntaxNode;
  name: string;
  kind: NameClaim['kind'];
  declaration?: boolean;
  annotationOnly?: boolean;
  deletion?: boolean;
  hoisted?: boolean;
  conditional?: boolean;
  identity?: string;
  packageRoot?: string;
  importedName?: string;
  /** The `for` loop whose target this is: its branches are the loop's. */
  loop?: SyntaxNode;
}

/**
 * A successful del removes the parameter's value. Its blocked lexical claim
 * still owns the name, and its untyped span records why later dispatch stopped.
 */
function deletedParameterFact(
  event: Event,
  owner: Environment,
  parameters: ReadonlyMap<Environment, ReadonlySet<string>>,
): CaptureMatch | undefined {
  if (!event.deletion || owner !== event.env || !parameters.get(owner)?.has(event.name))
    return undefined;
  return {
    '@type-binding.alias': nodeToCapture('@type-binding.alias', event.node),
    '@type-binding.name': nodeToCapture('@type-binding.name', event.node),
    '@type-binding.type': nodeToCapture('@type-binding.type', event.node),
    '@type-binding.untyped': nodeToCapture('@type-binding.untyped', event.node),
  };
}

/** All local names, runtime stores, and the formal names a del can clear. */
function environmentBindings(
  events: readonly Event[],
  parametersAtDeletion: ReadonlyMap<Environment, Set<string>>,
) {
  const localNames = new Map<Environment, Set<string>>();
  const storedNames = new Map<Environment, Set<string>>();
  for (const event of events) {
    // In a function, only its formal parameters produce hoisted binding events.
    if (event.hoisted) parametersAtDeletion.get(event.env)?.add(event.name);
    const names = localNames.get(event.env) ?? new Set<string>();
    names.add(event.name);
    localNames.set(event.env, names);
    if (!event.annotationOnly) {
      const stores = storedNames.get(event.env) ?? new Set<string>();
      stores.add(event.name);
      storedNames.set(event.env, stores);
    }
  }
  return { localNames, storedNames };
}

/** Return undefined when evaluation skips the write entirely. */
function eventBindingArms(
  event: Event,
  owner: Environment,
  parameters: ReadonlyMap<Environment, ReadonlySet<string>>,
  patternFacts: CaptureMatch[],
  deletionFacts: CaptureMatch[],
) {
  const deletion = deletedParameterFact(event, owner, parameters);
  if (
    event.hoisted ||
    event.annotationOnly ||
    (event.kind !== 'binding' && deletion === undefined) ||
    owner !== event.env ||
    owner.node.type !== 'function_definition'
  )
    return [];
  const splits = parameterBranchArms(event.loop ?? event.node, event.name);
  if (splits[0]?.skipped) return undefined;
  const clause = splits.find((split) => split.arm.type === 'case_clause')?.arm;
  if (deletion) deletionFacts.push(deletion);
  const capture = clause && guardedCapture(clause, event.node);
  if (capture) patternFacts.push(capture);
  return splits;
}

/** Attach plain-data facts only: no syntax nodes survive worker transport. */
export function applyPythonLexicalBindings(
  matches: readonly CaptureMatch[],
  root: SyntaxNode,
  filePath: string,
  mapRange: (range: Range) => Range = (range) => range,
): CaptureMatch[] {
  const environments: Environment[] = [];
  const environmentsByRange = new Map<string, Environment>();
  const byNode = new Map<number, Environment>();
  const byRange = new Map<string, SyntaxNode>();
  // The outermost visited node starting at each position (the walk is pre-order).
  const byStart = new Map<string, SyntaxNode>();
  const events: Event[] = [];
  const patternFacts: CaptureMatch[] = [];
  const deletionFacts: CaptureMatch[] = [];
  const parametersAtDeletion = new Map<Environment, Set<string>>();
  const annotationOnly = (node: SyntaxNode): boolean =>
    node.type === 'assignment' &&
    node.childForFieldName('type') !== null &&
    node.childForFieldName('right') === null;
  const range = (node: SyntaxNode): Range => ({
    startLine: node.startPosition.row + 1,
    startCol: node.startPosition.column,
    endLine: node.endPosition.row + 1,
    endCol: node.endPosition.column,
  });
  const key = (r: Range): string => `${r.startLine}:${r.startCol}:${r.endLine}:${r.endCol}`;
  const id = (env: Environment) =>
    makeScopeId({ filePath, kind: env.kind, range: mapRange(range(env.node)) });
  const mark = (node: SyntaxNode, env: Environment): void => {
    byNode.set(node.id, env);
    byRange.set(key(range(node)), node);
    const start = `${node.startPosition.row + 1}:${node.startPosition.column}`;
    if (!byStart.has(start)) byStart.set(start, node);
  };
  // A walrus inside a comprehension binds in the enclosing environment.
  const outsideComprehension = (env: Environment): Environment => {
    let owner = env;
    while (COMPREHENSIONS.has(owner.node.type) && owner.parent) owner = owner.parent;
    return owner;
  };
  const create = (node: SyntaxNode, kind: ScopeKind, parent?: Environment): Environment => {
    const env: Environment = {
      node,
      kind,
      parent,
      claims: [],
      directives: new Map(),
      imports: new Map(),
    };
    environments.push(env);
    environmentsByRange.set(`${kind}:${key(range(node))}`, env);
    mark(node, env);
    return env;
  };
  // Every walk below uses an explicit stack: syntax depth is input-controlled,
  // and a 2,000-term `a + b + ...` chain overflowed the recursive version.
  // Children are pushed in reverse, so nodes are handled in the same pre-order.
  const pushReversed = <T>(stack: T[], items: readonly T[]): void => {
    for (let i = items.length - 1; i >= 0; i--) stack.push(items[i]!);
  };
  const bind = (
    env: Environment,
    target: SyntaxNode | null,
    kind: NameClaim['kind'] = 'binding',
    hoisted = false,
    conditional = false,
    anchor?: SyntaxNode,
  ): void => {
    if (target === null) return;
    const pending = [target];
    while (pending.length > 0) {
      const node = pending.pop()!;
      if (node.type === 'identifier') {
        events.push({ env, node: anchor ?? node, name: node.text, kind, hoisted, conditional });
      } else if (!['attribute', 'subscript', 'type'].includes(node.type)) {
        pushReversed(pending, node.namedChildren);
      }
    }
  };
  const pattern = (env: Environment, root: SyntaxNode): void => {
    const pending = [root];
    while (pending.length > 0) {
      const node = pending.pop()!;
      if (node.type === 'dotted_name') {
        if (node.namedChildCount === 1 && node.text !== '_') bind(env, node.firstNamedChild);
      } else if (node.type === 'identifier') {
        if (node.text !== '_') bind(env, node);
      } else if (node.type === 'class_pattern' || node.type === 'keyword_pattern') {
        pushReversed(pending, node.namedChildren.slice(1));
      } else if (node.type === 'dict_pattern') {
        pushReversed(pending, [
          ...node.childrenForFieldName('value'),
          ...node.namedChildren.filter((child) => child.type === 'splat_pattern'),
        ]);
      } else if (!['string', 'concatenated_string', 'attribute'].includes(node.type)) {
        pushReversed(pending, node.namedChildren);
      }
    }
  };
  const recordDeletion = (node: SyntaxNode, env: Environment): void => {
    if (env.kind === 'Function' && !parametersAtDeletion.has(env))
      parametersAtDeletion.set(env, new Set());
    const first = events.length;
    for (const child of node.namedChildren) bind(env, child, 'blocked');
    for (const event of events.slice(first)) event.deletion = true;
  };
  // A task visits a node, or runs a step that the recursive walk interleaved
  // between child visits (parameter and comprehension-target binding).
  type Task = (() => void) | { node: SyntaxNode; env: Environment; conditional: boolean };
  const tasks: Task[] = [];
  const visit = (node: SyntaxNode, env: Environment, conditional: boolean): void => {
    const next: Task[] = [];
    mark(node, env);
    if (
      node.type === 'function_definition' ||
      node.type === 'lambda' ||
      node.type === 'class_definition'
    ) {
      const isClass = node.type === 'class_definition';
      if (node.type !== 'lambda') {
        const name = node.childForFieldName('name');
        if (name)
          events.push({
            env,
            node,
            name: name.text,
            kind: 'binding',
            declaration: true,
            conditional,
          });
      }
      const childEnv = create(node, isClass ? 'Class' : 'Function', env);
      const parameters = node.childForFieldName('parameters');
      if (parameters) {
        mark(parameters, childEnv);
        for (const parameter of parameters.namedChildren) {
          next.push(() => {
            mark(parameter, childEnv);
            const target =
              parameter.childForFieldName('name') ??
              (parameter.type === 'identifier' ? parameter : parameter.firstNamedChild);
            if (target && !['positional_separator', 'keyword_separator'].includes(parameter.type))
              bind(childEnv, target, 'binding', true);
          });
          const defaultValue = parameter.childForFieldName('value');
          if (defaultValue) next.push({ node: defaultValue, env, conditional });
          const annotation = parameter.childForFieldName('type');
          if (annotation) next.push({ node: annotation, env, conditional });
        }
      }
      const body = node.childForFieldName('body');
      for (const child of node.namedChildren) {
        if (child.id === parameters?.id || child.id === node.childForFieldName('name')?.id)
          continue;
        next.push(
          child.id === body?.id
            ? { node: child, env: childEnv, conditional: false }
            : { node: child, env, conditional },
        );
      }
      pushReversed(tasks, next);
      return;
    }
    if (COMPREHENSIONS.has(node.type)) {
      const childEnv = create(node, 'Expression', env);
      const firstFor = node.namedChildren.find((child) => child.type === 'for_in_clause');
      const firstIterable = firstFor?.childForFieldName('right');
      for (const child of node.namedChildren) {
        if (child.type === 'for_in_clause') {
          next.push(() => {
            mark(child, childEnv);
            bind(childEnv, child.childForFieldName('left'), 'binding', true);
          });
          for (const part of child.namedChildren)
            next.push({
              node: part,
              env: part.id === firstIterable?.id ? env : childEnv,
              conditional,
            });
        } else next.push({ node: child, env: childEnv, conditional });
      }
      pushReversed(tasks, next);
      return;
    }
    if (node.type === 'global_statement' || node.type === 'nonlocal_statement') {
      for (const child of node.namedChildren) {
        if (env.kind !== 'Module' && child.type === 'identifier')
          env.directives.set(
            child.text,
            node.type === 'global_statement' ? 'module' : 'enclosing-function',
          );
      }
      return;
    }
    if (node.type === 'import_statement' || node.type === 'import_from_statement') {
      for (const match of splitImportStatement(node)) {
        const imp = interpretPythonImport(match);
        if (imp && 'localName' in imp && imp.localName !== '') {
          events.push({
            env,
            node,
            name: imp.localName,
            kind: 'import',
            conditional,
            identity: JSON.stringify([
              imp.kind,
              imp.targetRaw,
              'importedName' in imp ? imp.importedName : '',
              'explicitAlias' in imp && imp.explicitAlias,
            ]),
            ...(imp.kind === 'namespace' && !imp.explicitAlias
              ? { packageRoot: imp.localName }
              : {}),
            // Only a named import binds a callable source name. A module
            // import's `importedName` is the module path, not a call target.
            ...((imp.kind === 'named' || imp.kind === 'alias') && imp.importedName !== ''
              ? { importedName: imp.importedName }
              : {}),
          });
        }
      }
      return;
    }
    if (node.type === 'assignment' || node.type === 'augmented_assignment') {
      const first = events.length;
      bind(env, node.childForFieldName('left'), 'binding', false, conditional, node);
      if (annotationOnly(node))
        for (let i = first; i < events.length; i++) events[i]!.annotationOnly = true;
    }
    if (node.type === 'for_statement') {
      const first = events.length;
      bind(env, node.childForFieldName('left'));
      for (let i = first; i < events.length; i++) events[i].loop = node;
    }
    if (node.type === 'delete_statement') recordDeletion(node, env);
    if (node.type === 'named_expression')
      bind(
        outsideComprehension(env),
        node.childForFieldName('name'),
        'binding',
        false,
        conditional,
        node,
      );
    if (node.type === 'as_pattern' && node.childForFieldName('alias'))
      bind(env, node.childForFieldName('alias'));
    if (node.type === 'case_clause')
      for (const child of node.namedChildren)
        if (child.type === 'case_pattern') pattern(env, child);
    if (node.type === 'type_alias_statement') {
      const first = node.firstNamedChild;
      let target = first?.firstNamedChild;
      if (target?.type === 'generic_type') target = target.firstNamedChild;
      if (target?.type === 'identifier') bind(env, target, 'blocked');
    }
    const childConditional = conditional || CONDITIONAL.has(node.type);
    for (const child of node.namedChildren)
      next.push({ node: child, env, conditional: childConditional });
    pushReversed(tasks, next);
  };
  const module = create(root, 'Module');
  pushReversed(
    tasks,
    root.namedChildren.map((node) => ({ node, env: module, conditional: false })),
  );
  while (tasks.length > 0) {
    const task = tasks.pop()!;
    if (typeof task === 'function') task();
    else visit(task.node, task.env, task.conditional);
  }

  const { localNames, storedNames } = environmentBindings(events, parametersAtDeletion);
  const definiteDeclarations = new Set<NameClaim>();
  const ownerFor = (env: Environment, name: string): Environment => {
    const redirect = env.directives.get(name);
    if (redirect === 'module') return module;
    if (redirect === 'enclosing-function') {
      for (let parent = env.parent; parent; parent = parent.parent) {
        if (
          parent.kind === 'Function' &&
          !parent.directives.has(name) &&
          localNames.get(parent)?.has(name)
        )
          return parent;
      }
    }
    return env;
  };
  const installedAliases = globalAliasActivations(
    root,
    events,
    (event) => ownerFor(event.env, event.name) === module,
  );
  const activatedGlobalClaim = (
    claim: NameClaim,
    fallback: NameClaim,
    owner: Environment,
    redirected: boolean,
  ): NameClaim => {
    const installation = installedAliases.get(claim.name);
    if (!installation || !redirected || owner !== module) return fallback;
    const at = mapRange(range(installation));
    return { ...claim, availableFrom: { startLine: at.endLine, startCol: at.endCol } };
  };
  const globalWrites = new Set<string>();
  // The loop bodies around a parameter's rebinding, by `claimKey` (later passes
  // copy claims): a later iteration can run it after any point in them.
  const loopBodies = new Map<string, Range[]>();
  const claimKey = (claim: NameClaim): string =>
    `${claim.name}@${claim.range.startLine}:${claim.range.startCol}`;
  for (const env of environments) {
    for (const [name, redirect] of env.directives)
      env.claims.push({
        name,
        kind: 'blocked',
        hoisted: true,
        range: mapRange(range(env.node)),
        redirect,
      });
  }
  for (const event of events) {
    // An annotation records a compiler local, but never overwrites a value.
    // Keep existing imports/declarations when that name has a runtime store.
    if (event.annotationOnly && storedNames.get(event.env)?.has(event.name)) continue;
    const owner = ownerFor(event.env, event.name);
    const eventRange = mapRange(range(event.node));
    const availableFrom = { startLine: eventRange.endLine, startCol: eventRange.endCol };
    // A parameter's rebinding in one branch arm is not visible in the later
    // arms, which never run after it; it is visible again after the branch
    // joins (#4483), unless the arm jumps past the join: then only where the
    // jump lands. A lambda's own binding never rebinds a parameter of the
    // function around it.
    const splits = eventBindingArms(
      event,
      owner,
      parametersAtDeletion,
      patternFacts,
      deletionFacts,
    );
    if (splits === undefined) continue;
    const end = (node: SyntaxNode) => {
      const nodeRange = mapRange(range(node));
      return { startLine: nodeRange.endLine, startCol: nodeRange.endCol };
    };
    // The same spans the rebinding's type fact owns (`confineBranchRebindings`).
    const availableSpans = [availableFrom];
    // Every loop body around the rebinding in its function: a later iteration
    // runs it after any point in the body, even when its arm jumps (`break`,
    // `return`) and so hides it from there until the jump lands.
    const loops: Range[] = [];
    if (splits.length > 0)
      for (let node = event.node.parent; node && node !== owner.node; node = node.parent) {
        const body =
          node.type === 'for_statement' || node.type === 'while_statement'
            ? node.childForFieldName('body')
            : null;
        if (
          body &&
          body.startIndex <= event.node.startIndex &&
          event.node.endIndex <= body.endIndex
        )
          loops.push(mapRange(range(body)));
      }
    let visible = true;
    for (const split of splits) {
      // A jump out of a `try` body passes its handlers and `finally`: the
      // rebinding is seen there, and hidden past the `try`.
      if (split.escapes && split.tryBody !== undefined) {
        if (!visible) availableSpans.push(end(split.arm));
        availableSpans.push(end(split.join));
        visible = false;
        continue;
      }
      // One out of a handler or the `else` passes only the `finally`.
      if (split.escapes && split.final !== undefined) {
        if (visible) availableSpans.push(end(split.arm));
        availableSpans.push(end(split.join), end(split.final));
        visible = false;
        continue;
      }
      if (visible && (split.escapes || split.followed)) {
        availableSpans.push(end(split.arm));
        visible = false;
      }
      if (!visible && !split.escapes) {
        // A `try` body's rebinding is seen again right after the body.
        availableSpans.push(end(split.tryBody === undefined ? split.join : split.arm));
        visible = true;
      }
    }
    const availability = availableSpans.length > 1 ? { availableSpans } : { availableFrom };
    const claim: NameClaim = {
      name: event.name,
      // Imports under guards (including TYPE_CHECKING) still provide static
      // references. The identity/mixed-binding pass below blocks ambiguity.
      kind: event.annotationOnly && owner.kind === 'Class' ? 'blocked' : event.kind,
      range: eventRange,
      ...(event.hoisted || event.annotationOnly ? { hoisted: true } : availability),
      inactive: owner.kind === 'Class' ? 'module' : 'blocked',
      ...((event.deletion || event.annotationOnly) && owner.kind === 'Class'
        ? { redirect: 'module' }
        : {}),
    };
    if (loops.length > 0) loopBodies.set(claimKey(claim), loops);
    const redirected = owner !== event.env;
    if (redirected)
      event.env.claims.push({ ...claim, redirect: event.env.directives.get(event.name) });
    // A `global` write from a nested scope rebinds the module variable. Hoisting
    // its blocked claim keeps an ordered module binding selectable (the write
    // names the same variable) while a name only that write introduces stays
    // blocked. Its inferred value type is withheld below. A `global` deletion
    // removes the binding, so its claim stays ordered and still blocks.
    const ownerClaim: NameClaim =
      redirected && !event.declaration
        ? {
            ...claim,
            kind: 'blocked',
            ...(owner === module && !event.deletion ? { hoisted: true } : {}),
          }
        : claim;
    if (redirected && !event.declaration && owner === module) globalWrites.add(event.name);
    owner.claims.push(activatedGlobalClaim(claim, ownerClaim, owner, redirected));
    if (event.declaration && !event.conditional) definiteDeclarations.add(ownerClaim);
    if (event.identity) {
      const imports = owner.imports.get(event.name) ?? [];
      imports.push({
        identity: event.identity,
        packageRoot: event.packageRoot,
        importedName: event.importedName,
        claim: ownerClaim,
      });
      owner.imports.set(event.name, imports);
    }
  }
  for (const env of environments) {
    env.claims = reconcilePythonImportClaims(env.claims, env.imports, definiteDeclarations);
  }
  const environmentAt = (node: SyntaxNode): Environment => {
    for (let current: SyntaxNode | null = node; current; current = current.parent) {
      const env = byNode.get(current.id);
      if (env) return env;
    }
    return module;
  };
  // `from __future__ import annotations` (PEP 563) defers every annotation.
  const futureAnnotations = root.namedChildren.some(
    (node) =>
      node.type === 'future_import_statement' &&
      node
        .childrenForFieldName('name')
        .some((name) => (name.childForFieldName('name') ?? name).text === 'annotations'),
  );
  // Each environment's reconciled claims by name, indexed once on first use.
  const claimsByName = new Map<Environment, Map<string, NameClaim[]>>();
  const claimsNamed = (env: Environment, name: string): NameClaim[] | undefined => {
    let index = claimsByName.get(env);
    if (index === undefined) {
      index = new Map();
      for (const claim of env.claims) {
        const claimName = claim.name;
        const named = index.get(claimName);
        if (named) named.push(claim);
        else index.set(claimName, [claim]);
      }
      claimsByName.set(env, index);
    }
    return index.get(name);
  };
  const after = (position: SourcePosition, at: Range): boolean =>
    position.startLine > at.startLine ||
    (position.startLine === at.startLine && position.startCol > at.startCol);
  /** Is `claim` visible at `at`? Each of its spans' boundaries toggles that,
   *  as the shared lookup reads them (`NameClaim.availableSpans`). */
  const availableAt = (claim: NameClaim, at: Range): boolean => {
    const spans = claim.availableSpans;
    if (spans === undefined)
      return claim.availableFrom === undefined || !after(claim.availableFrom, at);
    let visible = false;
    for (const boundary of spans) {
      if (after(boundary, at)) break;
      visible = !visible;
    }
    return visible;
  };
  /** Does `claim` bind its name only after `at`? A rebinding hidden at `at`
   *  binds it after `at` too when a loop body holds both: a later iteration
   *  runs it, even past a `break` or `return`. Otherwise one in an arm that
   *  excludes `at`'s, or that jumps past `at`, never runs after `at`. */
  const availableAfter = (claim: NameClaim, at: Range): boolean => {
    const from = claim.availableFrom ?? claim.availableSpans?.[0];
    if (from !== undefined && after(from, at)) return true;
    return (
      !availableAt(claim, at) &&
      (loopBodies.get(claimKey(claim)) ?? []).some(
        (body) =>
          !after({ startLine: body.startLine, startCol: body.startCol }, at) &&
          after({ startLine: body.endLine, startCol: body.endCol }, at),
      )
    );
  };
  /** Does the nearest environment that binds `name` (re)bind it after `at`?
   *  Then the value at module end can differ from the one bound at `at`. */
  const boundAfter = (from: Environment, name: string, at: Range): boolean => {
    for (let env: Environment | undefined = from; env; env = env.parent) {
      const claims = claimsNamed(env, name);
      if (claims === undefined) continue;
      return claims.some((claim) => availableAfter(claim, at));
    }
    return false;
  };
  /** Is `written` (`Self`, `typing.Self`, quoted or not) typing's PEP 673 `Self`
   *  as seen from `from`? The nearest environment that binds its first name
   *  must bind it only by imports (every claim is one) of typing's `Self`, or
   *  of typing itself. `try: from typing import Self` / `except ImportError:
   *  from typing_extensions import Self` qualifies. An eager annotation is
   *  evaluated at the `def` (`at`) and sees only the bindings made before it;
   *  a deferred one (no `at`) sees every binding, as of module end. Module and
   *  class bodies look a name up as they run, so one they bind only after the
   *  `def` is read from further out. A function fixes its local names when it
   *  is compiled: a name it binds anywhere is unbound at the `def` until bound
   *  (NameError), and the enclosing binding is never read. */
  /** The bodies of the loops around `node`, up to its function: a binding
   *  in one of them can run before `node` on a later iteration. A class body
   *  runs where it stands, so the walk goes on past it. */
  const loopBodiesAround = (node: SyntaxNode): Range[] => {
    const bodies: Range[] = [];
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (parent.type === 'function_definition') break;
      const body =
        parent.type === 'for_statement' || parent.type === 'while_statement'
          ? parent.childForFieldName('body')
          : null;
      if (body && body.startIndex <= node.startIndex && node.endIndex <= body.endIndex)
        bodies.push(mapRange(range(body)));
    }
    return bodies;
  };
  const namesTypingSelf = (from: Environment, written: string, at?: Range): boolean =>
    namesTypingMember(from, written, 'Self', at);
  /** Is `written` (`cast`, `typing.cast`, or an alias of either) the member
   *  `name` of typing or typing_extensions as seen from `from`? The same
   *  import rule as `namesTypingSelf`.
   *
   *  With `runtime`, `written` is a name read by running code, such as the
   *  callee of `cast(...)`, so the lookup follows Python's runtime scoping:
   *  a method body skips its enclosing class bodies, and a `global` or
   *  `nonlocal` directive sends the name to the scope it names. Positions
   *  count only in the code that runs the read: once the walk leaves the
   *  function or generator expression that holds it, the outer scopes may
   *  have run on, so every binding there counts. */
  /** A function or generator expression runs its body when it is called or
   *  advanced, not where it is written. */
  const runsLater = (env: Environment): boolean =>
    env.kind === 'Function' || env.node.type === 'generator_expression';
  const namesTypingMember = (
    from: Environment,
    written: string,
    name: string,
    at?: Range,
    runtime = false,
    loops: readonly Range[] = [],
  ): boolean => {
    const [head = '', member] = pythonAnnotationNames(written);
    const within = (inner: Range, outer: Range) =>
      !after({ startLine: outer.startLine, startCol: outer.startCol }, inner) &&
      !after(
        { startLine: inner.endLine, startCol: inner.endCol },
        {
          startLine: outer.endLine,
          startCol: outer.endCol,
          endLine: outer.endLine,
          endCol: outer.endCol,
        },
      );
    let position = at;
    let env: Environment | undefined = from;
    while (env) {
      if (runtime) {
        if (env !== from && env.kind === 'Class') {
          env = env.parent;
          continue;
        }
        const owner = ownerFor(env, head);
        if (owner !== env) {
          if (runsLater(env)) position = undefined;
          env = owner;
        }
      }
      const visibleAt = position;
      // At run time a binding later in a loop body that also holds the read
      // is live on the next iteration, so it counts too. Only loops inside
      // this scope count: a class body or comprehension around which the loop
      // runs starts with a fresh namespace on every iteration.
      const scope = mapRange(range(env.node));
      const inside = (body: Range) =>
        within(body, scope) &&
        (body.startLine > scope.startLine ||
          (body.startLine === scope.startLine && body.startCol > scope.startCol));
      const visible = (claim: NameClaim) =>
        visibleAt === undefined ||
        availableAt(claim, visibleAt) ||
        loops.some((body) => inside(body) && within(claim.range, body));
      const named = claimsNamed(env, head);
      const claims = named?.filter(visible).length ?? 0;
      if (named === undefined || (claims === 0 && env.kind !== 'Function')) {
        if (runtime && runsLater(env)) position = undefined;
        env = env.parent;
        continue;
      }
      const imports = (env.imports.get(head) ?? []).filter(({ claim }) => visible(claim));
      return (
        claims > 0 &&
        imports.length === claims &&
        imports.every(({ identity }) => {
          const [kind, target, imported] = JSON.parse(identity) as string[];
          return (
            TYPING_MODULES.has(target ?? '') &&
            (member === undefined
              ? kind !== 'namespace' && imported === name
              : kind === 'namespace' && member === name)
          );
        })
      );
    }
    return false;
  };
  const policyFor = (env: Environment) => ({
    allowImplicitReceiver: false,
    callerScopeIsAuthoritative: true,
    ...(env.kind === 'Class' ? { skipFromChildren: true } : {}),
    ...(env.kind === 'Function' || env.node.type === 'generator_expression'
      ? { deferParentActivation: true }
      : {}),
    ...(env.parent ? { parentScope: id(env.parent) } : {}),
  });
  const decorateScope = (match: CaptureMatch, env: Environment): CaptureMatch => ({
    ...match,
    '@scope.name-claims': syntheticCapture(
      '@scope.name-claims',
      env.node,
      JSON.stringify(env.claims),
    ),
    '@scope.lookup-policy': syntheticCapture(
      '@scope.lookup-policy',
      env.node,
      JSON.stringify(policyFor(env)),
    ),
  });
  // Match writes by their lexical claim. A loop claim covers its target,
  // whereas an assignment or named expression claims the entire expression.
  type AwaitedResult = { call: Capture; iteration: boolean };
  const awaitedByWrite = new Map<string, AwaitedResult | undefined>();
  for (const match of matches) {
    const call = match['@_awaited-call'];
    if (!call) continue;
    const assignment = match['@type-binding.constructor'];
    const target = assignment ?? match['@type-binding.name'];
    // An annotated write still takes over, but its annotation types the name.
    const annotated = assignment && byRange.get(key(assignment.range))?.childForFieldName('type');
    awaitedByWrite.set(
      key(mapRange(target.range)),
      annotated ? undefined : { call, iteration: !assignment },
    );
  }

  const positional = new Map<NameClaim[], boolean>();
  const hasAwaitedWrite = (writes: NameClaim[]): boolean => {
    const cached = positional.get(writes);
    if (cached !== undefined) return cached;
    const found = writes.some((claim) => awaitedByWrite.has(key(claim.range)));
    positional.set(writes, found);
    return found;
  };

  // A plain copy or loop over a uniquely bound local consumes the same
  // return. Do not project a view such as xs.values() as a direct loop.
  const awaitedAlias = (match: CaptureMatch, owner: Environment): AwaitedResult | undefined => {
    const rhs = match['@type-binding.type'];
    const source = claimsNamed(owner, rhs.text);
    if (source?.length !== 1 || !after(mapRange(rhs.range), source[0].range)) return;
    const result = awaitedByWrite.get(key(source[0].range));
    if (!result) return;
    const parent = byRange.get(key(rhs.range))?.parent?.type;
    if (parent === 'assignment' || parent === 'named_expression') return result;
    if (parent === 'for_statement' && !result.iteration)
      return { call: result.call, iteration: true };
  };

  const awaitedBinding = (
    match: CaptureMatch,
    node: SyntaxNode,
    owner: Environment,
    extra: Record<string, Capture>,
  ): void => {
    const lhs = match['@type-binding.name'];
    const alias = match['@type-binding.alias'];
    const anchor = match['@type-binding.constructor'] ?? match['@type-binding.annotation'] ?? alias;
    if (!anchor) return;
    const writes = claimsNamed(owner, lhs.text);
    // Preserve the earlier binding through the RHS. Use the header range
    // for a loop so the new target is already visible inside its body.
    if (
      writes &&
      writes.length > 1 &&
      !writes[0].hoisted &&
      after(mapRange(anchor.range), writes[0].range) &&
      hasAwaitedWrite(writes)
    ) {
      extra['@type-binding.resume'] = { ...anchor, name: '@type-binding.resume' };
    }

    let result: AwaitedResult | undefined;
    if (match['@_awaited-call'])
      result = awaitedByWrite.get(key(mapRange((alias ? lhs : anchor).range)));
    else if (alias && writes?.length === 1 && !node.childForFieldName('type'))
      result = awaitedAlias(match, owner);
    if (!result) return;
    extra['@call-result-assignment.call'] = {
      ...result.call,
      name: '@call-result-assignment.call',
    };
    extra['@call-result-assignment.lhs'] = { ...lhs, name: '@call-result-assignment.lhs' };
    extra['@call-result-assignment.element'] = syntheticCapture(
      '@call-result-assignment.element',
      node,
      result.iteration ? 'await-iteration' : 'await',
    );
  };
  const out = [...matches, ...patternFacts, ...deletionFacts]
    .filter((match) => {
      // `r = cast(User, x)` types r only when `cast` is typing's; a project
      // function of that name returns whatever it returns.
      const castCallee = match['@_typing-cast'];
      if (castCallee !== undefined) {
        const site = byRange.get(key(castCallee.range));
        if (
          !site ||
          !namesTypingMember(
            environmentAt(site),
            castCallee.text,
            'cast',
            mapRange(castCallee.range),
            true,
            loopBodiesAround(site),
          )
        )
          return false;
      }
      // Any function may have rebound a `global`-written module variable, so
      // no single assignment proves its value type. Annotations still apply.
      const inferred = match['@type-binding.constructor'] ?? match['@type-binding.alias'];
      const typeName = match['@type-binding.name']?.text;
      if (
        inferred &&
        typeName !== undefined &&
        globalWrites.has(typeName) &&
        !installedAliases.has(typeName)
      ) {
        // A for-loop target's anchor is the loop header (`for x in xs`), not
        // a whole node: fall back to the loop that starts there (#4483).
        const site =
          byRange.get(key(inferred.range)) ??
          byStart.get(`${inferred.range.startLine}:${inferred.range.startCol}`);
        if (site && ownerFor(outsideComprehension(environmentAt(site)), typeName) === module)
          return false;
      }
      const declaration = match['@declaration.variable'];
      const node = declaration && byRange.get(key(declaration.range));
      const name = match['@declaration.name']?.text;
      // Keep standalone annotations as structural fields/type declarations.
      // They must not replace an import in the local-over-import merge: an
      // annotation with no initializer does not store a new runtime value.
      return (
        node === undefined ||
        !annotationOnly(node) ||
        name === undefined ||
        !environmentAt(node).imports.has(name)
      );
    })
    .map((match): CaptureMatch => {
      const scopeAnchor =
        match['@scope.module'] ?? match['@scope.class'] ?? match['@scope.function'];
      if (scopeAnchor) {
        // A file consisting of exactly one definition can share its range with
        // that child. Physical extent alone does not identify an environment.
        const kind = match['@scope.module']
          ? 'Module'
          : match['@scope.class']
            ? 'Class'
            : 'Function';
        const env = environmentsByRange.get(`${kind}:${key(scopeAnchor.range)}`);
        if (env) return decorateScope(match, env);
      }
      // A framework dependency is invoked for the handler, but its callable
      // is evaluated in the default expression's enclosing environment.
      // Keep the synthetic caller marker out of lexical anchor selection.
      const { '@reference.caller-function': callerFunction, ...referenceMatch } = match;
      const entries = Object.values(referenceMatch);
      const anchor = entries.reduce<Capture | undefined>(
        (best, cap) =>
          !best ||
          cap.range.endLine - cap.range.startLine > best.range.endLine - best.range.startLine ||
          (cap.range.endLine - cap.range.startLine === best.range.endLine - best.range.startLine &&
            cap.range.endCol - cap.range.startCol > best.range.endCol - best.range.startCol)
            ? cap
            : best,
        undefined,
      );
      if (!anchor) return referenceMatch;
      // A for-loop target's header anchor is not a whole node (#4483).
      const node =
        byRange.get(key(anchor.range)) ??
        (anchor === match['@type-binding.alias']
          ? byStart.get(`${anchor.range.startLine}:${anchor.range.startCol}`)
          : undefined);
      if (!node) return referenceMatch;
      const env = environmentAt(node);
      const extra: Record<string, Capture> = {};
      if (callerFunction) {
        const caller = environmentsByRange.get(`Function:${key(callerFunction.range)}`);
        if (caller)
          extra['@reference.caller-scope'] = syntheticCapture(
            '@reference.caller-scope',
            node,
            id(caller),
          );
      }
      if (entries.some((cap) => cap.name.startsWith('@reference.')))
        extra['@reference.lookup-scope'] = syntheticCapture(
          '@reference.lookup-scope',
          node,
          id(env),
        );
      const declarationName = match['@declaration.name']?.text;
      const typeName = match['@type-binding.name']?.text;
      if (declarationName) {
        const declarationEnv = env.node.id === node.id && env.parent ? env.parent : env;
        // Only an async def declares the type produced by awaiting its call.
        if (node.type === 'function_definition' && node.firstChild?.type === 'async') {
          const returned = node.childForFieldName('return_type');
          if (returned)
            extra['@declaration.return-type'] = nodeToCapture('@declaration.return-type', returned);
        }
        extra['@binding.scope'] = syntheticCapture(
          '@binding.scope',
          node,
          id(ownerFor(declarationEnv, declarationName)),
        );
      } else if (
        typeName &&
        !match['@type-binding.instance-field'] &&
        !match['@type-binding.self'] &&
        !match['@type-binding.cls']
      ) {
        let owner = match['@type-binding.return'] && env.parent ? env.parent : env;
        if (node.type === 'named_expression')
          while (COMPREHENSIONS.has(owner.node.type) && owner.parent) owner = owner.parent;
        const binding = ownerFor(owner, typeName);
        extra['@binding.scope'] = syntheticCapture('@binding.scope', node, id(binding));
        if (awaitedByWrite.size && binding === owner && binding.kind === 'Function')
          awaitedBinding(match, node, binding, extra);
        // `-> Self` names the enclosing class when it is typing's PEP 673
        // `Self`, however spelled (`Self`, `typing.Self`, or an alias of
        // either); a project class named `Self` keeps its own identity. Bind
        // the enclosing class, look it up from the method's own scope the way
        // `self` is typed (the class name is not bound yet where the `def`
        // appears), and mark it receiver-relative: a subclass instance calling
        // the inherited method gets the subclass.
        const spelledSelf =
          match['@type-binding.return'] && node.type === 'function_definition'
            ? pythonSelfReturnClassName(node)
            : null;
        const selfWritten = match['@type-binding.type']?.text.trim() ?? '';
        const selfAt =
          futureAnnotations || isQuoted(selfWritten) ? undefined : mapRange(range(node));
        const selfClass =
          spelledSelf !== null &&
          env.parent !== undefined &&
          namesTypingSelf(env.parent, selfWritten, selfAt)
            ? spelledSelf
            : null;
        if (selfClass !== null) {
          extra['@type-binding.type'] = syntheticCapture('@type-binding.type', node, selfClass);
          extra['@type-binding.receiver-relative'] = syntheticCapture(
            '@type-binding.receiver-relative',
            node,
            '',
          );
        }
        const lookupEnv =
          selfClass === null &&
          (match['@type-binding.parameter'] || match['@type-binding.return']) &&
          env.parent
            ? env.parent
            : env;
        extra['@type.lookup-scope'] = syntheticCapture('@type.lookup-scope', node, id(lookupEnv));
        // A deferred parameter or return annotation (a string, or any one under
        // `from __future__ import annotations`) is evaluated after the module
        // has run, so it sees the module-end binding (`typing.get_type_hints`).
        // When the nearest environment binding the name (re)binds it after the
        // `def` (a class defined later, the method's own class in
        // `def from_config(cls) -> "UserService"`, or a later class shadowing an
        // earlier import), the name is read with no position and resolves to
        // the latest binding, as a reference inside the body would. When every
        // binding precedes the `def`, both readings agree and the position is
        // kept. An eager annotation is evaluated at the `def` and always keeps
        // its position. Only the name the resolver looks up decides:
        // `models.User` looks up `models`, `"Config[Later]"` `Config`.
        const written = match['@type-binding.type']?.text.trim() ?? '';
        const lookedUp =
          (match['@type-binding.parameter'] || match['@type-binding.return']) &&
          interpretPythonTypeBinding(match)?.rawTypeName;
        if (lookedUp && (futureAnnotations || isQuoted(written) || isQuoted(lookedUp))) {
          const unquoted = isQuoted(lookedUp) ? lookedUp.slice(1, -1) : lookedUp;
          const [head = ''] = unquoted.split(/[.[]/, 1);
          const at = mapRange(range(node));
          if (
            boundAfter(lookupEnv, head.trim(), at) ||
            deferredUnionNames(written).some((name) => boundAfter(lookupEnv, name, at))
          ) {
            extra['@type.lookup-deferred'] = syntheticCapture('@type.lookup-deferred', node, '');
          }
        }
      } else if (typeName && match['@type-binding.instance-field']) {
        // An instance field's type binding lives in its class's scope, but the
        // method that assigns it runs after the module body. `self.x = Later()`
        // calls, and `self.x: Later = ...` names (a method never evaluates its
        // annotations), whatever `Later` is at module end, even when it is
        // defined further down the file. A field copied from a parameter keeps
        // that annotation's timing: eager unless deferred as above. As there,
        // drop the position only when the nearest binding comes after the
        // assignment; otherwise both readings agree.
        //
        // The method body cannot see the class's own names, so a field built or
        // annotated there is looked up from the method. A parameter's annotation
        // is written in the class body and keeps the class as its scope.
        let lookupEnv: Environment | undefined = env;
        if (match['@type-binding.parameter'])
          while (lookupEnv && lookupEnv.kind !== 'Class') lookupEnv = lookupEnv.parent;
        else extra['@type.lookup-scope'] = syntheticCapture('@type.lookup-scope', node, id(env));
        const written = match['@type-binding.type']?.text.trim() ?? '';
        const lookedUp = interpretPythonTypeBinding(match)?.rawTypeName;
        const deferred =
          !match['@type-binding.parameter'] ||
          futureAnnotations ||
          isQuoted(written) ||
          (lookedUp !== undefined && isQuoted(lookedUp));
        if (lookupEnv && lookedUp && deferred) {
          const unquoted = isQuoted(lookedUp) ? lookedUp.slice(1, -1) : lookedUp;
          const [head = ''] = unquoted.split(/[.[]/, 1);
          const at = mapRange(range(node));
          if (
            boundAfter(lookupEnv, head.trim(), at) ||
            deferredUnionNames(written).some((name) => boundAfter(lookupEnv, name, at))
          ) {
            extra['@type.lookup-deferred'] = syntheticCapture('@type.lookup-deferred', node, '');
          }
        }
      }
      return { ...referenceMatch, ...extra };
    });
  for (const env of environments) {
    if (COMPREHENSIONS.has(env.node.type))
      out.push(
        decorateScope({ '@scope.expression': nodeToCapture('@scope.expression', env.node) }, env),
      );
  }
  return out;
}
