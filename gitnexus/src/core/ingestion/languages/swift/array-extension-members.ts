import type { ParsedFile, ReferenceSite, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { findReceiverTypeBinding } from '../../scope-resolution/scope/walkers.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { canonicalName } from './identifiers.js';
import { swiftArrayHeadDeclaredIn } from './array-identity.js';
import { swiftArraySpelling } from './array-spelling.js';
import { swiftConditionalLines } from './conditional-directive-preprocess.js';
import { swiftDeclaredAccess } from './declared-access.js';
import { swiftExtensionOwnerReader } from './target-siblings.js';
import { swiftModuleKeysOf, swiftModuleSpecOf } from './target-grouping.js';
import type { SwiftCaptureSideChannel } from './name-facts.js';

interface ExtensionMethod {
  line: number;
  column: number;
  head: 'Array' | 'Swift';
  access: string;
  plain: boolean;
  async?: boolean;
  throws?: boolean;
}

const REQUIREMENTS = new Set(['type_constraints', 'type_parameters', 'attribute', 'throws_clause']);

function needsContext(node: SyntaxNode): boolean {
  const modifiers = node.namedChildren.find((c) => c.type === 'modifiers');
  return (
    node.children.some(
      (c) => REQUIREMENTS.has(c.type) || (c.type === 'throws' && c.text !== 'throws'),
    ) ||
    !!modifiers?.namedChildren.some(
      (c) =>
        c.type !== 'visibility_modifier' &&
        !(c.type === 'attribute' && c.text === '@discardableResult'),
    )
  );
}

/** Effects immediately surrounding a call, keyed by its unwrapped source position. */
export function swiftArrayCallEffects(root: SyntaxNode) {
  const wrappers = ['try_expression', 'await_expression'];
  const sites: { line: number; column: number; awaited: boolean; tried: boolean }[] = [];
  for (const outer of root.descendantsOfType(wrappers)) {
    if (outer.parent && wrappers.includes(outer.parent.type)) continue;
    let call: SyntaxNode | null = outer;
    let awaited = false;
    let tried = false;
    while (call && wrappers.includes(call.type)) {
      awaited ||= call.type === 'await_expression';
      tried ||= call.type === 'try_expression';
      call = call.childForFieldName('expr');
    }
    if (call?.type === 'call_expression')
      sites.push({
        line: call.startPosition.row + 1,
        column: call.startPosition.column,
        awaited,
        tried,
      });
  }
  return sites;
}

function extensionMethod(
  fn: SyntaxNode,
  head: ExtensionMethod['head'],
  defaultAccess: string,
  unconstrained: boolean,
): ExtensionMethod {
  const hasAccess = fn.namedChildren
    .find((child) => child.type === 'modifiers')
    ?.namedChildren.some((child) => child.type === 'visibility_modifier');
  const access = hasAccess ? swiftDeclaredAccess(fn) : defaultAccess;
  return {
    line: fn.startPosition.row + 1,
    column: fn.startPosition.column,
    head,
    access,
    ...(fn.children.some((c) => c.type === 'async') && { async: true }),
    ...(fn.children.some((c) => c.type === 'throws' && c.text === 'throws') && { throws: true }),
    plain:
      unconstrained &&
      !needsContext(fn) &&
      !fn.namedChildren.some((child) => child.type === 'parameter'),
  };
}

/** A standard-library extension has no project type declaration to own its methods. */
export function swiftArrayExtensionMethods(root: SyntaxNode): ExtensionMethod[] {
  const methods: ExtensionMethod[] = [];
  for (const ext of root.namedChildren) {
    if (ext.childForFieldName('declaration_kind')?.type !== 'extension') continue;
    const owner = ext.childForFieldName('name')?.text.split('.').map(canonicalName).join('.');
    if (owner !== 'Array' && owner !== 'Swift.Array') continue;
    const head = owner === 'Array' ? 'Array' : 'Swift';
    const extensionAccess = swiftDeclaredAccess(ext);
    // In a private extension an unmodified member has file-level access.
    const defaultAccess = extensionAccess === 'private' ? 'fileprivate' : extensionAccess;
    const unconstrained = !needsContext(ext);
    for (const fn of ext.childForFieldName('body')?.namedChildren ?? []) {
      if (fn.type === 'function_declaration')
        methods.push(extensionMethod(fn, head, defaultAccess, unconstrained));
    }
  }
  return methods;
}

interface Candidate {
  method: ExtensionMethod;
  definition: SymbolDefinition;
  modules: readonly string[];
}

const lookupByIndex = new WeakMap<
  ScopeResolutionIndexes,
  (site: ReferenceSite, from: string) => SymbolDefinition | undefined
>();

function methodCandidates(file: ParsedFile, source: string, config: unknown): Candidate[] {
  const payload = file.captureSideChannel as SwiftCaptureSideChannel | undefined;
  if (!payload?.arrayExtensionMethods?.length) return [];
  const conditional = swiftConditionalLines(source);
  const defs = new Map(
    file.localDefs.map((d) => [
      `${d.declarationRange?.startLine}:${d.declarationRange?.startCol}`,
      d,
    ]),
  );
  const modules = swiftModuleKeysOf(file.filePath, config);
  return payload.arrayExtensionMethods.flatMap((method) => {
    const definition = defs.get(`${method.line}:${method.column}`);
    if (!definition || (definition.requiredParameterCount ?? 0) > 0) return [];
    return [
      {
        method: { ...method, plain: method.plain && !conditional.has(method.line) },
        definition,
        modules,
      },
    ];
  });
}

function importedMethod(candidate: Candidate, from: ParsedFile, config: unknown): boolean {
  const access = candidate.method.access;
  const facts = from.captureSideChannel as SwiftCaptureSideChannel | undefined;
  return candidate.modules.some((key) => {
    const module = swiftModuleSpecOf(key, config)?.name;
    if (!module) return false;
    const testable = access === 'internal' && facts?.testableModules?.includes(module);
    if (!testable && access !== 'public' && access !== 'open') return false;
    return from.parsedImports.some((imp) => imp.kind === 'namespace' && imp.targetRaw === module);
  });
}

function visibleMethod(
  candidate: Candidate,
  from: ParsedFile,
  own: ReadonlySet<string>,
  config: unknown,
  withinArray: boolean,
): boolean {
  if (candidate.definition.filePath === from.filePath)
    return candidate.method.access !== 'private' || withinArray;
  if (candidate.method.access === 'private') return false;
  if (candidate.method.access === 'fileprivate') return false;
  if (candidate.modules.some((key) => own.has(key))) return true;
  return importedMethod(candidate, from, config);
}

function collectPrivateScopes(
  file: ParsedFile,
  source: string,
  declaredIn: ReturnType<typeof swiftArrayHeadDeclaredIn>,
  arrayScopes: Set<ScopeId>,
): void {
  const ownerOf = swiftExtensionOwnerReader(source);
  for (const scope of file.scopes) {
    if (scope.kind !== 'Class' || scope.parent !== file.moduleScope) continue;
    const owner = ownerOf(scope);
    if ((owner === 'Array' || owner === 'Swift.Array') && !declaredIn(file, owner.split('.')[0]))
      arrayScopes.add(scope.id);
  }
}

export function prepareSwiftArrayExtensionMethods(
  files: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
  ctx: { readonly fileContents: ReadonlyMap<string, string>; readonly resolutionConfig?: unknown },
): void {
  const candidates = files.flatMap((file) =>
    methodCandidates(file, ctx.fileContents.get(file.filePath) ?? '', ctx.resolutionConfig),
  );
  if (!candidates.length) return;
  const byName = new Map<string, Candidate[]>();
  const sources = new Map(files.map((file) => [file.filePath, file]));
  const declaredIn = swiftArrayHeadDeclaredIn(files, ctx.resolutionConfig, ctx.fileContents);
  for (const candidate of candidates) {
    const key = candidate.definition.qualifiedName?.split('.').at(-1);
    const source = sources.get(candidate.definition.filePath);
    if (!key || !source || declaredIn(source, candidate.method.head)) continue;
    const group = byName.get(key) ?? [];
    group.push(candidate);
    byName.set(key, group);
  }
  const arrayScopes = new Set<ScopeId>();
  const privateFiles = new Set(
    candidates.filter((c) => c.method.access === 'private').map((c) => c.definition.filePath),
  );
  for (const path of privateFiles) {
    const file = sources.get(path)!;
    collectPrivateScopes(file, ctx.fileContents.get(path) ?? '', declaredIn, arrayScopes);
  }
  const effects = new Map<string, ReturnType<typeof swiftArrayCallEffects>[number]>();
  for (const file of files) {
    const facts = file.captureSideChannel as SwiftCaptureSideChannel | undefined;
    for (const call of facts?.arrayCallEffects ?? [])
      effects.set(`${file.filePath}:${call.line}:${call.column}`, call);
  }
  lookupByIndex.set(indexes, (site, from) => {
    const scope = site.inScope;
    const file = sources.get(from);
    const group = byName.get(site.name);
    if (!file || !group) return undefined;
    const own = new Set(swiftModuleKeysOf(from, ctx.resolutionConfig));
    const withinArray =
      privateFiles.has(from) &&
      (arrayScopes.has(scope) ||
        indexes.scopeTree.getAncestors(scope).some((id) => arrayScopes.has(id)));
    const visible = group.filter((c) =>
      visibleMethod(c, file, own, ctx.resolutionConfig, withinArray),
    );
    if (visible.length !== 1 || !visible[0].method.plain) return undefined;
    const candidate = visible[0];
    const call = effects.get(`${from}:${site.atRange.startLine}:${site.atRange.startCol}`);
    if ((candidate.method.async && !call?.awaited) || (candidate.method.throws && !call?.tried))
      return undefined;
    return candidate.definition;
  });
}

export function swiftExternalArrayMember(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
): SymbolDefinition | undefined {
  const lookup = lookupByIndex.get(indexes);
  const receiver = site.explicitReceiver?.name;
  if (!lookup || !receiver || site.kind !== 'call' || site.arity !== 0) return undefined;
  const binding = findReceiverTypeBinding(site.inScope, receiver, indexes, {
    position: site.atRange,
  });
  const array = swiftArraySpelling(binding?.declaredSpelling ?? binding?.rawName ?? '');
  const from = indexes.scopeTree.getScope(site.inScope)?.filePath;
  return array && !array.requiresUnwrap && from ? lookup(site, from) : undefined;
}
