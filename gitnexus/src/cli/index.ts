#!/usr/bin/env node

// Heap re-spawn removed — only analyze.ts needs the 8GB heap (via its own ensureHeap()).
// Removing it from here improves MCP server startup time significantly.

import { enableCompileCache, getCompileCacheDir } from 'node:module';
import { join } from 'node:path';
import { Command, Option } from 'commander';
import { packageVersion } from '../core/package-version.js';
import {
  createAnalyzerLbugLazyAction,
  createLazyAction,
  createLbugLazyAction,
} from './lazy-action.js';
import { EMBEDDING_DIMS_ERROR, normalizeEmbeddingDims } from './embedding-dims.js';
import { IntegerOptionError, parseMemoryBudgetMb } from './int-option.js';
import { registerGroupCommands } from './group.js';
import { localizeCliHelp } from './help-i18n.js';
import { t } from './i18n/index.js';
import { writeCommandBanner } from './command-banner.js';
import { runProcessCliUpdateNotice } from './update-notice.js';
import { memoryAutopilotDisabled } from '../core/ingestion/utils/effective-ram.js';

const program = new Command();

async function enableAnalyzeCompileCache(): Promise<void> {
  // Leave embedded callers, coverage and operator-provided cache settings alone.
  if (
    !import.meta.main ||
    process.env.NODE_V8_COVERAGE ||
    process.env.NODE_DISABLE_COMPILE_CACHE ||
    process.env.NODE_COMPILE_CACHE ||
    getCompileCacheDir()
  )
    return;

  const { defaultCacheDirectory } = await import('../core/analyzer-identity.js');
  const dir = defaultCacheDirectory();
  // Node reports cache failures in the return value. Analysis can proceed without it.
  if (dir) enableCompileCache(join(dir, 'node-compile-cache'));
}

function collectCodingAgents(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), ...value.split(',')];
}

program.name('gitnexus').description('GitNexus local CLI and MCP server').version(packageVersion());

program
  .command('setup')
  .description(
    'One-time setup: configure MCP for Cursor, Claude Code, Antigravity, OpenCode, CodeBuddy, Qoder, Codex, Factory Droid',
  )
  .option(
    '-c, --coding-agent <agents>',
    'Configure only these coding agents (comma-separated or repeatable)',
    collectCodingAgents,
  )
  .action(createLazyAction(() => import('./setup.js'), 'setupCommand'));

program
  .command('uninstall')
  .description(
    'Reverse `setup`: remove GitNexus MCP entries, skills, and hooks from all detected editors',
  )
  .option('-f, --force', 'Apply the changes (default is a dry-run preview)')
  .action(createLazyAction(() => import('./uninstall.js'), 'uninstallCommand'));

program
  .command('auto-sync [action]')
  .description(
    'Control scheduled repository clone/pull and analysis from GITNEXUS_HOME/watch_config.yml',
  )
  .addHelpText('after', () => t('help.autoSync.details'))
  .action(createLazyAction(() => import('./auto-sync.js'), 'autoSyncCommand'));

program
  .command('watch [action]')
  .description(
    'Ambiguous: use `analyze --watch` for local files, or `auto-sync` for scheduled remotes',
  )
  .addHelpText('after', () => t('help.watch.details'))
  .action(createLazyAction(() => import('./watch.js'), 'watchAmbiguousCommand'));

// Baseline of GITNEXUS_EMBEDDING_DIMS captured by the analyze preAction hook
// before it overwrites the var, so the postAction hook can restore it. The
// analyzeCommand env snapshot is taken AFTER this hook runs, so it cannot undo
// the hook's write on its own — without this restore a CLI --embedding-dims
// would leak into a later in-process program.parseAsync (tests / long-running
// hosts). Single-shot CLI exits the process, making the restore a no-op there.
let dimsEnvBaseline: string | undefined;
let dimsEnvCaptured = false;

program
  .command('analyze [path]')
  .description('Index a repository (full analysis)')
  .option('--watch', 'Keep the index current with serialized incremental refreshes')
  .option('--debounce <ms>', 'Watch quiet period before refreshing (default: 300 milliseconds)')
  .option('-f, --force', 'Force graph and FTS rebuild; unchanged parser output may be reused')
  .option(
    '--no-parse-cache',
    'Re-parse every source file instead of replaying cached parser output',
  )
  .option('--repair-fts', 'Repair/rebuild search FTS indexes without full re-analysis')
  .option('--skip-fts', 'Skip FTS extension loading and keyword search indexes')
  .option(
    '--embeddings [limit]',
    'Enable embedding generation for semantic search (off by default). ' +
      'Optional [limit] overrides the 50,000-node safety cap; pass 0 to disable the cap entirely.',
  )
  .option(
    '--source-worktree <path>',
    'Read a linked worktree and publish into the destination branch slot (requires --branch and --index-only)',
  )
  .option(
    '--defer-embeddings',
    'Publish the graph now and run gitnexus embeddings sync later. Above the node limit set by --embeddings <limit>, only embedding generation is skipped. Use --embeddings 0 to disable the limit.',
  )
  .option(
    '--drop-embeddings',
    'Drop existing embeddings on rebuild. By default, an `analyze` without `--embeddings` ' +
      'preserves any embeddings already present in the index.',
  )
  .option(
    '--skills',
    'Generate repo-specific skill files from detected communities ' +
      '(no-op when --index-only is also set).',
  )
  .addOption(
    new Option('--instruction-file <file>', 'Update only the selected instruction file').choices([
      'AGENTS.md',
      'CLAUDE.md',
    ]),
  )
  .option(
    '--skip-agents-md',
    'Skip updating the gitnexus section in AGENTS.md and CLAUDE.md. Does not skip standard skills in .claude/skills or .agents/skills; use --skip-skills for those. Community skills from --skills are unaffected.',
  )
  .option(
    '--pdg',
    'Build the control-flow-graph / PDG substrate (BasicBlock nodes + CFG edges) ' +
      'for supported languages. Opt-in; off by default. (#2081 M1)',
  )
  .option(
    '--default-branch <branch>',
    'Default branch used in the generated regression-compare example (base_ref). ' +
      'Falls back to .gitnexusrc, then auto-detected origin/HEAD, then "main".',
  )
  .option(
    '--branch <name>',
    'Pin the working tree into a dedicated per-branch index slot (multi-branch indexing). ' +
      'Without this flag, analyze always updates the workspace index, which follows the ' +
      'checked-out working tree. Distinct from --default-branch (cosmetic base_ref).',
  )
  .option('--no-stats', 'Omit volatile file/symbol counts from AGENTS.md and CLAUDE.md')
  .option(
    '--self-commit',
    'Auto-commit AGENTS.md/CLAUDE.md changes after analyze (opt-in, off by default). ' +
      'Scoped to only those two files (never `git add -A`); no-ops if neither exists, ' +
      'neither changed, or the repo has no git identity configured.',
  )
  .option(
    '--skip-skills',
    'Skip installing standard GitNexus skill files directly under .claude/skills/ and .agents/skills/. ' +
      'Does not suppress community skills from --skills (those use .claude/skills/gitnexus-area-*). ' +
      'Use --index-only to skip all AI-context file injection.',
  )
  .option('--index-only', 'Pure index mode: skip all file injection (AGENTS.md, CLAUDE.md, skills)')
  .option(
    '--skip-git',
    'Treat the provided path/cwd as the index root and skip parent git-root discovery',
  )
  .option(
    '--name <alias>',
    'Register this repo under a custom name in ~/.gitnexus/registry.json ' +
      '(disambiguates repos whose paths share a basename, e.g. two different .../app folders)',
  )
  .option(
    '--allow-duplicate-name',
    'Register this repo even if another path already uses the same --name alias. ' +
      'Leaves `-r <name>` ambiguous for the two paths; use -r <path> to disambiguate.',
  )
  .option(
    '--share-with <repo>',
    'Join the shared index store of a registered checkout of the same repository ' +
      '(name or path); the remote URL must match. Clones join a sibling clone’s store ' +
      'automatically; this names one explicitly and clears a --no-share opt-out.',
  )
  .option(
    '--no-share',
    'Clones only: leave the shared index store, index into <repo>/.gitnexus again, and stop ' +
      'joining sibling clones automatically until --share-with. To disable sharing for linked worktrees, ' +
      'set GITNEXUS_SHARED_STORE=off. A worktree locked with reason "gitnexus temporary index source" ' +
      'does not trigger automatic sharing by itself.',
  )
  .option('-v, --verbose', 'Enable verbose ingestion warnings (default: false)')
  .option(
    '--max-file-size <kb>',
    'Skip files larger than this (KB). Default: 512. Hard cap: 32768 (tree-sitter limit).',
  )
  .option(
    '--worker-timeout <seconds>',
    'Worker sub-batch idle timeout before retry/fallback. Default: 30.',
  )
  .option(
    '--wal-checkpoint-threshold <bytes>',
    'LadybugDB WAL auto-checkpoint threshold in bytes during analyze ' +
      '(integer >= -1; default: 67108864 = 64 MiB; -1 keeps Ladybug stock ~16 MiB).',
  )
  .option(
    '--memory-budget <mb>',
    'Main-thread V8 heap size in MB for analyze (integer >= 200). Re-runs analyze with ' +
      'exactly this heap, overriding the RAM/cgroup auto-sizer and any --max-old-space-size ' +
      'pin; parse workers keep their own heap caps.',
  )
  .option(
    '--resource-budget <mb>',
    'Total analysis resource budget in MiB, including native pools, workers, model and supervisor.',
  )
  .option(
    '--workers <n>',
    'Parse worker pool size (>=1). Default: cores-1 capped at 16, auto-sized to the repo.',
  )
  .option(
    '--max-processes <n>',
    'Process-detection process cap (positive integer). Replaces the dynamic max(20, round(symbols/10)) formula. Default: dynamic.',
  )
  .option(
    '--max-process-branching <n>',
    'Process-detection per-node branching cap (positive integer). Default: 4.',
  )
  .option(
    '--max-process-trace-depth <n>',
    'Process-detection DFS depth cap (positive integer). Default: 10.',
  )
  .option(
    '--max-entry-point-candidates <n>',
    'Ranked entry-point candidate pool (positive integer). Default: 200. Raise when the warning names this knob; doubling is the usual first raise.',
  )
  .option(
    '--spring-actuator <path>',
    'Import local Spring Boot Actuator JSON snapshots (mappings, beans, conditions, ' +
      'configprops, env). Explicit opt-in; disabled by default.',
  )
  .option(
    '--asyncapi-spec <path>',
    'Read AsyncAPI 3.x documents from this directory or file and resolve broker ' +
      'addresses from them. Explicit opt-in; disabled by default.',
  )
  .option('--embedding-threads <n>', 'Limit local ONNX embedding CPU threads')
  .option('--embedding-batch-size <n>', 'Number of nodes per embedding batch')
  .option('--embedding-sub-batch-size <n>', 'Number of chunks per embedding model call')
  .option('--embedding-device <device>', 'Embedding device: auto, cpu, dml, cuda, or wasm')
  .option(
    '--embedding-base-url <url>',
    'OpenAI-compatible embeddings base URL including the /v1 suffix ' +
      '(e.g. http://10.219.32.29:11434/v1 for Ollama). Overrides GITNEXUS_EMBEDDING_URL.',
  )
  .option(
    '--embedding-model <model>',
    'Embedding model name (e.g. qwen3-embedding:8b). Overrides GITNEXUS_EMBEDDING_MODEL.',
  )
  .option(
    '--embedding-auth-token <token>',
    'Bearer token for the embeddings endpoint (omit for unauthenticated servers like Ollama). ' +
      'Overrides GITNEXUS_EMBEDDING_API_KEY.',
  )
  .option(
    '--embedding-dims <number>',
    'Embedding vector dimensions (positive integer; e.g. 4096 for Qwen3-Embedding-8B). ' +
      'Must match what the index was built with. Overrides GITNEXUS_EMBEDDING_DIMS.',
  )
  .addHelpText('after', () => t('help.analyze.environment'))
  .hook('preAction', (thisCommand: Command) => {
    const analyzeOpts = thisCommand.opts();
    if (analyzeOpts['debounce'] !== undefined && analyzeOpts['watch'] !== true) {
      process.stderr.write('\n  --debounce requires --watch\n\n');
      process.exit(1);
    }
    // Validate --memory-budget here so analyze and --watch both reject a bad
    // value before ensureHeap sizes (and possibly respawns) the heap (#3137).
    const budgetOpt = analyzeOpts['memoryBudget'];
    if (budgetOpt !== undefined) {
      try {
        parseMemoryBudgetMb(String(budgetOpt));
      } catch (error) {
        if (!(error instanceof IntegerOptionError)) throw error;
        process.stderr.write(`\n  ${error.message}\n\n`);
        process.exit(1);
      }
    }
    // ONLY GITNEXUS_EMBEDDING_DIMS must be set here: schema.ts reads it at
    // module-load time during the lazy import('./analyze.js') below (via the
    // static chain analyze.ts → run-analyze.ts → schema.ts), so deferring to
    // analyzeCommandImpl would be too late. URL / MODEL / API_KEY are read
    // lazily at runtime (readConfig), so analyzeCommandImpl is their sole
    // setter — keeping them out of this hook means they fall under the impl's
    // env snapshot/restore and don't leak across in-process invocations.
    const dimsOpt = analyzeOpts['embeddingDims'];
    if (dimsOpt !== undefined) {
      // Validate + normalize BEFORE writing the env var: schema.ts throws on a
      // bad value at module-load, which — on the synchronous program.parse()
      // path, before the analyze fatal-handlers are installed — would surface
      // as a raw unhandled rejection instead of this friendly message.
      const dims = normalizeEmbeddingDims(String(dimsOpt));
      if (dims === null) {
        process.stderr.write(`\n  ${EMBEDDING_DIMS_ERROR}\n\n`);
        process.exit(1);
      }
      dimsEnvBaseline = process.env.GITNEXUS_EMBEDDING_DIMS;
      dimsEnvCaptured = true;
      process.env.GITNEXUS_EMBEDDING_DIMS = dims;
    }
  })
  .hook('postAction', () => {
    // Restore the pre-hook GITNEXUS_EMBEDDING_DIMS so a CLI override doesn't
    // persist into a later program.parseAsync in the same process. (Fires on a
    // microtask after a successful parse; the crash path never reaches here,
    // but the hook validates dims before writing, so there's nothing to undo.)
    if (!dimsEnvCaptured) return;
    dimsEnvCaptured = false;
    if (dimsEnvBaseline === undefined) {
      delete process.env.GITNEXUS_EMBEDDING_DIMS;
    } else {
      process.env.GITNEXUS_EMBEDDING_DIMS = dimsEnvBaseline;
    }
  })
  .action(async (inputPath, options) => {
    await enableAnalyzeCompileCache();
    // The connected continuation only publishes the writer's prepared graph
    // and embeds it. Its analyzer receipt is never used: the graph writer has
    // already finalized provenance. Keep the native check, without repeating
    // the complete analyzer identity snapshot in this separate process.
    // An explicit heap budget without the budget-child marker always re-execs
    // in ensureHeap before runFullAnalysis. Its parent receipt is unused too;
    // the child still captures provenance before importing the analyzer.
    const budgetSupervisor =
      !options.watch &&
      options.memoryBudget !== undefined &&
      process.env.GITNEXUS_HEAP_LIMIT_SOURCE !== 'budget';
    // An unconfigured automatic-heap parent also always re-execs with the
    // admitted old/semi-space flags. Keep conservative capture for custom Node
    // flags, manual heaps, test overrides and every analyzing child.
    const autoSupervisor =
      !options.watch &&
      options.memoryBudget === undefined &&
      process.env.GITNEXUS_ANALYSIS_SUPERVISED !== '1' &&
      process.env.GITNEXUS_ANALYSIS_MANUAL_HEAP !== '1' &&
      !memoryAutopilotDisabled() &&
      process.env.GITNEXUS_TEST_RESPAWN_HEAP_MB === undefined &&
      process.execArgv.length === 0 &&
      !(process.env.NODE_OPTIONS ?? '').trim();
    if (
      budgetSupervisor ||
      autoSupervisor ||
      (process.env.GITNEXUS_ANALYSIS_CONTINUATION === '1' && process.connected)
    ) {
      await createLbugLazyAction(() => import('./analyze.js'), 'analyzeCommand')(
        inputPath,
        options,
      );
      return;
    }
    await createAnalyzerLbugLazyAction(
      () => import('../core/analyzer-identity.js'),
      () => import('./analyze.js'),
      'analyzeOrWatchCommandWithRunnerIdentity',
      import.meta.url,
    )(inputPath, options);
  });

program
  .command('index [path...]')
  .description(
    'Register an existing .gitnexus/ folder into the global registry (no re-analysis needed)',
  )
  .option('-f, --force', 'Register even if index metadata is missing (stats will be empty)')
  .option('--allow-non-git', 'Allow registering folders that are not Git repositories')
  .action(createLazyAction(() => import('./index-repo.js'), 'indexCommand'));

program
  .command('export-index <dir>')
  .description(
    'Export a closed index from a pristine checkout into a portable bundle (graph + meta + manifest)',
  )
  .action(createLbugLazyAction(() => import('./export-index.js'), 'exportIndexCommand'));

program
  .command('import-index <dir>')
  .description(
    "Validate a portable index bundle and replace this checkout's index. If a later step fails, restore the previous graph and metadata",
  )
  .action(createLbugLazyAction(() => import('./import-index.js'), 'importIndexCommand'));

program
  .command('serve')
  .description('Start local HTTP server for web UI connection')
  .option('-p, --port <port>', 'Port number', '4747')
  .option('--host <host>', 'Bind address (default: localhost, use 0.0.0.0 for remote access)')
  .action(createLbugLazyAction(() => import('./serve.js'), 'serveCommand'));

program
  .command('mcp')
  .description(
    'Start MCP server. Default: stdio. Use --http for a remote HTTP server ' +
      '(Streamable HTTP at POST /mcp + legacy SSE at GET /sse, POST /messages).',
  )
  .option('--http', 'Serve MCP over HTTP instead of stdio (for remote clients)')
  .option('-p, --port <port>', 'HTTP port (only with --http). Default: 3000', '3000')
  .option(
    '--host <host>',
    'HTTP bind address (only with --http). Default: 127.0.0.1 (loopback). Use 0.0.0.0 to expose to all interfaces.',
    '127.0.0.1',
  )
  .option(
    '--auth-token <token>',
    "Require this bearer token in the Authorization header (only with --http); may also be set via the GITNEXUS_MCP_AUTH_TOKEN env var, which also enables MCP Bearer auth on gitnexus serve's /api/mcp route. Required for a non-loopback bind (--host 0.0.0.0/::), which otherwise refuses to start.",
  )
  .action(createLbugLazyAction(() => import('./mcp.js'), 'mcpCommand'));

program
  .command('list')
  .description('List all indexed repositories')
  .action(createLazyAction(() => import('./list.js'), 'listCommand'));

program
  .command('status')
  .description('Show index status for the current repo or a registered index')
  .option('-r, --repo <name>', 'Registered repository alias or path (works after checkout removal)')
  .option('--json', 'Emit machine-readable index and analyzer provenance')
  .option('--compact', 'Preview index commit, search capabilities and runner state')
  .addHelpText('after', () => t('help.identityCache.environment'))
  .action(createLazyAction(() => import('./compact-status.js'), 'statusCliCommand'));

program
  .command('doctor')
  .description('Show runtime platform capabilities and embedding configuration')
  .action(createLazyAction(() => import('./doctor.js'), 'doctorCommand'));

program
  .command('update')
  .description('Install the latest published GitNexus globally (`npm i -g gitnexus@<x.y.z>`).')
  .action(createLazyAction(() => import('./update.js'), 'updateCommand'));

const embeddings = program
  .command('embeddings')
  .description(t('help.command.embeddings.description'));

embeddings
  .command('install')
  .description(t('help.command.embeddings.install.description'))
  .option(
    '--cuda',
    "Also download the CUDA GPU binaries (runs onnxruntime-node's NuGet postinstall; " +
      'set GLOBAL_AGENT_HTTPS_PROXY behind a proxy)',
  )
  .option('--force', 'Install into the runtime prefix even when the stack already resolves')
  .action(createLazyAction(() => import('./embeddings.js'), 'embeddingsInstallCommand'));

embeddings
  .command('sync [path]')
  .description(t('help.command.embeddings.sync.description'))
  .option('--branch <name>', 'Select the published index for this branch')
  .option('--generation <id>', 'Sync only this published graph generation')
  .option(
    '--node-limit <n>',
    'Apply the node cap to the pinned deferred generation (0 is unlimited)',
  )
  .addHelpText('after', () => t('help.analyze.environment'))
  .action(createLbugLazyAction(() => import('./embeddings-sync.js'), 'embeddingsSyncCommand'));

program
  .command('clean')
  .description('Delete GitNexus index for current repo')
  .option('-f, --force', 'Skip confirmation prompt')
  .option('--all', 'Clean all indexed repos')
  .option('--branch <name>', 'Delete only the named branch index (not the workspace index)')
  .option('--stale', 'Reclaim leftover branch indexes that are not a live local head')
  .option(
    '--gc',
    'Drop shared-store checkouts no registry entry uses and delete commit graphs nothing references',
  )
  .option(
    '--local-index',
    'Delete the index left in <repo>/.gitnexus after this checkout moved into a shared store',
  )
  .option(
    '--lbug-sidecars',
    'Clean parked LadybugDB recovery sidecars (missing-shadow WAL quarantines and dirty-recovery parks)',
  )
  .action(createLazyAction(() => import('./clean.js'), 'cleanCommand'));

program
  .command('remove <target>')
  .description(
    'Delete the GitNexus index for a registered repo (by alias, name, or absolute path). ' +
      'Unlike `clean`, does not require being inside the repo. Idempotent on unknown targets.',
  )
  .option('-f, --force', 'Skip confirmation prompt')
  .action(createLazyAction(() => import('./remove.js'), 'removeCommand'));

program
  .command('wiki [path]')
  .description('Generate repository wiki from knowledge graph')
  .option('-f, --force', 'Force full regeneration even if up to date')
  .option(
    '--provider <provider>',
    'LLM provider: minimax, anthropic, openai, openrouter, azure, custom, cursor, claude, codex, opencode, or grok (default: minimax)',
  )
  .option('--model <model>', 'LLM model or deployment name (default: MiniMax-M3)')
  .option(
    '--base-url <url>',
    'LLM API base URL. Azure v1: https://{resource}.openai.azure.com/openai/v1',
  )
  .option('--api-key <key>', 'LLM API key or Azure api-key (saved to ~/.gitnexus/config.json)')
  .option(
    '--api-version <version>',
    'Azure api-version query param, e.g. 2024-10-21 (legacy Azure API only)',
  )
  .option('--reasoning-model', 'Enable reasoning mode; MiniMax-M3 uses adaptive thinking')
  .option('--no-reasoning-model', 'Disable reasoning mode; MiniMax-M3 disables thinking')
  .option('--concurrency <n>', 'Parallel LLM calls (default: 3)', '3')
  .option('--timeout <seconds>', 'LLM request timeout in seconds (default: disabled)')
  .option('--retries <n>', 'Max LLM retry attempts per request (default: 3)')
  .option(
    '--max-completion-tokens <n>',
    'Max completion tokens for each LLM request (default: 16384)',
  )
  .option(
    '--context-window <n>',
    'Model context window in tokens; wiki prompts are trimmed to fit (default: 128000)',
  )
  .option(
    '--allow-insecure-connection <host>',
    'Allow exact host(s) for http:// LLM base URLs (comma-separated; HTTPS is preferred)',
  )
  .option('--gist', 'Publish wiki as a public GitHub Gist after generation')
  .option('-v, --verbose', 'Enable verbose output (show LLM commands and responses)')
  .option('--review', 'Stop after grouping to review module structure before generating pages')
  .option(
    '--lang <lang>',
    'Output language for generated documentation (e.g. english, chinese, spanish, japanese)',
  )
  .action(createLbugLazyAction(() => import('./wiki.js'), 'wikiCommand'));

program
  .command('augment <pattern...>')
  .description('Augment search patterns with knowledge graph context (used by hooks)')
  .action(createLbugLazyAction(() => import('./augment.js'), 'augmentCommand'));

program
  .command('publish [path]')
  .description(
    'Notify the understand-quickly registry that this repo has a fresh GitNexus index. ' +
      'Opt-in: requires UNDERSTAND_QUICKLY_TOKEN (fine-grained PAT with ' +
      '`Repository dispatches: write` on looptech-ai/understand-quickly). ' +
      'No-op without the token. See https://github.com/looptech-ai/understand-quickly.',
  )
  .option('--id <owner/repo>', 'Override the registry id (defaults to the origin remote)')
  .option('--skip-git', 'Treat cwd as the repo root and skip parent git-root discovery')
  .action(createLazyAction(() => import('./publish.js'), 'publishCommand'));

// ─── Direct Tool Commands (no MCP overhead) ────────────────────────
// These invoke LocalBackend directly for use in eval, scripts, and CI.

program
  .command('query [search_query]')
  .description('Search the knowledge graph for execution flows related to a concept')
  .option('-q, --query <text>', 'Search query (alias for positional argument)')
  .option('-r, --repo <name>', 'Target repository (omit if only one indexed)')
  .option('--branch <name>', 'Scope to a specific branch index (multi-branch repos)')
  .option('-c, --context <text>', 'Task context to improve ranking')
  .option('-g, --goal <text>', 'What you want to find')
  .option('-l, --limit <n>', 'Max processes, or files with --compact (1–20 files, default 5)')
  .option(
    '--compact',
    'Show one pointer per file (default 5, --limit 1–20). Groups keep full JSON.',
  )
  .option(
    '--content',
    'Include retained symbol source text (reports availability when disabled by retention)',
  )
  .action(createLbugLazyAction(() => import('./tool.js'), 'queryCommand'));

program
  .command('context [name]')
  .description('360-degree view of a code symbol: callers, callees, processes')
  .option('-r, --repo <name>', 'Target repository')
  .option('--branch <name>', 'Scope to a specific branch index (multi-branch repos)')
  .option('-u, --uid <uid>', 'Direct symbol UID (zero-ambiguity lookup)')
  .option('-f, --file <path>', 'File path to disambiguate common names')
  .option('-l, --limit <n>', 'Max callers/callees/processes to return')
  .option('--compact', 'Preview context with omitted counts (default 3 per group)')
  .option(
    '--content',
    'Include retained symbol source text (reports availability when disabled by retention)',
  )
  .action(createLbugLazyAction(() => import('./tool.js'), 'contextCommand'));

program
  .command('impact [target]')
  .description('Blast radius analysis: what breaks if you change a symbol')
  .option('-d, --direction <dir>', 'upstream (dependants) or downstream (dependencies)', 'upstream')
  .option(
    '--mode <mode>',
    'Engine: callgraph (default) or pdg (opt-in, intra-procedural; needs analyze --pdg)',
    'callgraph',
  )
  .option(
    '--line <number>',
    '1-based source line — PDG-only statement anchor (--mode pdg): slice the dependence from the statement at this line and show what depends on it',
  )
  .option('-r, --repo <name>', 'Target repository')
  .option('--branch <name>', 'Scope to a specific branch index (multi-branch repos)')
  .option('-u, --uid <uid>', 'Direct symbol UID (zero-ambiguity lookup)')
  .option('-f, --file <path>', 'File path to disambiguate common names')
  .option(
    '--kind <kind>',
    'Kind filter to disambiguate common names (e.g. Function, Class, Method)',
  )
  .option('--depth <n>', 'Max relationship depth (default: 3)')
  .option('--include-tests', 'Include test files in results')
  .option(
    '-l, --limit <n>',
    'Max symbols per depth level in callgraph mode (default: 30, GITNEXUS_IMPACT_DEFAULT_LIMIT=0 for all); explicit --limit also caps affected processes/modules/routes',
  )
  .option('--offset <n>', 'Skip N symbols per depth level for pagination')
  .option('--summary-only', 'Return counts and risk only, omit symbol list')
  .option(
    '--max-tokens <n>',
    'Fit compact JSON into about N tokens; trim deepest callgraph symbols or fail if required content cannot fit. PDG/group results must fit intact',
  )
  .action(createLbugLazyAction(() => import('./tool.js'), 'impactCommand'));

program
  .command('trace [from] [to]')
  .description(
    'Find the shortest directed path between two symbols (call + class-member edges); each endpoint takes a name or its --from-uid/--to-uid (a lone name always fills from)',
  )
  .option('--from-uid <uid>', 'Source symbol UID (zero-ambiguity)')
  .option('-f, --file <path>', 'Source file path hint (alias for --from-file)')
  .option('--from-file <path>', 'Source file path hint')
  .option('--to-uid <uid>', 'Target symbol UID (zero-ambiguity)')
  .option('--to-file <path>', 'Target file path hint')
  .option('--depth <n>', 'Max path length in hops (default: 10)')
  .option('--include-tests', 'Include test files in results')
  .option('-r, --repo <name>', 'Target repository')
  .option('--branch <name>', 'Scope to a specific branch index')
  .action(createLbugLazyAction(() => import('./tool.js'), 'traceCommand'));

program
  .command('cypher <query>')
  .description('Execute raw Cypher query against the knowledge graph')
  .option('-r, --repo <name>', 'Target repository')
  .option('--branch <name>', 'Scope to a specific branch index (multi-branch repos)')
  .option('-l, --limit <n>', 'Max result rows to return')
  .action(createLbugLazyAction(() => import('./tool.js'), 'cypherCommand'));

program
  .command('detect-changes')
  .alias('detect_changes')
  .description('Map git diff hunks to indexed symbols and affected execution flows')
  .option('-s, --scope <scope>', 'What to analyze: unstaged, staged, all, or compare', 'unstaged')
  .option('-b, --base-ref <ref>', 'Branch/commit for compare scope (e.g. main)')
  .option('-r, --repo <name>', 'Target repository')
  .option('--branch <name>', 'Scope to a specific branch index (multi-branch repos)')
  .option('-l, --limit <n>', 'Max changed symbols to return')
  .action(createLbugLazyAction(() => import('./tool.js'), 'detectChangesCommand'));

program
  .command('check')
  .description('Run structural checks against the indexed graph')
  .option('--cycles', 'Detect circular imports and fail when any are found')
  .option('--json', 'Emit machine-readable JSON')
  .option('-r, --repo <name>', 'Target repository')
  .option('--branch <name>', 'Scope to a specific branch index (multi-branch repos)')
  .action(createLbugLazyAction(() => import('./tool.js'), 'checkCommand'));

// ─── Eval Server (persistent daemon for SWE-bench) ─────────────────

program
  .command('eval-server')
  .description('Start lightweight HTTP server for fast tool calls during evaluation')
  .option('-p, --port <port>', 'Port number', '4848')
  .option(
    '--host <host>',
    'Bind address or resolvable hostname (default: 127.0.0.1; non-loopback requires GITNEXUS_AUTH_TOKEN; hostnames resolve to IPv4)',
  )
  .option('--idle-timeout <seconds>', 'Auto-shutdown after N seconds idle (0 = disabled)', '0')
  .action(createLbugLazyAction(() => import('./eval-server.js'), 'evalServerCommand'));

program.command('__update-check', { hidden: true }).action(async () => {
  const { refresh } = await import('../core/update-check.js');
  await refresh();
});

registerGroupCommands(program);
localizeCliHelp(program);

program.hook('preAction', (_thisCommand, actionCommand) => {
  writeCommandBanner(actionCommand);
});

runProcessCliUpdateNotice(packageVersion());
program.parse(process.argv);
