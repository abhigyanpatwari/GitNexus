import type { Factory } from './factory';
import { Repo } from './repo';
export function groupedCall(): boolean {
  const Factory = () => new Repo();
  return (Factory)().save();
}
