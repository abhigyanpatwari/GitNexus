import type { SymbolDefinition } from 'gitnexus-shared';

type Members = { name: string; defs: SymbolDefinition[] } | Map<string, SymbolDefinition[]>;

/** Many owners have just one field or method name, even with overloads.
 * Allocate a map only for a second name. Keep the original definition array
 * so earlier lookups continue to observe registrations in order. */
export class OwnerMemberIndex {
  private readonly byOwner = new Map<string, Members>();

  get(owner: string, name: string): readonly SymbolDefinition[] | undefined {
    const members = this.byOwner.get(owner);
    if (members instanceof Map) return members.get(name);
    return members?.name === name ? members.defs : undefined;
  }

  add(owner: string, name: string, def: SymbolDefinition): void {
    const members = this.byOwner.get(owner);
    if (!members) {
      this.byOwner.set(owner, { name, defs: [def] });
    } else if (members instanceof Map) {
      const defs = members.get(name);
      if (defs) defs.push(def);
      else members.set(name, [def]);
    } else if (members.name === name) {
      members.defs.push(def);
    } else {
      const byName = new Map<string, SymbolDefinition[]>();
      byName.set(members.name, members.defs);
      byName.set(name, [def]);
      this.byOwner.set(owner, byName);
    }
  }

  clear(): void {
    this.byOwner.clear();
  }
}
