import type { ParsedFile, Scope, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import { indexExportsByName } from 'gitnexus-shared';

import { goTypeDeclarationKey } from './index-scalar.js';

const localsOfFile = new WeakMap<ParsedFile, ReadonlySet<string>>();

function insideFunction(scope: Scope, byId: ReadonlyMap<ScopeId, Scope>): boolean {
  for (let at: Scope | undefined = scope; at; at = at.parent ? byId.get(at.parent) : undefined) {
    if (at.kind === 'Function') return true;
  }
  return false;
}

/** Keys of the definitions that `file` declares inside a function. */
function functionLocals(file: ParsedFile): ReadonlySet<string> {
  const known = localsOfFile.get(file);
  if (known !== undefined) return known;
  const byId = new Map(file.scopes.map((scope) => [scope.id, scope]));
  const locals = new Set<string>();
  for (const scope of file.scopes) {
    if (!insideFunction(scope, byId)) continue;
    for (const refs of scope.bindings.values()) {
      for (const { def, origin } of refs) {
        if (origin === 'local') locals.add(goTypeDeclarationKey(def));
      }
    }
  }
  localsOfFile.set(file, locals);
  return locals;
}

/**
 * Whether `def` is declared inside a function of `file`: a local variable or
 * constant, a function literal bound to one, or a local type and its members.
 * "The scope of a constant or variable identifier declared inside a function
 * [...] ends at the end of the innermost containing block" (Go spec,
 * Declarations and scope), so no other function can use the bare name.
 */
export function isGoFunctionLocal(file: ParsedFile, def: SymbolDefinition): boolean {
  return functionLocals(file).has(goTypeDeclarationKey(def));
}

/** The definitions an import of `file` can bind by name: all but the function-local ones. */
export function goModuleExports(file: ParsedFile): ReadonlyMap<string, SymbolDefinition> {
  return indexExportsByName(file.localDefs.filter((def) => !isGoFunctionLocal(file, def)));
}
