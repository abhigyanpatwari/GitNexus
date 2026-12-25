import { create as factory } from './factory';

export const create = () => {
  return (wrong: string) => wrong;
};

export function invoke() {
  return factory<number>()(2);
}
