/**
 * Middleware chain extraction from route handler file content.
 * Detects wrapper patterns like: export const POST = withA(withB(withC(handler)))
 */

import { posix } from 'node:path';

/** Keywords that terminate middleware chain walking (not wrapper function names) */
/** Names that are composition wrappers, not middleware functions themselves. */
const COMPOSER_NAMES = new Set(['middleware', 'default', 'chain', 'compose']);

/** Keywords that terminate middleware chain walking (not wrapper function names) */
export const MIDDLEWARE_STOP_KEYWORDS = new Set([
  'async',
  'await',
  'function',
  'new',
  'return',
  'if',
  'for',
  'while',
  'switch',
  'class',
  'const',
  'let',
  'var',
  'req',
  'res',
  'request',
  'response',
  'event',
  'ctx',
  'context',
  'next',
]);

/** Walk nested wrapper calls starting at `pos` in `content`, returning function names. */
function walkNestedWrappers(content: string, pos: number): string[] {
  const names: string[] = [];
  const nestedRe = /^\s*(\w+)\s*\(/;
  let remaining = content.slice(pos);
  let nested;
  while ((nested = nestedRe.exec(remaining)) !== null) {
    if (MIDDLEWARE_STOP_KEYWORDS.has(nested[1])) break;
    names.push(nested[1]);
    pos += nested[0].length;
    remaining = content.slice(pos);
  }
  return names;
}

/**
 * Extract middleware wrapper chain from a route handler file.
 * Detects patterns like: export const POST = withA(withB(withC(handler)))
 * Returns an object with the wrapper function names (outermost-first) and the
 * HTTP method they were captured from, or undefined if no chain found.
 */
export function extractMiddlewareChain(
  content: string,
): { chain: string[]; method: string } | undefined {
  const mwPattern =
    /export\s+(?:const\s+(POST|GET|PUT|DELETE|PATCH|HEAD|OPTIONS)\s*=|default)\s+(\w+)\s*\(/g;
  let mwMatch;
  while ((mwMatch = mwPattern.exec(content)) !== null) {
    const method = mwMatch[1] ?? 'default';
    const firstWrapper = mwMatch[2];
    const chain: string[] = [firstWrapper];
    chain.push(...walkNestedWrappers(content, mwMatch.index + mwMatch[0].length));
    if (chain.length >= 2 || (chain.length === 1 && /^with[A-Z]/.test(chain[0]))) {
      return { chain, method };
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Next.js project-level middleware.ts / proxy.ts extraction
// ---------------------------------------------------------------------------

/** Next.js 16 renamed `middleware` to `proxy`, both the file and the function it exports. */
export type NextjsMiddlewareConvention = 'middleware' | 'proxy';

export interface NextjsMiddlewareFile {
  path: string;
  convention: NextjsMiddlewareConvention;
}

/**
 * Find the project-level middleware files among the repository's paths.
 *
 * `proxy` is a common name outside Next.js, so a proxy file counts only next to
 * the `app` or `pages` folder of a Next.js route, which is where Next.js looks
 * for it.
 */
export function findNextjsMiddlewareFiles(
  paths: readonly string[],
  nextjsRouteFiles: readonly string[],
): NextjsMiddlewareFile[] {
  const files: NextjsMiddlewareFile[] = [];
  for (const path of paths) {
    const match = /^(src\/)?(middleware|proxy)\.[jt]sx?$/.exec(path);
    if (!match) continue;
    if (match[2] === 'middleware') {
      files.push({ path, convention: 'middleware' });
      continue;
    }
    const root = match[1] ?? '';
    const isNextToRoutes = nextjsRouteFiles.some(
      (file) => file.startsWith(`${root}app/`) || file.startsWith(`${root}pages/`),
    );
    if (isNextToRoutes) files.push({ path, convention: 'proxy' });
  }
  return files;
}

export interface NextjsMiddlewareConfig {
  matchers: string[];
  exportedName: string;
  wrappedFunctions: string[];
}

/** The name of the function a middleware file exports, or undefined when it exports none. */
function findExportedName(
  content: string,
  convention: NextjsMiddlewareConvention,
): string | undefined {
  const isNamedMw = new RegExp(String.raw`export\s+(?:async\s+)?function\s+${convention}\b`).test(
    content,
  );
  // Express and others export typed `middleware` lists too, so only `proxy` may carry a type.
  const isConstMw =
    convention === 'proxy'
      ? /export\s+const\s+proxy\s*[:=]/.test(content)
      : /export\s+const\s+middleware\s*=/.test(content);
  const isDefaultArrowProxy =
    convention === 'proxy' && /export\s+default\s+(?:async\s*)?(?:\(|\w+\s*=>)/.test(content);
  if (isNamedMw || isConstMw || isDefaultArrowProxy) return convention;

  const defaultFunctionMatch = /export\s+default\s+(?:async\s+)?function(?:\s+(\w+))?/.exec(
    content,
  );
  if (defaultFunctionMatch) return defaultFunctionMatch[1] ?? convention;
  return /export\s+default\s+(?!function\b)(\w+)/.exec(content)?.[1];
}

/** The wrappers of `export default withA(withB(handler))`, outermost first. */
function findDefaultExportWrappers(content: string): string[] {
  const match = /export\s+default\s+(\w+)\s*\(/.exec(content);
  if (!match || match[1] === 'function' || match[1] === 'async') return [];
  return [match[1], ...walkNestedWrappers(content, match.index + match[0].length)];
}

/**
 * Parse a Next.js project-level middleware.ts or proxy.ts file and extract:
 * - config.matcher patterns (string or string[])
 * - the exported middleware function name
 * - wrapper composition (e.g. chain([withAuth, withI18n]))
 */
export function extractNextjsMiddlewareConfig(
  content: string,
  convention: NextjsMiddlewareConvention = 'middleware',
): NextjsMiddlewareConfig | undefined {
  const matchers: string[] = [];
  const matcherArrayRe = /config\s*=\s*\{[^}]*matcher\s*:\s*\[([^\]]*)\]/s;
  const matcherStringRe = /config\s*=\s*\{[^}]*matcher\s*:\s*(['"`])([^'"`]+)\1/s;
  const arrMatch = matcherArrayRe.exec(content);
  if (arrMatch) {
    const items = arrMatch[1];
    const strRe = /(['"`])((?:[^'"`\\\\]|\\\\.)*)\1/g;
    let m;
    while ((m = strRe.exec(items)) !== null) {
      matchers.push(m[2]);
    }
  } else {
    const strMatch = matcherStringRe.exec(content);
    if (strMatch) {
      matchers.push(strMatch[2]);
    }
  }

  const foundName = findExportedName(content, convention);
  const exportedName = foundName ?? convention;

  // --- wrapper composition ---
  const wrappedFunctions: string[] = [];
  // Pattern: chain([fn1, fn2]) or compose(fn1, fn2)
  const chainRe = /(?:chain|compose)\s*\(\s*\[([^\]]+)\]/;
  const chainMatch = chainRe.exec(content);
  if (chainMatch) {
    const fns = chainMatch[1]
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    wrappedFunctions.push(...fns);
  }
  // Pattern: export default withA(withB(handler))
  if (wrappedFunctions.length === 0) {
    wrappedFunctions.push(...findDefaultExportWrappers(content));
  }

  if (
    exportedName !== convention &&
    !COMPOSER_NAMES.has(exportedName) &&
    !wrappedFunctions.includes(exportedName)
  ) {
    wrappedFunctions.unshift(exportedName);
  }

  if (foundName === undefined && matchers.length === 0 && wrappedFunctions.length === 0) {
    return undefined;
  }

  return { matchers, exportedName, wrappedFunctions };
}

/**
 * Keep the files that export a Next.js middleware or proxy, with what they export.
 *
 * Next.js 16 refuses to build a project with both, so a proxy file next to a
 * Next.js middleware is something else. A middleware file of another framework
 * exports neither and leaves the proxy alone.
 */
export function selectNextjsMiddleware(
  files: readonly NextjsMiddlewareFile[],
  contents: ReadonlyMap<string, string>,
): (NextjsMiddlewareFile & { config: NextjsMiddlewareConfig })[] {
  const exporting = files.flatMap((file) => {
    const config = extractNextjsMiddlewareConfig(contents.get(file.path) ?? '', file.convention);
    return config ? [{ ...file, config }] : [];
  });
  const isMiddleware = (file: NextjsMiddlewareFile) => file.convention === 'middleware';
  const middlewareFolders = new Set(
    exporting.filter(isMiddleware).map((file) => posix.dirname(file.path)),
  );
  return exporting.filter(
    (file) => isMiddleware(file) || !middlewareFolders.has(posix.dirname(file.path)),
  );
}

/** Pre-compiled matcher for efficient per-route testing. */
export type CompiledMatcher =
  | { type: 'prefix'; prefix: string }
  | { type: 'regex'; re: RegExp }
  | { type: 'exact'; value: string };

/**
 * Compile a Next.js middleware matcher pattern into a reusable matcher.
 * Call once per pattern, then use compiledMatcherMatchesRoute per route.
 */
export function compileMatcher(matcher: string): CompiledMatcher | null {
  const paramWild = matcher.replace(/\/:path\*$/, '');
  if (paramWild !== matcher) return { type: 'prefix', prefix: paramWild };
  if (matcher.includes('(')) {
    try {
      return { type: 'regex', re: new RegExp('^' + matcher + '$') };
    } catch {
      return null;
    }
  }
  return { type: 'exact', value: matcher };
}

/** Test a route URL against a pre-compiled matcher. */
export function compiledMatcherMatchesRoute(cm: CompiledMatcher, routeURL: string): boolean {
  switch (cm.type) {
    case 'prefix':
      return routeURL === cm.prefix || routeURL.startsWith(cm.prefix + '/');
    case 'regex':
      return cm.re.test(routeURL);
    case 'exact':
      return routeURL === cm.value;
  }
}

export function middlewareMatcherMatchesRoute(matcher: string, routeURL: string): boolean {
  const cm = compileMatcher(matcher);
  return cm ? compiledMatcherMatchesRoute(cm, routeURL) : false;
}
