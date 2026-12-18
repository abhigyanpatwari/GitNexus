import assert from 'node:assert/strict';

// Source ranges stay distinct until publication. Swift can include the same
// initializer twice (original and type-checked), so require both copies to agree.
export function compilerReport(producer, definitions, calls) {
  const unique = new Map();
  const edges = [];
  for (const { file, start, end, name, from, id } of calls) {
    const destination = definitions.get(id);
    assert.ok(
      destination,
      producer + ' has no source definition for ' + name + ' at ' + file + ':' + start,
    );
    assert.equal(destination.name, name);
    assert.ok(from, 'No enclosing callable for ' + file + ':' + start);
    const key = JSON.stringify([file, start, end]);
    const site = { file, start, end, name, status: 'resolved', target: destination.at };
    if (unique.has(key)) {
      assert.deepEqual(unique.get(key), { site, from }, 'Conflicting calls at ' + key);
      continue;
    }
    unique.set(key, { site, from });
    edges.push({ from, to: destination.at });
  }
  return {
    producer,
    diagnostics: [],
    declarations: [...definitions.values()],
    sites: Array.from(unique.values(), ({ site }) => site),
    edges,
  };
}
