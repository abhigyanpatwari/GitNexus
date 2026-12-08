import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { compareCodeUnits } from '../../../src/lib/utils.js';
import { SupportedLanguages } from '../../../src/config/supported-languages.js';
import { isLanguageAvailable } from '../../../src/core/tree-sitter/parser-loader.js';
import { FIXTURES, getRelationships, runPipelineFromRepo } from './helpers.js';

interface Program {
  name: string;
  edges: string[];
  refusals: string[];
}

const programs: Program[] = [
  {
    name: 'gate',
    edges: [
      'Qualified -> Class:Wrappers.swift:Service',
      'Real -> Class:Wrappers.swift:Service',
      'Scoped -> Class:Wrappers.swift:Service',
    ],
    refusals: [
      'Scopes.swift:3 non-framework wrapper',
      'Scopes.swift:7 shadowed framework wrapper',
      'FilePrivate.swift:2 shadowed framework wrapper',
    ],
  },
  {
    name: 'local',
    edges: ['Qualified -> Class:Local.swift:Service'],
    refusals: ['Views.swift:2 shadowed framework wrapper'],
  },
  {
    name: 'qualifier',
    edges: ['Visible -> Class:Types.swift:Service'],
    refusals: ['Views.swift:4 shadowed framework wrapper'],
  },
  {
    name: 'imports',
    edges: [],
    refusals: [
      'Conditional.swift:4 framework wrapper not imported',
      'Partial.swift:2 framework wrapper not imported',
      'Unimported.swift:1 framework wrapper not imported',
    ],
  },
];

describe.skipIf(!isLanguageAvailable(SupportedLanguages.Swift))(
  'Swift wrapper source bindings',
  () => {
    it.each(programs)(
      '$name records every binding and refusal',
      async ({ name, edges, refusals }) => {
        const root = path.join(FIXTURES, 'swift-property-wrappers', name);
        const result = await runPipelineFromRepo(root, () => {}, { skipGraphPhases: true });
        const uses = getRelationships(result, 'USES').map(
          (edge) => `${edge.source} -> ${edge.rel.targetId}`,
        );
        const drops = (result.resolutionOutcomes ?? []).flatMap((outcome) =>
          outcome.kind === 'suppressed' && outcome.siteKind === 'type-reference'
            ? [`${outcome.filePath}:${outcome.range.startLine} ${outcome.detail}`]
            : [],
        );
        expect(uses.sort(compareCodeUnits)).toEqual([...edges].sort(compareCodeUnits));
        expect(drops.sort(compareCodeUnits)).toEqual([...refusals].sort(compareCodeUnits));
      },
    );
  },
);
