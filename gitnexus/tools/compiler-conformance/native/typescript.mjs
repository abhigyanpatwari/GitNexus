import path from 'node:path';
import { SyntaxKind } from 'typescript/unstable/ast';

// The compiler binds a call to the function expression. Publication identifies
// its class member separately, without moving the selected signature's range.
export function callableClassField(node) {
  if (node.kind !== SyntaxKind.ArrowFunction && node.kind !== SyntaxKind.FunctionExpression) return;
  let value = node;
  while (
    [
      SyntaxKind.ParenthesizedExpression,
      SyntaxKind.AsExpression,
      SyntaxKind.SatisfiesExpression,
      SyntaxKind.NonNullExpression,
    ].includes(value.parent?.kind)
  )
    value = value.parent;
  const field = value.parent;
  if (field?.kind === SyntaxKind.PropertyDeclaration && field.initializer === value) return field;
}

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
