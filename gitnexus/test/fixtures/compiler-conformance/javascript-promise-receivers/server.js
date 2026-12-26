export class Service { run() {} }
/** @returns {Promise<Service>} */
export async function load() { return new Service(); }
export class Api {
  /** @returns {Promise<Service>} */
  async request() { return new Service(); }
}
