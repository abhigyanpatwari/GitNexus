export function π() { return 1_024; }
export function read() { return /[\p{Letter}]/u.test('é') ? π() : 0xFF; }
export function close() {
  function outer() { return read(); }
  {
    function inner() { return outer(); }
    return inner();
  }
}
