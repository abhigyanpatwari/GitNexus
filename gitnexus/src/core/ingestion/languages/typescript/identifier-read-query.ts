/** Use only value positions. Array elements read their identifiers, while
 * array patterns introduce bindings or assign to existing variables. */
export const bareIdentifierReadQuery = `
(arguments
  (identifier) @reference.name @reference.read.identifier)

(array
  (identifier) @reference.name @reference.read.identifier)

(assignment_pattern
  right: (identifier) @reference.name @reference.read.identifier)

(return_statement
  (identifier) @reference.name @reference.read.identifier)

(variable_declarator
  value: (identifier) @reference.name @reference.read.identifier)

(binary_expression
  left: (identifier) @reference.name @reference.read.identifier)

(binary_expression
  right: (identifier) @reference.name @reference.read.identifier)
`;
