// The compiler-conformance providers whose runs earn changed-code coverage credit.
// Tests pin every place below to this list and name whatever is missing.
//
// `<id>` is the provider's directory name under
// gitnexus/src/core/ingestion/languages/ (the conformance job requires covered
// lines there), in lower case. A provider `<id>` provides:
//   - an npm script `test:conformance:<id>` in gitnexus/package.json;
//   - a `{ provider: <id>, label: <label> }` entry in the `compiler-conformance`
//     matrix of .github/workflows/ci-tests.yml;
//   - a `<id>-conformance-coverage` artifact holding `lcov.info` and
//     `source-coverage.json` (the job's two outputs);
//   - one `Download <label> conformance coverage` step in the `coverage-merge` job,
//     its outcome in the condition of the step that appends conformance LCOV,
//     and `<id>` in that job's `CONFORMANCE_PROVIDERS` value.
// `label` names the CI check: `tests / <label> compiler conformance`.
module.exports = [
  { id: 'go', label: 'Go' },
  { id: 'java', label: 'Java' },
  { id: 'typescript', label: 'TypeScript' },
  { id: 'python', label: 'Python' },
  { id: 'c', label: 'C' },
  { id: 'cpp', label: 'C++' },
  { id: 'csharp', label: 'C#' },
  { id: 'swift', label: 'Swift' },
  { id: 'rust', label: 'Rust' },
  { id: 'kotlin', label: 'Kotlin' },
  { id: 'dart', label: 'Dart' },
  { id: 'objective-c', label: 'Objective-C' },
  { id: 'javascript', label: 'JavaScript' },
  { id: 'php', label: 'PHP' },
  { id: 'ruby', label: 'Ruby' },
  { id: 'r', label: 'R' },
];
