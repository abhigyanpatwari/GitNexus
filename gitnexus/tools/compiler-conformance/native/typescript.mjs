import path from 'node:path';
import { NodeFlags, SyntaxKind } from 'typescript/ast';
import { skipTrivia } from 'typescript/ast/scanner';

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

// A constant can name a callable directly or retain the result of a call.
// Keep the declaration range so both cases can be checked independently.
function aliasInvocation(node, project, root, selected) {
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
    // An inline callback selected inside the initializer defines this
    // variable's callable. A separately declared result is an alias.
    (source?.kind === SyntaxKind.CallExpression &&
      (source.getSourceFile().fileName !== selected.getSourceFile().fileName ||
        selected.getStart() < source.getStart() ||
        selected.end > source.end)) ||
    source?.kind === SyntaxKind.PropertyAccessExpression ||
    (source?.kind === SyntaxKind.ElementAccessExpression &&
      computedLiteralName(source, project.checker) !== undefined)
  )
    return sourceRange(root, declaration.name);
}

// Both oracles call this with the declaration selected by the checker.
// A returned value is called at the outer span, even if a bare call to the
// same declaration is aggregated elsewhere in the same caller.
export function invocationEvidence(
  node,
  project,
  root,
  selected,
  callee = unwrapExpression(node.tagName ?? node.tag ?? node.expression),
) {
  if (isMemberInvocation(node, callee)) return { member: true };
  if (node.kind === SyntaxKind.CallExpression && callee.kind === SyntaxKind.CallExpression)
    return { calledResult: sourceRange(root, callee) };
  const alias = aliasInvocation(node, project, root, selected);
  if (alias) return { alias };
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
// field initializer or a single direct return can supply its executable body.
export function callableFieldBody(field) {
  let expression;
  if (field?.kind === SyntaxKind.GetAccessor) {
    const statements = field.body?.statements;
    if (statements?.length !== 1 || statements[0].kind !== SyntaxKind.ReturnStatement) return;
    expression = statements[0].expression;
  } else if (field?.kind === SyntaxKind.PropertyDeclaration) expression = field.initializer;
  const value = unwrapExpression(expression);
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

// Use one graph spelling for a declaration and its literal element calls.
// Checker lookups still use the raw property name from computedLiteralName.
export function declarationKey(key, checker) {
  const access = key?.kind === SyntaxKind.ElementAccessExpression;
  const computed = access || key?.kind === SyntaxKind.ComputedPropertyName;
  const name = computed ? computedLiteralName(key, checker) : key?.text;
  // Graph keys distinguish a literal spelling from a private name or
  // symbol. Only encode strings. An expression or private identifier
  // retains its declaration spelling and exact source position.
  if (name === undefined)
    return access ? '[' + key.argumentExpression.getText() + ']' : key?.getText();
  if (
    (computed || key?.kind === SyntaxKind.StringLiteral) &&
    (name.startsWith('#') || name.startsWith('[Symbol.') || name.startsWith('["'))
  )
    return '[' + JSON.stringify(name) + ']';
  return name;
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
