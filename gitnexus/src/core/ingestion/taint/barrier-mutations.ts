import type { FunctionDefUse, ProgramPoint } from '../cfg/reaching-defs.js';
import type { FunctionCfg } from '../cfg/types.js';

function useKey(block: number, stmt: number, binding: number): string {
  return `${block}:${stmt}:${binding}`;
}

interface AliasOrigins {
  definitions: Map<string, Set<string>>;
  sources: Map<string, string[]>;
}

const originsByDefUse = new WeakMap<FunctionDefUse, AliasOrigins>();

/** Link a use to the definitions that reach it, and each alias definition to its RHS use. */
function aliasOrigins(cfg: FunctionCfg, defUse: FunctionDefUse): AliasOrigins {
  const cached = originsByDefUse.get(defUse);
  if (cached) return cached;
  const origins: AliasOrigins = { definitions: new Map(), sources: new Map() };
  for (const { bindingIdx, def, use } of defUse.facts) {
    const target = useKey(use.blockIndex, use.stmtIndex, bindingIdx);
    const version = useKey(def.blockIndex, def.stmtIndex, bindingIdx);
    const definitions = origins.definitions.get(target) ?? new Set<string>();
    definitions.add(version);
    origins.definitions.set(target, definitions);
    if (origins.sources.has(version)) continue;
    const aliases =
      cfg.blocks[def.blockIndex]?.statements?.[def.stmtIndex]?.refinement?.barrier?.aliases ?? [];
    origins.sources.set(
      version,
      aliases
        .filter(([a]) => a === bindingIdx)
        .map(([, source]) => useKey(def.blockIndex, def.stmtIndex, source)),
    );
  }
  originsByDefUse.set(defUse, origins);
  return origins;
}

function aliasesSubject(origins: AliasOrigins, key: string, subject: CheckedMember): boolean {
  const checked = origins.definitions.get(
    useKey(subject.controllerBlock, subject.statementIndex, subject.subjectBinding),
  );
  if (!checked) return false;
  const stack = [key];
  const seen = new Set<string>();
  for (let use = stack.pop(); use !== undefined; use = stack.pop()) {
    if (seen.has(use)) continue;
    seen.add(use);
    for (const def of origins.definitions.get(use) ?? []) {
      if (checked.has(def)) return true;
      for (const source of origins.sources.get(def) ?? []) stack.push(source);
    }
  }
  return false;
}

interface CheckedMember {
  controllerBlock: number;
  statementIndex: number;
  subjectBinding: number;
  subjectProperty: string;
}

export function blockWritesCheckedMember(
  cfg: FunctionCfg,
  defUse: FunctionDefUse,
  block: number,
  subject: CheckedMember,
  sink: ProgramPoint,
  sinkEnd: number,
  reenters: boolean,
): boolean {
  const statements = cfg.blocks[block]?.statements ?? [];
  const firstPass = block === sink.blockIndex && !reenters;
  const limit = firstPass ? sink.stmtIndex + 1 : statements.length;
  for (let i = 0; i < limit; i++) {
    const cutoff = firstPass && i === sink.stmtIndex ? sinkEnd : Infinity;
    const writes = statements[i]?.refinement?.barrier?.writes;
    if (
      writes?.some((write) => {
        if (
          write.end >= cutoff ||
          (write.property !== undefined && write.property !== subject.subjectProperty)
        )
          return false;
        return (
          write.binding === subject.subjectBinding ||
          aliasesSubject(aliasOrigins(cfg, defUse), useKey(block, i, write.binding), subject)
        );
      })
    )
      return true;
  }
  return false;
}
