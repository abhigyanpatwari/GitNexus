import { compactQueryEn } from './compact-query.js';

export const en = {
  'common.notIndexed': 'No indexed repositories found.',
  'common.runAnalyze': 'Run `gitnexus analyze` in a git repo to index it.',
  'common.runAnalyzeShort': 'Run: gitnexus analyze',
  'common.runForceConfirm': 'Run with --force to confirm deletion.',
  'common.path': 'Path',
  'common.storage': 'Storage',
  'common.deleted': 'Deleted: {{target}}',
  'common.error': 'Error: {{message}}',
  'update.available':
    'GitNexus {{latestVersion}} is available (you are running {{installedVersion}}).',
  'update.current':
    'GitNexus {{installedVersion}} is current or newer than the latest stable version.',
  'update.installing': 'Installing with {{command}}…',
  'update.installed': 'Installed gitnexus@{{version}}. Restart long-running mcp/serve processes.',
  'update.installFailed': 'npm install failed. You can retry: {{command}}',
  'update.installError': 'Could not run npm: {{message}}',
  'update.checkFailed':
    'Could not check for updates (offline, private registry, or the check failed open).',
  'list.title': 'Indexed Repositories ({{count}})',
  'list.indexed': 'Indexed',
  'list.commit': 'Commit',
  'list.branch': 'Branch',
  'list.branchIndexes': 'Branch indexes',
  'list.branchLine': '{{branch}} ({{commit}}, {{indexed}})',
  'list.stats': 'Stats',
  'list.statsValue': '{{files}} files, {{symbols}} symbols, {{edges}} edges',
  'list.clusters': 'Clusters',
  'list.processes': 'Processes',
  'list.unknown': 'unknown',
  'status.sharedStoreShared': 'Shared index: store {{key}}, shared graph for commit {{commit}}',
  'status.sharedStorePrivate':
    'Shared index: store {{key}}, private graph (local changes or a pinned branch index)',
  'status.sharedStoreCloneCow':
    '  Copied copy-on-write: unchanged pages are shared with the commit graph on disk',
  'status.sharedStoreCloneCopy':
    '  Full copy: this filesystem cannot clone copy-on-write (APFS, btrfs and XFS can)',
  'status.legacyLocalIndex':
    'Leftover local index: {{path}} ({{size}}); remove it with `gitnexus clean --local-index --force`',
  'status.notGitRepo': 'Not a git repository.',
  'status.staleKuzu': 'Repository has a stale KuzuDB index from a previous version.',
  'status.rebuildLadybug': 'Run: gitnexus analyze   (rebuilds the index with LadybugDB)',
  'status.repoNotIndexed': 'Repository not indexed.',
  'status.repository': 'Repository',
  'status.indexed': 'Indexed',
  'status.indexedCommit': 'Indexed commit',
  'status.currentCommit': 'Current commit',
  'status.indexRunnerIdentity': 'Indexed analyzer runner identity',
  'status.currentRunnerIdentity': 'Current analyzer runner identity',
  'status.branch': 'Branch',
  'status.detached': '(detached HEAD)',
  'status.workspaceIndexLabel':
    "Workspace index: last analyzed on '{{primary}}' (re-run gitnexus analyze to follow the current branch)",
  'status.status': 'Status',
  'status.indexContentCurrent': 'Index content: matches all {{count}} covered file(s)',
  'status.indexContentDrifted':
    'Index content: {{changed}} changed, {{added}} added, {{deleted}} deleted',
  'status.indexContentMore': '  ...and {{count}} more {{label}}',
  'status.indexContentUnmeasurable':
    'Index content: not comparable ({{reason}}); fell back to the working-tree check',
  'status.indexContentScanFailed':
    'Index content: coverage scan failed; treating the index as stale',
  'status.driftChanged': 'changed',
  'status.driftAdded': 'added',
  'status.driftDeleted': 'deleted',
  'status.upToDate': '✅ up-to-date',
  'status.stale': '⚠️ stale (re-run gitnexus analyze)',
  'clean.deleteAll': 'This will delete GitNexus indexes for {{count}} repo(s):',
  'clean.deletedRepo': 'Deleted: {{name}} ({{storagePath}})',
  'clean.notFoundHere': 'No indexed repository found in this directory.',
  'clean.shared.reclaimed':
    'Shared store: removed {{count}} commit graph(s) no checkout references.',
  'clean.shared.kept':
    'Shared store: kept {{count}} unreferenced commit graph(s) that could not be removed (in use or not writable); run `gitnexus clean --gc` later.',
  'clean.shared.storeRemoved': 'Shared store: removed {{path}} (no checkouts remain).',
  'clean.gc.none': 'No shared stores to collect.',
  'clean.gc.keptMembers':
    'Shared store: kept {{count}} checkout(s) it could not delete; run `gitnexus clean --gc --force` later.',
  'clean.gc.store':
    'Shared store {{path}}: dropped {{members}} checkout(s), removed {{graphs}} commit graph(s).',
  'clean.gc.preview':
    'Shared store {{path}}: would drop {{members}} checkout(s) and remove {{graphs}} commit graph(s).',
  'clean.localIndex.none': 'No leftover local index in this checkout.',
  'clean.localIndex.preview':
    'This will delete the leftover local index at {{path}} ({{size}}). The shared index is not affected.',
  'clean.localIndex.deleted': 'Deleted the leftover local index at {{path}} ({{size}}).',
  'clean.deleteCurrent': 'This will delete the GitNexus index for: {{repoName}}',
  'clean.branchNotIndexed':
    'No indexed branch named "{{branch}}" for this repository. Use `gitnexus clean --stale` to reclaim leftover branch indexes, or `gitnexus list` to see recorded names.',
  'clean.stale.none': 'No leftover branch indexes to reclaim.',
  'clean.stale.preview': 'This will delete {{count}} leftover branch index(es):',
  'clean.stale.item': '{{branch}}  {{reason}}  {{path}}  {{size}}',
  'clean.stale.registryOnlyPath': '(registry only)',
  'clean.stale.headsUnavailable':
    'Could not list local heads; leftover branch indexes were not deleted. Re-run `gitnexus clean --stale` when git is available.',
  'clean.stale.remainingSkipped':
    'Could not list local heads; remaining leftover branch indexes were skipped. Re-run `gitnexus clean --stale` when git is available.',
  'clean.stale.listingFailed':
    'Could not read leftover branch index directories; leftover indexes were not deleted. Check permissions on the branches/ directory and re-run `gitnexus clean --stale`.',
  'clean.stale.probeFailed':
    'Could not inspect leftover branch index path(s); those slots were not deleted.',
  'clean.stale.deleted': 'Deleted leftover branch index: {{branch}}',
  'clean.stale.failed': 'Could not delete leftover branch index "{{branch}}".',
  'clean.stale.skippedLive':
    'Skipped leftover branch index "{{branch}}" — it is a local head again.',
  'clean.stale.reason.refMissing': 'not a local head',
  'clean.stale.reason.diskOnly': 'leftover directory (no registry row)',
  'clean.stale.reason.registryOnly': 'registry row (directory gone)',
  'clean.stale.reason.headsUnavailable': 'could not list local heads',
  'clean.stale.reason.probeFailed': 'could not inspect slot path',
  'clean.stale.reason.listingFailed': 'could not list leftover directories',
  'clean.deleteBranch': 'This will delete the branch index "{{branch}}" at: {{path}}',
  'clean.deletedBranch': 'Deleted branch index: {{branch}}',
  'clean.lbugSidecars.state': 'LadybugDB sidecar state: {{state}}',
  'clean.lbugSidecars.none':
    'No parked LadybugDB recovery sidecars found (missing-shadow WAL quarantines or dirty-recovery parks).',
  'clean.lbugSidecars.preview':
    'This will delete {{count}} parked LadybugDB recovery sidecar(s) (missing-shadow WAL quarantines and dirty-recovery parks):',
  'clean.lbugSidecars.deleted': 'Deleted {{count}} parked LadybugDB recovery sidecar(s).',
  'clean.lbugSidecars.failed':
    'Could not delete {{count}} locked file(s) — stop the process holding them (GitNexus MCP/serve or an antivirus scan) and re-run:',
  'remove.nothingToRemove': 'Nothing to remove: {{message}}',
  'remove.deleteTarget': 'This will delete the GitNexus index for: {{name}}',
  'remove.removed': 'Removed: {{name}}',
  'remove.failed': 'Failed to remove {{name}}: {{message}}',
  'tool.noIndexed': 'GitNexus: No indexed repositories found. Run: gitnexus analyze',
  'tool.usage.query': 'Usage: gitnexus query [search_query]  or  gitnexus query --query <text>',
  ...compactQueryEn,
  'tool.usage.context': 'Usage: gitnexus context <symbol_name> [--uid <uid>] [--file <path>]',
  'tool.usage.impact':
    'Usage: gitnexus impact <symbol_name> [--uid <uid>] [--file <path>] [--kind <kind>] [--direction upstream|downstream]',
  'tool.usage.trace':
    'Usage: gitnexus trace [from] [to] [-f|--file <path>] [--from-file <path>] [--to-file <path>] [--from-uid <uid>] [--to-uid <uid>] [--depth <n>]',
  'tool.usage.cypher': 'Usage: gitnexus cypher <cypher_query>',
  'tool.warn.unknownKind':
    "--kind '{{kind}}' is not a known symbol kind (e.g. Function, Class, Method); it will not narrow the result.",
  'tool.detectChanges.noChanges': 'No changes detected.',
  'tool.detectChanges.noOverlappingSymbols':
    'Diff touched {{files}} file(s) but no indexed symbols overlap those hunks — not a clean tree.',
  'tool.detectChanges.partial':
    'PARTIAL RESULT: changed-symbol or process mapping is incomplete. Do not read this as a clean pre-commit check.',
  'tool.detectChanges.partialCheck':
    'PARTIAL RESULT: change analysis is incomplete. Do not read this as a clean pre-commit check.',
  'tool.detectChanges.keywordCoverage': 'Call compatibility check incomplete: {{examples}}',
  'tool.detectChanges.unmappedSource':
    'No symbols mapped for changed source files: {{files}}. Rebuild the index and inspect the diff; retry alone may not resolve missing or out-of-range symbols.',
  'tool.detectChanges.omittedUntracked':
    'No tracked changes vs HEAD. Scope "all" covers tracked paths only; untracked source files are outside this diff (stage them or review separately): {{files}}.',
  'tool.detectChanges.omittedUntrackedScope':
    'Scope "all" covers tracked paths only; untracked source files are outside this diff (stage them or review separately): {{files}}.',
  'tool.detectChanges.untrackedProbeFailed':
    'Could not list untracked sources (git status failed).',
  'tool.detectChanges.truncated':
    'LISTING CAPPED: one or more result lists were shortened. Counts include all observed results.',
  // The reassurance above is only true on its own. When the run also degraded,
  // `changed_count` was summed from the batches that SUCCEEDED, so it is a floor.
  'tool.detectChanges.truncatedDegraded':
    'LISTING CAPPED: one or more result lists were shortened. The run was incomplete, so the counts are a lower bound.',
  'tool.detectChanges.processCoverageComplete':
    'Process coverage: complete (all recorded process-detection truncation counters are zero).',
  'tool.detectChanges.processCoverageIncomplete':
    'PROCESS COVERAGE INCOMPLETE: process detection hit one or more limits.',
  'tool.detectChanges.processCoverageUnknown':
    'PROCESS COVERAGE UNKNOWN. Wait for any active analysis to finish and retry. If coverage remains unknown, run gitnexus analyze again.',
  'tool.detectChanges.changesSummary': 'Changes: {{files}} files, {{symbols}} symbols',
  'tool.detectChanges.routeConsumers': 'Affected HTTP consumers',
  'tool.detectChanges.affectedProcesses': 'Affected processes: {{count}}',
  'tool.detectChanges.riskLevel': 'Risk level: {{risk}}',
  'tool.detectChanges.unknownRisk': 'unknown',
  'tool.detectChanges.docSections': 'Documentation sections changed: {{count}}',
  'tool.detectChanges.indexedHeadings':
    'This review uses indexed Markdown headings. If you added or moved headings since indexing, run gitnexus analyze --index-only and repeat the review.',
  'tool.detectChanges.incompatibleCalls': 'Incompatible calls:',
  'tool.detectChanges.removedKeyword':
    '  {{file}}:{{line}} — {{name}} no longer accepts keyword {{keyword}}',
  'tool.detectChanges.changedSymbols': 'Changed symbols:',
  'tool.detectChanges.overflowMore': '... and {{count}} more',
  'tool.detectChanges.affectedExecutionFlows': 'Affected execution flows:',
  'tool.detectChanges.steps': '{{count}} steps',
  'tool.detectChanges.steps_one': '{{count}} step',
  'tool.detectChanges.steps_other': '{{count}} steps',
  'tool.detectChanges.changedSteps': 'changed: {{steps}}',
  'serve.walCorruption':
    '\nGitNexus server could not start: the index has a corrupted WAL file.\n  {{suggestion}}\n',
  'serve.portInUse':
    '\nFailed to start GitNexus server:\n  {{message}}\n\n  Port {{port}} is already in use. Either:\n    1. Stop the other process using port {{port}}\n    2. Use a different port: gitnexus serve --port 4748\n',
  'serve.startFailed': '\nFailed to start GitNexus server:\n  {{message}}\n',
  'doctor.title': 'GitNexus Doctor',
  'doctor.runtime': 'Runtime',
  'doctor.capabilities': 'Capabilities',
  'doctor.embeddings': 'Embeddings',
  'doctor.orphanedBranches': 'Orphaned branch indexes',
  'doctor.orphanedBranches.total': 'Total: {{size}}',
  'doctor.orphanedBranches.reclaim': 'Reclaim with: gitnexus clean --stale',
  'doctor.labels.os': 'OS:',
  'doctor.labels.node': 'Node:',
  'doctor.labels.gitnexus': 'GitNexus:',
  'doctor.labels.ladybugdb': 'LadybugDB:',
  'doctor.labels.onnx': 'ONNX:',
  'doctor.labels.graphStore': 'Graph store:',
  'doctor.labels.fullTextSearch': 'Full-text search:',
  'doctor.labels.vectorIndex': 'VECTOR extension:',
  'doctor.labels.semanticMode': 'Semantic support:',
  'doctor.vectorCapability.indexUnverified': 'vector-index capable (repository index not checked)',
  'doctor.vectorCapability.exactScanOnly': 'exact-scan only (VECTOR extension unavailable)',
  'doctor.labels.exactScanLimit': 'Exact scan limit:',
  'doctor.labels.note': 'Note:',
  'doctor.labels.backend': 'Backend:',
  'doctor.labels.device': 'Device:',
  'doctor.labels.threads': 'Threads:',
  'doctor.labels.batch': 'Batch:',
  'doctor.labels.subBatch': 'Sub-batch:',
  'doctor.nodes': '{{count}} nodes',
  'doctor.nodes_one': '{{count}} node',
  'doctor.nodes_other': '{{count}} nodes',
  'doctor.chunks': '{{count}} chunks',
  'doctor.chunks_one': '{{count}} chunk',
  'doctor.chunks_other': '{{count}} chunks',
  'help.title.usage': 'Usage:',
  'help.title.arguments': 'Arguments:',
  'help.title.options': 'Options:',
  'help.title.globalOptions': 'Global Options:',
  'help.title.commands': 'Commands:',
  'help.optionMeta.choices': 'choices',
  'help.optionMeta.default': 'default',
  'help.optionMeta.preset': 'preset',
  'help.optionMeta.env': 'env',
  'help.description.root': 'GitNexus local CLI and MCP server',
  'help.command.help.description': 'display help for command',
  'help.option.help': 'display help for command',
  'help.option.version': 'output the version number',
  'help.command.setup.description':
    'One-time setup: configure MCP for Cursor, Claude Code, Antigravity, OpenCode, CodeBuddy, Qoder, Codex, Factory Droid',
  'help.command.uninstall.description':
    'Reverse `setup`: remove GitNexus MCP entries, skills, and hooks from all detected editors',
  'help.command.autoSync.description':
    'Control scheduled repository clone/pull and analysis from GITNEXUS_HOME/watch_config.yml',
  'help.autoSync.details':
    '\nActions: init, start (default), restart, stop, status, reset\nConfiguration: GITNEXUS_HOME/watch_config.yml\nRuntime files: GITNEXUS_HOME/watch/watch.pid, watch.mutex, watch.owner.json, watch.status.json, auto-sync-state.json\nRecovery: mutexes with verified dead owners are reclaimed automatically; invalid or legacy mutexes fail closed and require manual removal after confirming no watch process is running.\nWrites: GITNEXUS_HOME/watch/project_commit_info.txt\nRemote URLs: SSH or HTTPS URLs on github.com, gitlab.com, and gitee.com are allowed. Other hosts need a top-level allowed_hosts list of exact DNS names. Invalid watch_config.yml skips auto-sync immediately.\nRuns once immediately, then repeats on sync_interval_minutes.',
  'help.command.watch.description':
    'Ambiguous: use `analyze --watch` for local files, or `auto-sync` for scheduled remotes',
  'help.watch.details':
    '\n`gitnexus watch` does not start a watcher.\n  Local working-tree incremental index:  gitnexus analyze --watch\n  Scheduled remote clone/pull + analyze: gitnexus auto-sync start\n',
  'error.watch.ambiguous':
    '`gitnexus watch` is ambiguous.\n  Local working-tree incremental index:  gitnexus analyze --watch\n  Scheduled remote clone/pull + analyze: gitnexus auto-sync start\n',
  'help.command.analyze.description': 'Index a repository (full analysis)',
  'help.command.embeddings.sync.description':
    'Add missing embeddings to an existing index, checkpointing periodically for safe resume',
  'help.command.index.description':
    'Register an existing .gitnexus/ folder into the global registry (no re-analysis needed)',
  'help.command.serve.description': 'Start local HTTP server for web UI connection',
  'help.command.mcp.description':
    'Start MCP server. Default: stdio. Use --http for a remote HTTP server (Streamable HTTP at POST /mcp + legacy SSE at GET /sse, POST /messages).',
  'help.command.list.description': 'List all indexed repositories',
  'help.command.status.description': 'Show index status for current repo',
  'help.command.doctor.description':
    'Show runtime platform capabilities and embedding configuration',
  'help.command.update.description':
    'Install the latest published GitNexus globally (`npm i -g gitnexus@<x.y.z>`).',
  'help.command.embeddings.description': 'Manage the on-demand local embedding runtime',
  'help.command.embeddings.install.description':
    'Install the local embedding stack (@huggingface/transformers + onnxruntime-node) on demand. The stack is not part of a default npm install. CPU installs download only from your configured npm registry — mirrors and proxies apply. `--cuda` additionally runs onnxruntime-node postinstall, which fetches CUDA binaries from NuGet (set GLOBAL_AGENT_HTTPS_PROXY behind a proxy).',
  'help.command.clean.description': 'Delete GitNexus index for current repo',
  'help.command.remove.description':
    'Delete the GitNexus index for a registered repo (by alias, name, or absolute path). Unlike `clean`, does not require being inside the repo. Idempotent on unknown targets.',
  'help.command.wiki.description': 'Generate repository wiki from knowledge graph',
  'help.command.augment.description':
    'Augment a search pattern with knowledge graph context (used by hooks)',
  'help.command.publish.description':
    'Notify the understand-quickly registry that this repo has a fresh GitNexus index. Opt-in: requires UNDERSTAND_QUICKLY_TOKEN (fine-grained PAT with `Repository dispatches: write` on looptech-ai/understand-quickly). No-op without the token. See https://github.com/looptech-ai/understand-quickly.',
  'help.command.query.description':
    'Search the knowledge graph for execution flows related to a concept',
  'help.command.context.description':
    '360-degree view of a code symbol: callers, callees, processes',
  'help.command.impact.description': 'Blast radius analysis: what breaks if you change a symbol',
  'help.command.trace.description':
    'Find the shortest directed path between two symbols (call + class-member edges); each endpoint takes a name or its --from-uid/--to-uid (a lone name always fills from)',
  'help.command.cypher.description': 'Execute raw Cypher query against the knowledge graph',
  'help.command.detectChanges.description':
    'Map git diff hunks to indexed symbols and affected execution flows',
  'help.command.check.description': 'Run structural checks against the indexed graph',
  'help.command.evalServer.description':
    'Start lightweight HTTP server for fast tool calls during evaluation',
  'help.command.group.description': 'Manage repository groups for cross-index impact analysis',
  'help.command.group.create.description': 'Create a new group with template group.yaml',
  'help.command.group.add.description':
    'Add a repo to a group. <groupPath> = hierarchy path (e.g. hr/hiring/backend), <registryName> = name from registry',
  'help.command.group.remove.description': 'Remove a repo from a group',
  'help.command.group.list.description': 'List all groups or details of one',
  'help.command.group.status.description': 'Check staleness of group and repos',
  'help.command.group.sync.description':
    'Sync Contract Registry — extract contracts and build cross-links',
  'help.command.group.impact.description':
    'Cross-repo impact for a symbol in one member repo of a group',
  'help.command.group.query.description': 'Search execution flows across all repos in a group',
  'help.command.group.contracts.description': 'Inspect Contract Registry',
  'help.option.setup.codingAgent':
    'Configure only these coding agents (comma-separated or repeatable)',
  'help.option.analyze.force': 'Force graph and FTS rebuild; unchanged parser output may be reused',
  'help.option.analyze.noParseCache':
    'Re-parse every source file instead of replaying cached parser output',
  'help.option.analyze.repairFts': 'Repair/rebuild search FTS indexes without full re-analysis',
  'help.option.analyze.embeddings':
    'Enable embedding generation for semantic search (off by default). Optional [limit] overrides the 50,000-node safety cap; pass 0 to disable the cap entirely.',
  'help.option.analyze.sourceWorktree':
    'Read a linked worktree and publish into the destination branch slot (requires --branch and --index-only)',
  'help.option.analyze.deferEmbeddings':
    'Publish the graph now and run gitnexus embeddings sync later. Above the node limit set by --embeddings <limit>, only embedding generation is skipped. Use --embeddings 0 to disable the limit.',
  'help.option.analyze.dropEmbeddings':
    'Drop existing embeddings on rebuild. By default, an `analyze` without `--embeddings` preserves any embeddings already present in the index.',
  'help.option.analyze.skills':
    'Generate repo-specific skill files from detected communities (no-op when --index-only is also set).',
  'help.option.analyze.instructionFile':
    'Update only the selected instruction file (AGENTS.md or CLAUDE.md)',
  'help.option.analyze.skipAgentsMd':
    'Skip updating the gitnexus section in AGENTS.md and CLAUDE.md. Does not skip standard skills in .claude/skills or .agents/skills; use --skip-skills for those. Community skills from --skills are unaffected.',
  'help.option.analyze.noStats': 'Omit volatile file/symbol counts from AGENTS.md and CLAUDE.md',
  'help.option.analyze.selfCommit':
    'Auto-commit AGENTS.md/CLAUDE.md changes after analyze (opt-in, off by default). Scoped to only those two files (never `git add -A`); no-ops if neither exists, neither changed, or the repo has no git identity configured.',
  'help.option.analyze.skipSkills':
    'Skip installing standard GitNexus skill files directly under .claude/skills/ and .agents/skills/. Does not suppress community skills from --skills (those use .claude/skills/gitnexus-area-*). Use --index-only to skip all AI-context file injection.',
  'help.option.analyze.indexOnly':
    'Pure index mode: skip all file injection (AGENTS.md, CLAUDE.md, skills)',
  'help.option.skipGit':
    'Treat the provided path/cwd as the index root and skip parent git-root discovery',
  'help.option.analyze.name':
    'Register this repo under a custom name in ~/.gitnexus/registry.json (disambiguates repos whose paths share a basename, e.g. two different .../app folders)',
  'help.option.analyze.allowDuplicateName':
    'Register this repo even if another path already uses the same --name alias. Leaves `-r <name>` ambiguous for the two paths; use -r <path> to disambiguate.',
  'help.option.analyze.shareWith':
    'Join the shared index store of a registered checkout of the same repository (name or path); the remote URL must match. Clones join a sibling clone’s store automatically; this names one explicitly and clears a --no-share opt-out.',
  'help.option.analyze.noShare':
    'Clones only: leave the shared index store, index into <repo>/.gitnexus again, and stop joining sibling clones automatically until --share-with. To disable sharing for linked worktrees, set GITNEXUS_SHARED_STORE=off. A worktree locked with reason "gitnexus temporary index source" does not trigger automatic sharing by itself.',
  'help.option.verbose': 'Enable verbose output',
  'help.option.analyze.maxFileSize':
    'Skip files larger than this (KB). Default: 512. Hard cap: 32768 (tree-sitter limit).',
  'help.option.analyze.workerTimeout':
    'Worker sub-batch idle timeout before retry/fallback. Default: 30.',
  'help.option.analyze.walCheckpointThreshold':
    'LadybugDB WAL auto-checkpoint threshold in bytes during analyze (integer >= -1; default: 67108864 = 64 MiB; -1 keeps Ladybug stock ~16 MiB).',
  'help.option.analyze.memoryBudget':
    'Main-thread V8 heap size in MB for analyze (integer >= 200). Re-runs analyze with exactly this heap, overriding the RAM/cgroup auto-sizer and any --max-old-space-size pin; parse workers keep their own heap caps.',
  'help.option.analyze.resourceBudget':
    'Total analysis resource budget in MiB, including native pools, workers, model and supervisor.',
  'help.option.analyze.workers':
    'Parse worker pool size (>=1). Default: cores-1 capped at 16, auto-sized to the repo.',
  'help.option.analyze.maxProcesses':
    'Process-detection process cap (positive integer). Replaces the dynamic max(20, round(symbols/10)) formula. Default: dynamic.',
  'help.option.analyze.maxProcessBranching':
    'Process-detection per-node branching cap (positive integer). Default: 4.',
  'help.option.analyze.maxProcessTraceDepth':
    'Process-detection DFS depth cap (positive integer). Default: 10.',
  'help.option.analyze.maxEntryPointCandidates':
    'Ranked entry-point candidate pool (positive integer). Default: 200. Raise when the warning names this knob; doubling is the usual first raise.',
  'help.option.analyze.embeddingThreads': 'Limit local ONNX embedding CPU threads',
  'help.option.analyze.embeddingBatchSize': 'Number of nodes per embedding batch',
  'help.option.analyze.embeddingSubBatchSize': 'Number of chunks per embedding model call',
  'help.option.analyze.embeddingDevice': 'Embedding device: auto, cpu, dml, cuda, or wasm',
  'help.option.analyze.watch': 'Keep the index current with serialized incremental refreshes',
  'help.option.analyze.debounce': 'Watch quiet period before refreshing (milliseconds)',
  'help.option.index.force': 'Register even if index metadata is missing (stats will be empty)',
  'help.option.index.allowNonGit': 'Allow registering folders that are not Git repositories',
  'help.option.port': 'Port number',
  'help.option.serve.host': 'Bind address (default: localhost, use 0.0.0.0 for remote access)',
  'help.option.mcp.http': 'Serve MCP over HTTP instead of stdio (for remote clients)',
  'help.option.mcp.host':
    'HTTP bind address (only with --http). Default: 127.0.0.1 (loopback). Use 0.0.0.0 to expose to all interfaces.',
  'help.option.mcp.authToken':
    "Require this bearer token in the Authorization header (only with --http); may also be set via the GITNEXUS_MCP_AUTH_TOKEN env var, which also enables MCP Bearer auth on gitnexus serve's /api/mcp route. Required for a non-loopback bind (--host 0.0.0.0/::), which otherwise refuses to start.",
  'help.option.force.confirmation': 'Skip confirmation prompt',
  'help.option.uninstall.force': 'Apply the changes (default is a dry-run preview)',
  'help.option.clean.all': 'Clean all indexed repos',
  'help.option.clean.branch': 'Delete only the named branch index (not the workspace index)',
  'help.option.clean.lbugSidecars':
    'Clean parked LadybugDB recovery sidecars (missing-shadow WAL quarantines and dirty-recovery parks)',
  'help.option.clean.stale': 'Reclaim leftover branch indexes that are not a live local head',
  'help.option.clean.gc':
    'Drop shared-store checkouts no registry entry uses and delete commit graphs nothing references',
  'help.option.clean.localIndex':
    'Delete the index left in <repo>/.gitnexus after this checkout moved into a shared store',
  'help.option.wiki.force': 'Force full regeneration even if up to date',
  'help.option.wiki.provider':
    'LLM provider: minimax, anthropic, openai, openrouter, azure, custom, cursor, claude, codex, opencode, or grok (default: minimax)',
  'help.option.wiki.model': 'LLM model or deployment name (default: MiniMax-M3)',
  'help.option.wiki.baseUrl':
    'LLM API base URL. Azure v1: https://{resource}.openai.azure.com/openai/v1',
  'help.option.wiki.apiKey': 'LLM API key or Azure api-key (saved to ~/.gitnexus/config.json)',
  'help.option.wiki.apiVersion':
    'Azure api-version query param, e.g. 2024-10-21 (legacy Azure API only)',
  'help.option.wiki.reasoningModel': 'Enable reasoning mode; MiniMax-M3 uses adaptive thinking',
  'help.option.wiki.noReasoningModel': 'Disable reasoning mode; MiniMax-M3 disables thinking',
  'help.option.wiki.concurrency': 'Parallel LLM calls (default: 3)',
  'help.option.wiki.timeout': 'LLM request timeout in seconds (default: disabled)',
  'help.option.wiki.retries': 'Max LLM retry attempts per request (default: 3)',
  'help.option.wiki.maxCompletionTokens':
    'Max completion tokens for each LLM request (default: 16384)',
  'help.option.wiki.contextWindow':
    'Model context window in tokens; wiki prompts are trimmed to fit (default: 128000)',
  'help.option.wiki.allowInsecureConnection':
    'Allow exact host(s) for http:// LLM base URLs (comma-separated; HTTPS is preferred)',
  'help.option.wiki.gist': 'Publish wiki as a public GitHub Gist after generation',
  'help.option.wiki.review':
    'Stop after grouping to review module structure before generating pages',
  'help.option.wiki.lang':
    'Output language for generated documentation (e.g. english, chinese, spanish, japanese)',
  'help.option.publish.id': 'Override the registry id (defaults to the origin remote)',
  'help.option.repo.targetOmitOne': 'Target repository (omit if only one indexed)',
  'help.option.query.expandFiles': 'Expand and rank file pointers (default 5, --limit 1–20)',
  'tool.query.expandOptions':
    '--expand-files requires a single repository, no --content or --compact, and a limit from 1 to 20.',
  'tool.query.expandPartial': 'File expansion incomplete. Showing original query candidates only.',
  'help.option.query.context': 'Task context to improve ranking',
  'help.option.query.goal': 'What you want to find',
  'help.option.query.limit':
    'Max processes, or file pointers for --compact or --expand-files (default: 5)',
  'help.option.content': 'Include full symbol source code',
  'help.option.repo.target': 'Target repository',
  'help.option.branch': 'Scope to a specific branch index (multi-branch repos)',
  'help.option.context.uid': 'Direct symbol UID (zero-ambiguity lookup)',
  'help.option.context.file': 'File path to disambiguate common names',
  'help.option.context.limit': 'Max callers/callees/processes to return',
  'help.option.context.compact':
    'Preview context with omitted counts (default 3 per group). --content takes precedence.',
  'tool.context.full': 'Omit --compact and --limit for full context.',
  'help.option.query.flag': 'Search query (alias for positional argument)',
  'help.option.impact.kind':
    'Kind filter to disambiguate common names (e.g. Function, Class, Method)',
  'help.option.impact.direction': 'upstream (dependants) or downstream (dependencies)',
  'help.option.impact.depth': 'Max relationship depth (default: 3)',
  'help.option.impact.includeTests': 'Include test files in results',
  'help.option.impact.limit':
    'Max symbols per depth level in callgraph mode (default: 30, GITNEXUS_IMPACT_DEFAULT_LIMIT=0 for all); explicit --limit also caps affected processes/modules/routes',
  'help.option.impact.offset': 'Skip N symbols per depth level for pagination',
  'help.option.impact.summaryOnly': 'Return counts and risk only, omit symbol list',
  'help.option.impact.maxTokens':
    'Fit compact JSON into about N tokens; trim deepest callgraph symbols or fail if required content cannot fit. PDG/group results must fit intact',
  'help.option.trace.fromUid': 'Source symbol UID (zero-ambiguity lookup)',
  'help.option.trace.fromFile': 'Source file path to disambiguate common names',
  'help.option.trace.toUid': 'Target symbol UID (zero-ambiguity lookup)',
  'help.option.trace.toFile': 'Target file path to disambiguate common names',
  'help.option.trace.depth': 'Max path length in hops (default: 10)',
  'help.option.trace.includeTests': 'Traverse through test-file symbols (default: false)',
  'help.option.detectChanges.scope': 'What to analyze: unstaged, staged, all, or compare',
  'help.option.detectChanges.baseRef': 'Branch/commit for compare scope (e.g. main)',
  'help.option.detectChanges.limit': 'Max changed symbols to return',
  'help.option.cypher.limit': 'Max result rows to return',
  'help.option.check.cycles': 'Detect circular imports and fail when any are found',
  'help.option.evalServer.host':
    'Bind address or resolvable hostname (default: 127.0.0.1; non-loopback requires GITNEXUS_AUTH_TOKEN; hostnames resolve to IPv4)',
  'help.option.evalServer.idleTimeout': 'Auto-shutdown after N seconds idle (0 = disabled)',
  'help.option.embeddings.sync.branch': 'Select the published index for this branch',
  'help.option.embeddings.sync.generation': 'Sync only this published graph generation',
  'help.option.embeddings.sync.nodeLimit':
    'Apply the node cap to the pinned deferred generation (0 is unlimited)',
  'help.option.embeddings.install.cuda':
    "Also download the CUDA GPU binaries (runs onnxruntime-node's NuGet postinstall; set GLOBAL_AGENT_HTTPS_PROXY behind a proxy)",
  'help.option.embeddings.install.force':
    'Install into the runtime prefix even when the stack already resolves',
  'help.option.group.create.force': 'Overwrite existing group',
  'help.option.group.sync.exactOnly':
    'Skip wildcard service matching; cross-link on exact contract-id match only (manifest links still apply)',
  'help.option.group.sync.verbose': 'Show additional sync diagnostics',
  'help.option.status.json': 'Emit machine-readable index and analyzer provenance',
  'help.option.status.compact':
    'Preview index commit, search capabilities and runner state. --json takes precedence.',
  'status.compact.select':
    'Run gitnexus list, then gitnexus status --compact --repo example using a registered name.',
  'status.compact.full':
    'Run gitnexus status --json inside the checkout for working-tree freshness and provenance.',
  'help.option.json': 'JSON output',
  'help.option.group.impact.target': 'Symbol or file name to analyze',
  'help.option.group.impact.repo':
    'Member path from group.yaml (e.g. app/backend), not the indexed repo name',
  'help.option.group.impact.service': 'Optional monorepo service directory prefix (path filter)',
  'help.option.group.impact.subgroup':
    'Optional prefix limiting which group repos participate in cross fan-out',
  'help.option.group.impact.crossDepth': 'Cross-repository hop depth',
  'help.option.group.impact.minConfidence': 'Minimum relation confidence (0–1)',
  'help.option.group.impact.timeoutMs': 'Phase-1 local impact wall time in milliseconds',
  'help.option.group.query.subgroup': 'Limit search scope',
  'help.option.group.query.limit': 'Max merged results',
  'help.option.group.contracts.type': 'Filter by contract type',
  'help.option.group.contracts.repo': 'Filter by repo',
  'help.option.group.contracts.unmatched': 'Show only unmatched contracts',
  'help.identityCache.environment':
    '\nAnalyzer identity cache:\n  GITNEXUS_ANALYZER_IDENTITY_CACHE_DIR=/absolute/protected/dir\n    Operator-trusted persistent cache for warm cross-process status. The directory must pre-exist, be outside the GitNexus package/build roots, and contain no symlink or junction components. Defaults remain fail-closed on platforms without POSIX ownership APIs.',
  'help.analyze.environment':
    '\nEnvironment variables:\n  GITNEXUS_NO_GITIGNORE=1   Skip .gitignore parsing (still reads .gitnexusignore)\n  GITNEXUS_MAX_FILE_SIZE=N  Override large-file skip threshold (KB). Default 512, max 32768.\n  GITNEXUS_STORAGE_PATH=/absolute/index  Complete external index directory. Preserves the existing configuration semantics and overrides GITNEXUS_STORAGE_ROOT when both are set.\n  GITNEXUS_STORAGE_ROOT=/absolute/root  External index root; each repository uses an isolated <repo-basename>-<canonical-path-hash>/ slot.\n  GITNEXUS_CONTENT_RETENTION=full  Source-text retention profile: full, symbol, or none. Default full.\n  GITNEXUS_ANALYZER_IDENTITY_CACHE_DIR=/absolute/protected/dir  Operator-trusted persistent analyzer identity cache; must pre-exist, be outside package/build roots, and contain no symlink/junction components.\n  GITNEXUS_WORKER_SUB_BATCH_TIMEOUT_MS=N  Worker idle timeout in milliseconds. Default 30000.\n  GITNEXUS_WAL_CHECKPOINT_THRESHOLD=N  LadybugDB WAL auto-checkpoint threshold in bytes (default 67108864 = 64 MiB; -1 keeps Ladybug stock ~16 MiB).\n  GITNEXUS_WORKER_SUB_BATCH_MAX_BYTES=N  Worker job byte budget. Default 8388608.\n  GITNEXUS_WORKER_POOL_SIZE=N  Parse worker count override. Default cores-1 capped at 16.\n  GITNEXUS_PARSE_CHUNK_CONCURRENCY=N  Concurrent in-flight parse chunks. Default 2.\n  GITNEXUS_WORKER_MAX_RESPAWNS_PER_SLOT=N  Max replacement spawns per slot before drop. Default 3.\n  GITNEXUS_WORKER_MAX_CUMULATIVE_TIMEOUT_MS=N  Total retry wall-time per job. Default 5x sub-batch timeout.\n  GITNEXUS_WORKER_CONSECUTIVE_FAILURE_THRESHOLD=N  Per-slot deaths to trip circuit breaker. Default max(3, poolSize).\n  GITNEXUS_WORKER_SHUTDOWN_DRAIN_MS=N  Max wait at pool shutdown for a retired worker still inside native code (terminated at its next safe point instead of aborting the process). Default 30000.\n  GITNEXUS_CPP_CAPTURE_BUDGET_MS=N  Per-file wall-clock budget for C++ capture extraction; on breach the file keeps partial captures with a warning. Default 20000.\n  GITNEXUS_EMBEDDING_THREADS=N  Limit local ONNX CPU threads for --embeddings.\n  GITNEXUS_EMBEDDING_MODEL_ID=id  Local Hugging Face embedding model. Default Snowflake/snowflake-arctic-embed-xs; set GITNEXUS_EMBEDDING_DIMS to its vector size.\n  GITNEXUS_EMBEDDING_RETRY_TIMEOUTS=1  Retry per-attempt HTTP embedding timeouts through GITNEXUS_EMBEDDING_MAX_ATTEMPTS (default off; timeouts stay terminal).\n  GITNEXUS_SEMANTIC_EXACT_SCAN_LIMIT=N  Max embedding chunks for exact-scan fallback. Default 10000.\n  GITNEXUS_VECTOR_MAX_DISTANCE=N  Max accepted semantic/vector cosine distance (0 < N <= 2; higher values clamp to 2). Default 0.6 for CLI/MCP query, 0.5 for standalone semantic search. Tune for your embedding model: higher values can improve recall but may reduce relevance. Set in the query/server environment; no reindex needed.\n  GITNEXUS_MAX_PROCESSES=N  Process-detection process cap (positive integer). Replaces the dynamic max(20, round(symbols/10)) formula. Distinct from query-time IMPACT_MAX_CHUNKS.\n  GITNEXUS_MAX_PROCESS_BRANCHING=N  Process-detection per-node branching cap. Default 4.\n  GITNEXUS_MAX_PROCESS_TRACE_DEPTH=N  Process-detection DFS depth cap. Default 10.\n  GITNEXUS_MAX_ENTRY_POINT_CANDIDATES=N  Ranked entry-point candidate pool. Default 200. Raise when the warning names this knob; doubling is the usual first raise.\n\nCLI flags take precedence over `.gitnexusrc`, which takes precedence over env vars, which take precedence over built-in defaults.\n\nTip: `.gitnexusignore` supports `.gitignore`-style negation. Add e.g.\n     `!__tests__/` to index a directory that is auto-filtered by default (#771).',
} as const;
