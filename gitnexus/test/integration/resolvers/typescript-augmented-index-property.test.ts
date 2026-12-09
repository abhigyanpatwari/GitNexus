import { expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';

const graph = useFixture(
  'typescript-augmented-index-property',
  {
    'app.ts': `import type {Across} from './defs.js';
export class User { save(){return 1;} }
export class Other { save(){return 2;} }
declare module './defs.js' { interface Across<T> { label:T } }
export function readLabel(xs:Across<User>){ return xs['label'].save(); }
`,
    'defs.ts': `export interface Across<T> { [n:number]:T }
`,
  },
  { workerPoolSize: 1, skipGraphPhases: true },
);

it('retains the declared property read through a module augmentation', () => {
  const edges = getRelationships(graph(), 'ACCESSES');
  expect(edges.some((edge) => edge.source === 'readLabel' && edge.target === 'label')).toBe(true);
});
