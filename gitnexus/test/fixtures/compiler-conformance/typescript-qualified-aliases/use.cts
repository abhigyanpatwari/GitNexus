import lib = require('./api.js');
import open = lib.Tools.open;
const named = lib.Tools.open;

export function main() { return lib.read() + open() + lib.Tools.open(); }
export function shadow() {
  const lib = { Tools: { open() { return 7; } } };
  return named() + lib.Tools.open();
}
