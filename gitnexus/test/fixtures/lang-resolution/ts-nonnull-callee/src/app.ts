import { Svc } from './svc';
import { Repo } from './repo';
import { notify } from './notify';
// A non-null assertion on an optional method of a typed parameter.
export function viaMember(svc: Svc): void {
  svc.onChange!(1);
}
// A non-null assertion on a parenthesized member.
export function viaParens(repo: Repo): void {
  (repo.onChange)!(2);
}
// A non-null assertion on an imported function.
export function viaFree(): void {
  notify!();
}
// A non-null assertion on an optional method of `this`.
export class Widget {
  onChange?(value: number): void {}
  fire(): void {
    this.onChange!(3);
  }
}
