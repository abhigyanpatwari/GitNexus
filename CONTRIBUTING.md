# Contributing to GitNexus

How to propose changes, run checks locally, and open pull requests.

## License

This project uses the [PolyForm Noncommercial License 1.0.0](https://polyformproject.org/licenses/noncommercial/1.0.0/). By contributing, you agree your contributions are licensed under the same terms unless stated otherwise.

## Where to discuss

- **Issues & feature ideas:** use [GitHub Issues](https://github.com/abhigyanpatwari/GitNexus/issues) for the upstream repo, or your fork’s tracker if you work from a fork.
- **Community:** see the Discord link in the root [README.md](README.md).

## Development setup

The `engines` fields require Node.js `^22.18.0 || >=24.11.0` for `gitnexus/` and `^22.12.0 || ^24.0.0 || >=26.0.0` for `gitnexus-web/`. Use `nvm install` to match the local version.

One unit test (`gitnexus/test/unit/publish-rc-guard.test.ts`) also spawns a
real `bash` to exercise the release-subject regex under `nocasematch`
semantics. On Linux and macOS the PATH `bash` is used as-is. On Windows the
test probes Git for Windows' `bash.exe` (both the Program Files and the
per-user install) before falling back to the PATH entry, because the PATH
`bash` is frequently the WSL launcher. The suite skips with an explicit
message when no suitable bash is found; point `GITNEXUS_TEST_BASH` at a
specific executable to override discovery.

1. Clone the repository.
2. **CLI / MCP package:** `cd gitnexus && npm install && npm run build`
   `prepare` / `scripts/build.js` compiles `gitnexus-shared` with
   `node …/typescript/lib/tsc.js` from this package. Do not `npm install` or
   `npm ci` inside `gitnexus-shared/` — that is a second TypeScript 7
   optional-platform install and is not what `setup-gitnexus` does.
3. **Web UI (if needed):** `cd gitnexus-web && npm install`
   If you skipped step 2, compile shared with the web compiler first:
   `cd gitnexus-shared && node ../gitnexus-web/node_modules/typescript/lib/tsc.js`
4. Run tests as described in [TESTING.md](TESTING.md).

The CLI build imports `gitnexus-shared`, so `gitnexus-shared/dist` must exist
before `gitnexus` typecheck. That emit uses a parent package's TypeScript 7
`lib/tsc.js`, matching `setup-gitnexus`, `setup-gitnexus-web`, and Vercel.

### Shared hook runtime

Claude/Codex hooks and the Claude plugin call the package-owned
`gitnexus-hook` entrypoint (`gitnexus/hooks/claude/gitnexus-hook.cjs`). Hook
behavior lives in `claude-hook-runtime.cjs` and its sibling helpers. Edit that
source once; there are no Claude plugin runtime copies or synchronization step.

`gitnexus setup` installs a small launcher that loads the package's entrypoint.
The Claude plugin loads the same entrypoint from an available installation.
When none is available, the launcher obtains the pinned npm package and loads
its hook script, including on versions published before the `gitnexus-hook`
binary existed. Setup records the package version for cache-cleanup recovery;
the plugin reads its version from its manifest.

Recovery records the validated package location for later calls and applies a
retry cooldown after installation failures. The install lock covers recovery;
the package runtime controls concurrent hook execution. Event and repository
filtering stay in that runtime.

The bootstrap has one source in `gitnexus-claude-plugin/hooks/gitnexus-hook.js`.
The normal CLI build packages it for setup automatically. It contains only
package discovery and startup; keep hook behavior in the package runtime.

### Containerized development (optional)

If you prefer an isolated environment with Claude Code, OpenAI Codex CLI, and Cursor CLI pre-installed, open the repo in VS Code with the [Dev Containers extension](https://marketplace.visualstudio.com/items?itemName=ms-vscode-remote.remote-containers) and run **Dev Containers: Reopen in Container**. See [`.devcontainer/README.md`](.devcontainer/README.md) for first-time auth flows and Windows WSL2 setup.

## Branch and pull requests

- Use short-lived branches off the default branch of the repo you are targeting.
- **PR titles require a type, scope and subject.** The `Validate PR title` check runs on every PR. The labeler applies the matching release-note label.
- **PR description:** what changed, why, how to verify (commands), and any risk or rollback notes.

### Pull request titles

Use `<type>(<scope>): <subject>`. Choose a short scope that names the component or language, such as `cli`, `scope-resolution` or `python`. For multiple scopes, use one pair of parentheses, as in `fix(python,swift): resolve inherited methods`. Use a space after the colon and a subject of at least three characters.

Allowed types and the release-notes section each one lands in (defined in `.github/release.yml`):

| Type               | Label applied   | Release-notes section                                        |
| ------------------ | --------------- | ------------------------------------------------------------ |
| `feat`             | `enhancement`   | 🚀 Features                                                  |
| `fix`              | `bug`           | 🐛 Bug Fixes                                                 |
| `perf`             | `performance`   | 🏎️ Performance                                               |
| `refactor`         | `refactor`      | 🔄 Refactoring                                               |
| `test`             | `test`          | 🧪 Tests                                                     |
| `ci`               | `ci`            | 👷 CI/CD                                                     |
| `build` / `deps`   | `dependencies`  | 📦 Dependencies                                              |
| `docs`             | `documentation` | (grouped under Other Changes unless a Docs section is added) |
| `chore` / `revert` | `chore`         | (excluded from release notes)                                |

Append `!` after the scope (e.g. `feat(api)!: drop /v1 endpoint`) or include `BREAKING CHANGE:` in the PR body to flag a breaking change — the labeler then adds the `breaking` label and the 💥 Breaking Changes section is rendered first.

Examples:

```text
feat(web): add smart chat scroll
fix(extractors): resolve silent contract mis-resolution
perf(core): avoid O(n²) traversal in heritage walker
chore(deps): bump vitest to 3.0.0
ci(actions): standardize workflow concurrency
```

Commits within a PR may use any style — only the **merged PR title** shows up in release notes, so that's the one the convention applies to.

The title check runs on open, edit, reopen and every push. Maintainers should allow `pull_request_target` and `issues` for `.github/workflows/labeler.yml` in the repository's Actions policies. To block merges on failure, require **Validate PR title** from **GitHub Actions** in the [main branch ruleset](https://github.com/abhigyanpatwari/GitNexus/rules/16106945).

### Triage labels for PRs and issues

The [labeler](.github/workflows/labeler.yml) runs when you open, edit or reopen a PR or issue. It uses the PR title and changed paths, and checks the paths again after each push. Dependabot keeps its own labels. For issues, the labeler reads the title, the **Area** selection and the summary or feature request. On a blank issue it also reads the opening paragraph.

For example, a `fix(python)` PR changing the Python scope resolver gets `bug` for release notes and four kinds of triage labels.

| Filter | Example | What it identifies |
| --- | --- | --- |
| Area | `area:gitnexus` | Package or part of the repository |
| Layer | `layer:core` | Architectural layer such as the engine, CLI, MCP server or UI |
| Topic | `topic:languages`, `topic:scope-resolution` | Features or subsystems involved |
| Language | `lang:python` | Language provider affected |

If more than four languages match, the labeler keeps `topic:languages` and only adds individual language labels for explicit title scopes.

The [rules and label catalog](.github/scripts/triage-labels.cjs) define the available labels. The workflow creates each label on first use. It respects manual additions and removals, and only removes stale catalog labels last applied by GitHub Actions. Severity, priority and workflow triggers stay under maintainer control.

## Before you open a PR

- [ ] Tests pass for the packages you touched (`gitnexus` and/or `gitnexus-web`).
- [ ] Run `npx tsc --noEmit` in `gitnexus/` and `npx tsc -b --noEmit` in `gitnexus-web/`. Those commands use TypeScript 7. The web app tsconfig lists `lib` `DOM`/`DOM.Iterable` and `jsx: react-jsx` so React/JSX typecheck on 7. Vite/`vitest` keep `@vitejs/plugin-react` with the automatic JSX runtime. Build `gitnexus-shared/dist` first with a parent `lib/tsc.js` (a `gitnexus` install/`npm run build` does this).
- [ ] At the repo root, run `npm ci` and `npm run lint`. ESLint uses `jiti` to load `eslint.config.mts` and the local TypeScript rules. The ESLint parser still needs the TypeScript 5.9 compiler API.
- [ ] Run `npm run typecheck:eslint` to check the config, rules and tests with TypeScript 7. The script selects the `@typescript/native` alias explicitly because both compilers provide `tsc`.
- [ ] Run `node --test eslint-rules/*.test.ts` on Node 22.18+ or `node --experimental-strip-types --test eslint-rules/*.test.ts` on Node 22.12–22.17. The import rules use the [shared scanner](gitnexus/tools/import-graph/), so run `npm ci` in `gitnexus/` too.
- [ ] No secrets, tokens, or machine-specific paths committed.
- [ ] Documentation updated if behavior or public CLI/MCP contract changes.
- [ ] Every new `GITNEXUS_*` environment variable has a row in the **Environment variables** table in [README.md](README.md) — variable, default, effect, and when to tune it.
- [ ] Pre-commit hook runs clean (`.husky/pre-commit` — formatting via lint-staged + typecheck for staged packages; tests run in CI only).

### Fixing a static import cycle

The [cycle rule](eslint-rules/no-static-import-cycle.ts) suggests which import to change. When cycles overlap, it favors shared edges and drops redundant suggestions. Run `npx eslint --fix path/to/file.ts` on the suggested importing file, then lint again to check the saved graph. The rule can remove a bare self-import or bypass a module that only re-exports the destination and the caller, in that order. It keeps imports synchronous.

The fixer and extraction preview follow static dependencies before proposing a change. If the change could reorder or skip startup work, such as a top-level `await` or an unknown package import, they leave the cycle for review.

For a cycle that needs a new module, preview one extraction at a time from the repository root.

```bash
patch=$(mktemp)
(cd gitnexus && node --import tsx tools/import-graph/extract-cycle.ts) > "$patch"
if [ -s "$patch" ]; then
  git apply --check "$patch" && cat "$patch"
fi
```

The preview leaves the checkout untouched. It can move an independent exported function, carry its type imports, and re-export it at the original path. An empty patch means there is no supported extraction. Review the diff for initialization order and side effects before applying it with `git apply "$patch"`. Run the affected tests, typecheck, and lint again. Mutually recursive functions need a design decision.

## Code review

Maintainers may request changes for correctness, tests, performance, or consistency with existing patterns. Keeping diffs focused makes review faster.

### Parser changes and cache compatibility

Parser compatibility is derived automatically from the parser artifacts and
effective options. There is no semantic counter to allocate, reconcile with
the base branch, or regenerate as a checked-in digest. Parallel parser changes
under the same package version produce different identities from their bytes.

The ownership boundary is declared in
`gitnexus/src/core/parse-cache-identity.ts`: ingestion, Tree-sitter, `lib`, graph
helpers, audited support/storage files, the selected worker, shared runtime,
and parser/native/loader dependencies. CFG extraction and the classified COBOL
flow helpers have a separate PDG identity. See
[Architecture](ARCHITECTURE.md#automatic-parse-cache-identity) for the boundary
and publication safeguards. Raw bytes are covered, so formatting or comments
inside these roots can conservatively invalidate caches. Repository docs, UI,
unrelated CLI files, and unrelated dependencies are outside this boundary.

For a parser change:

1. Check that every new import, loader, runtime asset, and effective option is
   covered. A new boundary needs an explicit ownership/classification decision
   and coverage-audit update; a new provider inside an owned root is included
   automatically.
2. Run `npm run build` from `gitnexus/` before validating changed parser facts.
   A source edit invalidates source-mode cache identity immediately, but does
   not compile the selected worker: an old `dist` worker can still emit old
   facts until rebuilt.
3. Verify a real cold parse followed by warm reuse of both worker results and
   durable `ParsedFile` shards, asserting graph facts as well as cache metrics.
   For extraction-only PDG changes, verify ordinary chunks remain reusable.
   Run the focused identity and coverage guards from `gitnexus/`:
   `npm test -- test/unit/parse-cache-identity.test.ts test/unit/parse-cache-input-coverage.test.ts`.
4. Review benchmark golden/fingerprint changes explicitly. Explain changed
   output or pack membership and why the new baseline is intended, then run
   the exact benchmark check. Automatic invalidation does not establish that
   a semantic or performance change is correct.

Graph DDL still has its own automatic `SCHEMA_FINGERPRINT`, and analyzer
freshness still has its runner-identity receipt. Intentional wire-format
versions, including the V8 envelope and receiver-chain codec, retain their
own compatibility rules. Preserve those checks when changing a format.

## SonarQube Cloud and test coverage

GitHub Actions runs the SonarQube Cloud scanner on pushes to `main` and on every pull request, including forks and documentation changes. Sonar's GitHub App publishes **SonarCloud Code Analysis**. CI Gate verifies the project, PR number, and head commit. On PRs targeting the GitNexus default branch, it also verifies that GitHub requires the check from Sonar's app. These lookups use read-only GitHub access. SpotBugs checks the Java conformance tools separately because Sonar analyses them without compiled classes.

The scanner authenticates without a stored token. `SonarSource/sonarqube-auth-action` exchanges the run's OIDC token for an analysis token that Sonar issues for this project and expires after 30 minutes. Do not add a `SONAR_TOKEN` secret. [Secretless analysis](https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/ci-based-analysis/secretless-analysis)

| Workflow                 | Runs on                                 | Role                                                                                           |
| ------------------------ | --------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `sonarqube-analysis.yml` | `pull_request`, `push` to `main`        | Scans branches of this repository and `main`. For a fork it only completes.                    |
| `sonarqube-fork.yml`     | `workflow_run` after the workflow above | Scans a fork's pull request from the default branch, where an OIDC token is available.         |
| `sonarqube.yml`          | called by both                          | The scan job. It reads the analysed revision as data and installs, builds and runs none of it. |

GitHub does not give a fork's `pull_request` run an OIDC token. A fork PR is therefore analysed after its **SonarQube** run completes, which for a first-time contributor is after a maintainer approves the run. `sonarqube-fork.yml` resolves the pull request from `workflow_run.head_repository`, `head_branch` and `head_sha`, skips a head that has moved, and takes `sonar-project.properties` from the default branch. `actions/checkout` refuses fork pull request code in a `workflow_run` job by default; the scan job's checkout sets `allow-unsafe-pr-checkout` for that caller only, which is acceptable because the job never executes what it checks out. The scan fails on a symbolic link that resolves outside the checkout, because the scanner uploads what it reads. A fork PR opened before these workflows reached `main` has no **SonarQube** run yet: it is analysed on its next push, branch update or reopen.

GitHub Actions enforces the selected packages' Vitest thresholds and an 80% changed-code coverage threshold across the instrumented CLI and web sources. PRs publish the available package-relative reports in the **lcov** artifact, including when a threshold fails. Releases publish their reports in **coverage-reports**. Sonar imports no coverage report, and the project's quality gate has no coverage condition.

### Settings outside this repository

1. In SonarQube Cloud, **Automatic Analysis** stays off for the project. Sonar accepts one analysis method per project, and Automatic Analysis runs out of memory on this repository. [GitNexus analysis settings](https://sonarcloud.io/project/analysis_method?id=abhigyanpatwari_GitNexus)
2. A Sonar organization administrator enables **Secretless analysis for GitHub Actions** under Organization settings → Analysis. "Access denied" in the **Authenticate to SonarQube Cloud** step means it is off.
3. The `main` ruleset requires **SonarCloud Code Analysis** with **SonarQube Cloud** as its expected source (GitHub App ID `12526`). This lets GitHub enforce Sonar's result even on a PR that edits CI Gate. The following read-only command prints `true`. [Main branch ruleset](https://github.com/abhigyanpatwari/GitNexus/rules/16106945)

```bash
gh api repos/abhigyanpatwari/GitNexus/rules/branches/main --paginate --slurp |
  jq -e 'any(.[][] | select(.type == "required_status_checks") | .parameters.required_status_checks[];
             .context == "SonarCloud Code Analysis" and .integration_id == 12526)'
```

### Analysis scope

`sonar-project.properties` holds the scope for source files, tests and duplication. A value there replaces the same setting under **Administration → General Settings → Analysis Scope**, so change the file, not the project settings. Both roots are `.` because GitNexus has dedicated test directories and also keeps tests beside production code. Every pattern in `sonar.test.inclusions` is repeated in `sonar.exclusions`, which keeps a file out of the source set once it is a test. A PR from a branch of this repository is scanned with its own copy of the file, so a scope change shows its effect before it merges.

## GitHub Actions — Concurrency Convention

Every workflow under `.github/workflows/` MUST declare a top-level `concurrency:` block using this convention:

- **Group key** starts with `${{ github.workflow }}` so no two workflows can collide on the same group name. The discriminator that follows is chosen per event shape:
  - Branch/tag scope: `${{ github.workflow }}-${{ github.ref }}`
  - Per-PR scope (for `issue_comment`, `pull_request_review*`, `pull_request` meta events): `${{ github.workflow }}-${{ github.event.pull_request.number || github.event.issue.number }}`
  - `workflow_run` scope (e.g. `ci-report.yml`): `${{ github.workflow }}-${{ github.event.workflow_run.pull_requests[0].number || format('{0}/{1}', github.event.workflow_run.head_repository.full_name, github.event.workflow_run.head_branch) }}` — the fork fallback must be stable across reruns (never `workflow_run.id`, which is per-run-unique and defeats serialization).
  - Global single-slot (manual dispatch utilities): `${{ github.workflow }}`
  - **Reusable workflows invoked via `workflow_call`:** do NOT use `${{ github.workflow }}` in the group key — in called-workflow context its evaluation is ambiguous and can resolve to the caller's name, which would deadlock against the caller's own group. Use a hardcoded literal prefix and a `github.event_name`-aware expression that falls through to `github.run_id` for reusable invocations (see `ci.yml` for the canonical form). The approved prefixes are `CI-` (`ci.yml`), `docker-build-push-` (`docker.yml`), and `java-static-analysis-` (`java-static-analysis.yml`). The `check-workflow-concurrency.py` validation script must be updated whenever a new approved literal prefix is added.
  - **Shared EC2 resource:** `gitnexus-skill-evolution.yml` and `release-evaluation.yml` use the exact group `gitnexus-evolution-runner` with `cancel-in-progress: false`. They must serialize startup, paid work and hosted shutdown across both workflows. This exception is limited to those two files.
  - **Merge queue (`merge_group`)**: when this event is added, use `${{ github.workflow }}-${{ github.event.merge_group.head_ref }}` with `cancel-in-progress: false` (every queue entry is a distinct ref; never cancel).
- **`cancel-in-progress` policy:**

  | Event                                    | `cancel-in-progress` | Why                              |
  | ---------------------------------------- | -------------------- | -------------------------------- |
  | `pull_request` CI run                    | `true`               | New push supersedes old run      |
  | Main-branch checks triggered by `push`   | `false`              | Preserve in-progress checks      |
  | Tag push (`v*` publish)                  | `false`              | Never cancel mid-publish         |
  | `workflow_dispatch` (RC on `main`)       | `false`              | Never cancel mid-RC publish      |
  | `workflow_run` (sticky-comment reports)  | `false`              | Serialize, don't race            |
  | Per-PR bot workflows (`@claude`, review) | `false`              | Serialize comments per PR        |
  | PR-meta re-checks (pr-description-check) | `true`               | Cheap, latest wins               |
  | Single-slot utilities (triage sweep)     | `true`               | Latest dispatch supersedes       |

- For workflows that serve multiple events at once (e.g. `ci.yml` handles `pull_request` and `workflow_call`), make `cancel-in-progress` event-aware:

  ```yaml
  concurrency:
    group: ${{ github.workflow }}-${{ github.ref }}
    cancel-in-progress: ${{ github.event_name == 'pull_request' }}
  ```

- When adding a new workflow, copy the concurrency block from an existing workflow of the same event shape.

## CI automation contracts

Two workflows produce machine-readable signals on every PR. Coding agents and humans alike can rely on the names and shapes below — change them with intent.

### `gitnexus/autofix`

`pr-autofix.yml` (untrusted) + `pr-autofix-publish.yml` (trusted) run `prettier --write` and `eslint --fix` against the PR head and surface a single ChatOps button on the PR. Three signals are emitted:

| Surface           | Where                                                                                                                                                                                                                                                                                                   | Notes                                                                  |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Sticky PR comment | Top-level comment with the HTML marker `<!-- gitnexus:pr-autofix-summary -->` and heading `## :sparkles: PR Autofix`. Only posted when there is something to fix; clean PRs stay silent.                                                                                                                | Edit-in-place via marker; one comment per PR.                          |
| Fenced JSON block | Inside the sticky, fenced as `gitnexus-autofix`. Schema `gitnexus.pr-autofix/v2` with fields `state` (`fixes-available`), `pr_number`, `head_sha`, `changed_lines`, `run_id`, and `apply_command` (literal `/autofix`). | Parseable signal — preferred over regexing prose. v1 fields preserved as a superset. |
| Check Run         | Stable name `gitnexus/autofix` on the PR head SHA. Conclusion: `success` (clean) or `neutral` (`fixes-available`). The neutral title is `Autofix available — comment /autofix to apply`.                                                                                                                | Surfaced under PR Checks; readable via `gh pr checks <pr>`.            |

To detect outcome from an agent: `gh pr checks <pr> --json name,conclusion,output | jq '.[] | select(.name == "gitnexus/autofix")'`.

Forks are supported. The untrusted half runs fork code with `permissions: {}` and ships the diff as an artifact; the trusted publish job consumes only the diff (data, not code) and posts the comment + check run.

#### Applying autofix

Comment `/autofix` on the PR (whole-line, no arguments). The `pr-autofix-apply.yml` workflow:

1. Validates the comment body matches `^/autofix\s*$` exactly. Quoted or inline mentions are silently ignored.
2. Validates the commenter has `admin`, `write`, or `maintain` permission on the repo, OR is the PR author. Other commenters get a 👎 reaction and a refusal reply.
3. Locates the most recent successful `pr-autofix.yml` run for the PR's current head SHA, downloads its `autofix` artifact, applies the patch, and pushes a `chore(autofix): ...` commit back to the PR head branch.
4. Reacts ✅ on success, 👎 on stale-patch / push-failure, and posts a short reply with the apply-run URL in either case.

The apply workflow runs from the default branch's copy of the file regardless of where the comment originates — that's the trust anchor. There is no diff-size cap (the apply workflow uses `git apply` + push, not the GitHub review-comment API).

For fork PRs, the push succeeds only when the contributor has **Allow edits by maintainers** enabled on the PR (the default). When they have disabled it, the workflow fails loud with a 👎 reaction and an explanation comment.

Re-invoking `/autofix` after a successful apply is a safe no-op — the workflow detects the already-applied state via `git apply --check --reverse` and reacts ✅ without pushing.

**Sensitive paths.** The apply workflow refuses any patch that touches `.github/` (workflow files, CODEOWNERS, dependabot config). A malicious PR could ship a custom prettier or ESLint config that reformats workflow YAML; if accepted, those edits would be pushed under `contents: write` without human review. Apply formatter changes to files under `.github/` manually in a normal commit so they get the same review every other workflow change gets.

### Native tree-sitter npm packages

The CLI pins and bundles the native `tree-sitter` runtime and its npm grammars.
Several compatible grammars still declare older runtime peer ranges. Root npm
`overrides` do not propagate to consumers, and older npm versions validate bundled
peers against their original ranges even when an override is configured. The
lockfile therefore pins the same nine audited peers to exactly `0.25.1`.
`gitnexus/scripts/prepare-tree-sitter-bundle.cjs` runs during `postinstall`
and `prepack` to keep installed dependency manifests consistent with that lockfile
and the published bundle. It leaves grammar sources unchanged and replaces the
incorrect `linux-arm64` prebuilds in five exact npm releases with audited AArch64
binaries. It also replaces the runtime's `linux-x64` and `linux-arm64` prebuilds,
which upstream built against a libstdc++ newer than Ubuntu 22.04 and Debian 12
provide, with audited rebuilds. It validates package versions, peer ranges,
dependency layouts, and replacement checksums and architecture before writing
manifests or binaries.
The upstream ranges remain in the script only as validation inputs; installed and
published audited manifests require exactly `0.25.1`. See
[`gitnexus/prebuilds/bundled/README.md`](gitnexus/prebuilds/bundled/README.md) for
the affected releases, provenance, and regeneration instructions.

When upgrading these packages, update the exact pins, lockfile, and audited peer
list together. If regenerating the lockfile restores upstream's older peer ranges,
restore the same audited `0.25.1` peer pins before committing it. A runtime upgrade
also needs new runtime prebuild repairs, or a check that upstream's Linux prebuilds
need no more than `GLIBCXX_3.4.29`, before the runtime pin can move. Verify ordinary
`npm ci` and a subsequent `npm install` complete without peer-resolution warnings.
Run the parser, extraction, CFG, and worker tests, then use a real
`npm pack` (including `prepack`) to test a fresh consumer's `npm install`,
`npm ci`, `npm ls`, and a subsequent dependency install. Check native parser
loading on the supported Node.js versions and release platforms. A successful
install in this checkout alone does not verify the published bundle.

### Vendored tree-sitter grammars

`.github/vendored-grammars.json` is the **single source of truth** for the vendored tree-sitter grammar **set** and each grammar's policy `hold` (the ones shipped from `gitnexus/vendor/<name>` rather than installed from npm). It lists each grammar's name, upstream coords (`npm` or `github`), and any `hold`. The monitor resolves upstreams from it; the readiness report keeps its own upstream-drift coords and reads vendored ABIs from `gitnexus/vendor/`. Two workflows read it:

- `grammar-update-monitor.yml` (`.github/scripts/update-vendored-grammars.mjs`) — weekly; opens auto-PRs re-vendoring ABI-compatible upstream updates.
- `tree-sitter-upgrade-readiness.yml` (`.github/scripts/check-tree-sitter-upgrade-readiness.py`) — daily; renders the tree-sitter compatibility-workarounds report (pack-time peer patches, intentional pins, vendored holds; issue #858), reading each vendored grammar's ABI from `gitnexus/vendor/<name>/src/parser.c`.

Sharing the manifest keeps the two aligned: a consistency-guard test asserts the manifest set equals the `gitnexus/vendor/tree-sitter-*` directories. **When you vendor a new grammar (or remove one), update `.github/vendored-grammars.json` in the same change** — otherwise that guard fails CI and the readiness report regresses to `?` placeholders.

## AI-assisted contributions

If you use coding agents, follow project context files (e.g. `AGENTS.md`, `CLAUDE.md`) and avoid drive-by refactors unrelated to the issue. Prefer incremental, test-backed changes.

## Releases

One workflow ships `gitnexus` to npm — `.github/workflows/publish.yml`. It
routes between two modes based on the triggering event:

- **Stable mode** — triggered by pushing any `v<X.Y.Z>` tag (no `-rc.*`
  suffix; RC tags are excluded at trigger via a negative glob). Publishes to
  the `latest` dist-tag with a changelog-backed GitHub release. Maintainers
  are expected to tag from `main` as a convention; the workflow itself does
  not enforce branch reachability. After npm and the GitHub release succeed,
  Publish builds the stable Docker images from the same tagged commit. Before
  cutting a stable release, keep `gitnexus/package.json`,
  `gitnexus-claude-plugin/.claude-plugin/plugin.json`,
  `.claude-plugin/marketplace.json`,
  `gitnexus-claude-plugin/.codex-plugin/plugin.json`,
  `.agents/plugins/marketplace.json`, and the matching `CHANGELOG.md` entry in
  lockstep — the always-on `gitnexus` unit suite now fails if those manifest
  versions drift. Stable publication also requires paired agent evidence for
  the exact tagged commit: run **Release evaluation** from `main` with
  `candidate_ref` set to the full commit SHA, confirm the run started and
  passed, and push the tag within seven days. Without that evidence, npm and
  Docker publication fail. See `eval/workflow_bench/README.md` § Release
  evaluation.
- **Release-candidate mode** — request an RC from the current `main` commit
  with `gh workflow run publish.yml --ref main`, or choose **Actions → Publish →
  Run workflow** and select `main`. Publish runs the release CI matrix before
  publishing `X.Y.Z-rc.N` to npm's `rc` dist-tag and creating a GitHub prerelease.
  - The default `bump: auto` continues the active RC cycle. It selects the
    highest `X.Y.Z` above `latest` with `X.Y.Z-rc.*` versions in the registry.
    If there is no active cycle, it patch-bumps from `latest`. An explicit
    `bump: patch|minor|major` resets the cycle from `latest`.
  - `N` is auto-incremented against existing `X.Y.Z-rc.*` entries on the
    registry and `vX.Y.Z-rc.*` Git tags, so delayed npm visibility cannot
    reuse an allocated version. First rc for a given base is `rc.1`.
  - The RC is gated by CI, including the fixed-answer tool-accuracy check
    (`gitnexus/bench/tool-accuracy/`); its report is attached to every
    release. RCs do not wait for a paid agent evaluation.
  - After the npm publish succeeds, the workflow calls `docker.yml` as a
    reusable workflow to build and push the corresponding RC Docker images
    (e.g. `ghcr.io/abhigyanpatwari/gitnexus:1.7.0-rc.1`, mirrored to
    `docker.io/akonlabs/gitnexus:1.7.0-rc.1`). The images are signed
    with Cosign; the OIDC identity is `docker.yml@refs/heads/main` (the
    caller's ref — see README.md § Docker for the verify command).

  Idempotency: the workflow pushes an `rc/<HEAD_SHA>` marker tag and a
  `v<RC>` release tag **atomically, before** calling `npm publish`. The
  RC guard refuses to re-run once the marker exists, so a post-publish
  failure will not mint a duplicate rc for the same commit. The `v<RC>`
  tag points at a detached release commit whose `package.json` matches
  the npm tarball exactly (traceable releases). The RC tag is excluded
  from this workflow's `push: tags:` filter, so it does **not** re-trigger
  publishing — preventing the double-publish failure mode tracked in #1609.
  Recovery after a partial failure: the workflow's `if: failure()` cleanup
  step in the `publish` job auto-deletes the v-tag and marker on most
  post-publish failures, so the typical retry is just:

  ```bash
  gh workflow run publish.yml --ref main -f force=true
  ```

  If auto-cleanup didn't run (e.g. the cleanup step itself failed, or the
  failure happened in the route/rc-guard phase before the marker was
  pushed), manual cleanup is:

  ```bash
  git push --delete origin rc/<HEAD_SHA> v<RC>
  # then redispatch with force: true
  ```

  **Release PRs.** Use `chore(release): v1.2.3`. By default, the RC guard
  skips a manual request when the selected `main` commit matches this format
  or the legacy `chore: release v1.2.3`. It ignores case and accepts an
  optional squash-merge ` (#NNNN)` suffix. The `release` label on a
  squash-merged PR also triggers the skip. An explicit `force: true` or
  `bump: patch|minor|major` request still proceeds.

  **Docker-only partial failure:** if `publish` succeeds (npm tarball + tags
  are live) but the `docker` job subsequently fails (e.g. GHCR flakiness),
  the npm RC is already published and the `rc/<HEAD_SHA>` marker is in place.
  Recovery without cutting a new RC:

  ```bash
  # Re-run only the failed docker job from the original workflow run:
  gh run rerun <run-id> --failed
  ```

  Find the RC run ID via `gh run list --workflow=publish.yml --event workflow_dispatch --branch main`.
  For a stable release, rerun the failed Docker job from the tag's Publish run.
  A direct manual Docker dispatch performs a dry run.

  **GitHub Release transient failure** (npm publish succeeded, Release step
  failed): the npm artifact is live but no GitHub Release page exists.
  Recover by either re-running the failed job (`gh run rerun <run-id> --failed`),
  or creating the Release manually:

  ```bash
  gh release create v<RC> --prerelease --generate-notes        # RC
  gh release create v<X.Y.Z> --notes-file gitnexus/CHANGELOG.md # stable
  ```

The rc workflow never moves `latest`. To verify after a change, inspect dist-tags:

```bash
npm view gitnexus dist-tags
```
