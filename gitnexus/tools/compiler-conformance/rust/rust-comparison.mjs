import assert from 'node:assert/strict';
import { compareReports, compareStringTuples } from '../compare.mjs';

const CALLABLE_LABELS = new Set(['Function', 'Method', 'Constructor']);

function isRustFile(filePath) {
  return typeof filePath === 'string' && filePath.endsWith('.rs');
}

function declarationKey(filePath, line) {
  return `${filePath}#${line}`;
}

/**
 * Project a GitNexus PipelineResult into the compiler-conformance report format for Rust.
 */
export function rustProductReport(pipeline) {
  const edgeMap = new Map();
  for (const rel of pipeline.graph.relationships) {
    if (rel.type !== 'CALLS') continue;
    const source = pipeline.graph.getNode(rel.sourceId);
    const target = pipeline.graph.getNode(rel.targetId);
    if (!source || !target) continue;
    if (!CALLABLE_LABELS.has(target.label)) continue;
    const sourceFile = source.properties?.filePath;
    const targetFile = target.properties?.filePath;
    const sourceLine = source.properties?.startLine;
    const targetLine = target.properties?.startLine;
    if (
      !isRustFile(sourceFile) ||
      !isRustFile(targetFile) ||
      !Number.isInteger(sourceLine) ||
      !Number.isInteger(targetLine)
    ) {
      continue;
    }
    const from = declarationKey(sourceFile, sourceLine + 1);
    const to = declarationKey(targetFile, targetLine + 1);
    edgeMap.set(JSON.stringify([from, to]), { from, to });
  }

  const edges = [...edgeMap.values()].sort((a, b) =>
    compareStringTuples([a.from, a.to], [b.from, b.to]),
  );

  return {
    producer: 'GitNexus',
    sites: [],
    edges,
  };
}

/**
 * Verify that every declaration observed by rustc is indexed at the same file and 1-based line,
 * and compare call-graph edges via compareReports.
 */
export function compareRustReports(reference, pipeline) {
  const indexedCallables = new Set();
  for (const node of pipeline.graph.iterNodes()) {
    if (!CALLABLE_LABELS.has(node.label)) continue;
    const filePath = node.properties?.filePath;
    const startLine = node.properties?.startLine;
    if (isRustFile(filePath) && Number.isInteger(startLine)) {
      indexedCallables.add(declarationKey(filePath, startLine + 1));
    }
  }

  for (const decl of reference.declarations ?? []) {
    const key = declarationKey(decl.file, decl.line);
    assert.ok(
      indexedCallables.has(key),
      `Missing Rust declaration in GitNexus graph: ${key} (${decl.name})`,
    );
  }

  const actual = rustProductReport(pipeline);
  compareReports(reference, actual);
  return actual;
}
