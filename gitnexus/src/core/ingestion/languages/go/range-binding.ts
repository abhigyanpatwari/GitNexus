import type { ParsedFile, Scope } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import { getGoParser } from './query.js';
import { getTreeSitterBufferSize } from '../../constants.js';
import { parseSourceSafe, ParseTimeoutError } from '../../../tree-sitter/safe-parse.js';
import { logger } from '../../../logger.js';
import { recordGoReceiverCalls } from './receiver-call.js';
import { bindGoIndexCopies } from './index-call-result.js';
import { indexGoDeclarationPackages } from './declaration-packages.js';
import { GoRangeSource } from './range-source.js';

export function populateGoRangeBindings(
  parsedFiles: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
  ctx: {
    readonly model?: SemanticModel;
    readonly fileContents: ReadonlyMap<string, string>;
    readonly treeCache?: { get(filePath: string): unknown };
  },
): void {
  const parser = getGoParser();
  const files = new Map(parsedFiles.map((file) => [file.filePath, file]));
  const modules = new Map<string, Scope>();
  for (const file of parsedFiles) {
    const scope = file.scopes.find((s) => s.kind === 'Module');
    if (scope) modules.set(file.filePath, scope);
  }
  const load = (file: string) => {
    const parsed = files.get(file);
    const module = modules.get(file);
    const source = ctx.fileContents.get(file);
    if (!parsed || !module || source === undefined) return undefined;
    try {
      const cached = ctx.treeCache?.get(file) as ReturnType<typeof parser.parse> | undefined;
      const tree =
        cached ??
        parseSourceSafe(parser, source, undefined, { bufferSize: getTreeSitterBufferSize(source) });
      return { parsed, module, root: tree.rootNode };
    } catch (error) {
      if (!(error instanceof ParseTimeoutError)) throw error;
      logger.warn({ file }, 'go range-binding: parse timed out, skipping file');
      return undefined;
    }
  };
  // Workers cannot transfer native trees. Keep hot declaration files available
  // across loops without retaining a second syntax tree for every Go file.
  const recent = new Map<string, ReturnType<typeof load>>();
  const read = (file: string) => {
    if (recent.has(file)) {
      const doc = recent.get(file);
      recent.delete(file);
      recent.set(file, doc);
      return doc;
    }
    const doc = load(file);
    if (recent.size === 8) recent.delete(recent.keys().next().value);
    recent.set(file, doc);
    return doc;
  };
  // Keep the targets selected by this source file until all its loops finish.
  const declarations = new Map<string, ReturnType<typeof load>>();
  const projection = new GoRangeSource({
    indexes,
    model: ctx.model,
    modules,
    packages: indexGoDeclarationPackages(indexes, modules, ctx.fileContents),
    read,
    declaration(file, parsed) {
      if (!declarations.has(file)) declarations.set(file, parsed ?? read(file));
      return declarations.get(file);
    },
  });
  for (const file of parsedFiles) {
    declarations.clear();
    const doc = read(file.filePath);
    if (!doc) continue;
    const imports = indexes.imports?.statementsAt(doc.module.id) ?? [];
    recordGoReceiverCalls(
      file,
      doc.root,
      new Set(imports.filter((edge) => edge.kind === 'namespace').map((edge) => edge.localName)),
    );
    const clauses = doc.root.descendantsOfType('range_clause');
    bindGoIndexCopies(file, doc.root, indexes);
    if (!clauses.length) continue;
    const scopes = new Map(file.scopes.map((s) => [`${s.range.startLine}:${s.range.startCol}`, s]));
    for (const clause of clauses) {
      const start = clause.parent?.startPosition;
      if (!start) continue;
      const block = scopes.get(`${start.row + 1}:${start.column}`);
      if (block) projection.bind(doc, block, clause);
    }
  }
}
