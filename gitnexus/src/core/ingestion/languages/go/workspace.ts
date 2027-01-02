import type { SyntaxNode } from 'tree-sitter';
import type { WorkspacePackage } from '../../language-provider.js';
import { stringLiteral } from '../../route-extractors/go-shared.js';
import { parseSourceSafe, ParseTimeoutError } from '../../../tree-sitter/safe-parse.js';
import {
  goBuildConstraintsMayOverlap,
  goFileBuildConstraint,
  type GoBuildConstraint,
} from './build-constraints.js';
import { inferGoPackageName } from './package-clause.js';
import { getGoParser } from './query.js';
import { GoRouteBindings } from './route-bindings.js';

// Only declarations in the package block can be selected by an import.
// A method or a local with the same name must not claim the whole file.
function workspaceDeclarations(source: string, file: string) {
  const names = new Set<string>();
  const lines = new Map<string, number>();
  const recordDeclaration = (node: SyntaxNode) => {
    for (const { text } of node.childrenForFieldName('name')) {
      if (names.has(text)) lines.delete(text);
      else if (node.type === 'function_declaration') lines.set(text, node.startPosition.row);
      names.add(text);
    }
  };
  try {
    const root = parseSourceSafe(getGoParser(), source, undefined, undefined, file).rootNode;
    if (root.hasError) return;
    const pending = [...root.namedChildren];
    for (const node of pending) {
      switch (node.type) {
        case 'type_declaration':
        case 'var_declaration':
        case 'var_spec_list':
        case 'const_declaration':
          pending.push(...node.namedChildren);
          break;
        case 'function_declaration':
        case 'type_spec':
        case 'type_alias':
        case 'var_spec':
        case 'const_spec':
          recordDeclaration(node);
      }
    }
    return { names, lines };
  } catch (error) {
    if (!(error instanceof ParseTimeoutError)) throw error;
    return undefined;
  }
}

class GoWorkspacePackage implements WorkspacePackage {
  constructor(
    readonly name: string,
    private readonly terms: GoBuildConstraint,
    readonly declarations: ReadonlySet<string> | undefined,
    readonly declarationLines: ReadonlyMap<string, number> | undefined,
  ) {}

  availableTo(source: string, file: string) {
    return goBuildConstraintsMayOverlap(this.terms, goFileBuildConstraint(file, source));
  }

  isAlternativeTo(other: WorkspacePackage) {
    return (
      other instanceof GoWorkspacePackage && !goBuildConstraintsMayOverlap(this.terms, other.terms)
    );
  }
}

export function readWorkspacePackage(source: string, file: string): WorkspacePackage | null {
  if (file.endsWith('_test.go') || /(?:^|[/\\])[._]/.test(file)) return null;
  const terms = goFileBuildConstraint(file, source);
  if (terms?.every((term) => term.get('ignore'))) return null;
  const name = inferGoPackageName(source);
  if (!name || name === 'main' || name === 'documentation') return null;
  const declarations = workspaceDeclarations(source, file);
  return new GoWorkspacePackage(name, terms, declarations?.names, declarations?.lines);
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
