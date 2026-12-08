import { rangesOverlap } from 'gitnexus-shared';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import { canonicalName } from './identifiers.js';
import type { BuildUsing } from './msbuild-usings.js';
import {
  constructorNamesFor,
  csharpNameScopes,
  type DirectiveSite,
  type NameScope,
} from './qualified-type-names.js';
import type { CsharpResolutionConfig } from './resolution-config.js';

/**
 * Namespaces .NET SDK `ImplicitUsings` adds as global usings, with no source
 * trace. Union over the SDKs (Microsoft.NET.Sdk, .Web, .Worker,
 * .WindowsDesktop); whether a project enables it is not modelled, so the
 * union is allowed everywhere (fail open).
 */
const IMPLICIT_USING_NAMESPACES: ReadonlySet<string> = new Set([
  'System',
  'System.Collections.Generic',
  'System.IO',
  'System.Linq',
  'System.Net.Http',
  'System.Net.Http.Json',
  'System.Threading',
  'System.Threading.Tasks',
  'System.Drawing',
  'System.Windows.Forms',
  'Microsoft.AspNetCore.Builder',
  'Microsoft.AspNetCore.Hosting',
  'Microsoft.AspNetCore.Http',
  'Microsoft.AspNetCore.Routing',
  'Microsoft.Extensions.Configuration',
  'Microsoft.Extensions.DependencyInjection',
  'Microsoft.Extensions.Hosting',
  'Microsoft.Extensions.Logging',
]);

type Visibility = NonNullable<ScopeResolver['isBareConstructorCandidatePlausible']>;
type Names = ReturnType<typeof constructorNamesFor>;

function canonicalPath(name: string): string {
  return name.split('.').map(canonicalName).join('.');
}

interface TypeName {
  namespace: string;
  path: string;
  written: string;
}

function targetExposes(item: BuildUsing, type: TypeName): boolean {
  if (item.static) return false; // A static import cannot expose a top-level sibling of its type.
  const path = canonicalPath(item.target);
  return item.alias === undefined
    ? path === type.namespace
    : canonicalName(item.alias) === type.written && path === type.path;
}

/** An unindexed target may still be reachable under the literal namespace/alias path. */
function couldBeRelativeTo(written: string, scope: NameScope, target: string): boolean {
  if (written === target) return true;
  let prefix = scope.namespace;
  while (prefix) {
    if (prefix + '.' + written === target) return true;
    prefix = prefix.slice(0, Math.max(0, prefix.lastIndexOf('.')));
  }
  return false;
}

function sourceExposes(
  site: DirectiveSite,
  names: Names,
  owner: string | undefined,
  type: TypeName,
): boolean {
  const { directive, scope } = site;
  if (directive.kind !== 'namespace' && directive.kind !== 'alias') return false;
  if (directive.externalAlias || directive.importsMembers) return false;
  if (directive.kind === 'alias' && canonicalName(directive.localName) !== type.written)
    return false;
  const target = directive.kind === 'alias' ? type.path : type.namespace;
  const bound = names.directiveTarget(site, owner);
  if (bound) return bound.path === target || bound.path.startsWith(target + '`');
  const raw = directive.writtenTarget ?? directive.targetRaw;
  if (raw.startsWith('global::')) return canonicalPath(directive.targetRaw) === target;
  if (raw.includes('::') || /[\s/\\]/u.test(raw)) return true;
  return couldBeRelativeTo(canonicalPath(directive.targetRaw), scope, target);
}

function visibleInSource(
  start: NameScope,
  names: Names,
  owner: string | undefined,
  type: TypeName,
): boolean {
  const exposes = (site: DirectiveSite) => sourceExposes(site, names, owner, type);
  for (let scope: NameScope | undefined = start; scope; scope = scope.parent) {
    if (scope.namespace === type.namespace || scope.namespace.startsWith(type.namespace + '.'))
      return true;
    if (scope.imports.some(exposes)) return true;
  }
  return names.globalDirectives(owner).some(exposes);
}

/** A type declared only by projects that this compilation neither contains nor references cannot
 * be named from it, whatever namespace or using directive the caller has. Unknown ownership,
 * or a file no project is known to compile, fails open. */
function declaredOutsideCompilation(
  owner: string,
  projects: NonNullable<CsharpResolutionConfig['constructorProjects']>,
  file: string,
): boolean {
  const declaring = projects.owners(file);
  if (!declaring?.length) return false;
  const referenced = projects.references(owner, 'global');
  return !declaring.some((project) => project === owner || referenced.has(project));
}

/** Whether one compilation of the caller may see the type; unknown inputs count as seeing it. */
function compilationSeesType(
  owner: string | undefined,
  projects: CsharpResolutionConfig['constructorProjects'],
  names: Names,
  start: NameScope,
  type: TypeName,
  file: string,
): boolean {
  if (names.missingSources.has(owner)) return true;
  if (owner !== undefined && projects) {
    if (projects.inputsUnknown(owner)) return true;
    if (declaredOutsideCompilation(owner, projects, file)) return false;
    const imports = projects.globalUsings(owner);
    if (!imports || imports.some((item) => targetExposes(item, type))) return true;
  }
  return visibleInSource(start, names, owner, type);
}

/** Veto the selected type only when every compilation of the caller proves it invisible.
 * This also checks file-wide local/import picks that precede the workspace name fallback. */
export const csharpIsGlobalNameFallbackPlausible: Visibility = (ctx) => {
  const config = ctx.resolutionConfig as CsharpResolutionConfig | undefined;
  const namespace = ctx.candidate.namespacePrefix;
  if (
    !namespace ||
    ctx.site.rawQualifiedName !== undefined ||
    !config?.sources ||
    config.namespaces?.truncated
  )
    return true;
  // A base/this initializer borrows a name from the type declaration; it never looks up a bare name here.
  if (!ctx.site.nameRange || !rangesOverlap(ctx.site.nameRange, ctx.site.atRange)) return true;
  if (IMPLICIT_USING_NAMESPACES.has(namespace)) return true;
  const start = csharpNameScopes(ctx.callerParsed).get(ctx.site.inScope);
  if (!start) return true;
  const names = constructorNamesFor(ctx.workspaceParsedFiles, config);
  if (!names.topLevelTypes.has(ctx.candidate.nodeId)) return true;
  const projects = config.constructorProjects;
  const owners = projects ? projects.owners(ctx.callerParsed.filePath) : [undefined];
  if (!owners?.length || names.sourcesUnknown) return true;
  const simple = ctx.candidate.qualifiedName?.split('.').at(-1);
  if (!simple) return true;
  const type = {
    namespace,
    path: namespace + '.' + canonicalName(simple),
    written: canonicalName(ctx.site.name),
  };
  return owners.some((owner) =>
    compilationSeesType(owner, projects, names, start, type, ctx.candidate.filePath),
  );
};
