class Service { run(){} }
class Silent { run(){} }
class Promise<T> { run() {} }
class Remote { request(): Promise<Service> { return new Promise(); } }
function load(): Promise<Service> { return new Promise(); }
export async function call(p: Promise<Service>) { (await p).run(); p.run(); }
export async function direct() { (await load()).run(); load().run(); }
export async function method(r:Remote){ (await r.request()).run(); r.request().run(); }
export async function alias(r:Remote){ const result = await r.request(); result.run(); }
