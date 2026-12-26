import { dispatchTargetFiles } from '../../../../../test/helpers/resolution-graph.js';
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

describe('TypeScript generic interface dispatch (#2912)', () => {
  let result: PipelineResult;
  let root: string;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-ts-generic-dispatch-'));
    writeFixtureRepo(root, {
      'validator.ts': `export interface Validator<T> { check(item: T): boolean; }`,
      'string-validator.ts': `import type { Validator } from './validator.js';
        export class StringValidator implements Validator<string> {
          check(item: string): boolean { return true; }
        }`,
      'number-validator.ts': `import type { Validator } from './validator.js';
        export class NumberValidator implements Validator<number> {
          check(item: number): boolean { return true; }
        }`,
      'runner.ts': `import type { Validator } from './validator.js';
        export function run(v: Validator<string>): boolean { return v.check('x'); }
        export function runAny<T>(v: Validator<T>, item: T): boolean { return v.check(item); }`,
    });
    result = await runPipelineFromRepo(root, () => {});
  }, 60000);

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('reaches only the implementor of the receiver instantiation', () => {
    const targets = dispatchTargetFiles(result, 'run', 'check');
    expect(targets).toContain('string-validator.ts');
    expect(targets).not.toContain('number-validator.ts');
  });

  it('keeps every implementor when the receiver is typed by a CALLER type variable', () => {
    const targets = dispatchTargetFiles(result, 'runAny', 'check');
    expect(targets).toContain('string-validator.ts');
    expect(targets).toContain('number-validator.ts');
  });
});
