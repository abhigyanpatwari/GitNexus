import { User } from './user';
import { Repo } from './repo';
export class Holder {
  // Initialized as a User, so the runtime object is a User whatever the cast says.
  private owner = new User();
  // Declared as unknown: nothing is known about it, so the cast decides.
  private anything: unknown = null;
  knownField(): boolean {
    return (this.owner as unknown as Repo).save();
  }
  bracketField(): boolean {
    return (this['owner'] as unknown as Repo).save();
  }
  unknownField(): boolean {
    return (this.anything as Repo).save();
  }
}
