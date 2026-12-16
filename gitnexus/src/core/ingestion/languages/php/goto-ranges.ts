import type { SyntaxNode } from '../../utils/ast-helpers.js';

type ScopeOf = (node: SyntaxNode) => SyntaxNode;
interface Transfer {
  readonly node: SyntaxNode;
  readonly label: SyntaxNode;
  readonly scope: number;
}
interface ForwardRange {
  readonly origin: SyntaxNode;
  readonly label: SyntaxNode;
  readonly until: number;
}
interface ForwardIndex {
  readonly ranges: ForwardRange[];
  readonly ends: number[];
}
interface BackwardRange {
  readonly from: number;
  readonly to: number;
  readonly label: SyntaxNode;
}

/** First index whose number is at least the threshold, or the length of the array. */
function lowerBound(sorted: readonly number[], threshold: number): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (sorted[middle] < threshold) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Each target is looked up in its own callable. A label in a nested callable shares no edges with its parent. */
function transfersOf(nodes: readonly SyntaxNode[], scopeOf: ScopeOf): Transfer[] {
  const labels = new Map<string, SyntaxNode>();
  for (const node of nodes) {
    if (node.type === 'named_label_statement')
      labels.set(`${scopeOf(node).id}:${node.firstNamedChild?.text}`, node);
  }
  const transfers: Transfer[] = [];
  for (const node of nodes) {
    if (node.type !== 'goto_statement') continue;
    const scope = scopeOf(node).id;
    const label = labels.get(`${scope}:${node.firstNamedChild?.text}`);
    if (label) transfers.push({ node, label, scope });
  }
  return transfers;
}

function targetPositions(transfers: readonly Transfer[]): Map<number, number[]> {
  const positions = new Map<number, number[]>();
  for (const { label } of transfers) {
    const parent = label.parent;
    if (!parent) continue;
    const starts = positions.get(parent.id) ?? [];
    starts.push(label.startIndex);
    positions.set(parent.id, starts);
  }
  for (const starts of positions.values()) starts.sort((a, b) => a - b);
  return positions;
}

class BackwardIndex {
  private readonly previousStart = new Map<string, number>();
  private readonly starts: readonly number[];
  private readonly maxEnds: number[];
  private readonly leaves: number;
  constructor(private readonly ranges: BackwardRange[]) {
    ranges.sort((a, b) => a.from - b.from);
    this.starts = ranges.map((range) => range.from);
    this.leaves = 2 ** Math.ceil(Math.log2(ranges.length));
    const tree = new Array<number>(this.leaves * 2).fill(-1);
    for (const [index, range] of ranges.entries()) tree[this.leaves + index] = range.to;
    for (let i = this.leaves - 1; i > 0; i--) tree[i] = Math.max(tree[2 * i], tree[2 * i + 1]);
    this.maxEnds = tree;
  }

  /** Stores arrive in completion order. If an earlier store reached further into the file,
   * every qualifying backward jump that starts there already saw this variable. */
  firstWrites(name: string, write: SyntaxNode): BackwardRange[] {
    const previous = this.previousStart.get(name) ?? -1;
    const start = write.startIndex;
    if (start <= previous) return [];
    this.previousStart.set(name, start);
    const lower = lowerBound(this.starts, previous + 1);
    const upper = lowerBound(this.starts, start + 1);
    if (lower === upper) return [];
    const result: BackwardRange[] = [];
    const end = write.endIndex;
    const visit = (index: number, left: number, right: number): void => {
      if (right <= lower || left >= upper || this.maxEnds[index] < end) return;
      if (right - left === 1) {
        result.push(this.ranges[left]);
        return;
      }
      const middle = (left + right) / 2;
      visit(index * 2, left, middle);
      visit(index * 2 + 1, middle, right);
    };
    visit(1, 0, this.leaves);
    return result.sort((a, b) => a.to - b.to);
  }
}

/** Index forward and backward jumps once per callable. */
export class PhpGotoRanges {
  private readonly forward = new Map<number, ForwardIndex>();
  private readonly backward = new Map<number, BackwardIndex>();
  constructor(nodes: readonly SyntaxNode[], scopeOf: ScopeOf) {
    const transfers = transfersOf(nodes, scopeOf);
    const positions = targetPositions(transfers);
    const backward = new Map<number, BackwardRange[]>();
    for (const transfer of transfers) {
      const { scope, node, label } = transfer;
      if (label.startIndex < node.startIndex) {
        const ranges = backward.get(scope) ?? [];
        ranges.push({ from: label.endIndex, to: node.startIndex, label });
        backward.set(scope, ranges);
      } else this.addForward(transfer, positions);
    }
    for (const [scope, ranges] of backward) this.backward.set(scope, new BackwardIndex(ranges));
  }

  private addForward(
    { node, label, scope }: Transfer,
    positions: ReadonlyMap<number, number[]>,
  ): void {
    const parent = node.parent;
    let until = node.endIndex;
    if (parent && parent.id === label.parent?.id) {
      const starts = positions.get(parent.id) ?? [];
      until = starts[lowerBound(starts, until)] ?? label.startIndex;
    }
    const index = this.forward.get(scope) ?? { ranges: [], ends: [] };
    index.ranges.push({ origin: node, label, until });
    index.ends.push(Math.max(index.ends.at(-1) ?? -1, label.startIndex));
    this.forward.set(scope, index);
  }

  enclosing(
    scope: number,
    node: SyntaxNode,
  ): { origin: SyntaxNode; label: SyntaxNode; definite: boolean } | undefined {
    const index = this.forward.get(scope);
    if (!index) return undefined;
    // Transfers are in source order. The first prefix whose furthest target contains the
    // end is the first matching transfer, provided it also precedes the beginning.
    const range = index.ranges[lowerBound(index.ends, node.endIndex)];
    if (!range || range.origin.endIndex > node.startIndex) return undefined;
    return { origin: range.origin, label: range.label, definite: node.endIndex <= range.until };
  }

  firstBackwardWrites(scope: number, name: string, node: SyntaxNode): readonly BackwardRange[] {
    return this.backward.get(scope)?.firstWrites(name, node) ?? [];
  }
}
