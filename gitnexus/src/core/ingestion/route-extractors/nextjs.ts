// Next.js route extraction utilities.
//
// Converts file paths to route URLs, extracts HTTP methods from App Router
// route handlers, normalises fetch URLs, and matches fetch calls to routes.

import { replaceTemplateSubstitutions, stripLeadingTemplatePrefix } from './route-path.js';

// Convert a Next.js file path to its API route URL.
// Supports both App Router (app/**/route.ts) and Pages Router
// (pages/api/**/*.ts) conventions.
// Returns the route URL (e.g. /api/grants) or null if the path is not a
// recognised route handler.
export function nextjsFileToRouteURL(filePath: string): string | null {
  const normalized = filePath.replace(/\\/g, '/');

  // App Router: app/**/api/**/route.ts (restrict to API routes to avoid noise
  // from page-level route handlers that fetch() calls won't match anyway).
  // Route groups like (admin) may appear before api/.
  const appMatch = normalized.match(/app\/(.+?)\/route\.(ts|js|tsx|jsx)$/);
  if (appMatch) {
    // Strip route groups: (admin), (marketing) etc. are not URL segments
    const stripped = appMatch[1].replace(/\([^)]+\)\/?/g, '');
    // Only match if the path contains an api/ segment
    if (!stripped.startsWith('api/') && stripped !== 'api') return null;
    return '/' + stripped;
  }

  // Pages Router: pages/api/**/*.ts
  const pagesMatch = normalized.match(/pages\/(api\/.+?)\.(ts|js|tsx|jsx)$/);
  if (pagesMatch) {
    let route = '/' + pagesMatch[1];
    route = route.replace(/\/index$/, '');
    return route;
  }

  return null;
}

const PARAM = '\uE000';

// Normalise a fetch URL so it can be matched against route patterns.
// - Strips a leading base-URL binding (`${backendUrl}/api/x` → `/api/x`, #3488)
// - Strips query strings (?page=1), including one built inside an interpolation,
//   and the fragment (#top): a request never sends it, so `/first#one` reaches `/first`
// - Replaces template-literal expressions (${slug}) with [param]
// - Returns null for URLs that cannot be statically resolved (string
//   concatenation, function calls, non-API paths).
export function normalizeFetchURL(rawURL: string): string | null {
  const unquoted = rawURL.replace(/^`|`$/g, '');
  const unbound = stripLeadingTemplatePrefix(unquoted);
  if (unbound === null) return null;
  // Collapse interpolations before splitting, so the `?` of
  // `${repo ? `?repo=${repo}` : ''}` does not end the path; one glued to the
  // end of the last static segment is a query or suffix, not a segment.
  const collapsed = replaceTemplateSubstitutions(unbound, PARAM);
  if (collapsed === null) return null;
  let url = collapsed.split(/[?#]/, 1)[0];
  url = url.replace(/([^/\uE000])\uE000+$/, '$1').replace(/\uE000/g, '[param]');
  // Strip file extensions from URLs (PHP projects use /api/upload.php but routes are /api/upload)
  url = url.replace(/\.(php|asp|aspx|jsp|cgi)$/, '');
  // With the base gone, a path whose every segment is a param (`${base}/${id}`,
  // `${base}/${id}.json`) would match every route of that depth.
  if (unbound !== unquoted && url.split('/').every((part) => !part || part.startsWith('['))) {
    return null;
  }

  if (url.includes('+') || url.includes('(')) return null;
  // Must be an absolute path
  if (!url.startsWith('/')) return null;

  return url;
}

// A literal can fill a ":name" or "{name}" segment only if every static
// segment is spelled out. A template can instead match a static segment
// when no literal is used as a parameter.
export function routeMatches(fetchURL: string, routeURL: string): boolean {
  return routeMatchScore(fetchURL, routeURL) !== undefined;
}

/** Count aligned segments of the same kind. Zero is a match with no literal evidence. */
export function routeMatchScore(fetchURL: string, routeURL: string): number | undefined {
  const fetchParts = fetchURL.split('/').filter(Boolean);
  const routeParts = routeURL.split('/').filter(Boolean);
  const last = routeParts.at(-1);
  if (last?.startsWith('[...') || last?.startsWith('[[...')) {
    // Keep Next.js catch-all matching independent of optional route parameters.
    if (fetchParts.length < routeParts.length - 1) return undefined;
    const prefixMatches = routeParts
      .slice(0, -1)
      .every(
        (part, i) =>
          part.startsWith('[') ||
          part.startsWith(':') ||
          fetchParts[i].startsWith('[') ||
          part === fetchParts[i],
      );
    if (!prefixMatches) return undefined;
    return routeParts.filter(
      (part, i) =>
        part === fetchParts[i] || (/^[[:{]/.test(part) && fetchParts[i]?.startsWith('[')),
    ).length;
  }

  const missing = routeParts.length - fetchParts.length;
  if (missing < 0 || (missing > 0 && !routeURL.includes('?'))) return undefined;
  const literal = alignedScore(fetchParts, routeParts, true);
  const best = fetchURL.includes('[')
    ? Math.max(literal, alignedScore(fetchParts, routeParts, false))
    : literal;
  return best === -Infinity ? undefined : best;
}

function alignedScore(fetchParts: string[], routeParts: string[], allowLiteral: boolean): number {
  const missing = routeParts.length - fetchParts.length;
  if (missing > 0) return scoreWithOmissions(fetchParts, routeParts, allowLiteral, missing);
  let score = 0;
  for (const [i, route] of routeParts.entries()) {
    score += segmentScore(fetchParts[i], route, allowLiteral);
    if (score < 0) break;
  }
  return score;
}

/**
 * Each Express 4 optional parameter may be omitted independently. scores[k]
 * holds the best alignment of the route prefix with k omissions. Walk it
 * backwards so skipping the current segment reads the previous prefix's score.
 */
function scoreWithOmissions(
  fetchParts: string[],
  routeParts: string[],
  allowLiteral: boolean,
  missing: number,
): number {
  const optional = routeParts.map(
    (part) => part.startsWith(':') && part.endsWith('?') && isPathParam(part),
  );
  let remaining = optional.filter(Boolean).length;
  if (remaining < missing) return -Infinity;
  const scores = new Array<number>(missing + 1).fill(-Infinity);
  scores[0] = 0;
  let seen = 0;
  for (const [i, route] of routeParts.entries()) {
    if (optional[i]) {
      seen++;
      remaining--;
    }
    // Keep only counts that can reach the required total with the remaining parameters.
    const min = Math.max(0, missing - remaining);
    let reachable = false;
    for (let k = Math.min(seen, missing); k >= min; k--) {
      const matched = scores[k] + segmentScore(fetchParts[i - k], route, allowLiteral);
      scores[k] = optional[i] && k > 0 ? Math.max(matched, scores[k - 1]) : matched;
      reachable ||= scores[k] >= 0;
    }
    if (!reachable) return -Infinity;
  }
  // A single penalty breaks ties in favor of an exact path.
  return scores[missing] - 0.5;
}

function segmentScore(part: string | undefined, route: string, allowLiteral: boolean): number {
  if (part === undefined) return -Infinity;
  if (part === route) return 1;
  if (route.startsWith('[')) return part.startsWith('[') ? 1 : 0;
  if (part.startsWith('[')) {
    if (allowLiteral && !isPathParam(route)) return -Infinity;
    return route.startsWith(':') || route.startsWith('{') ? 1 : 0;
  }
  return allowLiteral && isPathParam(route) ? 0 : -Infinity;
}

/**
 * A whole route segment that names one path parameter: `:id`, Express 4's
 * optional `:id?` and a constrained `:id(\d+)` (Express 4, NestJS), `{id}` and
 * a constrained `{id:int}` (FastAPI, Spring, ASP.NET). The constraint itself
 * is not checked against the literal.
 */
function isPathParam(segment: string): boolean {
  // Starlette's `{name:path}` spans segments: a catch-all, not one parameter.
  if (segment.startsWith('{'))
    return /^\{[A-Za-z_]\w*(?::[^{}]*)?\}$/.test(segment) && !segment.endsWith(':path}');
  const name = /^:[A-Za-z_]\w*/.exec(segment)?.[0];
  if (name === undefined) return false;
  const rest = segment.slice(name.length);
  const constraint = rest.endsWith('?') ? rest.slice(0, -1) : rest;
  return constraint === '' || isSingleConstraint(constraint);
}

/** The outer group must occupy the entire suffix. In `:a(x)-:b(y)?` only b is optional. */
function isSingleConstraint(text: string): boolean {
  if (!text.startsWith('(') || !text.endsWith(')')) return false;
  let depth = 1;
  let inClass = false;
  for (let i = 1; i < text.length; i++) {
    const char = text[i];
    if (char === '\\') i++;
    else if (inClass) inClass = char !== ']';
    else if (char === '[') inClass = true;
    else if (char === '(') depth++;
    else if (char === ')') {
      depth--;
      if (depth === 0) return i === text.length - 1;
    }
  }
  return false;
}
