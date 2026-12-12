/**
 * #4571 — Swift overloaded calls on an explicit receiver must disambiguate
 * via argument labels when arity alone leaves multiple candidates.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SymbolDefinition } from 'gitnexus-shared';
import { getRelationships, runPipelineFromRepo, writeFixtureRepo } from './helpers.js';
import type { PipelineResult } from './helpers.js';
import { cleanupTempDirSync } from '../../helpers/test-db.js';
import { isLanguageAvailable } from '../../../src/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../src/config/supported-languages.js';
import { narrowOverloadCandidates } from '../../../src/core/ingestion/scope-resolution/passes/overload-narrowing.js';

const swiftAvailable = isLanguageAvailable(SupportedLanguages.Swift);

const FILE = 'src/app.swift';

const SOURCE = `class Service {
    func load(id: Int) -> Int { return id }
    func load(name: String) -> Int { return 0 }
    func load(_ raw: Double) -> Int { return 1 }

    func send(to recipient: String) -> Int { return 1 }
    func send(cc count: Int) -> Int { return count }

    func fetch(id: Int, cache: Bool = true) -> Int { return id }
    func fetch(tag: String) -> Int { return 0 }

    func ping(id: Int) -> Int { return id }
    func ping(id: String) -> Int { return 0 }
}

func runById(svc: Service) -> Int {
    return svc.load(id: 1)
}

func runUnlabeled(svc: Service) -> Int {
    return svc.load(42.0)
}

func runExternalLabel(svc: Service) -> Int {
    return svc.send(cc: 2)
}

func runDefaulted(svc: Service) -> Int {
    return svc.fetch(id: 7)
}

func runAmbiguousLabel(svc: Service) -> Int {
    return svc.ping(id: 9)
}
`;

describe.skipIf(!swiftAvailable)(
  'Swift explicit-receiver overload label disambiguation (#4571)',
  () => {
    let result: PipelineResult;

    beforeAll(async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-swift-4571-'));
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
        .map((edge) => edge.rel.targetId);
    }

    it('disambiguates same-arity labeled overloads (svc.load(id: 1))', () => {
      expect(callTargetsFrom('runById')).toEqual([`Function:${FILE}:Service.load#1~Int`]);
    });

    it('disambiguates unlabeled overload from labeled overloads (svc.load(42.0))', () => {
      expect(callTargetsFrom('runUnlabeled')).toEqual([`Function:${FILE}:Service.load#1~Double`]);
    });

    it('uses the external parameter label rather than the internal name (svc.send(cc:))', () => {
      expect(callTargetsFrom('runExternalLabel')).toEqual([`Function:${FILE}:Service.send#1~Int`]);
    });

    it('matches labeled call when trailing defaulted parameter is omitted (svc.fetch(id:))', () => {
      expect(callTargetsFrom('runDefaulted')).toEqual([`Function:${FILE}:Service.fetch#2`]);
    });

    it('keeps overloads with identical arity and identical label suppressed', () => {
      expect(callTargetsFrom('runAmbiguousLabel')).toEqual([]);
    });

    it('narrows identical-type overloads purely by argument labels in narrowOverloadCandidates', () => {
      const base: Omit<SymbolDefinition, 'nodeId' | 'parameterLabels'> = {
        name: 'Service.send',
        filePath: FILE,
        type: 'Method',
        parameterCount: 1,
        requiredParameterCount: 1,
        parameterTypes: ['String'],
      };
      const toDef: SymbolDefinition = { ...base, nodeId: 'def:to', parameterLabels: ['to'] };
      const ccDef: SymbolDefinition = { ...base, nodeId: 'def:cc', parameterLabels: ['cc'] };
      const unlabeledDef: SymbolDefinition = { ...base, nodeId: 'def:_', parameterLabels: ['_'] };

      expect(
        narrowOverloadCandidates([toDef, ccDef, unlabeledDef], 1, undefined, {
          argumentLabels: ['cc'],
        }).map((d) => d.nodeId),
      ).toEqual(['def:cc']);

      expect(
        narrowOverloadCandidates([toDef, ccDef, unlabeledDef], 1, undefined, {
          argumentLabels: ['_'],
        }).map((d) => d.nodeId),
      ).toEqual(['def:_']);
    });
  },
);
