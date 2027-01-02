function select() { return 8; }

export * as class from './owner.js';
export { select as if };
export { branch as import } from './owner.js';
export { direct as 'export' } from './shadow.js';
