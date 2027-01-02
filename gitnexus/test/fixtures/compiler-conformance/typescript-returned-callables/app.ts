import { create as factory, construct } from './factory';

export const create = () => {
  return (wrong: string) => wrong;
};

export function invoke() {
  return factory<number>()(2);
}

export function saved() {
  const apply = factory<number>();
  return apply(3);
}

export function declared() {
  const apply = construct<number>();
  return apply(4) + construct<number>()(5);
}
