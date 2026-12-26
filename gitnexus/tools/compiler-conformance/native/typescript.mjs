import path from 'node:path';
import { NodeFlags, SyntaxKind } from 'typescript/unstable/ast';
import { skipTrivia } from 'typescript/unstable/ast/scanner';

const fieldWrappers = new Set([
  SyntaxKind.ParenthesizedExpression,
  SyntaxKind.AsExpression,
  SyntaxKind.TypeAssertionExpression,
  SyntaxKind.SatisfiesExpression,
  SyntaxKind.NonNullExpression,
]);

function isFunctionValue(node) {
  return node?.kind === SyntaxKind.ArrowFunction || node?.kind === SyntaxKind.FunctionExpression;
}

// checkJs also exposes JSDoc casts and satisfaction checks as expression wrappers.
export function unwrapExpression(value) {
  while (fieldWrappers.has(value?.kind)) value = value.expression;
  return value;
}

// TS1361 and TS1362 point to the erased identifier, including through grouped
// namespace accesses and constructions. Never descend into arguments or keys.
export function invocationBase(expression) {
  let value = unwrapExpression(expression);
  while (
    value.kind === SyntaxKind.PropertyAccessExpression ||
    value.kind === SyntaxKind.ElementAccessExpression ||
    value.kind === SyntaxKind.NewExpression
  )
    value = unwrapExpression(value.expression);
  return value;
}

// A member invocation has its own graph span. A bare invocation can instead
// contribute a site to a caller/target aggregate, even for the same export.
export function isMemberInvocation(node, callee) {
  // Constructors aggregate even when their names are qualified.
  if (node.kind === SyntaxKind.NewExpression) return false;
  const target = callee ?? unwrapExpression(node.tagName ?? node.tag ?? node.expression);
  return (
    target.kind === SyntaxKind.PropertyAccessExpression ||
    target.kind === SyntaxKind.ElementAccessExpression
  );
}

export function isConstVariable(node) {
  return (
    node?.kind === SyntaxKind.VariableDeclaration && (node.parent.flags & NodeFlags.Const) !== 0
  );
}

// Only a compiler-bound variable initialized from another named value
// provides alias evidence. Keep the declaration range for control tests.
export function aliasInvocation(node, project, root) {
  if (node.kind === SyntaxKind.NewExpression) return;
  const target = unwrapExpression(node.tagName ?? node.tag ?? node.expression);
  if (target?.kind !== SyntaxKind.Identifier) return;
  const declaration = project.checker
    .getSymbolAtLocation(target)
    ?.valueDeclaration?.resolve(project);
  if (!isConstVariable(declaration)) return;
  const source = unwrapExpression(declaration.initializer);
  if (
    source?.kind === SyntaxKind.Identifier ||
    source?.kind === SyntaxKind.PropertyAccessExpression ||
    (source?.kind === SyntaxKind.ElementAccessExpression &&
      computedLiteralName(source, project.checker) !== undefined)
  )
    return sourceRange(root, declaration.name);
}

// A call in a field initializer belongs to the containing class member.
export function callableClassField(node) {
  if (!isFunctionValue(node)) return;
  let value = node;
  while (fieldWrappers.has(value.parent?.kind)) value = value.parent;
  const field = value.parent;
  if (field?.kind === SyntaxKind.PropertyDeclaration && field.initializer === value) return field;
}

// A written function type can supply the signature. Only a checker-selected
// class field with its own function initializer supplies an executable target.
export function callableFieldBody(field) {
  if (field?.kind !== SyntaxKind.PropertyDeclaration) return;
  const value = unwrapExpression(field.initializer);
  if (isFunctionValue(value)) return value;
}

// A computed declaration and an element access use the same property key.
// Keep arbitrary expressions distinct from string and number literals.
export function computedLiteralName(node, checker) {
  let key = node.argumentExpression ?? node.expression;
  while (key.kind === SyntaxKind.ParenthesizedExpression) key = key.expression;
  if (
    key.kind === SyntaxKind.PrefixUnaryExpression &&
    key.operand.kind === SyntaxKind.NumericLiteral
  ) {
    // The checker names a declaration, but can leave this[-1] without
    // a symbol. Numeric literal text already has a normalized radix.
    if (node.kind === SyntaxKind.ComputedPropertyName)
      return checker?.getSymbolAtLocation(node)?.name;
    if (key.operator === SyntaxKind.MinusToken) return String(-Number(key.operand.text));
    if (key.operator === SyntaxKind.PlusToken) return key.operand.text;
  }
  if (
    key.kind === SyntaxKind.NumericLiteral ||
    key.kind === SyntaxKind.StringLiteral ||
    key.kind === SyntaxKind.NoSubstitutionTemplateLiteral
  )
    return key.text;
}

// The TypeScript and checkJs reports identify the same property whether
// it declares a method or a function-valued class field.
export function declarationKey(key, checker) {
  if (key?.kind === SyntaxKind.ComputedPropertyName)
    return computedLiteralName(key, checker) ?? key.getText();
  return key?.text ?? key?.getText();
}

export function relative(root, source) {
  return path.relative(root, source.fileName).split(path.sep).join('/');
}

export function startOfDeclaration(node) {
  // Tree-sitter represents export/default wrappers outside the declaration.
  // A method includes modifiers such as override. Its decorators are siblings.
  if (
    node.kind === SyntaxKind.MethodDeclaration ||
    node.kind === SyntaxKind.GetAccessor ||
    node.kind === SyntaxKind.SetAccessor
  ) {
    let start = node.getStart();
    for (const modifier of node.modifiers ?? []) {
      if (modifier.kind !== SyntaxKind.Decorator) break;
      start = skipTrivia(node.getSourceFile().text, modifier.end);
    }
    return start;
  }
  if (
    [
      SyntaxKind.FunctionDeclaration,
      SyntaxKind.ClassDeclaration,
      SyntaxKind.InterfaceDeclaration,
      SyntaxKind.TypeAliasDeclaration,
      SyntaxKind.EnumDeclaration,
    ].includes(node.kind)
  ) {
    const prefix = Array.from(node.modifiers ?? []).filter(
      (modifier) =>
        modifier.kind === SyntaxKind.ExportKeyword ||
        modifier.kind === SyntaxKind.DefaultKeyword ||
        modifier.kind === SyntaxKind.DeclareKeyword,
    );
    if (prefix.length) return skipTrivia(node.getSourceFile().text, prefix.at(-1).end);
  }
  return node.getStart();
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
