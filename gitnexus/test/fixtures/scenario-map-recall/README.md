# Recall audit sources

`audit.json` records manually reviewed positive pairs and distinct scenarios from
PR #3686. The runtime detector still decides whether retrieved candidates are duplicates.

`retired-cobol-preprocessor.ts` preserves the `Linkage & Data Flow > PROCEDURE
DIVISION USING RETURNING excludes return value from USING list` callback from
commit `50228e11`. Only the production import's relative path changed. The live
duplicate is `PROCEDURE DIVISION USING edge cases > excludes RETURNING value
from USING parameter list` in `test/unit/cobol-preprocessor.test.ts`. The recall
audit loads the archived callback through `audit.json`. Its `.ts` suffix keeps
it outside Vitest discovery.

`retired-type-env.ts` preserves 12 pure `stripNullable` callbacks removed from
`test/unit/type-env.test.ts` after the full detector run on PR #3743 confirmed their
duplicates in `test/unit/shared-type-extractors.test.ts`. The callbacks and suite titles
were copied from commit `bd9586e008c6a2dbcd2f15598a3a20c3f2f44f03`; only the import's
relative path changed. These cases have no hooks or mocks.

`retired-element-type.ts` preserves 16 original `extractElementTypeFromString`
callbacks from `test/unit/shared-type-extractors.test.ts`. The active cases now
live in `test/unit/extract-element-type-from-string.test.ts`, including the
2,048- and 2,049-character boundary cases.

The `.ts` suffix keeps these fixtures outside Vitest's `*.test.ts` discovery.
The recall audit reads the fixtures referenced by `audit.json`, so it can
check the original pairs without running retired callbacks as unit tests.
The seven other `stripNullable` cases remain in `type-env.test.ts`.

`retired-python-cross-file.ts` preserves both sides of the four Python cross-file
positive pairs from `d6c39ab9e`. The conformance command now runs that project.
The audit still fingerprints both original callbacks, including their suite names
and setup, as inputs to its duplicate retrieval test.

`retired-ruby-cross-file.ts` preserves two Ruby callbacks and their setup from
`6cf046b19`. The live cross-file tests now check which file owns each method
and the exact endpoints of the call. The audit compares the original callbacks
with their matches in `ruby.test.ts` so it still exercises the same two pairs.
