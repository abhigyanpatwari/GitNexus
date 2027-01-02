function emit() { return 'entry'; }
function* entries() { yield emit(); }
async function* stream() { yield* entries(); }
export async function collect() {
  const items = [];
  for await (const item of stream()) items.push(item);
  return items.at(0)?.toUpperCase() ?? emit();
}
await Promise.resolve();
