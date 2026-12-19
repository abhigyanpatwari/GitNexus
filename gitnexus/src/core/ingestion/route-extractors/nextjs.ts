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

// Check whether a (normalised) fetch URL matches a route pattern.
// Dynamic segments on either side (e.g. [param], [slug]) are treated as
// wildcards that match any single path segment; a literal also fills a
// `:id` or `{id}` route parameter under the rule of `segmentsMatch`.
export function routeMatches(fetchURL: string, routeURL: string): boolean {
  const fetchParts = fetchURL.split('/').filter(Boolean);
  const routeParts = routeURL.split('/').filter(Boolean);

  const isDynamicRouteSegment = (part: string) => part.startsWith('[') || part.startsWith(':');
  const isDynamicFetchSegment = (part: string) => part.startsWith('[');

  // Check for catch-all route: [...param] or optional catch-all [[...param]]
  const lastRoutePart = routeParts[routeParts.length - 1];
  if (lastRoutePart?.startsWith('[...') || lastRoutePart?.startsWith('[[...')) {
    // Catch-all: match if fetch has at least as many segments as route (minus catch-all)
    if (fetchParts.length < routeParts.length - 1) return false;
    return routeParts.slice(0, -1).every((part, i) => {
      if (isDynamicRouteSegment(part) || isDynamicFetchSegment(fetchParts[i])) return true;
      return part === fetchParts[i];
    });
  }

  if (omitsOptionalParam(fetchParts, routeParts)) {
    return segmentsMatch(fetchParts, routeParts.slice(0, -1));
  }
  if (fetchParts.length !== routeParts.length) return false;

  return segmentsMatch(fetchParts, routeParts);
}

/**
 * The request leaves out the route's optional last parameter: Express 4 serves
 * `/users` from `/users/:id?`. `matchFetchRouteKeys` ranks such a match below a
 * route of the request's own length, so `/users` keeps an exact `/users`.
 */
export function omitsOptionalRouteParam(fetchURL: string, routeURL: string): boolean {
  return omitsOptionalParam(
    fetchURL.split('/').filter(Boolean),
    routeURL.split('/').filter(Boolean),
  );
}

function omitsOptionalParam(fetchParts: string[], routeParts: string[]): boolean {
  const last = routeParts.at(-1);
  return (
    fetchParts.length === routeParts.length - 1 &&
    last !== undefined &&
    last.startsWith(':') &&
    last.endsWith('?') &&
    isPathParam(last)
  );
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
  return constraint === '' || (constraint.startsWith('(') && constraint.endsWith(')'));
}

/**
 * Segments of equal count match pairwise: a dynamic segment on either side
 * (`[param]`, `[slug]`) matches any segment, and a literal fills a `:id` or
 * `{id}` route parameter only when the request spells every static segment of
 * the route (a request's `[param]` spells none): `/users/42` reaches
 * `/users/:id`, while `/[param]/42` does not, since its `[param]` would stand
 * for `users`.
 */
function segmentsMatch(fetchParts: string[], routeParts: string[]): boolean {
  let fillsParam = false;
  let staticUnspelled = false;
  for (const [i, part] of fetchParts.entries()) {
    const route = routeParts[i];
    if (part === route || route.startsWith('[')) continue;
    if (part.startsWith('[')) {
      staticUnspelled ||= !isPathParam(route);
      continue;
    }
    if (!isPathParam(route)) return false;
    fillsParam = true;
  }
  return !fillsParam || !staticUnspelled;
}
