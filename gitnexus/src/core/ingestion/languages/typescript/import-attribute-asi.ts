import type Parser from 'tree-sitter';
import type { Capture } from 'gitnexus-shared';
import { decodeIdentifierEscapes, decodeStringLiteral } from '../../utils/ecmascript-literals.js';
import { SIMPLE_IDENT_RE } from './identifiers.js';
import { isDataModuleRequest, isModuleExportSite, typeImportLoader } from './import-decomposer.js';
import type { Change } from './syntax-recovery.js';

// AttributeKey uses StringValue without ModuleExportName's lone-surrogate restriction.
function importAttributeKey(entry: Parser.SyntaxNode): string | null {
  if (entry.type !== 'pair') return null;
  const value = entry.childForFieldName('value');
  if (value?.type !== 'string' || decodeStringLiteral(value.text) === null) return null;
  const key = entry.childForFieldName('key');
  if (key?.type === 'string') return decodeStringLiteral(key.text);
  if (key?.type !== 'property_identifier') return null;
  const name = decodeIdentifierEscapes(key.text);
  return SIMPLE_IDENT_RE.test(name) ? name : null;
}

// The grammar accepts an object expression here. ECMAScript allows only
// unique IdentifierName or string keys and string literal values.
function validImportAttributes(node: Parser.SyntaxNode): boolean {
  const object = node.lastNamedChild;
  if (object?.type !== 'object') return false;
  const keys = new Set<string>();
  for (const entry of object.namedChildren) {
    if (entry.type === 'comment') continue;
    const name = importAttributeKey(entry);
    if (name === null || keys.has(name)) return false;
    keys.add(name);
  }
  return true;
}

// A comment in the gap can be a child of the import or a sibling of it.
function beforeComments(node: Parser.SyntaxNode | null) {
  while (node?.type === 'comment') node = node.previousSibling;
  return node;
}

/** A line break before 'with' is allowed. The scanner sometimes ends the
 * import at its source and emits an isolated error for the next keyword. */
export function importAttributeChanges(root: Parser.SyntaxNode, source: string): Change[] {
  if (!root.hasError || !source.includes('with')) return [];
  const changes: Change[] = [];
  for (const keyword of root.namedChildren) {
    if (!keyword.isError || keyword.text !== 'with') continue;
    const statement = beforeComments(keyword.previousSibling);
    if (statement?.type !== 'import_statement') continue;
    // An independent marker (e.g. import defer) may need to be repaired
    // in the same pass. The whole import must validate on the reparse.
    const path = statement.childForFieldName('source');
    if (!path || beforeComments(statement.lastChild)?.id !== path.id) continue;
    const at = path.endIndex;
    const end = keyword.startIndex;
    const gap = source.slice(at, end);
    if (/[\r\n\u2028\u2029]/u.test(gap)) {
      changes.push({ at, end, token: ' ' });
    }
  }
  return changes;
}

/** After restoring coordinates, each 'with' must belong to its original import. */
export function validImportAttributeChanges(
  root: Parser.SyntaxNode,
  changes: readonly Change[],
): boolean {
  let index = 0;
  for (const statement of root.namedChildren) {
    if (statement.type !== 'import_statement') continue;
    const attribute = statement.namedChildren.find((node) => node.type === 'import_attribute');
    if (!attribute) continue;
    if (!validImportAttributes(attribute)) return false;
    const change = changes[index];
    if (
      change &&
      attribute.startIndex === change.end &&
      statement.childForFieldName('source')?.endIndex === change.at
    )
      index++;
  }
  return index === changes.length;
}

interface ExportAttributeChange extends Change {
  owner: number;
  loader?: Capture;
  data: boolean;
}

// An explicit semicolon after a multiline comment can be parsed as
// an empty statement. It still terminates this declaration.
function exportAttributeEnd(statement: Parser.SyntaxNode, attribute: Parser.SyntaxNode) {
  if (statement.lastChild?.type === ';') return statement.endIndex;
  let next = statement.nextNamedSibling;
  while (next?.type === 'comment') next = next.nextNamedSibling;
  return next?.type === 'empty_statement' ? next.endIndex : attribute.endIndex;
}

function validatedExportAttribute(
  statement: Parser.SyntaxNode,
  breakAt?: number,
): ExportAttributeChange | undefined {
  const keyword = statement.startIndex;
  const attribute = statement.namedChildren.find((node) => node.type === 'import_attribute');
  if (attribute?.startIndex !== keyword || !validImportAttributes(attribute)) return;
  if (breakAt !== undefined && attribute.endIndex !== breakAt) return;
  let owner = statement.previousNamedSibling;
  // A comment with a line terminator can cause ASI before the inserted ';'.
  // Only the zero-width separator is ours. A real ';' ends the export.
  if (owner?.type === 'empty_statement' && owner.startIndex === owner.endIndex) {
    owner = owner.previousNamedSibling;
    while (owner?.type === 'comment') owner = owner.previousNamedSibling;
  }
  if (owner?.type !== 'export_statement' || !isModuleExportSite(owner)) return;
  // The proof import must not hide a second WithClause on a native export.
  if (owner.namedChildren.some((node) => node.type === 'import_attribute')) return;
  const path = owner.childForFieldName('source');
  const last = owner.lastChild;
  if (
    !path ||
    decodeStringLiteral(path.text) === null ||
    (last?.type === ';' && last.startIndex !== keyword)
  )
    return;
  const loader = typeImportLoader(owner, attribute);
  if (loader === null) return;
  return {
    at: owner.endIndex === keyword ? keyword : path.endIndex,
    end: exportAttributeEnd(statement, attribute),
    token: ';',
    owner: owner.startIndex,
    loader,
    data: isDataModuleRequest(owner, attribute),
  };
}

// The scanners miss lone CR, LS, PS and some block comments at this
// boundary. The proof parse must see a line break only when one exists.
function hasExportAttributeTerminator(source: string, at: number): boolean {
  while (at < source.length) {
    while (/[^\S\r\n\u2028\u2029]/u.test(source[at])) at++;
    if (!source.startsWith('/*', at)) return /[\r\u2028\u2029]/u.test(source[at]);
    const close = source.indexOf('*/', at + 2);
    if (close === -1) return false;
    if (/[\r\n\u2028\u2029]/u.test(source.slice(at, close))) return true;
    at = close + 2;
  }
  return false;
}

function isExportAttributeKeyword(node: Parser.SyntaxNode, source: string) {
  if (!node.parent?.isError || (node.type === 'identifier' && node.text !== 'with')) return false;
  let next = node.nextSibling ?? node.parent.nextSibling;
  while (next?.type === 'comment') next = next.nextSibling;
  return !next || source[next.startIndex] === '{';
}

// A brace in a comment, an identifier escape or a complete string cannot end the clause.
// Recovery can swallow a real brace into an incomplete string fragment.
function exportAttributeClose(root: Parser.SyntaxNode, source: string, from: number) {
  let at = source.indexOf('}', from);
  while (at >= 0) {
    const token = root.descendantForIndex(at);
    const parent = token.parent;
    if (token.type === 'comment' || token.type.endsWith('identifier'))
      at = source.indexOf('}', token.endIndex);
    else if (parent?.type === 'string' && !parent.hasError)
      at = source.indexOf('}', parent.endIndex);
    else return at + 1;
  }
  return 0;
}

/** A native WithClause can absorb trailing comments up to the line break.
 * Keep the ASI boundary at the closing brace. An explicit ';' stays put. */
export function exportAttributeBreaks(root: Parser.SyntaxNode, source: string): Change[] {
  const changes: Change[] = [];
  if (!source.includes('with') || !source.includes('export') || !source.includes('/'))
    return changes;
  for (const node of root.namedChildren) {
    if (node.type !== 'export_statement' || node.hasError || node.lastChild?.type !== 'comment')
      continue;
    const clause = beforeComments(node.lastChild);
    if (clause?.type !== 'import_attribute' || !validImportAttributes(clause)) continue;
    const at = clause.endIndex;
    changes.push({ at, end: at, token: '\n' });
  }
  return changes;
}

/** For grammars missing WithClause on re-exports, validate the entire clause
 * and its trailing ASI boundary with the import production (§16.2.2). The
 * temporary import never reaches captures. Reparse the verified export with
 * its original semicolon or the one required by ASI, restoring all ranges. */
export function exportAttributeChanges(
  root: Parser.SyntaxNode,
  source: string,
  imports: readonly Change[],
  probe: (insertions: Change[]) => Parser.Tree | undefined,
): ExportAttributeChange[] | undefined {
  const existing = new Set(imports.map((gap) => gap.end));
  const insertions: (Change & { breakAt?: number })[] = [];
  const breaks: Change[] = [];
  let close = 0;
  for (const node of root.descendantsOfType(['with', 'identifier'])) {
    const at = node.startIndex;
    if (at < close || existing.has(at) || !isExportAttributeKeyword(node, source)) continue;
    close = exportAttributeClose(root, source, node.endIndex);
    if (!close) return;
    const insertion: Change & { breakAt?: number } = { at, end: at, token: ';import "" ' };
    if (hasExportAttributeTerminator(source, close)) {
      insertion.breakAt = close;
      breaks.push({ at: close, end: close, token: '\n' });
    }
    insertions.push(insertion);
  }
  if (!insertions.length) return [];
  const tree = probe([...insertions, ...breaks]);
  if (!tree) return;
  const changes: ExportAttributeChange[] = [];
  for (const node of tree.rootNode.descendantsOfType('import_statement')) {
    if (node.startIndex !== insertions[changes.length]?.at) continue;
    const change = validatedExportAttribute(node, insertions[changes.length].breakAt);
    if (!change) return;
    changes.push(change);
  }
  return changes.length === insertions.length ? changes : undefined;
}

/** Inside verified WithClauses, comment breaks and keys named 'using'
 * have already been checked by the grammar. Keep the other changes. */
export function mergeAttributeChanges(changes: Change[], clauses: readonly Change[]): Change[] {
  if (!clauses.length || !changes.length) return changes;
  let index = 0;
  return changes.filter((change) => {
    while (index < clauses.length && clauses[index].end <= change.at) index++;
    const clause = clauses[index];
    return !clause || change.at < clause.at || change.end > clause.end;
  });
}
