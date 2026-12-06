/**
 * Regression matrix for #4488: an untyped method override must not fall through
 * to a base method's return type (including `Self` / receiver-relative types)
 * unless the override can be shown to return `self`/`this` or delegate to `super`.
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

describe('untyped override return-type boundary (#4488)', () => {
  it('Python: stops at untyped override returning Other(), preserves self and super().step()', async () => {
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

class SubSuper(Q):
    def step(self):
        return super().step()

    def run(self):
        return "SubSuper.run"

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

def use_sub_super():
    return SubSuper().step().run()

def use_untyped_inherit():
    return SubUntypedInherit().step().run()

def use_untyped_other():
    return SubUntypedOther().step().run()
`,
    });

    // Untyped override returning Other() must NOT fall through to Q.step -> Self -> SubOther.run
    expect(calls.some((e) => e.source === 'use_sub_other' && e.target === 'run')).toBe(false);

    // Untyped override returning self resolves to SubSelf.run (lines 21-26)
    const subSelfRun = calls.find((e) => e.source === 'use_sub_self' && e.target === 'run');
    expect(subSelfRun).toBeDefined();
    expect(targetStartLine(result, subSelfRun)).toBeGreaterThanOrEqual(21);
    expect(targetStartLine(result, subSelfRun)).toBeLessThanOrEqual(26);

    // Untyped override returning super().step() keeps Q.step's Self -> SubSuper.run (lines 28-34)
    const subSuperRun = calls.find((e) => e.source === 'use_sub_super' && e.target === 'run');
    expect(subSuperRun).toBeDefined();
    expect(targetStartLine(result, subSuperRun)).toBeGreaterThanOrEqual(28);
    expect(targetStartLine(result, subSuperRun)).toBeLessThanOrEqual(34);

    // Unannotated base returning self: inherited keeps SubUntypedInherit.run, overridden with Other() stops
    const untypedInheritRun = calls.find(
      (e) => e.source === 'use_untyped_inherit' && e.target === 'run',
    );
    expect(untypedInheritRun).toBeDefined();
    expect(targetStartLine(result, untypedInheritRun)).toBeGreaterThanOrEqual(42);
    expect(targetStartLine(result, untypedInheritRun)).toBeLessThanOrEqual(45);

    expect(calls.some((e) => e.source === 'use_untyped_other' && e.target === 'run')).toBe(false);
  });

  it('TypeScript: stops at untyped override returning new Other(), preserves this and super.step()', async () => {
    const { result, calls } = await runCase({
      'app.ts': `class Other {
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

function useSubSuper() {
  const s = new SubSuper();
  return s.step().run();
}
`,
    });

    expect(calls.some((e) => e.source === 'useSubOther' && e.target === 'run')).toBe(false);

    const subSelfRun = calls.find((e) => e.source === 'useSubSelf' && e.target === 'run');
    expect(subSelfRun).toBeDefined();
    expect(targetStartLine(result, subSelfRun)).toBeGreaterThanOrEqual(15);
    expect(targetStartLine(result, subSelfRun)).toBeLessThanOrEqual(18);

    const subSuperRun = calls.find((e) => e.source === 'useSubSuper' && e.target === 'run');
    expect(subSuperRun).toBeDefined();
    expect(targetStartLine(result, subSuperRun)).toBeGreaterThanOrEqual(5);
    expect(targetStartLine(result, subSuperRun)).toBeLessThanOrEqual(8);
  });

  it('JavaScript: stops at untyped override returning new Other(), preserves this and super.step()', async () => {
    const { result, calls } = await runCase({
      'app.js': `class Other {
  run() { return "Other.run"; }
}

class Q {
  /** @returns {Q} */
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
`,
    });

    expect(calls.some((e) => e.source === 'useSubOther' && e.target === 'run')).toBe(false);

    const subSelfRun = calls.find((e) => e.source === 'useSubSelf' && e.target === 'run');
    expect(subSelfRun).toBeDefined();
    expect(targetStartLine(result, subSelfRun)).toBeGreaterThanOrEqual(16);
    expect(targetStartLine(result, subSelfRun)).toBeLessThanOrEqual(19);

    const subSuperRun = calls.find((e) => e.source === 'useSubSuper' && e.target === 'run');
    expect(subSuperRun).toBeDefined();
    expect(targetStartLine(result, subSuperRun)).toBeGreaterThanOrEqual(5);
    expect(targetStartLine(result, subSuperRun)).toBeLessThanOrEqual(9);
  });

  it('Ruby: stops at untyped override returning Other.new, preserves self and super', async () => {
    const { result, calls } = await runCase({
      'app.rb': `class Other
  def run
    "Other.run"
  end
end

class Q
  # @return [Q]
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

def use_sub_self
  SubSelf.new.step.run
end

def use_sub_super
  SubSuper.new.step.run
end
`,
    });

    // Ruby infers Other.new -> Other, so use_sub_other -> run resolves to Other.run (lines 1-5), NEVER SubOther.run or Q.run
    const subOtherRun = calls.find((e) => e.source === 'use_sub_other' && e.target === 'run');
    if (subOtherRun !== undefined) {
      expect(targetStartLine(result, subOtherRun)).toBeLessThanOrEqual(5);
    }

    const subSelfRun = calls.find((e) => e.source === 'use_sub_self' && e.target === 'run');
    expect(subSelfRun).toBeDefined();
    expect(targetStartLine(result, subSelfRun)).toBeGreaterThanOrEqual(28);
    expect(targetStartLine(result, subSelfRun)).toBeLessThanOrEqual(36);

    const subSuperRun = calls.find((e) => e.source === 'use_sub_super' && e.target === 'run');
    expect(subSuperRun).toBeDefined();
    expect(targetStartLine(result, subSuperRun)).toBeGreaterThanOrEqual(7);
    expect(targetStartLine(result, subSuperRun)).toBeLessThanOrEqual(16);
  });

  it('PHP: stops at untyped override returning new Other(), preserves $this and parent::step()', async () => {
    const { result, calls } = await runCase({
      'app.php': `<?php
class Other {
  public function run() { return "Other.run"; }
}

class Q {
  public function step(): Q { return $this; }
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

class SubSuper extends Q {
  public function step() { return parent::step(); }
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

function use_sub_super() {
  $s = new SubSuper();
  return $s->step()->run();
}
`,
    });

    expect(calls.some((e) => e.source === 'use_sub_other' && e.target === 'run')).toBe(false);

    const subSelfRun = calls.find((e) => e.source === 'use_sub_self' && e.target === 'run');
    expect(subSelfRun).toBeDefined();
    expect(targetStartLine(result, subSelfRun)).toBeGreaterThanOrEqual(16);
    expect(targetStartLine(result, subSelfRun)).toBeLessThanOrEqual(19);

    const subSuperRun = calls.find((e) => e.source === 'use_sub_super' && e.target === 'run');
    expect(subSuperRun).toBeDefined();
    expect(targetStartLine(result, subSuperRun)).toBeGreaterThanOrEqual(6);
    expect(targetStartLine(result, subSuperRun)).toBeLessThanOrEqual(9);
  });

  it('Dart: stops at untyped override returning Other(), preserves this and super.step()', async () => {
    const { result, calls } = await runCase({
      'app.dart': `class Other {
  String run() => 'Other.run';
}

class Q {
  Q step() => this;
  String run() => 'Q.run';
}

class SubOther extends Q {
  step() => Other();
  String run() => 'SubOther.run';
}

class SubSelf extends Q {
  step() => this;
  String run() => 'SubSelf.run';
}

class SubSuper extends Q {
  step() => super.step();
  String run() => 'SubSuper.run';
}

void useSubOther() {
  final s = SubOther();
  s.step().run();
}

void useSubSelf() {
  final s = SubSelf();
  s.step().run();
}

void useSubSuper() {
  final s = SubSuper();
  s.step().run();
}
`,
    });

    expect(calls.some((e) => e.source === 'useSubOther' && e.target === 'run')).toBe(false);

    const subSelfRun = calls.find((e) => e.source === 'useSubSelf' && e.target === 'run');
    expect(subSelfRun).toBeDefined();
    expect(targetStartLine(result, subSelfRun)).toBeGreaterThanOrEqual(15);
    expect(targetStartLine(result, subSelfRun)).toBeLessThanOrEqual(18);

    const subSuperRun = calls.find((e) => e.source === 'useSubSuper' && e.target === 'run');
    expect(subSuperRun).toBeDefined();
    expect(targetStartLine(result, subSuperRun)).toBeGreaterThanOrEqual(5);
    expect(targetStartLine(result, subSuperRun)).toBeLessThanOrEqual(8);
  });
});
