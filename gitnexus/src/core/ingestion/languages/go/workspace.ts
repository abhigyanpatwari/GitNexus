import type { SyntaxNode } from 'tree-sitter';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { goFileBuildConstraint } from './build-constraints.js';
import { inferGoPackageName } from './package-clause.js';
import { getGoParser } from './query.js';

export function readWorkspacePackage(source: string, file: string): string | null {
  if (file.endsWith('_test.go') || /(?:^|[/\\])[._]/.test(file)) return null;
  const terms = goFileBuildConstraint(file, source);
  if (terms?.every((term) => term.get('ignore') || term.get('tools'))) return null;
  const name = inferGoPackageName(source);
  return name === 'main' || name === 'documentation' ? null : name;
}

// A short declaration binds its names after its RHS, up to the end of the
// enclosing block. Parameters shadow imports throughout the function body.
function localBindings(root: SyntaxNode): Map<string, [number, number][]> {
  const bindings = new Map<string, [number, number][]>();
  for (const decl of root.descendantsOfType([
    'short_var_declaration',
    'parameter_declaration',
    'var_spec',
    'range_clause',
  ])) {
    let scope = decl.parent;
    while (
      scope &&
      ![
        'block',
        'for_statement',
        'if_statement',
        'function_declaration',
        'method_declaration',
        'func_literal',
      ].includes(scope.type)
    ) {
      scope = scope.parent;
    }
    if (!scope) continue;
    const names =
      decl.childForFieldName('left')?.namedChildren ?? decl.childrenForFieldName('name');
    for (const name of names) {
      if (name.type !== 'identifier') continue;
      const ranges = bindings.get(name.text) ?? [];
      ranges.push([decl.endIndex, scope.endIndex]);
      bindings.set(name.text, ranges);
    }
  }
  return bindings;
}

export function readWorkspaceImports(source: string, file: string) {
  const root = parseSourceSafe(getGoParser(), source, undefined, undefined, file).rootNode;
  const locals = localBindings(root);
  const names = new Set<string>();
  for (const ref of root.descendantsOfType(['qualified_type', 'selector_expression'])) {
    const owner = ref.childForFieldName('package') ?? ref.childForFieldName('operand');
    const member = ref.childForFieldName('name') ?? ref.childForFieldName('field');
    if (!owner || !member || !['identifier', 'package_identifier'].includes(owner.type)) continue;
    if (!/^\p{Lu}/u.test(member.text)) continue;
    if (
      locals
        .get(owner.text)
        ?.some(([start, end]) => start <= ref.startIndex && ref.startIndex < end)
    )
      continue;
    names.add(`${owner.text}.${member.text}`);
  }
  return [...names].map((name) => ({ name, isStatic: false }));
}
