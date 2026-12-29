import {
  makeScopeId,
  nameClaimsFor,
  rangesOverlap,
  scopeImportsForName,
  type ParsedFile,
  type NameClaim,
  type ParsedImport,
  type ReferenceSite,
  type Scope,
  type SymbolDefinition,
} from 'gitnexus-shared';
import type { UnionReceiverContext } from '../../scope-resolution/contract/scope-resolver.js';
import { lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import { pythonUnionMembers, type PythonUnionConstructor } from './interpret.js';
import { pythonOrdinaryUnionClass } from './subtype-dispatch.js';

type ConstructorImport = Extract<ParsedImport, { kind: 'namespace' | 'named' | 'alias' }>;
interface TypingImports {
  readonly statements: readonly ConstructorImport[];
  readonly writes: readonly ReferenceSite[];
}
const typingImports = new WeakMap<readonly ParsedFile[], Map<string, TypingImports>>();

function isTypingImport(imp: ParsedImport): imp is ConstructorImport {
  return (
    (imp.kind === 'namespace' || imp.kind === 'named' || imp.kind === 'alias') &&
    imp.targetRaw === 'typing'
  );
}

/** Finalized external imports have no target file. Recover their specifier from the parsed statement. */
function importsOfTyping(files: readonly ParsedFile[]): Map<string, TypingImports> {
  const cached = typingImports.get(files);
  if (cached) return cached;
  const byFile = new Map<string, TypingImports>();
  for (const file of files) {
    const statements = file.parsedImports.filter(isTypingImport);
    if (!statements.length) continue;
    const modules = new Set(
      statements.filter((imp) => imp.kind === 'namespace').map((imp) => imp.localName),
    );
    const writes = file.referenceSites.filter(
      (site) =>
        site.kind === 'write' &&
        (site.name === 'Union' || site.name === 'Optional') &&
        site.explicitReceiver &&
        modules.has(site.explicitReceiver.name),
    );
    byFile.set(file.filePath, { statements, writes });
  }
  typingImports.set(files, byFile);
  return byFile;
}

/**
 * Whether the receiver of an attribute write names the imported module at the
 * write: a parameter, a local variable or a class-body name called the same
 * (`def f(typing): typing.Union = tuple`) is another object. Python scopes a
 * name to the whole function that binds it, and a class body is not visible
 * from the functions nested in it.
 */
function writesImportedModule(
  write: ReferenceSite,
  modules: readonly ConstructorImport[],
  context: UnionReceiverContext,
): boolean {
  const alias = write.explicitReceiver?.name;
  const importScope = modules.find(
    (imp) => imp.kind === 'namespace' && imp.localName === alias,
  )?.declaredAtScope;
  const { scopeTree } = context.scopes;
  let id: string | null = write.inScope;
  while (id !== null && id !== importScope) {
    const scope = scopeTree.getScope(id);
    if (!scope) return true;
    const visible = scope.kind !== 'Class' || id === write.inScope;
    // A `global` or `nonlocal` directive redirects the name; it makes no local.
    const local =
      alias !== undefined && nameClaimsFor(scope, alias).some((claim) => !claim.redirect);
    if (visible && local) return false;
    id = scope.parent;
  }
  return true;
}

/** A named import takes a snapshot. A namespace attribute is read when the annotation is evaluated. */
function constructorWasReplaced(
  constructor: PythonUnionConstructor,
  origin: ConstructorImport,
  facts: TypingImports,
  context: UnionReceiverContext,
): boolean {
  const at = origin.kind === 'namespace' ? context.position : origin.atRange;
  const { scopeTree } = context.scopes;
  // A function body runs when it is called. A module-level `from typing import
  // Union` copies the attribute once, when that statement runs, and a function
  // defined after it cannot have run before it: only a write that sits above the
  // import can reach the copy. An attribute read at the annotation has no such bound.
  const copiedAtModuleLevel =
    origin.kind !== 'namespace' && scopeTree.getScope(origin.declaredAtScope)?.kind === 'Module';
  return facts.writes.some((write) => {
    if (write.name !== constructor) return false;
    if (!writesImportedModule(write, facts.statements, context)) return false;
    const inFunction = scopeTree.getScope(write.inScope)?.kind === 'Function';
    if (!at || (inFunction && !copiedAtModuleLevel)) return true;
    return (
      write.atRange.startLine < at.startLine ||
      (write.atRange.startLine === at.startLine && write.atRange.startCol <= at.startCol)
    );
  });
}

function typingConstructor(
  name: string,
  context: UnionReceiverContext,
): PythonUnionConstructor | undefined {
  const [root = '', member] = name.split('.');
  const binding = lookupNameClaim(context.declaredAtScope, root, context.scopes, {
    position: context.position,
    purpose: 'type',
  });
  const scope = binding.scope;
  const [claim, ...others] = binding.claims;
  // `lookupNameClaim` answers with the claims visible at the annotation's position.
  // A second one (a bare `Union = Replacement` after the import, or any other binding
  // form) means the annotation may read another object than typing.Union: decline.
  // python.test.ts pins it: "Python union receiver after a module-level rebinding
  // of the constructor" and "... across a bare reassignment of the imported name".
  if (!scope || !claim || others.length > 0) return undefined;
  // Reconciliation marks a mixed import/assignment as competing even at an
  // eager annotation preceding the assignment. Its first store can still prove the import.
  const firstClaim = nameClaimsFor(scope, root)[0];
  if (claim.kind !== 'import' && !(claim.competing && firstClaim === claim)) return undefined;
  const facts = importsOfTyping(context.parsedFiles).get(scope.filePath);
  if (!facts) return undefined;
  const origin = facts.statements.find(
    (imp) =>
      imp.localName === root &&
      imp.declaredAtScope === scope.id &&
      imp.atRange &&
      rangesOverlap(claim.range, imp.atRange),
  );
  if (!origin) return undefined;
  // The program may supply its own typing.py. Its resolved module is not the standard library.
  const statements = context.scopes.imports?.statementsAt(scope.id) ?? scope.imports;
  const edges = scopeImportsForName(statements, root);
  if (
    edges.some(
      (edge) =>
        edge.targetFile !== null && edge.atRange && rangesOverlap(claim.range, edge.atRange),
    )
  )
    return undefined;
  if (origin.kind !== 'namespace' && member !== undefined) return undefined;
  const constructor = origin.kind === 'namespace' ? member : origin.importedName;
  if (constructor !== 'Union' && constructor !== 'Optional') return undefined;
  return constructorWasReplaced(constructor, origin, facts, context) ||
    reboundFromNestedScope(scope, root, claim, context)
    ? undefined
    : constructor;
}

/**
 * A `global` write inside a function or class body rebinds the module name at a
 * time the annotation cannot be ordered against, like an attribute write in a function.
 */
function reboundFromNestedScope(
  scope: Scope,
  name: string,
  importClaim: NameClaim,
  context: UnionReceiverContext,
): boolean {
  const { scopeTree } = context.scopes;
  const nested = scopeTree
    .getChildren(scope.id)
    .map((id) => scopeTree.getScope(id)?.range)
    .filter((range) => range !== undefined);
  return nameClaimsFor(scope, name).some(
    (claim) => claim !== importClaim && nested.some((range) => rangesOverlap(claim.range, range)),
  );
}

function ordinaryDispatch(owner: SymbolDefinition, context: UnionReceiverContext): boolean {
  if (!pythonOrdinaryUnionClass(owner) || !owner.declarationRange) return false;
  const scope = context.scopes.scopeTree.getScope(
    makeScopeId({
      filePath: owner.filePath,
      kind: 'Class',
      range: owner.declarationRange,
    }),
  );
  return scope !== undefined && nameClaimsFor(scope, '__getattribute__').length === 0;
}

function supportsUnionDispatch(
  arm: SymbolDefinition,
  context: UnionReceiverContext,
  infix: boolean,
): boolean {
  // Infix syntax runs the metaclass operator. Either operand can inherit a
  // custom metaclass that constructs an unrelated value. A decorated class
  // or custom attribute lookup can change dispatch under either syntax.
  for (const id of [arm.nodeId, ...context.scopes.methodDispatch.mroFor(arm.nodeId)]) {
    const owner = context.scopes.defs.get(id);
    if (!owner || !ordinaryDispatch(owner, context)) return false;
    if (infix && context.incompleteBases?.has(id)) return false;
  }
  return true;
}

export function pythonUnionClasses(
  spelling: string,
  context: UnionReceiverContext,
): SymbolDefinition[] | undefined {
  const memberName = context.site.name;
  if (memberName.startsWith('__') && !memberName.endsWith('__')) return undefined;
  const names = pythonUnionMembers(
    spelling,
    (name) => typingConstructor(name, context),
    memberName,
  );
  if (!names) return undefined;
  const infix = spelling.includes('|');
  const arms: SymbolDefinition[] = [];
  for (const name of names) {
    const arm = context.classOfArm(name);
    if (!arm || !supportsUnionDispatch(arm, context, infix)) return undefined;
    arms.push(arm);
  }
  return arms;
}
