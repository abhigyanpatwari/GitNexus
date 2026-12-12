import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runPipelineFromRepo } from '../../src/core/ingestion/pipeline.js';

describe('Kotlin and Swift top-level free-function overloads (#4563)', () => {
  let root: string;
  let result: Awaited<ReturnType<typeof runPipelineFromRepo>>;

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-swift-overloads-4563-'));
    await fs.writeFile(
      path.join(root, 'c.kt'),
      `package q

fun helperOne(): Int = 10
fun helperTwo(): Int = 20

fun kfmt(x: Int): Int = helperOne()
fun kfmt(x: Int, y: Int): Int = helperTwo()
fun kfmt(x: String): Int = 3

fun useKt(): Int = kfmt(1) + kfmt(1, 2) + kfmt("ok")
`,
    );
    await fs.writeFile(
      path.join(root, 's.swift'),
      `func swiftHelperOne() -> Int { return 10 }
func swiftHelperTwo() -> Int { return 20 }

func f(_ x: Int) -> Int { return swiftHelperOne() }
func f(_ x: String) -> Int { return 2 }
func f(_ x: Int, _ y: Int) -> Int { return swiftHelperTwo() }

func useSwift() -> Int {
    return f(1, 2)
}
`,
    );
    result = await runPipelineFromRepo(root, () => {}, {});
  }, 120000);

  afterAll(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  function callsFrom(callerId: string): string[] {
    return [...result.graph.iterRelationships()]
      .filter((rel) => rel.type === 'CALLS' && rel.sourceId === callerId)
      .map((rel) => rel.targetId)
      .sort();
  }

  it('gives each Kotlin top-level overload a distinct Function node and links calls to their overload', () => {
    expect(result.graph.getNode('Function:c.kt:kfmt#1~Int')).toBeDefined();
    expect(result.graph.getNode('Function:c.kt:kfmt#2~Int,Int')).toBeDefined();
    expect(result.graph.getNode('Function:c.kt:kfmt#1~String')).toBeDefined();

    expect(callsFrom('Function:c.kt:useKt#0')).toEqual([
      'Function:c.kt:kfmt#1~Int',
      'Function:c.kt:kfmt#1~String',
      'Function:c.kt:kfmt#2~Int,Int',
    ]);
  });

  it('attributes calls inside each Kotlin overload to that overload id', () => {
    expect(callsFrom('Function:c.kt:kfmt#1~Int')).toEqual(['Function:c.kt:helperOne#0']);
    expect(callsFrom('Function:c.kt:kfmt#2~Int,Int')).toEqual(['Function:c.kt:helperTwo#0']);
  });

  it('gives each Swift top-level overload a distinct Function node and preserves enclosing caller attribution', () => {
    expect(result.graph.getNode('Function:s.swift:f#1~Int')).toBeDefined();
    expect(result.graph.getNode('Function:s.swift:f#1~String')).toBeDefined();
    expect(result.graph.getNode('Function:s.swift:f#2~Int,Int')).toBeDefined();

    expect(callsFrom('Function:s.swift:useSwift#0')).toEqual(['Function:s.swift:f#2~Int,Int']);
    expect(callsFrom('Function:s.swift:f#1~Int')).toEqual(['Function:s.swift:swiftHelperOne#0']);
    expect(callsFrom('Function:s.swift:f#2~Int,Int')).toEqual([
      'Function:s.swift:swiftHelperTwo#0',
    ]);
  });
});
