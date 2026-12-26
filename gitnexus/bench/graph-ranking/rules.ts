import { posix } from 'node:path';

interface Link {
  source: string;
  target: string;
  baseId?: string;
}
interface Search {
  query: string;
  direct: string[];
  lexical: string[];
  entries: string[];
}
export interface Rules {
  base: boolean;
  imports: boolean;
}

type Lookup = (
  database: string,
  statement: string,
  params: Record<string, string[]>,
) => Promise<Link[]>;

const inheritance =
  "MATCH (a:Class)-[r:CodeRelation]->(b:Class) WHERE r.type='EXTENDS' AND a.filePath IN $paths AND b.filePath IN $paths RETURN DISTINCT a.filePath AS source,b.filePath AS target,b.id AS baseId LIMIT 101";
const imports =
  "MATCH (a:File)-[r:CodeRelation]->(b:File) WHERE r.type='IMPORTS' AND a.filePath IN $roots AND b.filePath IN $paths RETURN DISTINCT a.filePath AS source,b.filePath AS target LIMIT 101";

function words(value: string): string[] {
  return (
    value
      .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

function stem(path: string) {
  return words(posix.parse(path).name);
}

function sharedBase(edges: Link[], paths: string[]) {
  const groups = new Map<string, { path: string; children: Set<string> }>();
  for (const { source, target, baseId } of edges) {
    if (!baseId || source === target || !paths.includes(source) || !paths.includes(target))
      continue;
    const group = groups.get(baseId) ?? { path: target, children: new Set<string>() };
    group.children.add(source);
    groups.set(baseId, group);
  }
  const bases = [...groups.values()].filter((g) => g.children.size >= 2);
  return bases.length === 1 ? [bases[0].path] : [];
}

// Only resolved one-hop file edges qualify. Never interpret an alias as a
// filename or infer another hop from a barrel module.
function relevantImports(edges: Link[], paths: string[], root: string, terms: string[]) {
  const targets = new Set(edges.filter((e) => e.source === root).map((e) => e.target));
  const rootTerms = new Set(stem(root));
  const meaningful = new Set(terms.filter((term) => !rootTerms.has(term)));
  return paths.filter(
    (path) => targets.has(path) && path !== root && stem(path).some((word) => meaningful.has(word)),
  );
}

function promote(current: string[], candidates: string[], keep: number, count: number) {
  const prefix = current.slice(0, keep);
  const insert = candidates.filter((p) => !prefix.includes(p)).slice(0, count);
  return [...new Set([...prefix, ...insert, ...current])].slice(0, 5);
}

export async function evaluate(db: string, search: Search, flags: Rules, lookup: Lookup) {
  const direct = [...new Set(search.direct)].slice(0, 5);
  const paths = [...new Set(search.lexical)].slice(0, 50);
  if (!paths.length || !db) return direct;
  const terms = words(search.query);
  const roots = [...new Set(search.entries)].filter((path) => paths.includes(path));
  let result = direct;
  try {
    if (flags.base) {
      const edges = await lookup(db, inheritance, { paths });
      if (edges.length > 100) return direct;
      result = promote(result, sharedBase(edges, paths), 1, 1);
    }
    if (flags.imports && roots.length === 1 && terms.length >= 3) {
      const edges = await lookup(db, imports, { paths, roots });
      if (edges.length > 100) return direct;
      result = promote(result, relevantImports(edges, paths, roots[0], terms), 3, 2);
    }
  } catch {
    return direct;
  }
  // Avoid displacing a filename whose full stem appears in the query.
  const protectedHit = direct.some((path) => {
    const name = stem(path);
    return name.length > 0 && name.every((word) => terms.includes(word)) && !result.includes(path);
  });
  return protectedHit ? direct : result;
}
