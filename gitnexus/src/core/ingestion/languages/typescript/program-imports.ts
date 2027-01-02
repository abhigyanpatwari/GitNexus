import type { ParsedFile, SourcePosition } from 'gitnexus-shared';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import type { LanguageProvider } from '../../language-provider.js';
import { extractParsedFile } from '../../scope-extractor-bridge.js';
import type { JsParsedImport } from '../javascript/interpret.js';
import type { TsResolveContext } from './import-target.js';
import { declarationScope } from './module-kind.js';
import { referencePath } from './global-declarations.js';
import { resolveProgramImport, scannedProjectSources } from './module-resolution.js';
import type { TsconfigScope } from './tsconfig.js';

type ProgramVisit = {
  specifier: string;
  loader?: 'import' | 'require';
  at: SourcePosition;
  expression?: boolean;
};

// Project order is local to a scan. The same project configuration may be
// reused after one of its script roots changes.
const byScan = new WeakMap<ReadonlySet<string>, Map<string, readonly string[] | null>>();

export function scriptDependencies(project: TsconfigScope, file: string) {
  const paths = scannedProjectSources(project);
  return paths && byScan.get(paths)?.get(file);
}

function programVisits(parsed: ParsedFile) {
  const visits: ProgramVisit[] = [];
  for (const entry of parsed.parsedImports as readonly JsParsedImport[]) {
    if (entry.kind === 'dynamic-unresolved' || entry.dataOnly || entry.forwardedType) continue;
    const typeOnly = 'typeOnly' in entry && entry.typeOnly === true;
    // The compiler visits direct require calls by their spelling, even when
    // shadowed. Only programImports has that evidence for a runtime loader.
    if (entry.loader === 'require' && !typeOnly) continue;
    if (!entry.atRange || !entry.targetRaw) return;
    const dynamic = entry.kind === 'dynamic-resolved';
    visits.push({
      specifier: entry.targetRaw,
      at: entry.atRange,
      loader: dynamic ? 'import' : entry.loader,
      expression:
        dynamic ||
        (entry.loader === 'import' && !typeOnly) ||
        (entry.kind === 'side-effect' && typeOnly),
    });
  }
  for (const imp of declarationScope(parsed.captureSideChannel)?.programImports ?? [])
    visits.push({ ...imp, expression: true });
  // Static imports (including JSDoc @import) precede require calls,
  // import expressions and inline JSDoc import types.
  return visits.sort(
    (a, b) =>
      Number(!!a.expression) - Number(!!b.expression) ||
      a.at.startLine - b.at.startLine ||
      a.at.startCol - b.at.startCol,
  );
}

function scriptTargets(parsed: ParsedFile, project: TsconfigScope, context: TsResolveContext) {
  const visits = programVisits(parsed);
  if (!visits) return null;
  const targets: string[] = [];
  for (const path of declarationScope(parsed.captureSideChannel)?.referencePaths ?? []) {
    const target = referencePath(parsed.filePath, path, context.allFilePaths, project);
    if (target) targets.push(target);
  }
  let previous: ProgramVisit | undefined;
  for (const entry of visits) {
    if (previous?.specifier === entry.specifier && previous.loader === entry.loader) continue;
    previous = entry;
    const target = resolveProgramImport(
      entry.specifier,
      {
        fromFile: parsed.filePath,
        allFilePaths: context.allFilePaths,
        tsconfigs: context.tsconfigs ?? null,
        workspacePackages: context.nodeWorkspacePackages ?? null,
        loader: entry.loader,
      },
      project,
    );
    if (!target) return null;
    targets.push(target);
  }
  return targets;
}

function hasUnionBinding(file: ParsedFile, aliases: ReadonlySet<string>) {
  let renamed: Set<string> | undefined;
  if (aliases.size) {
    for (const entry of file.parsedImports) {
      if (entry.kind !== 'alias' || !aliases.has(entry.importedName)) continue;
      renamed ??= new Set();
      renamed.add(entry.localName);
    }
  }
  for (const scope of file.scopes)
    for (const ref of scope.typeBindings.values())
      if (
        ref.rawName.includes('|') ||
        ref.declaredSpelling?.includes('|') ||
        aliases.has(ref.rawName) ||
        renamed?.has(ref.rawName)
      )
        return true;
  return false;
}

// Only the spelling is needed to decide whether to inspect script roots.
// The binding in the declaring scope still supplies the owners. Visit each
// name once, including chains of renamed exports and cyclic barrels.
function addRenamedExports(files: ReadonlyMap<string, ParsedFile>, aliases: Set<string>) {
  if (!aliases.size) return;
  const renames = new Map<string, string[]>();
  for (const file of files.values()) {
    for (const entry of file.parsedImports) {
      if (entry.kind !== 'reexport' || entry.importedName === entry.localName) continue;
      const names = renames.get(entry.importedName);
      if (names) names.push(entry.localName);
      else renames.set(entry.importedName, [entry.localName]);
    }
  }
  for (const name of aliases) renames.get(name)?.forEach((visible) => aliases.add(visible));
}

function unionAliasNames(files: ReadonlyMap<string, ParsedFile>) {
  const aliases = new Set<string>();
  for (const file of files.values()) {
    const unions = declarationScope(file.captureSideChannel)?.receiverGuards?.aliases;
    if (!unions) continue;
    for (const def of file.localDefs) {
      if (def.type !== 'TypeAlias' || !def.declarationRange || !def.qualifiedName) continue;
      const { startLine, startCol } = def.declarationRange;
      if (unions[startLine + ':' + startCol]) aliases.add(def.qualifiedName);
    }
  }
  addRenamedExports(files, aliases);
  return aliases;
}

function mayCompareMethods(paths: readonly string[], files: ReadonlyMap<string, ParsedFile>) {
  // The union and its uses can be in different files. Matching names only
  // schedules script inspection. Dispatch still requires the bound alias.
  const aliases = unionAliasNames(files);
  for (const path of paths) {
    const file = files.get(path);
    if (!file) return true;
    if (
      file.referenceSites.some((s) => s.kind === 'call' && s.callForm === 'member') &&
      hasUnionBinding(file, aliases)
    )
      return true;
  }
  return false;
}

function parseScript(provider: LanguageProvider, source: string, filePath: string) {
  const parsed = extractParsedFile(provider, source, filePath);
  if (!parsed) return;
  const captureSideChannel = provider.collectCaptureSideChannel?.(filePath);
  return captureSideChannel === undefined ? parsed : { ...parsed, captureSideChannel };
}

export function inspectScriptRoots(
  {
    primaryFilePaths,
    preExtractedByPath,
    allScannedPaths,
    resolutionConfig,
  }: Parameters<NonNullable<ScopeResolver['inspectProjectFiles']>>[0],
  provider: LanguageProvider,
) {
  const config = resolutionConfig as
    | Pick<TsResolveContext, 'tsconfigs' | 'nodeWorkspacePackages'>
    | undefined;
  const scopes = config?.tsconfigs?.scopes;
  if (scopes?.length !== 1) return;
  const project = scopes[0];
  if (project.dir || project.noResolve || !(project.allowJs ?? project.checkJs)) return;
  if (!mayCompareMethods(primaryFilePaths, preExtractedByPath)) return;
  const paths: string[] = [];
  for (const file of allScannedPaths) if (/\.[cm]?jsx?$/i.test(file)) paths.push(file);
  if (!paths.length) return;
  const targets = new Map<string, readonly string[] | null>();
  byScan.set(allScannedPaths, targets);
  return {
    paths,
    visit(filePath: string, stored?: ParsedFile, source?: string) {
      const parsed =
        stored ?? (source === undefined ? undefined : parseScript(provider, source, filePath));
      targets.set(
        filePath,
        parsed
          ? scriptTargets(parsed, project, {
              ...config,
              fromFile: filePath,
              allFilePaths: allScannedPaths,
            })
          : null,
      );
    },
  };
}
