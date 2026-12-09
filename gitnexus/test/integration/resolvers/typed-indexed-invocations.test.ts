import { describe, expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';

const source = `class User {
  marker = 1;
  handler = () => this.marker;
  written: (x: string) => number = () => 2;
  optional(x?: number) { return x ?? 3; }
  rest(...xs: number[]) { return xs.length; }
  save() { return this.marker; }
  get reader() { return (x: number) => x; }
}
class Augmented { save() { return 4; } }
interface Augmented { save(value: string): number; }
function validMerged(v: Augmented[]) { return v[0].save('x'); }
function wrongArity(v: User[]) { return v[0].save('x'); }
function wrongFieldArity(v: User[]) { return v[0].handler('x'); }
function wrongMixedSpread(v: User[], empty: []) { return v[0].save('x', ...empty); }
function wrongNoncallable(v: User[]) { return v[0].marker(); }
function validInvoke(v: User[]) { return v[0].handler(); }
function validSave(v: User[]) { return v[0].save(); }
function validWritten(v: User[]) { return v[0].written('x'); }
function validOptional(v: User[]) { return v[0].optional(); }
function validRest(v: User[]) { return v[0].rest(1, 2); }
function validSpread(v: User[], empty: []) { return v[0].save(...empty); }
function validReader(v: User[]) { return v[0].reader(7); }
`;
for (const [file, text] of [
  ['app.ts', source],
  ['App.vue', `<script lang="ts">\n${source}</script>`],
]) {
  describe(file, () => {
    const fixture = useFixture(
      'typed-indexed-invocations',
      { [file]: text },
      { workerPoolSize: 1, skipGraphPhases: true },
    );
    it('checks the called member after its receiver has selected an array element', () => {
      const calls = getRelationships(fixture(), 'CALLS');
      const linked = (caller: string, name: string) =>
        calls.some((edge) => edge.source === caller && edge.target === name);
      for (const [caller, name] of [
        ['wrongArity', 'save'],
        ['wrongFieldArity', 'handler'],
        ['wrongMixedSpread', 'save'],
        ['wrongNoncallable', 'marker'],
      ])
        expect.soft(linked(caller, name), caller).toBe(false);
      for (const [caller, name] of [
        ['validInvoke', 'handler'],
        ['validSave', 'save'],
        ['validWritten', 'written'],
        ['validOptional', 'optional'],
        ['validRest', 'rest'],
        ['validSpread', 'save'],
        ['validMerged', 'save'],
        ['validReader', 'reader'],
      ])
        expect.soft(linked(caller, name), caller).toBe(true);
    });
  });
}

const js = `class User { handler = () => 1; }
function extra(values = [new User()]) { return values[0].handler('allowed'); }`;
const script = useFixture(
  'javascript-indexed-invocation',
  { 'App.vue': `<script lang="js">\n${js}</script>` },
  { workerPoolSize: 1, skipGraphPhases: true },
);
it('leaves the JavaScript invocation open when its array element type is unknown', () => {
  const graph = script();
  // The unannotated receiver is unresolved on main. JavaScript permits the extra argument.
  const bound = getRelationships(graph, 'CALLS').some(
    (edge) => edge.source === 'extra' && edge.target === 'handler',
  );
  const open = graph.resolutionOutcomes?.some(
    (outcome) =>
      outcome.kind === 'suppressed' &&
      outcome.name === 'handler' &&
      outcome.reason === 'receiver-unresolved',
  );
  expect(bound || open).toBe(true);
});
