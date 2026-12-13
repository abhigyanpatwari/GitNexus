/**
 * Regression tests for C/C++ scope-resolution coverage gaps (issue #1919).
 *
 * F5 — a computed `#include MACRO` must NOT become a literal import source.
 * The macro name is an `identifier` path node (not a header path), so emitting
 * it would create a garbage import edge. Literal `<stdio.h>` (system_lib_string)
 * and `"local.h"` (string_literal) includes must keep emitting correct sources.
 */
import { describe, it, expect } from '../../../support/fixtures.js';
import { emitCppScopeCaptures } from '../../../../../dist/core/ingestion/languages/cpp/index.js';
import type { CaptureMatch } from 'gitnexus-shared';

function importSources(matches: readonly CaptureMatch[]): string[] {
  return matches
    .filter((m) => m['@import.source'] !== undefined)
    .map((m) => m['@import.source'].text);
}

// ---------------------------------------------------------------------------
// F5 — computed #include MACRO is not emitted as a literal import source (C++)
// ---------------------------------------------------------------------------

describe('F5 — computed #include MACRO (C++)', () => {
  // Inline C++ source mixing literal + computed includes — the cpp decomposer
  // path (splitCppInclude) is independently exercised here.
  const src =
    '#include <map>\n#include "User.h"\n#define HDR "computed.h"\n#include HDR\n\nint main() { return 0; }\n';
  const matches = emitCppScopeCaptures(src, 'main.cpp') as CaptureMatch[];
  const sources = importSources(matches);

  it('emits import sources for literal <map> and "User.h"', () => {
    expect(sources).toContain('map');
    expect(sources).toContain('User.h');
  });

  it('does NOT emit a garbage import source for #include HDR', () => {
    expect(sources).not.toContain('HDR');
    expect(sources).not.toContain('computed.h');
    expect(sources).toHaveLength(2);
  });
});
