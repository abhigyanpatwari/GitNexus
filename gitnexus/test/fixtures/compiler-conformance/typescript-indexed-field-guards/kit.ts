export class Service {
  ping() {
    return 1;
  }
}
export type Direct = { active: Service; optional?: Service };
export type Alias = Direct;
export type Row<T> = { active: T };
export type Link<T> = Row<T>;
export type Chained<T> = Link<T>;
export type Fixed = Row<Service>;
export interface Ref<T> {
  active: T;
}
export type Other<T> = { active: Service; value: T };
export type ReadonlyRow<T> = { readonly active: T };
export type Optional<T> = { active?: T };
export interface Container {
  active: Service;
}
export type Change = Container;
