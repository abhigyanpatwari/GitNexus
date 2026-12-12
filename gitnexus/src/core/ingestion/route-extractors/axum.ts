// Rust Axum route extraction utilities.
//
// Axum commonly declares routes through chained Router::route calls:
//   Router::new()
//       .route("/api/items", get(list_items))
//       .route(
//           "/api/items/:id",
//           get(get_item).put(update_item),
//       )
//
// The route phase only needs the mounted URL and owning file to create Route
// nodes. Handler-level call resolution remains the responsibility of the Rust
// call graph.

export interface AxumRoute {
  routePath: string;
  lineNumber: number;
}

const AXUM_ROUTE_PATTERN = /\.route\s*\(\s*["'`]([^"'`]+)["'`]/g;

function stripRustCommentsPreservingLines(source: string): string {
  let out = '';
  let i = 0;
  let blockDepth = 0;
  let inString = false;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (blockDepth > 0) {
      if (ch === '/' && next === '*') {
        blockDepth++;
        out += '  ';
        i += 2;
      } else if (ch === '*' && next === '/') {
        blockDepth--;
        out += '  ';
        i += 2;
      } else {
        out += ch === '\n' ? '\n' : ' ';
        i++;
      }
      continue;
    }
    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < source.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') {
        out += ' ';
        i++;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      blockDepth = 1;
      out += '  ';
      i += 2;
      continue;
    }
    if (ch === '"') inString = true;
    out += ch;
    i++;
  }
  return out;
}

export function extractAxumRoutes(content: string): AxumRoute[] {
  const routes: AxumRoute[] = [];
  const seen = new Set<string>();
  const sanitized = stripRustCommentsPreservingLines(content);

  AXUM_ROUTE_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = AXUM_ROUTE_PATTERN.exec(sanitized)) !== null) {
    const routePath = match[1]?.trim();
    if (!routePath?.startsWith('/')) continue;
    if (seen.has(routePath)) continue;

    seen.add(routePath);
    const lineNumber = sanitized.slice(0, match.index).split('\n').length;
    routes.push({ routePath, lineNumber });
  }

  return routes;
}
