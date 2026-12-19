import path from 'node:path';

export function relative(root, source) {
  return path.relative(root, source.fileName).split(path.sep).join('/');
}

// Both conformance reports use one-based lines and zero-based UTF-16 columns.
export function position(source, offset) {
  const { line, character } = source.getLineAndCharacterOfPosition(offset);
  return line + 1 + ':' + character;
}

export function sourceRange(root, node) {
  const file = node.getSourceFile();
  return {
    file: relative(root, file),
    start: position(file, node.getStart()),
    end: position(file, node.end),
  };
}

export function programDiagnostics(program) {
  return [
    ...program.getConfigFileParsingDiagnostics(),
    ...program.getProgramDiagnostics(),
    ...program.getGlobalDiagnostics(),
    ...program.getSyntacticDiagnostics(),
    ...program.getSemanticDiagnostics(),
  ];
}

export function diagnosticKey(root, source, { pos, code }) {
  return relative(root, source) + ':' + position(source, pos) + ' TS' + code;
}
