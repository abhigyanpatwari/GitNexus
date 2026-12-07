import { Other } from './other';
import { User } from './user';
import { Repo } from './repo';
// `as` cast on an untyped value: the cast names the receiver's type.
export function viaAs(x: unknown): boolean {
  return (x as User).save();
}
// Angle-bracket assertion.
export function viaAngle(x: unknown): boolean {
  return (<Repo>x).save();
}
// Optional call on a cast receiver.
export function viaOptional(x: unknown): boolean | undefined {
  return (x as User)?.save();
}
// Double cast: the outermost target wins.
export function viaDouble(x: unknown): boolean {
  return ((x as unknown) as Repo).save();
}
// The cast narrows a declared type: the call goes to Repo.save, not User.save.
export function narrowed(u: User): boolean {
  return (u as unknown as Repo).save();
}
// A cast to a type the index cannot find resolves nothing, rather than guessing
// from the declared type of the operand.
export function unresolvedTarget(u: User): boolean {
  return (u as Missing).save();
}
export function typeParameter<T>(u: User): boolean {
  return (u as T).save();
}
// A receiver known to be constructed as User stays a User: the assertion does not
// change the runtime object.
export function knownConstruction(): boolean {
  const u = new User();
  return (u as unknown as Repo).save();
}
// An inline construction stays what it was constructed as. Other.save is declared
// so a wrong edge to it is visible.
export function inlineConstruction(): boolean {
  return (new Repo() as unknown as Other).save();
}
// A comment inside the construction does not change what was constructed.
export function commentedConstruction(): boolean {
  return (new /* chosen */ Repo() as unknown as Other).save();
}
// At the bound on stacked assertions the value underneath is still seen.
export function atCastBound(): boolean {
  const u = new User();
  return (
    u as unknown as unknown as unknown as unknown as unknown as unknown as unknown as unknown as Repo
  ).save();
}
// Past the bound it is not, so the outermost assertion must not decide the receiver.
export function pastCastBound(): boolean {
  const u = new User();
  return (
    u as unknown as unknown as unknown as unknown as unknown as unknown as unknown as unknown as unknown as Repo
  ).save();
}
