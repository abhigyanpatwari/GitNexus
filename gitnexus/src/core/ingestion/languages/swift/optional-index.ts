import { swiftMethodConfig } from '../../method-extractors/configs/swift.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';

interface ArrayContainer {
  readonly element: string;
  readonly optionalContainer: boolean;
}

interface ContainerLookupResult {
  readonly rawType: string;
  readonly containerUnwrapped: boolean;
}

interface DeclaratorBinding {
  readonly name: string;
  readonly rawType: string | undefined;
  readonly endIndex: number;
}

interface ConditionBinding {
  readonly name: string;
  readonly itemEndIndex: number;
  readonly kind: 'rebound' | 'shadowed';
  readonly rawType: string | undefined;
}

interface StatementsBindingEntry {
  readonly stmtIndex: number;
  readonly kind: 'local' | 'guard-rebound' | 'guard-shadowed';
  readonly rawType: string | undefined;
}

interface StatementsIndex {
  readonly order: ReadonlyMap<number, number>;
  readonly byName: ReadonlyMap<string, readonly StatementsBindingEntry[]>;
}

interface ClosureBinding {
  readonly isShortCapture: boolean;
  readonly rawType: string | undefined;
}

interface FileAstCache {
  readonly statements: Map<number, StatementsIndex>;
  readonly conditions: Map<number, readonly ConditionBinding[]>;
  readonly forPatterns: Map<number, ReadonlySet<string>>;
  readonly switchEntries: Map<number, ReadonlyMap<string, string | undefined>>;
  readonly closures: Map<number, ReadonlyMap<string, ClosureBinding>>;
  readonly fnParams: Map<number, ReadonlyMap<string, string>>;
  readonly classProps: Map<number, ReadonlyMap<string, string | undefined>>;
  readonly propDecls: Map<number, readonly DeclaratorBinding[]>;
}

const fileAstCaches = new WeakMap<object, FileAstCache>();

function getFileCache(node: SyntaxNode): FileAstCache {
  const key = (node as unknown as { tree: object }).tree;
  let cache = fileAstCaches.get(key);
  if (!cache) {
    cache = {
      statements: new Map(),
      conditions: new Map(),
      forPatterns: new Map(),
      switchEntries: new Map(),
      closures: new Map(),
      fnParams: new Map(),
      classProps: new Map(),
      propDecls: new Map(),
    };
    fileAstCaches.set(key, cache);
  }
  return cache;
}

function parseArrayContainer(rawType: string): ArrayContainer | undefined {
  let trimmed = rawType.trim();
  if (!trimmed) return undefined;
  const optWrapper = /^(?:Swift\.)?Optional<(.+)>$/.exec(trimmed);
  let optionalContainer = false;
  if (optWrapper) {
    optionalContainer = true;
    trimmed = optWrapper[1].trim();
  } else if (trimmed.endsWith('?') || trimmed.endsWith('!')) {
    optionalContainer = trimmed.endsWith('?');
    trimmed = trimmed.slice(0, -1).trimEnd();
  }
  const arrayMatch = /^(?:Swift\.)?Array<(.+)>$/.exec(trimmed);
  if (arrayMatch) {
    return { element: arrayMatch[1].trim(), optionalContainer };
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']') && !trimmed.includes(':')) {
    const element = trimmed.slice(1, -1).trim();
    if (element) return { element, optionalContainer };
  }
  return undefined;
}

function hasTopLevelArrow(typeText: string): boolean {
  let depth = 0;
  for (let i = 0; i < typeText.length - 1; i++) {
    const ch = typeText[i];
    if (ch === '(' || ch === '[' || ch === '<') depth++;
    else if ((ch === ')' || ch === ']' || ch === '>') && depth > 0) depth--;
    else if (depth === 0 && ch === '-' && typeText[i + 1] === '>') return true;
  }
  return false;
}

function isOptionalElementType(element: string): boolean {
  const trimmed = element.trim();
  if (/^(?:Swift\.)?Optional<.+>$/.test(trimmed)) return true;
  if (!trimmed.endsWith('?') && !trimmed.endsWith('!')) return false;
  return !hasTopLevelArrow(trimmed.slice(0, -1));
}

/** Follow wrapping parenthesized `tuple_expression`s before testing `?` / `!`. */
function hasPostSubscriptUnwrap(subscript: SyntaxNode): boolean {
  let expr = subscript;
  while (expr.parent?.type === 'tuple_expression' && expr.parent.namedChildCount === 1) {
    expr = expr.parent;
  }
  const next = expr.nextSibling;
  const parent = expr.parent;
  return (
    next?.type === '?' ||
    next?.type === '!' ||
    (parent?.type === 'postfix_expression' && parent.lastChild?.text === '!')
  );
}

function collectPatternNames(node: SyntaxNode, out: Set<string>): void {
  for (const bound of node.childrenForFieldName('bound_identifier')) {
    out.add(bound.text);
  }
  if (node.type === 'pattern') {
    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i);
      if (
        child?.type === 'simple_identifier' &&
        child.previousSibling?.type !== '.' &&
        child.nextSibling?.type !== '('
      ) {
        out.add(child.text);
      }
    }
  }
  for (const child of node.namedChildren) {
    if (child.type === 'pattern' || child.type === 'switch_pattern') {
      collectPatternNames(child, out);
    }
  }
}

function declaratorsOfProperty(
  decl: SyntaxNode,
  cache: FileAstCache,
): readonly DeclaratorBinding[] {
  const cached = cache.propDecls.get(decl.id);
  if (cached) return cached;
  const result: DeclaratorBinding[] = [];
  const children = decl.namedChildren;
  let i = 0;
  while (i < children.length) {
    const cur = children[i];
    if (cur.type !== 'pattern') {
      i++;
      continue;
    }
    const patternNode = cur;
    let rawType: string | undefined;
    let endIndex = patternNode.endIndex;
    i++;
    while (i < children.length && children[i].type !== 'pattern') {
      const slotChild = children[i];
      if (slotChild.type === 'type_annotation') {
        rawType = slotChild.firstNamedChild?.text;
      }
      if (slotChild.endIndex > endIndex) endIndex = slotChild.endIndex;
      i++;
    }
    const names = new Set<string>();
    collectPatternNames(patternNode, names);
    const slotType = names.size === 1 ? rawType : undefined;
    for (const name of names) {
      result.push({ name, rawType: slotType, endIndex });
    }
  }
  cache.propDecls.set(decl.id, result);
  return result;
}

function extractConditionBindings(
  stmt: SyntaxNode,
  cache: FileAstCache,
): readonly ConditionBinding[] {
  const cached = cache.conditions.get(stmt.id);
  if (cached) return cached;
  const bindings: ConditionBinding[] = [];
  const children = stmt.children;
  // Walk top-level condition list until `{`, `else`, or `statements`.
  let endPos = children.length;
  for (let i = 0; i < children.length; i++) {
    const ch = children[i];
    if (ch.type === 'statements' || ch.type === 'else' || ch.type === '{') {
      endPos = i;
      break;
    }
  }
  let itemStart = 0;
  for (let i = 0; i <= endPos; i++) {
    const atItemEnd = i === endPos || children[i].type === ',';
    if (!atItemEnd) continue;
    const itemEndIndex = i < endPos ? children[i].endIndex : (children[i - 1]?.endIndex ?? 0);
    let isCasePattern = false;
    for (let k = itemStart; k < i; k++) {
      const token = children[k];
      if (token.type === 'case') isCasePattern = true;
      if (token.type === 'pattern') {
        const names = new Set<string>();
        collectPatternNames(token, names);
        for (const name of names) {
          bindings.push({ name, itemEndIndex, kind: 'shadowed', rawType: undefined });
        }
      } else if (token.type === 'value_binding_pattern') {
        const next = children[k + 1];
        if (next && token.nextSibling?.id === next.id && next.parent?.id === stmt.id) {
          const isBoundId = stmt
            .childrenForFieldName('bound_identifier')
            .some((b) => b.id === next.id);
          if (isBoundId) {
            let typeText: string | undefined;
            let rhs: SyntaxNode | undefined;
            let hasEq = false;
            for (let m = k + 2; m < i; m++) {
              const tail = children[m];
              if (tail.type === 'type_annotation') typeText = tail.firstNamedChild?.text;
              else if (tail.type === '=') hasEq = true;
              else if (hasEq && !rhs && tail.isNamed) rhs = tail;
            }
            const isSameName =
              !isCasePattern &&
              typeText === undefined &&
              (!hasEq || (rhs?.type === 'simple_identifier' && rhs.text === next.text));
            bindings.push({
              name: next.text,
              itemEndIndex,
              kind: isSameName ? 'rebound' : 'shadowed',
              rawType: typeText,
            });
          }
        }
      }
    }
    itemStart = i + 1;
  }
  cache.conditions.set(stmt.id, bindings);
  return bindings;
}

function getForPatternNames(forStmt: SyntaxNode, cache: FileAstCache): ReadonlySet<string> {
  const cached = cache.forPatterns.get(forStmt.id);
  if (cached) return cached;
  const names = new Set<string>();
  const item = forStmt.childForFieldName('item');
  if (item) collectPatternNames(item, names);
  cache.forPatterns.set(forStmt.id, names);
  return names;
}

function getSwitchEntryBindings(
  entry: SyntaxNode,
  cache: FileAstCache,
): ReadonlyMap<string, string | undefined> {
  const cached = cache.switchEntries.get(entry.id);
  if (cached) return cached;
  const names = new Map<string, string | undefined>();
  for (const child of entry.namedChildren) {
    if (child.type !== 'switch_pattern') continue;
    const found = new Set<string>();
    collectPatternNames(child, found);
    for (const n of found) names.set(n, undefined);
  }
  cache.switchEntries.set(entry.id, names);
  return names;
}

function getClosureBindings(
  lambda: SyntaxNode,
  cache: FileAstCache,
): ReadonlyMap<string, ClosureBinding> {
  const cached = cache.closures.get(lambda.id);
  if (cached) return cached;
  const bindings = new Map<string, ClosureBinding>();
  const funcType = lambda.namedChildren.find((c) => c.type === 'lambda_function_type');
  const params = funcType?.namedChildren.find((c) => c.type === 'lambda_function_type_parameters');
  for (const param of params?.namedChildren ?? []) {
    if (param.type !== 'lambda_parameter') continue;
    const nameNode = param.childForFieldName('name') ?? param.firstNamedChild;
    if (!nameNode) continue;
    const typeNode = param.namedChildCount > 1 ? param.namedChild(1) : null;
    bindings.set(nameNode.text, { isShortCapture: false, rawType: typeNode?.text });
  }
  const captureList = lambda.namedChildren.find((c) => c.type === 'capture_list');
  for (const item of captureList?.namedChildren ?? []) {
    if (item.type !== 'capture_list_item') continue;
    const nameNode = item.childForFieldName('name');
    if (!nameNode) continue;
    const hasInitializer = item.children.some((c) => c.type === '=');
    if (!bindings.has(nameNode.text)) {
      bindings.set(nameNode.text, { isShortCapture: !hasInitializer, rawType: undefined });
    }
  }
  cache.closures.set(lambda.id, bindings);
  return bindings;
}

function getStatementsIndex(block: SyntaxNode, cache: FileAstCache): StatementsIndex {
  const cached = cache.statements.get(block.id);
  if (cached) return cached;
  const order = new Map<number, number>();
  const byName = new Map<string, StatementsBindingEntry[]>();
  const add = (name: string, entry: StatementsBindingEntry): void => {
    const list = byName.get(name);
    if (list) list.push(entry);
    else byName.set(name, [entry]);
  };
  const children = block.namedChildren;
  for (let i = 0; i < children.length; i++) {
    const stmt = children[i];
    order.set(stmt.id, i);
    if (stmt.type === 'property_declaration') {
      for (const decl of declaratorsOfProperty(stmt, cache)) {
        add(decl.name, { stmtIndex: i, kind: 'local', rawType: decl.rawType });
      }
    } else if (stmt.type === 'guard_statement') {
      for (const cond of extractConditionBindings(stmt, cache)) {
        add(cond.name, {
          stmtIndex: i,
          kind: cond.kind === 'rebound' ? 'guard-rebound' : 'guard-shadowed',
          rawType: cond.rawType,
        });
      }
    }
  }
  const index: StatementsIndex = { order, byName };
  cache.statements.set(block.id, index);
  return index;
}

function lookupOwnerDeclaration(
  node: SyntaxNode,
  name: string,
  cache: FileAstCache,
): string | undefined {
  if (node.type === 'function_declaration' || node.type === 'init_declaration') {
    let map = cache.fnParams.get(node.id);
    if (!map) {
      const built = new Map<string, string>();
      for (const p of swiftMethodConfig.extractParameters?.(node) ?? []) {
        if (p.name) built.set(p.name, p.rawType ?? '');
      }
      map = built;
      cache.fnParams.set(node.id, map);
    }
    return map.get(name);
  }
  if (node.type === 'class_declaration') {
    let map = cache.classProps.get(node.id);
    if (!map) {
      const built = new Map<string, string | undefined>();
      const body = node.childForFieldName('body');
      for (const child of body?.namedChildren ?? []) {
        if (child.type !== 'property_declaration') continue;
        for (const decl of declaratorsOfProperty(child, cache)) {
          if (!built.has(decl.name)) built.set(decl.name, decl.rawType);
        }
      }
      map = built;
      cache.classProps.set(node.id, map);
    }
    return map.has(name) ? (map.get(name) ?? '') : undefined;
  }
  return undefined;
}

function resolveResult(
  rawType: string | undefined,
  containerUnwrapped: boolean,
): ContainerLookupResult | undefined {
  return rawType !== undefined ? { rawType, containerUnwrapped } : undefined;
}

function findEnclosingContainer(
  site: SyntaxNode,
  name: string,
  cache: FileAstCache,
): ContainerLookupResult | undefined {
  let containerUnwrapped = false;
  for (let node: SyntaxNode | null = site; node; node = node.parent) {
    const parent = node.parent;
    if (parent) {
      // Paired declarator within the same let/var declaration (`let xs = [Item()], decoy: [Item?] = []`).
      if (parent.type === 'property_declaration') {
        const decls = declaratorsOfProperty(parent, cache);
        for (let i = decls.length - 1; i >= 0; i--) {
          const d = decls[i];
          if (d.name === name && d.endIndex <= site.startIndex) {
            return resolveResult(d.rawType, containerUnwrapped);
          }
        }
      }

      // Closure parameter / non-shorthand capture inside closure body.
      if (parent.type === 'lambda_literal' && node.type === 'statements') {
        const closure = getClosureBindings(parent, cache).get(name);
        if (closure && !closure.isShortCapture) {
          return resolveResult(closure.rawType, containerUnwrapped);
        }
      }

      // For-loop pattern: inspect ONLY the loop's own `item:` pattern, never nested helpers.
      if (
        parent.type === 'for_statement' &&
        node.id !== parent.childForFieldName('item')?.id &&
        node.id !== parent.childForFieldName('collection')?.id
      ) {
        if (getForPatternNames(parent, cache).has(name)) return undefined;
      }

      // Switch case pattern binding: applies to `where` guard and `statements`, not pattern itself.
      if (parent.type === 'switch_entry' && node.type !== 'switch_pattern') {
        const entryMap = getSwitchEntryBindings(parent, cache);
        if (entryMap.has(name)) return resolveResult(entryMap.get(name), containerUnwrapped);
      }

      // Conditional binding (`if` / `guard` / `while`) in condition list or success body.
      if (
        parent.type === 'if_statement' ||
        parent.type === 'guard_statement' ||
        parent.type === 'while_statement'
      ) {
        const firstStmts = parent.namedChildren.find((c) => c.type === 'statements');
        const inSuccessBody =
          parent.type !== 'guard_statement' && firstStmts?.id === node.id;
        const inConditionList = node.type !== 'statements' && node.type !== 'else';
        if (inSuccessBody || inConditionList) {
          const conds = extractConditionBindings(parent, cache);
          for (let i = conds.length - 1; i >= 0; i--) {
            const c = conds[i];
            if (c.name !== name) continue;
            if (inConditionList && c.itemEndIndex > site.startIndex) continue;
            if (c.kind === 'rebound') {
              containerUnwrapped = true;
              break;
            }
            return resolveResult(c.rawType, containerUnwrapped);
          }
        }
      }

      // Pre-indexed statements block lookup (O(1) per scope instead of O(N^2) sibling scan).
      if (parent.type === 'statements') {
        const idx = getStatementsIndex(parent, cache);
        const myOrder = idx.order.get(node.id);
        const entries = myOrder !== undefined ? idx.byName.get(name) : undefined;
        if (entries && myOrder !== undefined) {
          for (let i = entries.length - 1; i >= 0; i--) {
            const entry = entries[i];
            if (entry.stmtIndex >= myOrder) continue;
            if (entry.kind === 'guard-rebound') {
              containerUnwrapped = true;
            } else if (entry.kind === 'guard-shadowed') {
              return resolveResult(entry.rawType, containerUnwrapped);
            } else {
              return resolveResult(entry.rawType, containerUnwrapped);
            }
          }
        }
      }
    }

    const declared = lookupOwnerDeclaration(node, name, cache);
    if (declared !== undefined) return { rawType: declared, containerUnwrapped };
  }
  return undefined;
}

/** A named Array container can supply new element evidence only across a
 * valid access. Optional chaining on the container does not unwrap its element. */
export function swiftOptionalIndexAllowed(subscript: SyntaxNode): boolean {
  const base = subscript.firstNamedChild;
  if (base?.type !== 'simple_identifier') return true;
  const cache = getFileCache(subscript);
  const info = findEnclosingContainer(subscript, base.text, cache);
  if (!info) return true;
  const container = parseArrayContainer(info.rawType);
  if (!container) return true;
  if (
    container.optionalContainer &&
    !subscript.children.some((c) => c.type === '?' || c.type === '!') &&
    !info.containerUnwrapped
  ) {
    return false;
  }
  if (isOptionalElementType(container.element)) {
    return hasPostSubscriptUnwrap(subscript);
  }
  return true;
}
