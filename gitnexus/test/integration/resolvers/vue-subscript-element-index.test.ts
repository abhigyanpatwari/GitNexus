/**
 * Vue SFC subscript element-index validation: only non-negative integer
 * literals below 2^32 - 1 (`0xffffffff`) select an array element. Fractional,
 * negative, or length-limit subscripts are named property accesses and must
 * not resolve as array-element method calls.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getRelationships, runPipelineFromRepo, writeFixtureRepo } from './helpers.js';
import type { PipelineResult } from './helpers.js';
import { cleanupTempDirSync } from '../../helpers/test-db.js';
import { isLanguageAvailable } from '../../../src/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../src/config/supported-languages.js';

const tsAvailable = isLanguageAvailable(SupportedLanguages.TypeScript);

const FILE = 'src/App.vue';

const SOURCE = `<script setup lang="ts">
class User {
  save(): void {}
}

declare const users: User[];

function validZero(): void {
  users[0].save();
}

function validMaxIndex(): void {
  users[4294967294].save();
}

function fractionalIndex(): void {
  users[1.5].save();
}

function lengthLimitIndex(): void {
  users[4294967295].save();
}

function negativeIndex(): void {
  users[-1].save();
}

function propertyIndex(): void {
  users[1e100].save();
}

function typedIndex(index: number): void {
  users[index].save();
}
</script>
`;

describe.skipIf(!tsAvailable)('Vue SFC subscript element-index validation', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-vue-subscript-'));
    try {
      writeFixtureRepo(dir, { [FILE]: SOURCE });
      result = await runPipelineFromRepo(dir, () => {}, { skipGraphPhases: true });
    } finally {
      cleanupTempDirSync(dir);
    }
  }, 60000);

  function callTargetsFrom(callerName: string): string[] {
    return getRelationships(result, 'CALLS')
      .filter((edge) => edge.source === callerName)
      .map((edge) => edge.target);
  }

  it('resolves non-negative integer subscripts below 0xffffffff to the element method', () => {
    expect(callTargetsFrom('validZero')).toEqual(['save']);
    expect(callTargetsFrom('validMaxIndex')).toEqual(['save']);
    expect(callTargetsFrom('typedIndex')).toEqual(['save']);
  });

  it('does not type fractional, length-limit (0xffffffff), or negative subscripts as array elements', () => {
    expect(callTargetsFrom('fractionalIndex')).toEqual([]);
    expect(callTargetsFrom('lengthLimitIndex')).toEqual([]);
    expect(callTargetsFrom('negativeIndex')).toEqual([]);
    expect(callTargetsFrom('propertyIndex')).toEqual([]);
  });
});
