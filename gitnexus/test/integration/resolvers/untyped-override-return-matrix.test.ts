/**
 * Regression matrix for #4488: an untyped method override must not fall through
 * to a base method's return type (including `Self` / receiver-relative types)
 * unless the override can be shown to return `self`/`this`, construct the
 * enclosing class, or delegate to `super`.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'path';
import {
  getRelationships,
  runPipelineFromRepo,
  writeFixtureRepo,
  type PipelineResult,
  type RelEdge,
} from './helpers.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function runCase(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-untyped-override-'));
  tempDirs.push(dir);
  writeFixtureRepo(dir, files);
  const result = await runPipelineFromRepo(dir, () => {}, { skipGraphPhases: true });
  return { result, calls: getRelationships(result, 'CALLS') };
}

function targetStartLine(result: PipelineResult, edge: RelEdge | undefined): number {
  if (edge === undefined) return -1;
  return result.graph.getNode(edge.rel.targetId)?.properties.startLine ?? -1;
}

function classMethodLine(result: PipelineResult, className: string, methodName: string): number {
  for (const node of result.graph.iterNodes()) {
    if (node.label === 'Class' && node.properties.name === className) {
      for (const rel of result.graph.iterRelationships()) {
        if (rel.type === 'HAS_METHOD' && rel.sourceId === node.id) {
          const target = result.graph.getNode(rel.targetId);
          if (target?.properties.name === methodName) {
            return target.properties.startLine ?? -1;
          }
        }
      }
    }
  }
  return -1;
}

function expectCallsClassMethod(
  result: PipelineResult,
  calls: RelEdge[],
  callerName: string,
  className: string,
  methodName: string,
): void {
  const edge = calls.find((e) => e.source === callerName && e.target === methodName);
  expect(edge, `expected ${callerName} -> ${className}.${methodName}`).toBeDefined();
  const expectedLine = classMethodLine(result, className, methodName);
  expect(expectedLine).toBeGreaterThanOrEqual(0);
  expect(targetStartLine(result, edge)).toBe(expectedLine);
}

describe('untyped override return-type boundary (#4488)', () => {
  it('Python: stops at untyped/rebound/static/async overrides, preserves receiver alias, fresh construction, else-branch, and super().step()', async () => {
    const { result, calls } = await runCase({
      'app.py': `from typing import Self

class Other:
    def run(self):
        return "Other.run"

class Q:
    def step(self) -> Self:
        return self

    def run(self):
        return "Q.run"

class SubOther(Q):
    def step(self):
        return Other()

    def run(self):
        return "SubOther.run"

class SubSelf(Q):
    def step(self):
        return self

    def run(self):
        return "SubSelf.run"

class SubAlias(Q):
    def step(self):
        same = self
        return same

    def run(self):
        return "SubAlias.run"

class SubFresh(Q):
    def step(self):
        return SubFresh()

    def run(self):
        return "SubFresh.run"

class SubCustomParam(Q):
    def step(receiver):
        return receiver

    def run(self):
        return "SubCustomParam.run"

class SubBranch(Q):
    def step(self, flag: bool):
        if flag:
            return self
        else:
            return self

    def run(self):
        return "SubBranch.run"

class SubSuper(Q):
    def step(self):
        return super().step()

    def run(self):
        return "SubSuper.run"

class SubRebind(Q):
    def step(self):
        self = Other()
        return self

    def run(self):
        return "SubRebind.run"

class SubStatic(Q):
    @staticmethod
    def step(self):
        return self

    def run(self):
        return "SubStatic.run"

class SubAsync(Q):
    async def step(self):
        return self

    def run(self):
        return "SubAsync.run"

class BaseUntyped:
    def step(self):
        return self

    def run(self):
        return "BaseUntyped.run"

class SubUntypedInherit(BaseUntyped):
    def run(self):
        return "SubUntypedInherit.run"

class SubUntypedOther(BaseUntyped):
    def step(self):
        return Other()

    def run(self):
        return "SubUntypedOther.run"

def use_sub_other():
    return SubOther().step().run()

def use_sub_self():
    return SubSelf().step().run()

def use_sub_alias():
    return SubAlias().step().run()

def use_sub_fresh():
    return SubFresh().step().run()

def use_sub_custom_param():
    return SubCustomParam().step().run()

def use_sub_branch():
    return SubBranch().step(True).run()

def use_sub_super():
    return SubSuper().step().run()

def use_sub_rebind():
    return SubRebind().step().run()

def use_sub_static():
    return SubStatic().step(Other()).run()

def use_sub_async():
    return SubAsync().step().run()

def use_untyped_inherit():
    return SubUntypedInherit().step().run()

def use_untyped_other():
    return SubUntypedOther().step().run()
`,
    });

    expect(calls.some((e) => e.source === 'use_sub_other' && e.target === 'run')).toBe(false);
    expectCallsClassMethod(result, calls, 'use_sub_self', 'SubSelf', 'run');
    expectCallsClassMethod(result, calls, 'use_sub_alias', 'SubAlias', 'run');
    expectCallsClassMethod(result, calls, 'use_sub_fresh', 'SubFresh', 'run');
    expectCallsClassMethod(result, calls, 'use_sub_custom_param', 'SubCustomParam', 'run');
    expectCallsClassMethod(result, calls, 'use_sub_branch', 'SubBranch', 'run');
    expectCallsClassMethod(result, calls, 'use_sub_super', 'SubSuper', 'run');
    expect(calls.some((e) => e.source === 'use_sub_rebind' && e.target === 'run')).toBe(false);
    expect(calls.some((e) => e.source === 'use_sub_static' && e.target === 'run')).toBe(false);
    expect(calls.some((e) => e.source === 'use_sub_async' && e.target === 'run')).toBe(false);
    expectCallsClassMethod(result, calls, 'use_untyped_inherit', 'SubUntypedInherit', 'run');
    expect(calls.some((e) => e.source === 'use_untyped_other' && e.target === 'run')).toBe(false);
  });

  it('TypeScript: stops at untyped/async overrides, preserves this, alias, else-branch, and super.step()', async () => {
    const { result, calls } = await runCase({
      'app.ts': `class Other {
  step(): Q { return new Q(); }
  run() { return "Other.run"; }
}

class Q {
  step(): Q { return this; }
  run() { return "Q.run"; }
}

class SubOther extends Q {
  step() { return new Other(); }
  run() { return "SubOther.run"; }
}

class SubSelf extends Q {
  step() { return this; }
  run() { return "SubSelf.run"; }
}

class SubAlias extends Q {
  step() {
    const same = this;
    return same;
  }
  run() { return "SubAlias.run"; }
}

class SubBranch extends Q {
  step(flag: boolean = true) {
    if (flag) {
      return this;
    } else {
      return this;
    }
  }
  run() { return "SubBranch.run"; }
}

class SubSuper extends Q {
  step() { return super.step(); }
  run() { return "SubSuper.run"; }
}

function useSubOther() {
  const s = new SubOther();
  return s.step().run();
}

function useSubSelf() {
  const s = new SubSelf();
  return s.step().run();
}

function useSubAlias() {
  const s = new SubAlias();
  return s.step().run();
}

function useSubBranch() {
  const s = new SubBranch();
  return s.step(true).run();
}

function useSubSuper() {
  const s = new SubSuper();
  return s.step().run();
}
`,
    });

    expect(calls.some((e) => e.source === 'useSubOther' && e.target === 'run')).toBe(false);
    expectCallsClassMethod(result, calls, 'useSubSelf', 'SubSelf', 'run');
    expectCallsClassMethod(result, calls, 'useSubAlias', 'SubAlias', 'run');
    expectCallsClassMethod(result, calls, 'useSubBranch', 'SubBranch', 'run');
    expectCallsClassMethod(result, calls, 'useSubSuper', 'Q', 'run');
  });

  it('JavaScript: stops at untyped/async overrides, preserves this and super.step() -> SubSuper.run', async () => {
    const { result, calls } = await runCase({
      'app.js': `class Other {
  run() { return "Other.run"; }
}

class Q {
  step() { return this; }
  run() { return "Q.run"; }
}

class SubOther extends Q {
  step() { return new Other(); }
  run() { return "SubOther.run"; }
}

class SubSelf extends Q {
  step() { return this; }
  run() { return "SubSelf.run"; }
}

class SubSuper extends Q {
  step() { return super.step(); }
  run() { return "SubSuper.run"; }
}

class SubAsync extends Q {
  async step() { return this; }
  run() { return "SubAsync.run"; }
}

function useSubOther() {
  const s = new SubOther();
  return s.step().run();
}

function useSubSelf() {
  const s = new SubSelf();
  return s.step().run();
}

function useSubSuper() {
  const s = new SubSuper();
  return s.step().run();
}

function useSubAsync() {
  const s = new SubAsync();
  return s.step().run();
}
`,
    });

    expect(calls.some((e) => e.source === 'useSubOther' && e.target === 'run')).toBe(false);
    expectCallsClassMethod(result, calls, 'useSubSelf', 'SubSelf', 'run');
    expectCallsClassMethod(result, calls, 'useSubSuper', 'SubSuper', 'run');
    expect(calls.some((e) => e.source === 'useSubAsync' && e.target === 'run')).toBe(false);
  });

  it('Ruby: stops at untyped override and block return, preserves self and super -> SubSuper.run', async () => {
    const { result, calls } = await runCase({
      'app.rb': `class Other
  def run
    "Other.run"
  end
end

class Q
  def step
    self
  end

  def run
    "Q.run"
  end
end

class SubOther < Q
  def step
    Other.new
  end

  def run
    "SubOther.run"
  end
end

class SubBlockReturn < Q
  def step
    [1].each { return Other.new }
    self
  end

  def run
    "SubBlockReturn.run"
  end
end

class SubSelf < Q
  def step
    self
  end

  def run
    "SubSelf.run"
  end
end

class SubSuper < Q
  def step
    super
  end

  def run
    "SubSuper.run"
  end
end

def use_sub_other
  SubOther.new.step.run
end

def use_sub_block_return
  SubBlockReturn.new.step.run
end

def use_sub_self
  SubSelf.new.step.run
end

def use_sub_super
  SubSuper.new.step.run
end
`,
    });

    // Ruby infers Other.new -> Other, so use_sub_other -> run resolves to Other.run, NEVER SubOther.run or Q.run
    const subOtherRun = calls.find((e) => e.source === 'use_sub_other' && e.target === 'run');
    if (subOtherRun !== undefined) {
      expect(targetStartLine(result, subOtherRun)).toBe(classMethodLine(result, 'Other', 'run'));
    }
    expect(calls.some((e) => e.source === 'use_sub_block_return' && e.target === 'run')).toBe(
      false,
    );
    expectCallsClassMethod(result, calls, 'use_sub_self', 'SubSelf', 'run');
    expectCallsClassMethod(result, calls, 'use_sub_super', 'SubSuper', 'run');
  });

  it('PHP: stops at untyped override, ignores unused closure, preserves $this and case-insensitive parent::STEP()', async () => {
    const { result, calls } = await runCase({
      'app.php': `<?php
class Other {
  public function run() { return "Other.run"; }
}

class Q {
  /** @return Q */
  public function step() { return $this; }
  public function run() { return "Q.run"; }
}

class SubOther extends Q {
  public function step() { return new Other(); }
  public function run() { return "SubOther.run"; }
}

class SubSelf extends Q {
  public function step() { return $this; }
  public function run() { return "SubSelf.run"; }
}

class SubClosure extends Q {
  public function step() {
    $fn = function () { return new Other(); };
    return $this;
  }
  public function run() { return "SubClosure.run"; }
}

class SubSuper extends Q {
  public function step() { return parent::STEP(); }
  public function run() { return "SubSuper.run"; }
}

function use_sub_other() {
  $s = new SubOther();
  return $s->step()->run();
}

function use_sub_self() {
  $s = new SubSelf();
  return $s->step()->run();
}

function use_sub_closure() {
  $s = new SubClosure();
  return $s->step()->run();
}

function use_sub_super() {
  $s = new SubSuper();
  return $s->step()->run();
}
`,
    });

    expect(calls.some((e) => e.source === 'use_sub_other' && e.target === 'run')).toBe(false);
    expectCallsClassMethod(result, calls, 'use_sub_self', 'SubSelf', 'run');
    expectCallsClassMethod(result, calls, 'use_sub_closure', 'SubClosure', 'run');
    expectCallsClassMethod(result, calls, 'use_sub_super', 'Q', 'run');
  });

  it('Dart: stops at untyped override and super.step().other(), preserves this, arrow and block super.step()', async () => {
    const { result, calls } = await runCase({
      'app.dart': `class Other {
  String run() => 'Other.run';
}

class Q {
  step() => this;
  Other other() => Other();
  String run() => 'Q.run';
}

class SubOther extends Q {
  step() => Other();
  String run() => 'SubOther.run';
}

class SubSuperChain extends Q {
  step() => super.step().other();
  String run() => 'SubSuperChain.run';
}

class SubSelf extends Q {
  step() => this;
  String run() => 'SubSelf.run';
}

class SubSuperArrow extends Q {
  step() => super.step();
  String run() => 'SubSuperArrow.run';
}

class SubSuperBlock extends Q {
  step() {
    return super.step();
  }
  String run() => 'SubSuperBlock.run';
}

void useSubOther() {
  final s = SubOther();
  s.step().run();
}

void useSubSuperChain() {
  final s = SubSuperChain();
  s.step().run();
}

void useSubSelf() {
  final s = SubSelf();
  s.step().run();
}

void useSubSuperArrow() {
  final s = SubSuperArrow();
  s.step().run();
}

void useSubSuperBlock() {
  final s = SubSuperBlock();
  s.step().run();
}
`,
    });

    expect(calls.some((e) => e.source === 'useSubOther' && e.target === 'run')).toBe(false);
    expect(calls.some((e) => e.source === 'useSubSuperChain' && e.target === 'run')).toBe(false);
    expectCallsClassMethod(result, calls, 'useSubSelf', 'SubSelf', 'run');
    expectCallsClassMethod(result, calls, 'useSubSuperArrow', 'SubSuperArrow', 'run');
    expectCallsClassMethod(result, calls, 'useSubSuperBlock', 'SubSuperBlock', 'run');
  });
});
