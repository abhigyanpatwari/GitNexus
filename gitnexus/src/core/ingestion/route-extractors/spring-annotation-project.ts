import type Parser from 'tree-sitter';
import type { LanguageProvider, RouteRetention } from '../language-provider.js';
import { logger } from '../../logger.js';
import { ParseTimeoutError, parseSourceSafe } from '../../tree-sitter/safe-parse.js';
import { springAnnotationHomes, type SharedSpringType } from './spring-shared.js';
import type { ExtractedDecoratorRoute } from '../workers/parse-worker.js';

export interface AnnotationDefinition {
  name: string;
  // A Java value occupies a different namespace. A classifier occupies the type namespace.
  kind: 'value' | 'type' | 'alias';
  // Alias target candidates, in groups of equal precedence in the declaring file.
  targets?: string[][];
  /** Package allowed to import this classifier, or null when only the declaring type can see it. */
  importPackage?: string | null;
  /** A classifier whose source proves it cannot supply a composed request mapping. */
  nonMapping?: true;
  /** Static paths on a runtime marker, [] for a non-runtime marker, null for an unreadable mapping. */
  mappingPaths?: readonly string[] | null;
  filePrivate?: boolean;
}

export interface AnnotationFileFacts {
  packageName: string;
  definitions: AnnotationDefinition[];
  requests: string[];
  /** First-pass declaration ranges whose annotation binding consulted another file. */
  reads?: AnnotationRead[];
}

interface AnnotationRead {
  names: string[];
  start: number;
  end: number;
  ownerStart?: number;
  methodStart?: number;
}

/** Include every name observed by the first-pass binder in the project rescan requests. */
export function annotationFileFacts(
  packageName: string,
  definitions: AnnotationDefinition[],
  requests: Set<string>,
  reads?: AnnotationRead[],
): AnnotationFileFacts {
  for (const read of reads ?? []) {
    for (const name of read.names) requests.add(name);
  }
  return { packageName, definitions, requests: [...requests], ...(reads && { reads }) };
}

function sourceRoot(file: string, packageName: string): string {
  const parts = file.replaceAll('\\', '/').split('/').slice(0, -1);
  const src = parts.lastIndexOf('src');
  if (src >= 0 && ['java', 'kotlin'].includes(parts[src + 2])) {
    return parts.slice(0, src + 2).join('/');
  }
  const suffix = packageName.split('.');
  if (packageName && parts.slice(-suffix.length).join('.') === packageName) {
    return parts.slice(0, -suffix.length).join('/');
  }
  return parts.join('/');
}

export class SpringAnnotationProject {
  private readonly roots = new Map<string, Map<string, AnnotationDefinition | null>>();

  add(file: string, facts: AnnotationFileFacts): void {
    if (!facts.definitions.length) return;
    const root = sourceRoot(file, facts.packageName);
    const names = this.roots.get(root) ?? new Map<string, AnnotationDefinition | null>();
    // A public alias can use a private alias from its own file. Other files see only
    // the public name, even when they share the package or declare private homonyms.
    const privateNames = new Set(facts.definitions.filter((d) => d.filePrivate).map((d) => d.name));
    const localKey = (name: string) => (privateNames.has(name) ? file + '\0' + name : name);
    for (const def of facts.definitions) {
      const key = localKey(def.name);
      const targets =
        privateNames.size && def.targets
          ? def.targets.map((group) => group.map(localKey))
          : undefined;
      const identified = targets ? { ...def, targets } : def;
      names.set(key, names.has(key) ? null : identified);
    }
    this.roots.set(root, names);
  }

  lookup(file: string, packageName: string): AnnotationLookup | undefined {
    const names = this.roots.get(sourceRoot(file, packageName));
    return names && new AnnotationLookup(names);
  }
}

export class AnnotationLookup {
  constructor(private readonly names: ReadonlyMap<string, AnnotationDefinition | null>) {}

  has(name: string): boolean {
    return this.names.has(name);
  }

  valueOnly(name: string): boolean {
    return this.names.get(name)?.kind === 'value';
  }

  isNonMapping(name: string): boolean {
    // has() also records this cross-file dependency during the first pass.
    return this.has(name) && this.names.get(name)?.nonMapping === true;
  }

  mappingPaths(name: string): AnnotationDefinition['mappingPaths'] {
    const definition = this.names.get(name);
    return definition === null ? null : definition?.mappingPaths;
  }

  /** A Java wildcard imports accessible classifiers. Values and Kotlin aliases cannot bind a Java type name. */
  hasImportableType(name: string, fromPackage: string): boolean {
    if (!this.has(name)) return false;
    const def = this.names.get(name);
    if (!def) return true;
    return (
      def.kind === 'type' && (def.importPackage === undefined || def.importPackage === fromPackage)
    );
  }

  /** A qualified Spring class, null for a conflicting or foreign classifier, undefined if unseen. */
  canonical(name: string, seen = new Set<string>()): string | null | undefined {
    const def = this.names.get(name);
    if (def === undefined || def?.kind === 'type') {
      const dot = name.lastIndexOf('.');
      if (springAnnotationHomes(name.slice(dot + 1))?.includes(name.slice(0, dot))) return name;
      return def === undefined ? undefined : null;
    }
    if (def?.kind !== 'alias' || seen.has(name)) return null;
    seen.add(name);
    try {
      for (const group of def.targets ?? []) {
        const matches = group
          .map((target) => this.canonical(target, seen))
          .filter((v) => v !== undefined);
        if (matches.length) return matches.length === 1 ? matches[0] : null;
      }
      return null;
    } finally {
      seen.delete(name);
    }
  }
}

/** Track which lookups could change an annotation after sibling files have been indexed. */
export function trackAnnotationReads(
  binder: (lookup: AnnotationLookup) => (annotation: Parser.SyntaxNode) => unknown,
  classes: ReadonlySet<string>,
  methodKind: string,
  lineOffset: number,
) {
  const names = new Set<string>();
  class FirstPassLookup extends AnnotationLookup {
    override has(name: string): boolean {
      names.add(name);
      return false;
    }
    override valueOnly(name: string): boolean {
      names.add(name);
      return false;
    }
  }
  const bind = binder(new FirstPassLookup(new Map()));
  const reads: AnnotationRead[] = [];
  return {
    reads,
    record(annotation: Parser.SyntaxNode, location = annotation) {
      names.clear();
      bind(annotation);
      if (!names.size) return;
      let declaration: Parser.SyntaxNode | undefined;
      let node: Parser.SyntaxNode | null = location;
      while (node && !classes.has(node.type)) {
        if (node.type === methodKind) declaration ??= node;
        node = node.parent;
      }
      declaration ??= node ?? location.tree.rootNode;
      reads.push({
        names: [...names],
        start: declaration.startPosition.row + lineOffset,
        end: declaration.endPosition.row + lineOffset,
        ownerStart: node?.startIndex,
        methodStart: declaration.type === methodKind ? declaration.startIndex : undefined,
      });
    },
  };
}

function affectsRoute(read: AnnotationRead, route: ExtractedDecoratorRoute): boolean {
  if (read.methodStart !== undefined && route.methodStart !== undefined)
    return read.methodStart === route.methodStart;
  if (
    read.methodStart === undefined &&
    read.ownerStart !== undefined &&
    route.ownerStart !== undefined
  )
    return read.ownerStart === route.ownerStart;
  // Older captures may only identify the source line.
  return route.lineNumber >= read.start && route.lineNumber <= read.end;
}

/** A failed rescan invalidates only declarations that relied on a sibling.
 * File-local offsets distinguish overloaded methods and same-named nested classes. */
function annotationRetention(affected: AnnotationRead[]): RouteRetention {
  return {
    route: (route) => !affected.some((read) => affectsRoute(read, route)),
    inheritance(type) {
      const local = affected.filter(
        (read) =>
          read.ownerStart === undefined ||
          type.startIndex === undefined ||
          read.ownerStart === type.startIndex,
      );
      if (!local.length) return type;
      if (local.some((read) => read.methodStart === undefined)) return undefined;
      const excluded = new Set(local.map((read) => read.methodStart));
      return {
        ...type,
        methods: type.methods.filter(
          (method) => method.startIndex !== undefined && !excluded.has(method.startIndex),
        ),
      };
    },
  };
}

type Rescan = (
  tree: Parser.Tree,
  file: string,
  lookup: AnnotationLookup,
) => {
  routes: ExtractedDecoratorRoute[];
  inherited?: SharedSpringType[];
};

function rescanSource(parser: Parser, source: string, file: string): Parser.Tree | undefined {
  try {
    return parseSourceSafe(parser, source, undefined, undefined, file);
  } catch (error) {
    if (!(error instanceof ParseTimeoutError)) throw error;
    logger.warn(
      { file, budgetMs: error.budgetMs },
      'Spring annotation rescan timed out, retaining independent first-pass routes',
    );
    return undefined;
  }
}

/** A declaration-only file never needs a second parse. Revisit only readers of an indexed name. */
export function projectAnnotationRoutes(
  parser: () => Parser,
  scan: Rescan,
): NonNullable<LanguageProvider['resolveRouteFacts']> {
  return (files, context) => {
    const project = new SpringAnnotationProject();
    for (const { filePath, facts } of files) project.add(filePath, facts as AnnotationFileFacts);
    const routes: ExtractedDecoratorRoute[] = [];
    for (const { filePath, facts } of files) {
      const { packageName, requests, reads } = facts as AnnotationFileFacts;
      const lookup = project.lookup(filePath, packageName);
      if (!lookup || !requests.some((name) => lookup.has(name))) continue;
      const source = context.readRouteSource?.(filePath);
      if (!context.replaceFileRoutes) continue;
      const tree = source === undefined ? undefined : rescanSource(parser(), source, filePath);
      if (!tree) {
        const affected = reads?.filter((read) => read.names.some((name) => lookup.has(name)));
        if (affected?.length) {
          context.replaceFileRoutes(filePath, [], annotationRetention(affected));
        }
        continue;
      }
      const result = scan(tree, filePath, lookup);
      context.replaceFileRoutes(filePath, result.inherited);
      for (const route of result.routes) routes.push(route);
    }
    return routes;
  };
}
