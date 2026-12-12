import type { Capture, NameClaim } from 'gitnexus-shared';
import { nodeToCapture, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';

function localTypeSpecs(statement: SyntaxNode): readonly SyntaxNode[] {
  let declaration: SyntaxNode | null = statement;
  while (declaration?.type === 'labeled_statement') declaration = declaration.lastNamedChild;
  return declaration?.type === 'type_declaration' ? declaration.namedChildren : [];
}

function scopeNameClaims(scope: SyntaxNode, claims: readonly NameClaim[]): Capture | undefined {
  return claims.length
    ? syntheticCapture('@scope.name-claims', scope, JSON.stringify(claims))
    : undefined;
}

/** Method receiver arguments declare fresh type parameters in the method's scope. */
function receiverParameterNames(receiver: SyntaxNode): SyntaxNode[] {
  const parameter = receiver.namedChildren.find((child) => child.type === 'parameter_declaration');
  let type = parameter?.childForFieldName('type');
  while (type?.type === 'pointer_type' || type?.type === 'parenthesized_type') {
    type = type.firstNamedChild;
  }
  const args = type?.childForFieldName('type_arguments');
  return (args?.namedChildren ?? [])
    .map((arg) => arg.firstNamedChild)
    .filter((name): name is SyntaxNode => name?.type === 'type_identifier');
}

export function goFunctionTypeNameClaims(scope: SyntaxNode): Capture | undefined {
  const receiver = scope.childForFieldName('receiver');
  const names = receiver
    ? receiverParameterNames(receiver)
    : scope
        .childForFieldName('type_parameters')
        ?.namedChildren.flatMap((entry) => entry.childrenForFieldName('name'));
  if (!names) return undefined;
  return scopeNameClaims(
    scope,
    names.map((node) => {
      const { text, range } = nodeToCapture('@scope.name-claims', node);
      return { name: text, kind: 'blocked', range, hoisted: true };
    }),
  );
}

/** Package aliases own their spelling throughout the package, including
 * predeclared names such as int. An alias introduces no new method owner. */
function goPackageTypeAliasClaims(scope: SyntaxNode): Capture | undefined {
  const claims: NameClaim[] = [];
  for (const statement of scope.namedChildren) {
    if (statement.type !== 'type_declaration') continue;
    for (const spec of statement.namedChildren) {
      if (spec.type !== 'type_alias') continue;
      const name = spec.childForFieldName('name'); // Required by the type_alias grammar.
      const { text, range } = nodeToCapture('@scope.name-claims', name);
      claims.push({ name: text, kind: 'blocked', range, hoisted: true });
    }
  }
  return scopeNameClaims(scope, claims);
}

function localTypeName(spec: SyntaxNode): SyntaxNode | null {
  if (spec.type === 'type_spec') {
    // Structs and interfaces already have a declaration in this scope.
    const base = spec.childForFieldName('type')?.type;
    if (base === 'struct_type' || base === 'interface_type') return null;
  } else if (spec.type !== 'type_alias') {
    return null;
  }
  return spec.childForFieldName('name');
}

/** Go spec, Declarations and scope, rule 8: a local type begins at the
 * identifier in its TypeSpec, so its own RHS may recursively name it.
 * Neither lets a package namesake supply the receiver's method set. */
function localGoTypeNameClaims(scope: SyntaxNode): Capture | undefined {
  const statements = scope.namedChildren.find((child) => child.type === 'statement_list');
  if (!statements) return undefined;
  const claims: NameClaim[] = [];
  for (const statement of statements.namedChildren) {
    for (const spec of localTypeSpecs(statement)) {
      const name = localTypeName(spec);
      if (!name) continue;
      const { text, range } = nodeToCapture('@scope.name-claims', name);
      const { startLine, startCol } = range;
      claims.push({
        name: text,
        kind: 'blocked',
        range,
        availableFrom: { startLine, startCol },
        inactive: 'outer',
      });
    }
  }
  return scopeNameClaims(scope, claims);
}

export function addGoTypeNameClaims(grouped: Record<string, Capture>, scope?: SyntaxNode): void {
  if (!scope) return;
  const claims =
    scope.type === 'source_file' ? goPackageTypeAliasClaims(scope) : localGoTypeNameClaims(scope);
  if (claims) grouped[claims.name] = claims;
}
