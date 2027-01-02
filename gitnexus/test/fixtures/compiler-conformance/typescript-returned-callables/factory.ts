export const create = <T>() => {
  return (value: T) => value /* keep the inferred generic signature */;
};

export const local = create<number>()(1);

export function construct<T>() {
  return function apply(value: T) { return value; };
}
