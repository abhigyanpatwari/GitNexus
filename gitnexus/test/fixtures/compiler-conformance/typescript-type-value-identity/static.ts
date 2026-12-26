class Service {
  static read() { return 1; }
  read() { return 2; }
}
const Reader = Service;
export function throughClass() { return Reader.read(); }
