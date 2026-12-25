import type Parser from 'tree-sitter';
import {
  canonicalModuleExportName,
  canonicalTypeScriptName,
  isModuleBinding,
  SIMPLE_IDENT_RE,
} from './identifiers.js';
import { splitImportStatement, typeOnlyModuleElement } from './import-decomposer.js';
import { boundNames } from './local-loaders.js';
import type { Change } from './syntax-recovery.js';

function escapedModuleName(word: Parser.SyntaxNode): Change {
  const text = word.text;
  const [first] = text;
  const hex = first.codePointAt(0).toString(16);
  return {
    at: word.startIndex,
    end: word.endIndex,
    token: '\\' + `u{${hex}}${text.slice(first.length)}`,
  };
}

// In `export { type as X }`, type is a value name. In `import { type as }`
// the type modifier erases an import named as. Only project a token where
// the scanner reported a conflict, then verify the complete specifier.
function contextualTypeToken(token: Parser.SyntaxNode, exporting: boolean) {
  const part = exporting ? token.parent : token;
  if (!part) return;
  let next = part.nextSibling;
  while (next?.type === 'comment') next = next.nextSibling;
  if (exporting) {
    const missing = part.isError && part.parent?.type === 'export_clause';
    const broken = part.type === 'export_specifier' && (part.hasError || next?.isError);
    return missing || broken ? token : undefined;
  }
  if (!next?.isError || part.firstChild?.type !== 'identifier' || part.firstChild.text !== 'type')
    return;
  const as = part.children.find((child) => child.type === 'as') ?? next.firstChild;
  return as?.type === 'as' ? as : undefined;
}

function contextualTypeNames(statement: Parser.SyntaxNode, changes: Change[]): void {
  const exporting = statement.type === 'export_statement';
  if (!statement.text.includes('type') || (!exporting && typeOnlyModuleElement(statement))) return;
  for (const token of statement.descendantsOfType(exporting ? 'type' : 'import_specifier')) {
    const word = contextualTypeToken(token, exporting);
    if (word) changes.push(escapedModuleName(word));
  }
}

function keywordInSpecifier(error: Parser.SyntaxNode) {
  const owner = error.parent?.type;
  if (owner !== 'export_statement' && owner !== 'export_clause' && owner !== 'named_imports')
    return;
  const parts = error.children.filter((node) => node.type !== 'comment');
  if (parts.length !== 2) return;
  const [word, as] = owner === 'named_imports' ? parts : [parts[1], parts[0]];
  if (
    as.type !== 'as' ||
    word.childCount ||
    word.type !== word.text ||
    !SIMPLE_IDENT_RE.test(word.text)
  )
    return;
  return word;
}

/** A ModuleExportName can be a keyword. The JavaScript grammar may split
 * it and 'as' into an error. Escape the first character of that same name
 * so the lexer recognises one identifier without changing the binding. */
export function moduleExportNameChanges(root: Parser.SyntaxNode, source: string): Change[] {
  if (!root.hasError || (!source.includes('import') && !source.includes('export'))) return [];
  const changes: Change[] = [];
  for (const statement of root.namedChildren) {
    if (
      !statement.hasError ||
      (statement.type !== 'import_statement' && statement.type !== 'export_statement') ||
      statement.childForFieldName('declaration') ||
      statement.childForFieldName('value')
    )
      continue;
    contextualTypeNames(statement, changes);
    for (const error of statement.descendantsOfType('ERROR')) {
      const word = keywordInSpecifier(error);
      if (word) changes.push(escapedModuleName(word));
    }
  }
  return changes;
}

// Only one direct declaration can establish ownership. Remote targets are
// resolved later by the normal import and re-export pipeline.
function recordModuleName(table: Map<string, boolean>, raw?: string, direct = true) {
  const name = raw && canonicalModuleExportName(raw);
  if (name != null) table.set(name, direct && !table.has(name));
}

function collectPublishedNames(statement: Parser.SyntaxNode, published: Map<string, boolean>) {
  for (const item of statement.namedChildren) {
    if (item.type === 'namespace_export') recordModuleName(published, item.lastNamedChild?.text);
    if (item.type !== 'export_clause') continue;
    for (const spec of item.namedChildren) {
      const name = spec.childForFieldName('alias') ?? spec.childForFieldName('name');
      recordModuleName(published, name?.text);
    }
  }
}

function collectLocalNames(declaration: Parser.SyntaxNode, locals: Map<string, boolean>) {
  const direct = declaration.type.endsWith('_declaration');
  if (direct) recordModuleName(locals, declaration.childForFieldName('name')?.text);
  // A control statement can hoist var. Treat such a name as ambiguous.
  const variables = direct ? [declaration] : declaration.descendantsOfType('variable_declaration');
  for (const variable of variables) {
    for (const item of variable.namedChildren) {
      if (item.type !== 'variable_declarator') continue;
      for (const name of boundNames(item.childForFieldName('name')))
        recordModuleName(locals, name.text, direct);
    }
  }
}

function indexModuleNames(root: Parser.SyntaxNode) {
  const locals = new Map<string, boolean>();
  const published = new Map<string, boolean>();
  for (const statement of root.namedChildren) {
    if (statement.type === 'import_statement') {
      for (const match of splitImportStatement(statement))
        recordModuleName(locals, (match['@import.alias'] ?? match['@import.name'])?.text);
      continue;
    }
    const exporting = statement.type === 'export_statement';
    if (exporting) collectPublishedNames(statement, published);
    const declaration = exporting ? statement.childForFieldName('declaration') : statement;
    if (declaration && declaration.type !== 'expression_statement')
      collectLocalNames(declaration, locals);
  }
  return { locals, published };
}

/** Verify the restored token's exact role and unique local owner. */
export function validModuleExportNameChanges(
  root: Parser.SyntaxNode,
  changes: readonly Change[],
): boolean {
  if (!changes.length) return true;
  const { locals, published } = indexModuleNames(root);
  return changes.every(({ at, end }) => {
    const name = root.descendantForIndex(at);
    if (name.type !== 'identifier' || name.startIndex !== at || name.endIndex !== end) return false;
    const spec = name.parent;
    if (spec?.type === 'namespace_export') return published.get(name.text) === true;
    const alias = spec?.childForFieldName('alias');
    const original = spec?.childForFieldName('name');
    if (spec?.type === 'import_specifier') {
      const local = alias ?? (name.text === 'as' && typeOnlyModuleElement(spec) ? name : null);
      return (
        original?.id === name.id &&
        local?.type === 'identifier' &&
        isModuleBinding(local.text) &&
        locals.get(canonicalTypeScriptName(local.text)) === true
      );
    }
    if (spec?.type !== 'export_specifier') return false;
    if (alias?.id !== name.id && !(name.text === 'type' && original?.id === name.id)) return false;
    const key = canonicalModuleExportName((alias ?? name).text);
    if (key === null || !published.get(key)) return false;
    if (spec.parent?.parent?.childForFieldName('source')) return true;
    if (original?.type !== 'identifier') return false;
    const local = canonicalModuleExportName(original.text);
    return local !== null && locals.get(local) === true;
  });
}
