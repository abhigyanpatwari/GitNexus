export declare function build<T>(Ctor: new () => T): T;
export function asIs<T>(item: T) { return item; }
export function explicit<T>(item: T): T { return item; }
export declare function load<T>(): T;
export const arrow = <T>(x: T) => x;
export function choose<A, B>(left: A, right: B): B { return right; }
