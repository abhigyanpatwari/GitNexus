export class Service { run() {} }
export async function load(): Promise<Service> { return new Service(); }
export class Api {
  async request(): Promise<Service> { return new Service(); }
}
