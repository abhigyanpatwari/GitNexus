import type { Range } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import type { ImportResolutionWorkspace } from '../../scope-resolution/contract/scope-resolver.js';
import { rustModuleLocations } from './module-tree.js';
import { canonicalRustIdent, cfgOperands, cfgPredicate } from './visibility.js';

type Level = 'allow' | 'deny' | 'forbid';

export interface OverflowRule {
  readonly level: Level;
  /** An inner attribute on the source file applies to the entire file. */
  readonly range?: Range;
  /** An attribute on a module also applies to its out-of-line children. */
  readonly module?: string;
}

function conditionalLevel([predicate, ...attributes]: SyntaxNode[][]): Level | undefined {
  const active = cfgPredicate(predicate ?? []);
  if (active === false) return;
  let result: Level | undefined;
  for (const [attribute, tree] of attributes) {
    if (!attribute || !tree) continue;
    const level = overflowLevel(attribute.text, tree);
    if (level === 'forbid') return level;
    if (level) result = level;
  }
  // An unknown feature can restrict a surrounding allowance. It cannot
  // establish permission to truncate a literal in every build.
  return active === undefined && result === 'allow' ? undefined : result;
}

function overflowLevel(name: string, args: SyntaxNode | null): Level | undefined {
  if (args?.type !== 'token_tree') return;
  const operands = cfgOperands(args);
  if (name === 'cfg_attr') return conditionalLevel(operands);
  if (!operands.some(([token]) => token?.text === 'overflowing_literals')) return;
  if (name === 'deny' || name === 'forbid') return name;
  if (name === 'allow' || name === 'warn' || name === 'expect') return 'allow';
}

function attributedItem(attr: SyntaxNode): SyntaxNode | null {
  if (attr.type === 'inner_attribute_item') return attr.parent;
  let item = attr.nextNamedSibling;
  while (item?.isExtra || item?.type === 'attribute_item') item = item.nextNamedSibling;
  return item;
}

function attributeModule(item: SyntaxNode): string | undefined {
  let node: SyntaxNode | null = item.type === 'declaration_list' ? item.parent : item;
  if (node?.type !== 'mod_item') return;
  const path: string[] = [];
  while (node?.type === 'mod_item') {
    const name = node.childForFieldName('name')?.text;
    if (!name) return;
    path.push(canonicalRustIdent(name));
    node = node.parent?.parent ?? null;
  }
  path.reverse();
  return path.join('::');
}

/** Capture once while the AST is live. Doc strings, comments and inactive
 * cfg_attr branches cannot grant permission to truncate a constant. */
export function collectOverflowLints(root: SyntaxNode): OverflowRule[] | undefined {
  if (!root.text.includes('overflowing_literals')) return;
  const rules: OverflowRule[] = [];
  for (const attr of root.descendantsOfType(['attribute_item', 'inner_attribute_item'])) {
    const spec = attr.firstNamedChild;
    if (spec?.type !== 'attribute') continue;
    const level = overflowLevel(
      spec.firstNamedChild?.text ?? '',
      spec.childForFieldName('arguments'),
    );
    if (!level) continue;
    const item = attributedItem(attr);
    if (!item) continue;
    if (item.type === 'source_file') rules.push({ level });
    else
      rules.push({
        level,
        module: attributeModule(item),
        range: {
          startLine: item.startPosition.row + 1,
          startCol: item.startPosition.column,
          endLine: item.endPosition.row + 1,
          endCol: item.endPosition.column,
        },
      });
  }
  if (rules.length) return rules;
}

function levelAt(rules: readonly OverflowRule[] = [], at?: Range | string): Level | undefined {
  let level: Level | undefined;
  for (const rule of rules) {
    if (rule.range && !matchesModule(rule, at)) continue;
    if (rule.level === 'forbid') return 'forbid';
    level = rule.level;
  }
  return level;
}

function matchesModule(rule: OverflowRule, at?: Range | string): boolean {
  if (typeof at !== 'string') return !!at && !!rule.range && contains(rule.range, at);
  return rule.module !== undefined && (at === rule.module || at.startsWith(rule.module + '::'));
}

function contains(range: Range, { startLine: line, startCol: col }: Range): boolean {
  return (
    (line > range.startLine || (line === range.startLine && col >= range.startCol)) &&
    (line < range.endLine || (line === range.endLine && col < range.endCol))
  );
}

/** This lookup runs only for an out-of-range literal. A file shared by
 * several crates needs permission in every compiling target. */
export function permitsOverflow(
  rules: ReadonlyMap<string, readonly OverflowRule[]>,
  file: string,
  at: Range | undefined,
  workspace: ImportResolutionWorkspace,
): boolean {
  if (!rules.size) return false;
  const local = levelAt(rules.get(file), at);
  if (local === 'deny' || local === 'forbid') return false;
  const locations = rustModuleLocations(file, '', ['self'], false, workspace);
  if (!locations?.length) return false;
  return locations.every((location) => {
    let level: Level | undefined = local;
    for (let child = location; child.parent; child = child.parent) {
      const { parent, segment } = child;
      if (parent.file === child.file) continue;
      const path = parent.module ? parent.module + '::' + segment : segment;
      const inherited = levelAt(rules.get(parent.file), path);
      if (inherited === 'forbid') return false;
      level ??= inherited;
    }
    return level === 'allow';
  });
}
