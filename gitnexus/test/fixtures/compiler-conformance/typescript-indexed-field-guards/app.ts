import {
  Alias,
  Chained,
  Change,
  Direct,
  Fixed,
  Link,
  Optional,
  Other,
  ReadonlyRow,
  Ref,
  Row,
  Service as Imported,
} from './kit.js';
class Service {
  ping() {
    return 2;
  }
}
export function direct(x: Direct['active']) {
  return x.ping();
}
export function selected<T extends Direct['active']>(x: T) {
  return x.ping();
}
export function slot(x: Row<Imported>['active']) {
  return x.ping();
}
export function forwarded(x: Link<Imported>['active']) {
  return x.ping();
}
export function concrete(x: Fixed['active']) {
  return x.ping();
}
export function local(x: Row<Service>['active']) {
  return x.ping();
}
export function shadow<Direct extends { active: Service }>(v: Direct['active']) {
  return v.ping();
}
export function alias(x: Alias['active']) {
  return x.ping();
}
export function chained(x: Chained<Imported>['active']) {
  return x.ping();
}
export function unrelated(x: Other<Service>['active']) {
  return x.ping();
}
export function immutable(x: ReadonlyRow<Imported>['active']) {
  return x.ping();
}
export function ref(x: Ref<Imported>['active']) {
  return x.ping();
}
export function mutable(x: Change['active']) {
  return x.ping();
}
export function optional(x: Direct['optional']) {
  return x?.ping();
}
export function maybe(x: Optional<Imported>['active']) {
  return x?.ping();
}
export function bounded<R extends Ref<Imported>>(x: R['active']) {
  return x.ping();
}
export function multi<A extends { active: Service }, B extends { active: Imported }>(
  x: A['active'],
  y: B['active'],
) {
  return x.ping() + y.ping();
}
export function visible<T extends { active?: Service }>(x: T['active']) {
  return x?.ping();
}
export function forward<T extends Row<Service>>(x: T['active']) {
  return x.ping();
}
type Rebound = Row<Imported>;
export function refBound(x: Rebound['active']) {
  return x.ping();
}
export function nullable(x: Row<Service | undefined>['active']) {
  return x?.ping();
}
export function blocked<Direct extends { active: any }>(x: Direct['active']) {
  return x.ping();
}
export function erased(x: Row<any>['active']) {
  return x.ping();
}
