import type Parser from 'tree-sitter';
import { FUNCTION_NODE_TYPES } from '../../utils/ast-helpers.js';
import {
  canonicalModuleExportName,
  canonicalTypeScriptName,
  isModuleBinding,
  SIMPLE_IDENT_RE,
} from './identifiers.js';
import {
  isModuleExportSite,
  splitImportStatement,
  typeOnlyModuleElement,
} from './import-decomposer.js';
import { boundNames } from './local-loaders.js';
import { overloadImplementation } from './overload-implementation.js';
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
  for (const statement of root.descendantsOfType(['import_statement', 'export_statement'])) {
    if (
      !statement.hasError ||
      !isModuleExportSite(statement) ||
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

// Only one binding can establish ownership. Remote targets are
// resolved later by the normal import and re-export pipeline.
function recordModuleName(table: Map<string, boolean> | undefined, raw?: string) {
  if (!table) return;
  const name = raw && canonicalModuleExportName(raw);
  if (name != null) table.set(name, !table.has(name));
}

type LocalBinding = 'type' | 'value' | 'interface' | 'class' | 'both';
type LocalNames = Map<string, LocalBinding | false>;

const declarationBindings = new Map<string, LocalBinding>([
  ['type_alias_declaration', 'type'],
  ['interface_declaration', 'interface'],
  ['class_declaration', 'class'],
  ['abstract_class_declaration', 'class'],
  ['lexical_declaration', 'value'],
  ['variable_declaration', 'value'],
  ['for_in_statement', 'value'],
  ['function_declaration', 'value'],
  ['generator_function_declaration', 'value'],
  ['function_signature', 'value'],
]);

// A class and an interface plus one value both permit further interfaces.
// Imports and unclassified declarations reserve both spaces conservatively.
function mergedBinding(
  prior: LocalBinding | false | undefined,
  next: LocalBinding,
): LocalBinding | false {
  if (prior === undefined) return next;
  if (prior === 'interface' || next === 'interface') {
    const other = prior === 'interface' ? next : prior;
    if (other === 'interface') return 'interface';
    if (other === 'class' || other === 'value') return 'class';
  }
  if ((prior === 'type' && next === 'value') || (prior === 'value' && next === 'type'))
    return 'both';
  return false;
}

function recordLocalName(table: LocalNames | undefined, raw?: string, kind: LocalBinding = 'both') {
  if (!table || !raw) return;
  const name = canonicalModuleExportName(raw);
  if (name !== null) table.set(name, mergedBinding(table.get(name), kind));
}

function collectPublishedNames(
  statement: Parser.SyntaxNode,
  locals: LocalNames | undefined,
  published: Map<string, boolean>,
) {
  const isDefault = statement.children.some((child) => child.type === 'default');
  if (isDefault) recordModuleName(published, 'default');
  const declaration = statement.childForFieldName('declaration');
  if (declaration) return collectLocalNames(declaration, locals, isDefault ? undefined : published);
  for (const item of statement.namedChildren) {
    if (item.type === 'namespace_export') recordModuleName(published, item.lastNamedChild?.text);
    if (item.type !== 'export_clause') continue;
    for (const spec of item.namedChildren) {
      const name = spec.childForFieldName('alias') ?? spec.childForFieldName('name');
      recordModuleName(published, name?.text);
    }
  }
}

const varBoundaries = [
  ...FUNCTION_NODE_TYPES,
  'generator_function',
  'class_static_block',
  'ambient_declaration',
  'internal_module',
  'module',
];

function declaredNames(node: Parser.SyntaxNode) {
  let name = node.childForFieldName('name');
  while (name?.type === 'nested_identifier' || name?.type === 'member_expression')
    name = name.childForFieldName('object');
  if (name) return [name];
  if (node.type === 'for_in_statement') {
    return node.childForFieldName('kind')?.type === 'var'
      ? boundNames(node.childForFieldName('left'))
      : [];
  }
  return node.namedChildren.flatMap((item) =>
    item.type === 'variable_declarator' ? boundNames(item.childForFieldName('name')) : [],
  );
}

function unwrapAmbientDeclaration(statement: Parser.SyntaxNode) {
  return statement.type === 'ambient_declaration'
    ? statement.namedChildren.find((child) => child.type !== 'comment')
    : statement;
}

function collectLocalNames(
  statement: Parser.SyntaxNode,
  locals: LocalNames | undefined,
  published?: Map<string, boolean>,
) {
  const declaration = unwrapAmbientDeclaration(statement);
  if (!declaration || declaration.childForFieldName('name')?.type === 'string') return;
  // Only var crosses a block, loop or conditional on its way to the module.
  const kind = declaration.type;
  const direct =
    kind.endsWith('_declaration') ||
    kind === 'function_signature' ||
    kind === 'internal_module' ||
    kind === 'module';
  const declarations = direct
    ? [declaration]
    : declaration.descendantsOfType(['variable_declaration', 'for_in_statement']);
  for (const node of declarations) {
    if (!direct && node.closest(varBoundaries)) continue;
    const binding = declarationBindings.get(node.type) ?? 'both';
    for (const name of declaredNames(node)) {
      recordLocalName(locals, name.text, binding);
      if (published && binding !== 'interface' && binding !== 'type')
        recordModuleName(published, name.text);
    }
  }
}

function sharesOverloadBinding(statement: Parser.SyntaxNode, ambient: Set<string>): boolean {
  const exported = statement.type === 'export_statement';
  const declaration = exported ? statement.childForFieldName('declaration') : statement;
  const signature = declaration && unwrapAmbientDeclaration(declaration);
  if (signature?.type !== 'function_signature') return false;
  const id = signature.childForFieldName('name');
  if (!id) return false;
  const name = canonicalTypeScriptName(id.text);
  // Explicit declarations and ambient module members can overload without a body.
  if (signature !== declaration || statement.parent?.type === 'statement_block') {
    const key = `${exported}:${name}`;
    if (ambient.has(key)) return true;
    ambient.add(key);
    return false;
  }
  // Only the implementation contributes a binding. Intervening declarations
  // and mixed export modifiers break a contiguous overload list.
  let next = statement.nextNamedSibling;
  while (next?.type === 'comment') next = next.nextNamedSibling;
  if (!next || exported !== (next.type === 'export_statement')) return false;
  const member = exported ? next.childForFieldName('declaration') : next;
  const other = member?.childForFieldName('name');
  return (
    !!other && canonicalTypeScriptName(other.text) === name && !!overloadImplementation(signature)
  );
}

function indexModuleNames(root: Parser.SyntaxNode) {
  const locals: LocalNames = new Map();
  const published = new Map<string, boolean>();
  const ambient = new Set<string>();
  for (const statement of root.namedChildren) {
    if (statement.type === 'import_statement') {
      for (const match of splitImportStatement(statement))
        recordLocalName(locals, (match['@import.alias'] ?? match['@import.name'])?.text);
      continue;
    }
    // Each explicit export still occupies its public name, even on a signature.
    const bindings = sharesOverloadBinding(statement, ambient) ? undefined : locals;
    if (statement.type === 'export_statement')
      collectPublishedNames(statement, bindings, published);
    else if (bindings && statement.type !== 'expression_statement')
      collectLocalNames(statement, bindings);
  }
  return { locals, published };
}

/** Verify the restored token's exact role and unique local owner. */
export function validModuleExportNameChanges(
  root: Parser.SyntaxNode,
  changes: readonly Change[],
): boolean {
  if (!changes.length) return true;
  const modules = new Map<number, ReturnType<typeof indexModuleNames>>();
  function namesAt(name: Parser.SyntaxNode) {
    const statement = name.closest(['import_statement', 'export_statement']);
    if (!statement?.parent || !isModuleExportSite(statement)) return;
    const scope = statement.parent;
    const existing = modules.get(scope.id);
    if (existing) return existing;
    const names = indexModuleNames(scope);
    modules.set(scope.id, names);
    return names;
  }
  return changes.every(({ at, end }) => {
    const name = root.descendantForIndex(at);
    const names = namesAt(name);
    if (!names || name.type !== 'identifier' || name.startIndex !== at || name.endIndex !== end)
      return false;
    const { locals, published } = names;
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
        !!locals.get(canonicalTypeScriptName(local.text))
      );
    }
    if (spec?.type !== 'export_specifier') return false;
    if (alias?.id !== name.id && !(name.text === 'type' && original?.id === name.id)) return false;
    const key = canonicalModuleExportName((alias ?? name).text);
    if (key === null || !published.get(key)) return false;
    if (spec.parent?.parent?.childForFieldName('source')) return true;
    if (original?.type !== 'identifier') return false;
    const local = canonicalModuleExportName(original.text);
    return local !== null && !!locals.get(local);
  });
}
