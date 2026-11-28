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

The `.ts` suffix keeps this source fixture out of Vitest's `*.test.ts` discovery.
`recall-audit.test.ts` explicitly parses it, keeping all 82 positive audit pairs
while the ordinary test suite executes each of these 12 scenarios once.
The seven other `stripNullable` cases remain in `type-env.test.ts`.
