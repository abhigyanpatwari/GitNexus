class PromiseLike<T> {
  run() {}
}

class Decoy {
  run() {}
}

export async function consume(pending: Promise<PromiseLike<Decoy>>) {
  (await pending).run();
  const value = await pending;
  value.run();
}

export async function iter(items: Promise<PromiseLike<Decoy>>[]) {
  for await (const item of items) item.run();
}
