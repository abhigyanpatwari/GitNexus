/**
 * Check selection and parsing for CLI fixes spanning several files.
 * ESLint rules are synchronous, but discovery and config loading are async.
 * This process never lints a file, runs a rule, writes a cache or applies a fix.
 */
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';

interface Check {
  id: string;
  description: string;
  root?: string;
  candidates: string[];
}

// ESLint 9 exposes no public API for the files selected by its CLI. Keep the
// version-specific discovery code here. If the loader changes, the parent
// keeps every diagnostic instead of assuming another file will be fixed.
const fromRoot = createRequire(new URL('../../../eslint.config.mts', import.meta.url));
const eslint = createRequire(fromRoot.resolve('eslint/package.json'));

async function selectedImporters({ id, description, root, candidates }: Check) {
  const args = eslint('./lib/options.js')(true).parse(process.argv);
  if ((!args.fix && !args.fixDryRun) || args.cache || args.stdin) return [];
  if (args.fixType && !args.fixType.includes('problem')) return [];
  const options = await eslint('./lib/shared/translate-cli-options.js')(args, 'flat');
  const helpers = eslint('./lib/eslint/eslint-helpers.js');
  const { WarningService } = eslint('./lib/services/warning-service.js');
  const { VFile } = eslint('./lib/linter/vfile.js');
  const { ParserService } = eslint('./lib/services/parser-service.js');
  const parser = new ParserService();
  const importers = new Set(candidates);
  const warnings = new WarningService();
  const settings = helpers.processOptions(options);
  const loader = helpers.createConfigLoader(
    settings,
    helpers.createDefaultConfigs(options.plugins),
    helpers.createLinter(settings, warnings),
    warnings,
  );
  const files: string[] = await helpers.findFiles({
    ...settings,
    patterns: args._.length ? args._ : ['.'],
    configLoader: loader,
  });
  const result: string[] = [];
  for (const file of files) {
    // Match overrides and ignores on the CLI spelling before resolving symlinks.
    const config = loader.getCachedConfigArrayForFile(file).getConfig(file);
    const rule = config?.rules[id];
    if (!rule?.[0] || config.processor || (args.quiet && rule[0] !== 2)) continue;
    if (
      rule[1]?.root !== root ||
      config.getRuleDefinition(id)?.meta?.docs?.description !== description
    )
      continue;
    const physical = realpathSync.native(file);
    if (!importers.has(physical)) continue;
    // The scanner can accept TypeScript that the configured ESLint parser
    // rejects. In that case the importer never reaches the cycle rule.
    const input = new VFile(file, readFileSync(file, 'utf8'));
    if (parser.parseSync(input, config).ok) result.push(physical);
  }
  return result;
}

const check: Check = JSON.parse(readFileSync(0, 'utf8'));
process.stdout.write(JSON.stringify(await selectedImporters(check)));
