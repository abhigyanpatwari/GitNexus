export class Task { run() { return 1; } }
export function create(option) { return new Task(); }
export const make = (n = 2) => new Task();
export function again() { create(); return create(); }
