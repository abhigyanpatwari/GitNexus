import { dispatchTargetFiles, calledFiles } from '../../../../../test/helpers/resolution-graph.js';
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
import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  runPipelineFromRepo,
  writeFixtureRepo,
  type PipelineResult,
} from '../../../support/fixtures.js';
import path from 'path';
import fs from 'node:fs';
import os from 'node:os';

describe('C# generic interface dispatch (#2912)', () => {
  let result: PipelineResult;
  let root: string;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-csharp-generic-dispatch-'));
    writeFixtureRepo(root, {
      'GlobalUsings.cs': 'global using System;',
      'IValidator.cs': `namespace Probe;
        public interface IValidator<T> { bool Check(T item); }`,
      'UserValidator.cs': `namespace Probe;
        public record UserValidator : IValidator<string> { public bool Check(string item) => true; }`,
      'IntValidator.cs': `namespace Probe;
        public record IntValidator : IValidator<int> { public bool Check(int item) => true; }`,
      'AliasValidator.cs': `namespace Probe;
        public class AliasValidator : IValidator<String> { public bool Check(String item) => true; }`,
      'GlobalAliasValidator.cs': `namespace Probe;
        public class GlobalAliasValidator : IValidator<global::System.String> { public bool Check(String item) => true; }`,
      'Wrapper.cs': `namespace Probe;
        public class Wrapper<T> : IValidator<T> { public bool Check(T item) => true; }`,
      'Runner.cs': `namespace Probe;
        public class Runner {
          public bool Run(IValidator<string> v) => v.Check("x");
          public bool RunInt(IValidator<int> v) => v.Check(1);
          public bool RunAny<TItem>(IValidator<TItem> v, TItem item) => v.Check(item);
        }`,
    });
    result = await runPipelineFromRepo(root, () => {});
  }, 60000);

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('does not fan a string-instantiated receiver out to the int implementor', () => {
    expect(dispatchTargetFiles(result, 'Run', 'Check')).not.toContain('IntValidator.cs');
  });

  it('still reaches the implementor of the matching instantiation', () => {
    expect(dispatchTargetFiles(result, 'Run', 'Check')).toContain('UserValidator.cs');
  });

  it('mirrors the filter for the other instantiation', () => {
    const intTargets = dispatchTargetFiles(result, 'RunInt', 'Check');
    expect(intTargets).toContain('IntValidator.cs');
    expect(intTargets).not.toContain('UserValidator.cs');
  });

  it('keeps a generic pass-through implementor for BOTH instantiations', () => {
    // `Wrapper<T> : IValidator<T>` is an implementor of every instantiation —
    // T binds to the receiver's argument rather than clashing with it.
    expect(dispatchTargetFiles(result, 'Run', 'Check')).toContain('Wrapper.cs');
    expect(dispatchTargetFiles(result, 'RunInt', 'Check')).toContain('Wrapper.cs');
  });

  it('treats the predefined alias spelling as the same instantiation', () => {
    // `IValidator<String>` ≡ `IValidator<string>`: C# defines the keyword as an
    // alias, so pruning on the spelling would delete a real dispatch target.
    expect(dispatchTargetFiles(result, 'Run', 'Check')).toContain('AliasValidator.cs');
    expect(dispatchTargetFiles(result, 'RunInt', 'Check')).not.toContain('AliasValidator.cs');
  });

  it('treats the `global::`-qualified spelling as that same instantiation', () => {
    expect(dispatchTargetFiles(result, 'Run', 'Check')).toContain('GlobalAliasValidator.cs');
    expect(dispatchTargetFiles(result, 'RunInt', 'Check')).not.toContain('GlobalAliasValidator.cs');
  });

  it('keeps every implementor when the receiver is typed by a CALLER type variable', () => {
    // `RunAny<TItem>(IValidator<TItem> v)` knows no instantiation, so the filter
    // has nothing to prune on and must restore the unfiltered fan-out. `TItem`
    // is a type parameter of the calling METHOD, which the subtype's own
    // parameter-list evidence says nothing about.
    const targets = dispatchTargetFiles(result, 'RunAny', 'Check');
    expect(calledFiles(result, 'RunAny', 'Check')).toContain('IValidator.cs');
    expect(targets).toEqual([
      'AliasValidator.cs',
      'GlobalAliasValidator.cs',
      'IntValidator.cs',
      'UserValidator.cs',
      'Wrapper.cs',
    ]);
  });

  it('still emits the primary edge to the interface declaration', () => {
    expect(calledFiles(result, 'Run', 'Check')).toContain('IValidator.cs');
  });
});

describe('C# generic dispatch through a FOLDED receiver (#2912)', () => {
  // The dependency-injection shape: the receiver is a field reached through a
  // dot, so it is typed by the compound fold rather than by a type binding.
  // The fold answers with a CLASS, which no longer carries the instantiation —
  // the spelling it typed the position from is what does.
  let result: PipelineResult;
  let root: string;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-csharp-folded-dispatch-'));
    writeFixtureRepo(root, {
      'IValidator.cs': `namespace Probe;
        public interface IValidator<T> { bool Check(T item); }`,
      'UserValidator.cs': `namespace Probe;
        public class UserValidator : IValidator<string> { public bool Check(string item) => true; }`,
      'IntValidator.cs': `namespace Probe;
        public class IntValidator : IValidator<int> { public bool Check(int item) => true; }`,
      'Service.cs': `namespace Probe;
        public class Service {
          private readonly IValidator<string> _validator;
          public Service(IValidator<string> validator) { _validator = validator; }
          public bool Run() => this._validator.Check("x");
        }`,
      'Holder.cs': `namespace Probe;
        public class Holder {
          public IValidator<int> Validator { get; set; }
        }`,
      'ChainRunner.cs': `namespace Probe;
        public class ChainRunner {
          private readonly Holder _holder;
          public ChainRunner(Holder holder) { _holder = holder; }
          public bool RunChain() => this._holder.Validator.Check(1);
        }`,
    });
    result = await runPipelineFromRepo(root, () => {});
  }, 60000);

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('filters a field-typed receiver by its own instantiation', () => {
    const targets = dispatchTargetFiles(result, 'Run', 'Check');
    expect(targets).toContain('UserValidator.cs');
    expect(targets).not.toContain('IntValidator.cs');
  });

  it("filters a two-hop chain by the LAST hop's instantiation", () => {
    // `this._holder.Validator` — the fold walks two members, and it is the
    // second one's declared spelling that types the receiver.
    expect(calledFiles(result, 'RunChain', 'Check')).toEqual(['IValidator.cs', 'IntValidator.cs']);
    expect(dispatchTargetFiles(result, 'RunChain', 'Check')).toEqual(['IntValidator.cs']);
  });
});

describe('C# non-generic interface dispatch is unaffected (#2912)', () => {
  let result: PipelineResult;
  let root: string;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-csharp-plain-dispatch-'));
    writeFixtureRepo(root, {
      'IGreeter.cs': `namespace Probe;
        public interface IGreeter { string Greet(); }`,
      'Loud.cs': `namespace Probe;
        public class Loud : IGreeter { public string Greet() => "HI"; }`,
      'Quiet.cs': `namespace Probe;
        public class Quiet : IGreeter { public string Greet() => "hi"; }`,
      'Runner.cs': `namespace Probe;
        public class Runner { public string Run(IGreeter g) => g.Greet(); }`,
    });
    result = await runPipelineFromRepo(root, () => {});
  }, 60000);

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('fans out to every implementor when no generics are involved', () => {
    expect(dispatchTargetFiles(result, 'Run', 'Greet')).toEqual(['Loud.cs', 'Quiet.cs']);
  });
});
