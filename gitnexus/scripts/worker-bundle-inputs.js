import path from 'node:path';

/** Emit hashes in esbuild's dependency traversal order, independent of parallel onLoad calls. */
export function workerBundleInputs(metafileInputs, capturedHashes, root, dist) {
  const ordered = Object.create(null);
  for (const input of Object.keys(metafileInputs)) {
    const name = path.relative(dist, path.resolve(root, input)).split(path.sep).join('/');
    const hash = capturedHashes.get(name);
    if (hash === undefined) throw new Error(`Worker build did not capture the input ${input}`);
    ordered[name] = hash;
  }
  if (Object.keys(ordered).length !== capturedHashes.size) {
    throw new Error('Worker build captured inputs absent from the esbuild metadata');
  }
  return ordered;
}
