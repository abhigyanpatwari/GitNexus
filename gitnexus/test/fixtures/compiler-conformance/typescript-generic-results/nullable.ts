class Box<T> {
  read() {}
}

export function nullable(
  item: Box<number | string> | undefined,
  wrapped: null | Box<Box<number | string>>,
  quoted: Box<'a|b'> | null,
) {
  item?.read();
  wrapped?.read();
  quoted?.read();
}
