import type Parser from 'tree-sitter';
import type { ParsedFile } from 'gitnexus-shared';
import { MAX_FOLD_LENGTH, type Operand } from '../../route-extractors/constant-resolver.js';
import { extractFrameworkRouteFacts as collectFacts } from '../../route-extractors/framework-route-facts.js';
import type {
  FrameworkPaths,
  FrameworkRouteFacts,
} from '../../route-extractors/framework-route-types.js';
import { plainString } from '../../route-extractors/data-route-table.js';
import { dottedNameOf, parseJsConstOperands } from './js-const-resolver.js';
import { normalizeExtractedRoutePath } from '../../route-extractors/route-path.js';
import {
  createLexicalBindings,
  TRANSPARENT_EXPRESSION_TYPES,
  transparentInner,
  type LexicalBindings,
} from '../../route-extractors/lexical-bindings.js';
import { decodeIdentifierEscapes } from '../../utils/ecmascript-literals.js';

type Node = Parser.SyntaxNode;
type Constant = string | ReadonlyMap<string, string>;
type BindingLookup = (site: Node, name: string) => string | undefined;
interface ModuleConstants {
  values: ReadonlyMap<string, Constant>;
  bindingAt: BindingLookup;
}
const EMPTY_CONSTANTS: ModuleConstants = { values: new Map(), bindingAt: () => undefined };

function unwrap(node: Node | null): Node | null {
  while (node && TRANSPARENT_EXPRESSION_TYPES.has(node.type)) node = transparentInner(node);
  return node;
}

/** Validate every key, including keys that member syntax cannot address. */
function tableKey(key: Node | null): string | null {
  if (key?.type === 'property_identifier') return decodeIdentifierEscapes(key.text);
  return key?.type === 'string' ? plainString(key) : null;
}

function readTableMember(
  member: Node,
  keys: Set<string>,
  prefix: string | null,
  leaves: Map<string, string>,
  depth: number,
): boolean {
  if (member.type === 'comment') return true;
  if (member.type !== 'pair') return false;
  const key = tableKey(member.childForFieldName('key'));
  const value = unwrap(member.childForFieldName('value'));
  if (key === null || key === '__proto__' || keys.has(key) || !value) return false;
  keys.add(key);
  // Quoted keys containing a dot cannot be read with a dotted member chain.
  const path = prefix !== null && !key.includes('.') ? `${prefix}.${key}` : null;
  if (value.type === 'object') return readTable(value, path, leaves, depth + 1);
  if (path !== null) {
    const literal = plainString(value);
    if (literal !== null) leaves.set(path, literal);
  }
  return true;
}

/** A spread, accessor, duplicate or prototype setter can replace an apparent string leaf. */
function readTable(
  table: Node,
  prefix: string | null,
  leaves: Map<string, string>,
  depth = 0,
): boolean {
  if (depth > 8) return false;
  const keys = new Set<string>();
  return table.namedChildren.every((member) =>
    readTableMember(member, keys, prefix, leaves, depth),
  );
}

/** The outermost member read a name heads (`T` in `T.A.B` → `T.A.B`). */
function outermostMember(node: Node): Node {
  let current = node;
  while (
    current.parent?.type === 'member_expression' &&
    current.parent.childForFieldName('object')?.id === current.id
  )
    current = current.parent;
  return current;
}

/** Whether `child` is `parent`'s field `field`. */
const isField = (parent: Node, field: string, child: Node): boolean =>
  parent.childForFieldName(field)?.id === child.id;

/**
 * Whether a member read is actually a write target. The read is first lifted
 * out of whatever can hold an assignment target without changing which
 * location it names (parentheses and TS wrappers, destructuring patterns, a
 * pattern default's left side, a rest element). Then the enclosing node
 * decides: the left side of `=`, `+=` and similar, or of `for (… in/of …)`;
 * the operand of `++`/`--`; or the operand of `delete`. That covers
 * `T.A = x`, `[T.A] = xs`, `({ k: T.A } = o)`, `for (T.A of xs)`,
 * `for ([T.A] of xs)` and `delete T.A`, while `for (x of [T.A])` stays a read.
 */
function isWriteTarget(read: Node): boolean {
  let target = read;
  for (let parent = target.parent; parent; parent = target.parent) {
    const lift =
      TRANSPARENT_EXPRESSION_TYPES.has(parent.type) ||
      parent.type === 'array_pattern' ||
      parent.type === 'object_pattern' ||
      parent.type === 'rest_pattern' ||
      (parent.type === 'pair_pattern' && isField(parent, 'value', target)) ||
      (parent.type === 'assignment_pattern' && isField(parent, 'left', target));
    if (!lift) break;
    target = parent;
  }
  const parent = target.parent;
  if (!parent) return false;
  switch (parent.type) {
    case 'assignment_expression':
    case 'augmented_assignment_expression':
    case 'for_in_statement':
      return isField(parent, 'left', target);
    case 'update_expression':
      return isField(parent, 'argument', target);
    case 'unary_expression':
      return (
        parent.children.some((child) => child.type === 'delete') &&
        isField(parent, 'argument', target)
      );
    default:
      return false;
  }
}

interface Declaration {
  id: string;
  name: Node;
  value: Node;
  leaves?: Map<string, string>;
}

function referenceValue(spelling: string, site: Node, constants: ModuleConstants): string | null {
  const name = decodeIdentifierEscapes(spelling);
  const dot = name.indexOf('.');
  const base = dot < 0 ? name : name.slice(0, dot);
  // Supported expressions introduce no scopes. All their operands have the same lexical site.
  const id = constants.bindingAt(site, base);
  const value = id && constants.values.get(id);
  if (dot < 0) return typeof value === 'string' ? value : null;
  if (typeof value !== 'object') return null;
  return value.get(name) ?? null;
}

/** Each operand must denote a string. Consumer-side placeholders cannot prove a registration. */
function foldString(
  operands: readonly Operand[],
  site: Node,
  constants: ModuleConstants,
): string | null {
  let path = '';
  for (const operand of operands) {
    const part =
      operand.kind === 'literal' ? operand.value : referenceValue(operand.name, site, constants);
    if (part === null || path.length + part.length > MAX_FOLD_LENGTH) return null;
    path += part;
  }
  return path;
}

const REFERENCE_TYPES = ['identifier', 'shorthand_property_identifier'];

function declarationOf(
  declarator: Node,
  exported: boolean,
  spellings: ReadonlyMap<string, string | null>,
  lexical: LexicalBindings,
): Declaration | null {
  const name = declarator.childForFieldName('name');
  const value = unwrap(declarator.childForFieldName('value'));
  if (name?.type !== 'identifier' || !value || value.hasError) return null;
  const canonical = decodeIdentifierEscapes(name.text);
  if (spellings.get(canonical) === null) return null;
  const id = lexical.bindingId(name);
  if (!id || lexical.ambiguous(id)) return null;
  if (value.type !== 'object') return { id, name, value };
  const leaves = new Map<string, string>();
  return !exported && readTable(value, canonical, leaves) ? { id, name, value, leaves } : null;
}

/** Parsed scopes retain the written spelling. Conflicting spellings can hide a shadow. */
function bindingSpellings(parsed: ParsedFile): Map<string, string | null> {
  const names = new Map<string, string | null>();
  if (!parsed.scopes.some((scope) => scope.nameClaims?.some((claim) => claim.name.includes('\\'))))
    return names;
  for (const scope of parsed.scopes) {
    for (const { name } of scope.nameClaims ?? []) {
      const canonical = decodeIdentifierEscapes(name);
      const prior = names.get(canonical);
      names.set(canonical, prior === undefined || prior === name ? name : null);
    }
  }
  return names;
}

function moduleDeclarations(
  root: Node,
  spellings: ReadonlyMap<string, string | null>,
  lexical: LexicalBindings,
): Declaration[] {
  const declarations: Declaration[] = [];
  for (const statement of root.namedChildren) {
    const exported = statement.type === 'export_statement';
    const declaration = exported ? statement.childForFieldName('declaration') : statement;
    if (declaration?.type !== 'lexical_declaration' || declaration.child(0)?.type !== 'const')
      continue;
    for (const declarator of declaration.namedChildren) {
      const entry = declarationOf(declarator, exported, spellings, lexical);
      if (entry) declarations.push(entry);
    }
  }
  return declarations;
}

/** A table stays private only while all references read known string leaves. */
function trustedTables(root: Node, declarations: Declaration[], bindingAt: BindingLookup) {
  const tables = new Map<string, Declaration>();
  for (const entry of declarations)
    if (entry.leaves) tables.set(decodeIdentifierEscapes(entry.name.text), entry);
  if (!tables.size) return tables;
  for (const name of root.descendantsOfType(REFERENCE_TYPES)) {
    const spelling = decodeIdentifierEscapes(name.text);
    const entry = tables.get(spelling);
    if (!entry || entry.name.id === name.id || bindingAt(name, spelling) !== entry.id) continue;
    const read = outermostMember(name);
    if (read.parent?.type === 'type_query') continue;
    const dotted = read.id === name.id ? null : dottedNameOf(read);
    if (!dotted || !entry.leaves?.has(decodeIdentifierEscapes(dotted)) || isWriteTarget(read))
      tables.delete(spelling);
  }
  return tables;
}

function moduleValues(root: Node, parsed: ParsedFile, lexical: LexicalBindings): ModuleConstants {
  const values = new Map<string, Constant>();
  const spellings = bindingSpellings(parsed);
  const bindingAt: BindingLookup = (site, canonical) => {
    const written = spellings.get(canonical);
    return written === null ? undefined : lexical.bindingId(site, written ?? canonical, true);
  };
  const constants = { values, bindingAt };
  const declarations = moduleDeclarations(root, spellings, lexical);
  const tables = trustedTables(root, declarations, bindingAt);
  // Initializers run in source order. Materializing each once also propagates an unavailable
  // value through all of its aliases, without walking a dependency chain at each use.
  for (const { id, name, value, leaves } of declarations) {
    if (leaves) {
      if (!tables.has(decodeIdentifierEscapes(name.text))) continue;
      const knownInputs = value.descendantsOfType(REFERENCE_TYPES).every((ref) => {
        const dep = bindingAt(ref, decodeIdentifierEscapes(ref.text));
        return dep !== undefined && values.has(dep);
      });
      if (knownInputs) values.set(id, leaves);
    } else {
      const operands = parseJsConstOperands(value);
      const folded = operands && foldString(operands, value, constants);
      if (folded !== null) values.set(id, folded);
    }
  }
  return constants;
}

/**
 * Whether both Express majors accept the path without throwing, with each parameter name passing
 * `acceptsName`. Operators one major rejects (`?`, `+`, `(`, a nameless or adjacent parameter)
 * fail it whatever the names are.
 */
function expressPathAccepted(
  path: string,
  acceptsName: (name: string | undefined) => boolean,
): boolean {
  // A literal dollar followed by a simple brace group is an accepted registration spelling.
  // Each optional group doubles the combinations. Express 5 accepts at most 256 of them.
  let groups = 0;
  const text = path.replace(/\$\{[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*\}/gu, () => {
    groups++;
    return '$';
  });
  if (groups > 8 || /[?+*()[\]{}!\\]/u.test(text)) return false;
  let previousEnd = -1;
  for (const parameter of text.matchAll(/:([$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*)?/gu)) {
    if (!acceptsName(parameter[1]) || parameter.index === previousEnd) return false;
    previousEnd = parameter.index + parameter[0].length;
  }
  return true;
}

/**
 * Express 4 reads a parameter name as `\w+`, Express 5 as an identifier. A name is portable only
 * when both read it alike: `:índice` and `:$id` are parameters for Express 5 and plain text for
 * Express 4. Such a path is withheld for either version; no arm of the resolver accepts it for
 * Express 5 alone.
 */
function portableParameterName(name: string | undefined): boolean {
  return name !== undefined && /^[A-Za-z_]\w*$/.test(name);
}

/** Common Express string-path grammar when a file has no evidence of the router's major version. */
const portableExpressPath = (path: string): boolean =>
  expressPathAccepted(path, portableParameterName);

/**
 * Both majors register the path without throwing and differ only in what they take a parameter
 * name to be (`/:índice`). The path cannot be published, but the registration runs.
 */
const namedDifferentlyOnly = (path: string): boolean =>
  expressPathAccepted(path, (name) => name !== undefined);

type ExpressClass = 'portable' | 'unknown' | 'optional-parameter' | 'unverified';

/**
 * What the two Express majors do with a route path: both accept it (`portable`); both register it
 * and differ only in a parameter name, or its syntax may be valid for one of them (`unknown`, not
 * known to throw); Express 4 reads an optional parameter that Express 5 rejects
 * (`optional-parameter`); or Express 5 rejects it for a reason Express 4 may not share
 * (`unverified`).
 */
function expressClassOf(path: string): ExpressClass {
  if (portableExpressPath(path)) return 'portable';
  if (namedDifferentlyOnly(path)) return 'unknown';
  // Escapes, braces, wildcards and quoted names can have valid router-specific syntax.
  // Withhold their folded paths without treating an unverified mount as a throw.
  if (
    path.includes('?') &&
    path
      .slice(1)
      .split('/')
      .every((segment) => /^(?:[\p{L}\p{M}\p{N}_~-]+|:\w+\??)$/u.test(segment))
  )
    return 'optional-parameter';
  return /[\\*{}"]/u.test(path) ? 'unknown' : 'unverified';
}

/**
 * Whether the classifier knows Express 5 to throw on a path (`unverified` and `optional-parameter`):
 * the one place that says so, for a literal as for a constant. Class `unknown` is left as it was
 * (published or withheld, chain kept) although it holds some paths Express 5 also rejects, such as
 * `/a*` and `/:id(\d+)`.
 */
const expressFiveRejects = (path: string): boolean => {
  const expressClass = expressClassOf(path);
  return expressClass === 'unverified' || expressClass === 'optional-parameter';
};

export function extractFrameworkRouteFacts(
  tree: Parser.Tree,
  parsed: ParsedFile,
  lineOffset = 0,
  lexical: LexicalBindings = createLexicalBindings(parsed, lineOffset, tree.rootNode),
): FrameworkRouteFacts {
  // Literal routes and non-registration Map reads pay no module scan.
  let constants: ModuleConstants | undefined;
  const constantPaths = (node: Node): FrameworkPaths | null => {
    const expression = unwrap(node);
    if (!expression || expression.hasError) return null;
    const operands = parseJsConstOperands(expression);
    if (!operands) return null;
    if (operands.some((operand) => operand.kind === 'ref'))
      constants ??= moduleValues(tree.rootNode, parsed, lexical);
    const path = foldString(operands, expression, constants ?? EMPTY_CONSTANTS);
    if (!path?.startsWith('/')) return null;
    // Both routers can distinguish duplicate or trailing slashes. A normalized key could
    // point to the wrong handler. An empty list keeps a successful fluent call's receiver.
    const paths = normalizeExtractedRoutePath(path, null) === path ? [path] : [];
    const expressClass = expressClassOf(path);
    return expressClass === 'portable' ? paths : { hono: paths, express: expressClass };
  };
  return collectFacts(tree, parsed, lineOffset, lexical, constantPaths, expressFiveRejects);
}
