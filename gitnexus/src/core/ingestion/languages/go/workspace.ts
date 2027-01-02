import type { WorkspacePackage } from '../../language-provider.js';
import { stringLiteral } from '../../route-extractors/go-shared.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { goBuildConstraintsMayOverlap, goFileBuildConstraint } from './build-constraints.js';
import { inferGoPackageName } from './package-clause.js';
import { getGoParser } from './query.js';
import { GoRouteBindings } from './route-bindings.js';

export function readWorkspacePackage(source: string, file: string): WorkspacePackage | null {
  if (file.endsWith('_test.go') || /(?:^|[/\\])[._]/.test(file)) return null;
  const terms = goFileBuildConstraint(file, source);
  if (terms?.every((term) => term.get('ignore') || term.get('tools'))) return null;
  const name = inferGoPackageName(source);
  if (!name || name === 'main' || name === 'documentation') return null;
  return {
    name,
    availableTo: (content, path) =>
      goBuildConstraintsMayOverlap(terms, goFileBuildConstraint(path, content)),
  };
}

export function readWorkspaceImports(
  source: string,
  file: string,
  onImport?: (importPath: string, alias?: string) => boolean,
) {
  const root = parseSourceSafe(getGoParser(), source, undefined, undefined, file).rootNode;
  const imports = root.descendantsOfType('import_spec');
  let relevant = false;
  for (const spec of imports) {
    const path = stringLiteral(spec.childForFieldName('path'));
    const alias = spec.childForFieldName('name')?.text;
    if (!path || alias === '_' || alias === '.') continue;
    // Visit every declaration, including aliases that may shadow a fallback name.
    if (!onImport || onImport(path, alias)) relevant = true;
  }
  if (!relevant) return [];

  // Use the same lexical scopes as route resolution. A parameter binds in
  // the body, and a switch initializer goes out of scope after that switch.
  const locals = new GoRouteBindings(root);
  const names = new Set<string>();
  for (const ref of root.descendantsOfType(['qualified_type', 'selector_expression'])) {
    const owner = ref.childForFieldName('package') ?? ref.childForFieldName('operand');
    const member = ref.childForFieldName('name') ?? ref.childForFieldName('field');
    if (!owner || !member || !['identifier', 'package_identifier'].includes(owner.type)) continue;
    if (!/^\p{Lu}/u.test(member.text) || locals.lookup(owner)) continue;
    names.add(`${owner.text}.${member.text}`);
  }
  return [...names].map((name) => ({ name, isStatic: false }));
}
