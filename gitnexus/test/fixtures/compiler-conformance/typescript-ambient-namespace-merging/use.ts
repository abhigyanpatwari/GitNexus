import { Library } from './registry.js';
export function read(d: Library.Data, c: Library.Child.Inner) { return d.value+c.first+d.second+c.last; }
