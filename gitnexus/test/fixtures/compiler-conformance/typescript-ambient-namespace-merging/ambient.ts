declare namespace Host { interface Item { left: number; } enum Flags { First = 1 } }
declare namespace Host { interface Item { right: number; } enum Flags { Second = 2 } }
export function collect(x: Host.Item, f: Host.Flags) { return x.left + x.right + f; }
declare namespace Parent { namespace Inner { interface Item { left: number; } } }
declare namespace Parent { namespace Inner { interface Item { right: number; } } }
export function nested(x: Parent.Inner.Item) { return x.left+x.right; }
declare namespace Explicit { export interface Item { left: number; } }
declare namespace Explicit { export interface Item { right: number; } }
export function control(x: Explicit.Item) { return x.left + x.right; }
declare namespace Listed { interface Local { first: number } interface Visible { a: number } export { Visible as A } }
declare namespace Listed { interface Local { second: number } interface Visible { b: number } export { Visible as B } }
export function listed(a: Listed.A, b: Listed.B) { return a.a + b.b; }
declare global { interface World { left: number; } }
declare global { interface World { right: number; } }
export function world(x: World) { return x.left + x.right; }
