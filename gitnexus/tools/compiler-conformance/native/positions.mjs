import assert from 'node:assert/strict';

// Clang and swiftc locate tokens in UTF-8 bytes. Repository reports use
// one-based line numbers and zero-based UTF-16 columns, including tabs.
export function sourcePositions(bytes) {
  const starts = [0];
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 10) starts.push(i + 1);
  }
  return (offset) => {
    assert.ok(
      Number.isSafeInteger(offset) && offset >= 0 && offset <= bytes.length,
      'Invalid compiler byte offset ' + offset,
    );
    assert.ok(
      offset === bytes.length || (bytes[offset] & 0xc0) !== 0x80,
      'Position inside a UTF-8 code point',
    );
    const line = starts.findLastIndex((start) => start <= offset);
    return line + 1 + ':' + bytes.toString('utf8', starts[line], offset).length;
  };
}

// Clang and Swift's LLVM diagnostics use one-based UTF-8 byte columns.
// Require every error to belong to this translation unit and to a known rule.
export function compilerDiagnostics(stderr, file, bytes, identify) {
  const diagnostics = [];
  for (const line of stderr.split('\n')) {
    if (!line.includes('error:')) continue;
    const [source, row, col, message] = line.split(':');
    assert.equal(source, file, line);
    assert.equal(message, ' error', line);
    const reason = identify(line);
    assert.ok(reason, line);
    const column = Number(col);
    const number = Number(row);
    assert.ok(Number.isSafeInteger(number) && number > 0, line);
    assert.ok(Number.isSafeInteger(column) && column > 0, line);
    let offset = 0;
    for (let n = 1; n < number; n++) {
      offset = bytes.indexOf(10, offset) + 1;
      assert.ok(offset, line);
    }
    const end = bytes.indexOf(10, offset);
    offset += column - 1;
    assert.ok(offset <= (end === -1 ? bytes.length : end), line);
    diagnostics.push({ offset, reason });
  }
  return diagnostics;
}

export function diagnosticForCall(diagnostics, start, end, location) {
  const errors = diagnostics.filter(({ offset }) => start <= offset && offset < end);
  assert.equal(errors.length, 1, 'Expected one error at ' + location);
  const error = errors[0];
  assert.ok(!error.used, 'Diagnostic shared by two calls');
  error.used = true;
  return error.reason;
}
