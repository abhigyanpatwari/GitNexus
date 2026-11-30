import { User } from './user';
import { Repo } from './repo';
import * as models from './user';

interface Saveable {
  save(): boolean;
}

export function saveUser() {
  const user = new User() satisfies Saveable;
  user.save();
}

export function saveRepo() {
  const repo = (new Repo());
  repo.save();
}

export function saveRepoNestedParens() {
  const repo = ((new Repo()));
  repo.save();
}

export function saveRepoParenSatisfies() {
  const repo = (new Repo() satisfies Saveable);
  repo.save();
}

export function saveUserParenSatisfiesNonNull() {
  const user = (new User() satisfies Saveable)!;
  user.save();
}

export function saveRepoViaParenCast() {
  const repo = (new User() as Repo);
  repo.save();
}

export function saveRepoViaParenDoubleCast() {
  const repo = (new User() as unknown as Repo);
  repo.save();
}

export function saveRepoViaParenCastNonNull() {
  const repo = (new User() as Repo)!;
  repo.save();
}

export function saveUserViaParenAny() {
  const user = (new User() as any);
  user.save();
}

export function saveUserQualified() {
  const user = (new models.User());
  user.save();
}

export function saveUserQualifiedCast() {
  const user = new models.User() as any;
  user.save();
}

export function saveCommentedUser() {
  const user = (/* before value */ ((new User()) satisfies Saveable));
  user.save();
}

export function saveQualifiedTrivia() {
  const user = new models /* namespace */ .User()!;
  user.save();
}

export function saveDeclaredPlainCast() {
  const repo: Repo = new User() as User;
  repo.save();
}

export function saveDeclaredWrappedCast() {
  const repo: Repo = (new User() as User);
  repo.save();
}
