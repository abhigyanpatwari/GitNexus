import type { ParsedFile, ParsedImport, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';

type Hook = NonNullable<ScopeResolver['isQualifiedConstructorTargetPlausible']>;
type Scope = ParsedFile['scopes'][number];

interface Directive {
  readonly kind: 'alias' | 'namespace';
  readonly name: string;
  readonly target: string;
  /** Namespace the directive sits in; its target is looked up from there. */
  readonly declaredIn: string;
}

const join = (...parts: string[]) => parts.filter((part) => part.length > 0).join('.');

function normalizePath(text: string): string {
  let path = text.replace(/[\s@]/g, '');
  while (path.includes('<')) {
    const stripped = path.replace(/<[^<>]*>/g, '');
    if (stripped === path) break;
    path = stripped;
  }
  return path;
}

// `A.B` → ['A.B', 'A', ''] — the namespaces a name written inside A.B is tried against.
function outwardPrefixes(namespace: string): string[] {
  const prefixes: string[] = [];
  for (let ns = namespace; ns.length > 0; ns = ns.slice(0, Math.max(ns.lastIndexOf('.'), 0))) {
    prefixes.push(ns);
  }
  prefixes.push('');
  return prefixes;
}

function scopeIndex(parsed: ParsedFile): Map<ScopeId, Scope> {
  return new Map(parsed.scopes.map((scope) => [scope.id, scope]));
}

function namespaceOfScope(scope: Scope | undefined): string | undefined {
  if (scope?.kind !== 'Namespace') return undefined;
  const name = scope.ownedDefs.find((def) => def.type === 'Namespace')?.qualifiedName;
  return name === undefined || name.length === 0 ? undefined : name;
}

// File-scoped `namespace X;` covers one line, so types and calls after it sit under Module.
function fileNamespace(parsed: ParsedFile): string {
  for (const scope of parsed.scopes) {
    const name = namespaceOfScope(scope);
    if (name !== undefined) return name;
  }
  return '';
}

function enclosingNamespace(parsed: ParsedFile, byId: Map<ScopeId, Scope>, from: ScopeId): string {
  for (let id: ScopeId | null = from; id !== null; ) {
    const scope = byId.get(id);
    if (scope === undefined) break;
    const name = namespaceOfScope(scope);
    if (name !== undefined) return name;
    if (scope.kind === 'Module') break;
    id = scope.parent;
  }
  return fileNamespace(parsed);
}

function toDirective(
  imp: ParsedImport,
  parsed: ParsedFile,
  byId: Map<ScopeId, Scope>,
): Directive | undefined {
  if (imp.kind !== 'alias' && imp.kind !== 'namespace') return undefined;
  const declaredIn =
    imp.declaredAtScope === undefined ? '' : enclosingNamespace(parsed, byId, imp.declaredAtScope);
  const target = normalizePath(imp.targetRaw).replace(/^global::/, '');
  return imp.kind === 'alias'
    ? { kind: 'alias', name: imp.localName, target, declaredIn }
    : { kind: 'namespace', name: imp.localName, target, declaredIn };
}

function startsWithGlobalKeyword(text: string): boolean {
  let i = 0;
  while (i < text.length) {
    if (/\s/.test(text[i])) i++;
    else if (text.startsWith('//', i)) {
      const end = text.indexOf('\n', i);
      i = end === -1 ? text.length : end + 1;
    } else if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 2;
    } else break;
  }
  return /^global\b/.test(text.slice(i));
}

function isGlobalUsing(imp: ParsedImport, source: string | undefined): boolean {
  if (source === undefined || imp.atRange === undefined) return false;
  const lines = source.split('\n');
  const line = lines[imp.atRange.startLine - 1];
  if (line === undefined) return false;
  return startsWithGlobalKeyword(
    [line.slice(imp.atRange.startCol), ...lines.slice(imp.atRange.startLine)].join('\n'),
  );
}

const globalDirectivesByPass = new WeakMap<readonly ParsedFile[], readonly Directive[]>();

function globalDirectives(
  parsedFiles: readonly ParsedFile[],
  sourceTextOf: ((filePath: string) => string | undefined) | undefined,
): readonly Directive[] {
  const cached = globalDirectivesByPass.get(parsedFiles);
  if (cached !== undefined) return cached;
  const directives: Directive[] = [];
  for (const parsed of parsedFiles) {
    if (!parsed.filePath.endsWith('.cs')) continue;
    const source = sourceTextOf?.(parsed.filePath);
    if (source?.includes('global')) directives.push(...fileGlobalDirectives(parsed, source));
  }
  globalDirectivesByPass.set(parsedFiles, directives);
  return directives;
}

function fileGlobalDirectives(parsed: ParsedFile, source: string): Directive[] {
  const byId = scopeIndex(parsed);
  const directives: Directive[] = [];
  for (const imp of parsed.parsedImports) {
    const atFileLevel =
      imp.declaredAtScope === undefined || imp.declaredAtScope === parsed.moduleScope;
    if (!atFileLevel || !isGlobalUsing(imp, source)) continue;
    const directive = toDirective(imp, parsed, byId);
    if (directive !== undefined) directives.push(directive);
  }
  return directives;
}

// Directives in force at the call site: those declared in its own namespace
// blocks or at file level, plus `global using` from anywhere in the project.
function visibleDirectives(ctx: Parameters<Hook>[0], byId: Map<ScopeId, Scope>): Directive[] {
  const chain = new Set<ScopeId>();
  for (let id: ScopeId | null = ctx.inScope; id !== null; ) {
    chain.add(id);
    id = byId.get(id)?.parent ?? null;
  }
  const local: Directive[] = [];
  for (const imp of ctx.callerParsed.parsedImports) {
    if (imp.declaredAtScope !== undefined && !chain.has(imp.declaredAtScope)) continue;
    const directive = toDirective(imp, ctx.callerParsed, byId);
    if (directive !== undefined) local.push(directive);
  }
  return [...local, ...globalDirectives(ctx.parsedFiles, ctx.sourceTextOf)];
}

function candidateName(candidate: SymbolDefinition): { full: string; namespace: string } {
  const qn = candidate.qualifiedName ?? '';
  const prefix = candidate.namespacePrefix ?? '';
  if (prefix.length === 0) return { full: qn, namespace: '' };
  return {
    full: qn.startsWith(`${prefix}.`) ? qn : join(prefix, qn),
    namespace: prefix,
  };
}

// `new UnityEngine.Rect()` cannot reach TrackerPro.Rect because the file has
// `using TrackerPro;`. Accept the candidate only when one of C#'s lookups for
// the written path lands on it.
export const isCsharpQualifiedConstructorTarget: Hook = (ctx) => {
  const raw = normalizePath(ctx.rawQualifiedName);
  const absolute = raw.startsWith('global::');
  const path = absolute ? raw.slice('global::'.length) : raw;
  if (path.includes('::')) return true;
  const { full, namespace } = candidateName(ctx.candidate);
  if (full.length === 0) return true;
  if (absolute) return full === path;

  const [head, ...rest] = path.split('.');
  if (rest.length === 0) return true;
  const byId = scopeIndex(ctx.callerParsed);

  const here = enclosingNamespace(ctx.callerParsed, byId, ctx.inScope);
  if (outwardPrefixes(here).some((ns) => full === join(ns, path))) return true;

  for (const directive of visibleDirectives(ctx, byId)) {
    const targets = outwardPrefixes(directive.declaredIn).map((ns) => join(ns, directive.target));
    if (directive.kind === 'alias') {
      if (directive.name === head && targets.some((target) => full === join(target, ...rest)))
        return true;
    } else if (targets.includes(namespace) && full === join(namespace, path)) {
      return true;
    }
  }
  return false;
};
