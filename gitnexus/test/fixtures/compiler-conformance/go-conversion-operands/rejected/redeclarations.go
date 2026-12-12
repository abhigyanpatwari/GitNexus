package rejected

import "example.org/operands/rejected/redeclared"

// The imported name is a type under either declaration.
func QualifiedRedeclaration() any { return redeclared.Status(1) }
