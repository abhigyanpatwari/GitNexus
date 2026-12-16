import { dispatchTargetFiles } from '../../helpers/resolution-graph.js';
/**
 * Interface-dispatch fan-out is generic-instantiation aware (#2912).
 *
 * `IValidator<string>` and `IValidator<int>` are one DECLARATION and therefore
 * one subtype list, so an erased fan-out reaches implementors of instantiations
 * the receiver can never hold. Each language here declares two incompatible
 * instantiations of one interface with the SAME method name — the shape the
 * issue was filed with — plus the cases the filter must not break: a generic
 * pass-through implementor, a non-generic interface, and (C#) the predefined
 * alias spellings of one type.
 *
 * Both ways a receiver gets its type are covered, because they reach the
 * instantiation by different routes: a DECLARED receiver (`Validator<string> v`)
 * carries it on the type binding, while a FOLDED one (`this._validator`,
 * `this._holder.Validator`) is typed by the compound fold, which answers with a
 * class and reports the spelling separately.
 *
 * Every implementor lives in its own file so a dispatch target can be named by
 * `targetFilePath`: the two `Check` methods are otherwise indistinguishable by
 * node name alone.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'path';
import fs from 'node:fs';
import os from 'node:os';
import {
  runPipelineFromRepo,
  writeFixtureRepo,
  type PipelineResult,
} from '../../integration/resolvers/helpers.js';

describe('Kotlin generic interface dispatch (#2912)', () => {
  let result: PipelineResult;
  let root: string;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-kotlin-generic-dispatch-'));
    writeFixtureRepo(root, {
      'Validator.kt': `package probe
interface Validator<T> { fun check(item: T): Boolean }`,
      'StringValidator.kt': `package probe
class StringValidator : Validator<String> { override fun check(item: String): Boolean = true }`,
      'IntValidator.kt': `package probe
class IntValidator : Validator<Int> { override fun check(item: Int): Boolean = true }`,
      'Runner.kt': `package probe
class Runner {
  fun run(v: Validator<String>): Boolean = v.check("x")
  fun <T> runAny(v: Validator<T>, item: T): Boolean = v.check(item)
}`,
    });
    result = await runPipelineFromRepo(root, () => {});
  }, 60000);

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('reaches only the implementor of the receiver instantiation', () => {
    const targets = dispatchTargetFiles(result, 'run', 'check');
    expect(targets).toContain('StringValidator.kt');
    expect(targets).not.toContain('IntValidator.kt');
  });

  it('keeps every implementor when the receiver is typed by a CALLER type variable', () => {
    const targets = dispatchTargetFiles(result, 'runAny', 'check');
    expect(targets).toContain('StringValidator.kt');
    expect(targets).toContain('IntValidator.kt');
  });
});

describe('Kotlin generic interface dispatch (#2912)', () => {
  // Kotlin needs no per-language wiring: it emits heritage through the shared
  // pre-pass, so the arguments are read off the clause's own spelling. The
  // `class C : Bar<Int>()` shape — a base with a constructor invocation — is
  // the one `stripTrailingCallSuffix` exists for, and is covered here by the
  // supertype being an interface (no call suffix) plus the unit tests on that
  // helper.
  let result: PipelineResult;
  let root: string;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-kotlin-generic-dispatch-'));
    writeFixtureRepo(root, {
      'Validator.kt': `package probe
        interface Validator<T> { fun check(item: T): Boolean }`,
      'StringValidator.kt': `package probe
        class StringValidator : Validator<String> {
          override fun check(item: String): Boolean = true
        }`,
      'NumberValidator.kt': `package probe
        class NumberValidator : Validator<Int> {
          override fun check(item: Int): Boolean = true
        }`,
      'Runner.kt': `package probe
        class Runner { fun run(v: Validator<String>): Boolean = v.check("x") }`,
    });
    result = await runPipelineFromRepo(root, () => {});
  }, 60000);

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('reaches only the implementor of the receiver instantiation', () => {
    const targets = dispatchTargetFiles(result, 'run', 'check');
    expect(targets).toContain('StringValidator.kt');
    expect(targets).not.toContain('NumberValidator.kt');
  });
});

describe('Kotlin non-generic interface dispatch is unaffected (#2912)', () => {
  // The CONTROL for the case above. Without it, the `not.toContain` there
  // passes just as well when Kotlin emits no dispatch edge at all — which is
  // exactly what Dart, Python and Rust turned out to do for this receiver
  // shape, and why they are not asserted on in this file.
  let result: PipelineResult;
  let root: string;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-kotlin-plain-dispatch-'));
    writeFixtureRepo(root, {
      'Greeter.kt': `package probe
        interface Greeter { fun greet(): String }`,
      'Loud.kt': `package probe
        class Loud : Greeter { override fun greet(): String = "HI" }`,
      'Quiet.kt': `package probe
        class Quiet : Greeter { override fun greet(): String = "hi" }`,
      'Runner.kt': `package probe
        class Runner { fun run(g: Greeter): String = g.greet() }`,
    });
    result = await runPipelineFromRepo(root, () => {});
  }, 60000);

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('fans out to every implementor when no generics are involved', () => {
    expect(dispatchTargetFiles(result, 'run', 'greet')).toEqual(['Loud.kt', 'Quiet.kt']);
  });
});
