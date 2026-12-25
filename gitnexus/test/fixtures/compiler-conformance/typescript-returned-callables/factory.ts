export const create = <T>() => {
  return (value: T) => value /* keep the inferred generic signature */;
};

export const local = create<number>()(1);
