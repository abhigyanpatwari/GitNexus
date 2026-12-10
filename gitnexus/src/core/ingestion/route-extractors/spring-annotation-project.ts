import type Parser from 'tree-sitter';
import type { LanguageProvider } from '../language-provider.js';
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
  filePrivate?: boolean;
}

export interface AnnotationFileFacts {
  packageName: string;
  definitions: AnnotationDefinition[];
  requests: string[];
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
      'Spring annotation rescan timed out, skipping routes for this file',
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
      const { packageName, requests } = facts as AnnotationFileFacts;
      const lookup = project.lookup(filePath, packageName);
      if (!lookup || !requests.some((name) => lookup.has(name))) continue;
      const source = context.readRouteSource?.(filePath);
      if (source === undefined || !context.replaceFileRoutes) continue;
      const tree = rescanSource(parser(), source, filePath);
      if (!tree) {
        context.replaceFileRoutes(filePath);
        continue;
      }
      const result = scan(tree, filePath, lookup);
      context.replaceFileRoutes(filePath, result.inherited);
      for (const route of result.routes) routes.push(route);
    }
    return routes;
  };
}
