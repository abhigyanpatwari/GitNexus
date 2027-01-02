class Service {
  run() {}
}

export async function use(pending: Promise<PromiseLike<Service>>) {
  (await pending).run();
  const value = await pending;
  value.run();
}
