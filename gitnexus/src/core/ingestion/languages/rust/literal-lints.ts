import type { Range } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import type { ImportResolutionWorkspace } from '../../scope-resolution/contract/scope-resolver.js';
import { rustCargoTargetRoots } from './cargo-targets.js';
import { rustLayoutCrateRootOf } from './import-target.js';
import { cfgOperands, cfgPredicate } from './visibility.js';

type Level = 'allow' | 'deny' | 'forbid';

export interface OverflowRule {
  readonly level: Level;
  /** An inner attribute on the source file applies to the entire file. */
  readonly range?: Range;
}

function overflowLevel(name: string, args: SyntaxNode | null): Level | undefined {
  if (args?.type !== 'token_tree') return;
  const operands = cfgOperands(args);
  if (name === 'cfg_attr') {
    if (cfgPredicate(operands[0] ?? []) !== true) return;
    for (const [attribute, tree] of operands.slice(1).reverse()) {
      const level = overflowLevel(attribute.text, tree);
      if (level) return level;
    }
    return;
  }
  if (!operands.some(([token]) => token.text === 'overflowing_literals')) return;
  if (name === 'deny' || name === 'forbid') return name;
  if (name === 'allow' || name === 'warn' || name === 'expect') return 'allow';
}

function attributedItem(attr: SyntaxNode): SyntaxNode | null {
  if (attr.type === 'inner_attribute_item') return attr.parent;
  let item = attr.nextNamedSibling;
  while (item?.isExtra || item?.type === 'attribute_item') item = item.nextNamedSibling;
  return item;
}

/** Capture once while the AST is live. Doc strings, comments and inactive
 * cfg_attr branches cannot grant permission to truncate a constant. */
export function collectOverflowLints(root: SyntaxNode): OverflowRule[] | undefined {
  if (!root.text.includes('overflowing_literals')) return;
  const rules: OverflowRule[] = [];
  for (const attr of root.descendantsOfType(['attribute_item', 'inner_attribute_item'])) {
    const spec = attr.firstNamedChild;
    if (!spec || spec.type !== 'attribute') continue;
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

function levelAt(rules: readonly OverflowRule[] = [], at?: Range): Level | undefined {
  let level: Level | undefined;
  for (const rule of rules) {
    if (rule.range && (!at || !contains(rule.range, at))) continue;
    if (rule.level === 'forbid') return 'forbid';
    level = rule.level;
  }
  return level;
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
  const roots = rustCargoTargetRoots(workspace.resolutionConfig, file) ?? [
    rustLayoutCrateRootOf(file, workspace, workspace.allFilePaths) ?? file,
  ];
  for (const root of roots) {
    const inherited = levelAt(rules.get(root));
    if (inherited === 'forbid' || (local ?? inherited) !== 'allow') return false;
  }
  return true;
}
