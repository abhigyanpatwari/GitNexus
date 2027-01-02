/**
 * TypeScript enum members (#4216).
 *
 * An enum member is a property of the enum OBJECT. `FilterOp.eq` names it, but
 * `op` in `op: FilterOp` is a string or number, so `op.startsWith()` is
 * `String.prototype.startsWith` and `op.eq` is no member at all. The field
 * extractor marks enum members static, and instance dispatch keeps reads,
 * writes and calls off static members, as TypeScript does (TS2576).
 *
 * Vue runs the unique-name property fallback. Its enum members are skipped
 * there: an untyped `x.Off` is no evidence of `Mode.Off`, and the member must
 * not make a same-named object key in another file ambiguous.
 */
import { compareCodeUnits } from '../../../../../dist/lib/utils.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import {
  describe,
  it,
  expect,
  getNodesByLabelFull,
  getRelationships,
  useFixture,
} from '../../../support/fixtures.js';

type Edge = ReturnType<typeof getRelationships>[number];
const edge = (e: Edge) => `${e.source} → ${e.targetFilePath}:${e.target}`;

describe('TypeScript enum members (#4216)', () => {
  const result = useFixture('typescript-enum-members', {
    'color.ts': "export enum Color { Red = 'red', Green = 'green' }\n",
    'filter.ts': "export enum FilterOp { startsWith = 'startsWith', eq = 'eq' }\n",
    'cfg.ts':
      'export class Cfg {\n' +
      '  static count = 0;\n' +
      '  inst = 1;\n' +
      '  static load() { return 1; }\n' +
      '}\n',
    'use.ts':
      "import { Color } from './color';\n" +
      "import { FilterOp } from './filter';\n" +
      "import { Cfg } from './cfg';\n" +
      'export function isRed(c: Color) { return c === Color.Red; }\n' +
      "export function isNeg(op: FilterOp) { return op.startsWith('not'); }\n" +
      'export function readOnValue(op: FilterOp) { return op.eq; }\n' +
      'export function readOnEnum() { return FilterOp.eq; }\n' +
      'export function staticReadOnInstance(c: Cfg) { return c.count; }\n' +
      'export function staticWriteOnInstance(c: Cfg) { c.count = 2; }\n' +
      'export function staticCallOnInstance(c: Cfg) { return c.load(); }\n' +
      'export function staticReadOnClass() { return Cfg.count; }\n' +
      'export function staticWriteOnClass() { Cfg.count = 3; }\n' +
      'export function instanceRead(c: Cfg) { return c.inst; }\n',
  });

  const accesses = () => getRelationships(result(), 'ACCESSES').map(edge);
  const calls = () => getRelationships(result(), 'CALLS').map(edge);

  it('keeps the enum symbols and the read through the enum', () => {
    expect(getRelationships(result(), 'HAS_PROPERTY').map(edge)).toEqual(
      expect.arrayContaining(['Color → color.ts:Red', 'Color → color.ts:Green']),
    );
    expect(accesses()).toEqual(
      expect.arrayContaining(['isRed → color.ts:Red', 'readOnEnum → filter.ts:eq']),
    );
    expect(getRelationships(result(), 'USES').map(edge)).toContain('isRed → color.ts:Color');
  });

  it('marks enum members static and readonly', () => {
    const member = [...result().graph.iterNodes()].find(
      (n) =>
        n.label === 'Property' &&
        n.properties.filePath === 'filter.ts' &&
        n.properties.name === 'eq',
    );
    expect(member?.properties).toMatchObject({
      isStatic: true,
      isReadonly: true,
    });
  });

  it('does not link a call on an enum-typed value to an enum member', () => {
    expect(calls().filter((e) => e.startsWith('isNeg →'))).toEqual([]);
  });

  it('does not link a read on an enum-typed value to an enum member', () => {
    expect(accesses().filter((e) => e.startsWith('readOnValue →'))).toEqual([]);
  });

  it('keeps instance reads, writes and calls off static class members', () => {
    for (const fn of ['staticReadOnInstance', 'staticWriteOnInstance']) {
      expect(accesses().filter((e) => e.startsWith(`${fn} →`))).toEqual([]);
    }
    expect(calls().filter((e) => e.startsWith('staticCallOnInstance →'))).toEqual([]);
  });

  it('still links static members through the class and instance fields through a value', () => {
    expect(accesses()).toEqual(
      expect.arrayContaining([
        'staticReadOnClass → cfg.ts:count',
        'staticWriteOnClass → cfg.ts:count',
        'instanceRead → cfg.ts:inst',
      ]),
    );
  });
});

describe('TypeScript static receivers exported by namespaces (#4216)', () => {
  it('selects the published enum member and leaves shadows and dynamic keys alone', async () => {
    await assertCachedCalls(
      {
        'lib.ts': `export namespace CSS { export enum Display { Flex = 'flex', Grid = 'grid' } }
export function local() { return CSS.Display.Flex; }
`,
        'other.ts': `export namespace CSS { export enum Display { Flex = 'other' } }
`,
        'use.ts': `import { CSS as Sheet } from './lib.js';
import { CSS as Other } from './other.js';
import * as ns from './lib.js';
export function named() { return Sheet.Display.Flex; }
export function nested() { return ns.CSS.Display['Flex']; }
export function grouped() { return (Sheet.Display).Flex; }
export function decoy() { return Other.Display.Flex; }
export function shadow(Sheet: any) { return Sheet.Display.Flex; }
export function unknown(ns: any) { return ns.CSS.Display.Flex; }
export function dynamic(key: 'Grid' | 'Flex') { return Sheet.Display[key]; }
`,
      },
      [],
      ({ graph }) => {
        const accesses = Array.from(graph.iterRelationshipsByType('ACCESSES'), ({ id }) => id);
        expect(accesses.sort(compareCodeUnits)).toEqual([
          'rel:ACCESSES:Function:lib.ts:local->Enum:lib.ts:CSS.Display:read:2:33:2:44',
          'rel:ACCESSES:Function:lib.ts:local->Property:lib.ts:CSS.Display.Flex:read:2:33:2:49',
          'rel:ACCESSES:Function:use.ts:decoy->Enum:other.ts:CSS.Display:read:7:33:7:46',
          'rel:ACCESSES:Function:use.ts:decoy->Property:other.ts:CSS.Display.Flex:read:7:33:7:51',
          'rel:ACCESSES:Function:use.ts:dynamic->Enum:lib.ts:CSS.Display:read:10:55:10:68',
          'rel:ACCESSES:Function:use.ts:grouped->Enum:lib.ts:CSS.Display:read:6:36:6:49',
          'rel:ACCESSES:Function:use.ts:grouped->Property:lib.ts:CSS.Display.Flex:read:6:35:6:55',
          'rel:ACCESSES:Function:use.ts:named->Enum:lib.ts:CSS.Display:read:4:33:4:46',
          'rel:ACCESSES:Function:use.ts:named->Property:lib.ts:CSS.Display.Flex:read:4:33:4:51',
          'rel:ACCESSES:Function:use.ts:nested->Enum:lib.ts:CSS.Display:read:5:34:5:48',
          'rel:ACCESSES:Function:use.ts:nested->Property:lib.ts:CSS.Display.Flex:read:5:34:5:56',
        ]);
      },
    );
  });

  it('keeps imported static members separate from same-named instance members', async () => {
    await assertCachedCalls(
      {
        'lib.ts': `export namespace CSS {
  export class Layout {
    static picks = 42;
    picks = false;
    static pick() { return 1; }
    pick() { return false; }
  }
}
`,
        'use.ts': `import { CSS } from './lib.js';
import { CSS as Alias } from './lib.js';
export function check() { return [CSS.Layout.picks, CSS.Layout.pick()]; }
export function other() { return [Alias.Layout.picks, Alias.Layout.pick()]; }
export function shadow(CSS: any) { return [CSS.Layout.picks, CSS.Layout.pick()]; }
`,
      },
      [
        'Function:use.ts:check -> Method:lib.ts:CSS.Layout.pick#0@5:4',
        'Function:use.ts:other -> Method:lib.ts:CSS.Layout.pick#0@5:4',
      ],
      ({ graph }) => {
        const reads = Array.from(graph.iterRelationshipsByType('ACCESSES'), ({ id }) => id);
        expect(reads.sort(compareCodeUnits)).toEqual([
          'rel:ACCESSES:Function:use.ts:check->Class:lib.ts:CSS.Layout:read:3:34:3:44',
          'rel:ACCESSES:Function:use.ts:check->Class:lib.ts:CSS.Layout:read:3:52:3:62',
          'rel:ACCESSES:Function:use.ts:check->Property:lib.ts:CSS.Layout.picks@2:4:read:3:34:3:50',
          'rel:ACCESSES:Function:use.ts:other->Class:lib.ts:CSS.Layout:read:4:34:4:46',
          'rel:ACCESSES:Function:use.ts:other->Class:lib.ts:CSS.Layout:read:4:54:4:66',
          'rel:ACCESSES:Function:use.ts:other->Property:lib.ts:CSS.Layout.picks@2:4:read:4:34:4:52',
        ]);
      },
    );
  });
});

describe('TypeScript static and enum members through a chained receiver (#4216)', () => {
  const result = useFixture('typescript-enum-members-chained', {
    'cfg.ts':
      'export class Cfg { static count = 0; inst = 1; static load() { return 1; } run() { return 2; } }\n' +
      "export enum Op { eq = 'eq', startsWith = 's' }\n",
    'use.ts':
      "import { Cfg, Op } from './cfg';\n" +
      'export class Holder { cfg: Cfg = new Cfg(); op: Op = Op.eq; }\n' +
      'export function chainStaticRead(h: Holder) { return h.cfg.count; }\n' +
      'export function chainStaticWrite(h: Holder) { h.cfg.count = 1; }\n' +
      'export function chainStaticCall(h: Holder) { return h.cfg.load(); }\n' +
      'export function chainEnumRead(h: Holder) { return h.op.eq; }\n' +
      "export function chainEnumCall(h: Holder) { return h.op.startsWith('x'); }\n" +
      'export function chainInstanceRead(h: Holder) { return h.cfg.inst; }\n' +
      'export function chainInstanceCall(h: Holder) { return h.cfg.run(); }\n',
    'ns.ts':
      "import * as ns from './cfg';\n" +
      'export function nsStaticRead() { return ns.Cfg.count; }\n' +
      'export function nsStaticWrite() { ns.Cfg.count = 4; }\n' +
      'export function nsStaticCall() { return ns.Cfg.load(); }\n' +
      'export function nsEnumRead() { return ns.Op.eq; }\n',
  });

  // Only edges into cfg.ts: a chained read also reads the holder field itself.
  const into = (type: 'ACCESSES' | 'CALLS') =>
    getRelationships(result(), type)
      .filter((e) => e.targetFilePath === 'cfg.ts')
      .map(edge);

  it('keeps a value reached through a field off static and enum members', () => {
    const fns = ['chainStaticRead', 'chainStaticWrite', 'chainEnumRead'];
    expect(into('ACCESSES').filter((e) => fns.some((fn) => e.startsWith(`${fn} →`)))).toEqual([]);
    expect(
      into('CALLS').filter(
        (e) => e.startsWith('chainStaticCall →') || e.startsWith('chainEnumCall →'),
      ),
    ).toEqual([]);
  });

  it('still links instance members through a field, and statics through a namespace', () => {
    expect(into('ACCESSES')).toEqual(
      expect.arrayContaining([
        'chainInstanceRead → cfg.ts:inst',
        'nsStaticRead → cfg.ts:count',
        'nsStaticWrite → cfg.ts:count',
        'nsEnumRead → cfg.ts:eq',
      ]),
    );
    expect(into('CALLS')).toEqual(
      expect.arrayContaining(['chainInstanceCall → cfg.ts:run', 'nsStaticCall → cfg.ts:load']),
    );
  });
});

describe('TypeScript same-spelling fields and literal enum keys', () => {
  const result = useFixture('typescript-literal-enum-fields', {
    'cfg.ts': `export class Cfg {
  static count() { return 0; }
  count = 1;
}
export enum Mode { 'quoted-key' = 1, "dot.key" = 2, "auto-key" }
`,
    'use.ts': `import { Cfg, Mode } from './cfg';
export class Holder { cfg: Cfg = new Cfg(); }
export function readCount(h: Holder) { return h.cfg.count; }
export function writeCount(h: Holder) { h.cfg.count = 3; }
export function directRead(c: Cfg) { return c.count; }
export function reboundRead(h: Holder) { const c = h.cfg; return c.count; }
export function callCount() { return Cfg.count(); }
export function readQuoted() { return Mode["quoted-key"]; }
export function readDot() { return Mode["dot.key"]; }
export function readAuto() { return Mode["auto-key"]; }
export function readTemplate() { return Mode[\`quoted-key\`]; }
export function readGrouped() { return Mode[(("dot.key"))]; }
export function dynamic(key: keyof typeof Mode) { return Mode[key]; }
export function groupedDynamic(key: keyof typeof Mode) { return Mode[(key)]; }
export function interpolated(key: keyof typeof Mode) { return Mode[\`\${key}\`]; }
`,
  });

  it('reads and writes the instance field beside a same-named static method', () => {
    const accesses = getRelationships(result(), 'ACCESSES')
      .filter((e) => e.targetFilePath === 'cfg.ts' && e.target === 'count')
      .map((e) => [e.source, e.targetLabel]);
    expect(accesses).toEqual(
      expect.arrayContaining([
        ['readCount', 'Property'],
        ['writeCount', 'Property'],
        ['directRead', 'Property'],
        ['reboundRead', 'Property'],
      ]),
    );
    expect(getRelationships(result(), 'CALLS')).toContainEqual(
      expect.objectContaining({
        source: 'callCount',
        target: 'count',
        targetLabel: 'Method',
      }),
    );
  });

  it('stores semantic enum keys and static readonly metadata for literal declarations', () => {
    const members = getRelationships(result(), 'HAS_PROPERTY').filter((e) => e.source === 'Mode');
    expect(members.map((e) => e.target).sort()).toEqual(['auto-key', 'dot.key', 'quoted-key']);
    for (const member of members) {
      expect(result().graph.getNode(member.rel.targetId)?.properties).toMatchObject({
        isStatic: true,
        isReadonly: true,
      });
    }
  });

  it('links bracket reads to the exact enum properties and leaves dynamic keys unbound', () => {
    const accesses = getRelationships(result(), 'ACCESSES');
    for (const [source, target] of [
      ['readQuoted', 'quoted-key'],
      ['readDot', 'dot.key'],
      ['readAuto', 'auto-key'],
      ['readTemplate', 'quoted-key'],
      ['readGrouped', 'dot.key'],
    ]) {
      expect(
        accesses.filter((e) => e.source === source).map((e) => [e.target, e.targetLabel]),
      ).toEqual([[target, 'Property']]);
    }
    for (const source of ['dynamic', 'groupedDynamic', 'interpolated']) {
      expect(accesses.filter((e) => e.source === source)).toEqual([]);
    }
  });
});

const script = (body: string) => `<script lang="ts">\n${body}export default {};\n</script>\n`;

describe('TypeScript enum members in property-inference diagnostics', () => {
  const result = useFixture('typescript-enum-fallback-diagnostics', {
    'mode.ts': 'export enum Mode { Off, Shared, Mixed }',
    'model.ts': 'export class Model { Shared = 1; Ambiguous = 2; }',
    'other.ts': 'export class Other { Ambiguous = 3; }',
    'foreign.js': 'export class Foreign { Mixed = 1; ForeignOnly = 2; }',
    'read.ts':
      'export function readUnknown(x: any) { return [x.Off, x.Shared, x.Mixed, x.Ambiguous, x.ForeignOnly]; }',
    'direct.ts': "import { Mode } from './mode'; export function readMode() { return Mode.Off; }",
  });

  it('keeps precise enum reads and emits no fallback edges for unknown TypeScript receivers', () => {
    const accesses = getRelationships(result(), 'ACCESSES').map(edge);
    expect(accesses).toContain('readMode → mode.ts:Off');
    expect(accesses.filter((item) => item.startsWith('readUnknown →'))).toEqual([]);
  });

  it('keeps enum-only candidates out of ambiguity and cross-language diagnostics', () => {
    const inference = result().propertyInference;
    expect(inference?.ambiguousNames).toContain('Ambiguous');
    expect(inference?.crossLanguageNames).toContainEqual({
      name: 'ForeignOnly',
      languages: ['javascript'],
    });
    expect(inference?.ambiguousNames).not.toContain('Shared');
    expect(inference?.crossLanguageNames).toContainEqual({
      name: 'Mixed',
      languages: ['javascript'],
    });
  });
});

describe('Vue enum members and the unique-name property fallback (#4216)', () => {
  const result = useFixture('vue-enum-members', {
    'src/Mode.vue': script("export enum Mode { Off = 'off', Lvl = 'lvl' }\n"),
    'src/Cfg.vue': script('export const cfg = { Lvl: 2 };\n'),
    'src/Use.vue': script(
      'export function readOff(x) { return x.Off; }\n' +
        'export function readLvl(w) { return w.Lvl; }\n',
    ),
  });

  const accesses = () => getRelationships(result(), 'ACCESSES').map(edge);

  it('does not link an untyped read to an enum member by name', () => {
    expect(accesses().filter((e) => e.startsWith('readOff →'))).toEqual([]);
  });

  it('keeps the fallback to an object key that an enum member shares a name with', () => {
    expect(accesses()).toContain('readLvl → src/Cfg.vue:Lvl');
    expect(
      getRelationships(result(), 'ACCESSES').find((e) => e.source === 'readLvl')?.rel.reason,
    ).toContain('(ranked)');
  });
});

describe('Vue property fallback across languages', () => {
  const result = useFixture('vue-property-tier-across-languages', {
    'src/Attrs.vue': script('export const attrs = { sharedLabel: 1, localOnly: 0 };\n'),
    'src/Use.vue': script(
      'export function readShared(value) { return value.sharedLabel; }\n' +
        'export function readLocal(value) { return value.localOnly; }\n',
    ),
    'src/foreign.js': 'export const foreign = { sharedLabel: 2 };\n',
  });

  it('records a language-filtered match as ranked and a sole workspace property as unique', () => {
    const definitions = getNodesByLabelFull(result(), 'Property')
      .filter((node) => node.name === 'sharedLabel')
      .map((node) => node.properties.filePath)
      .sort();
    expect(definitions).toEqual(['src/Attrs.vue', 'src/foreign.js']);
    const accesses = getRelationships(result(), 'ACCESSES');
    const targets = (source: string) =>
      accesses
        .filter((edge) => edge.source === source)
        .map((edge) => [edge.targetFilePath, edge.target, edge.rel.reason]);
    expect(targets('readShared')).toEqual([
      ['src/Attrs.vue', 'sharedLabel', 'scope-resolution: unique-name property (ranked): read'],
    ]);
    expect(targets('readLocal')).toEqual([
      [
        'src/Attrs.vue',
        'localOnly',
        'scope-resolution: unique-name property (workspace-unique): read',
      ],
    ]);
  });
});

describe('Vue property fallback keeps the evidence of each reader', () => {
  const local = (fn: string) =>
    script(
      `export const cfg = { sharedCandidate: 1 };\nexport function ${fn}(obj) { return obj.sharedCandidate; }\n`,
    );
  const result = useFixture('vue-file-specific-property-candidate', {
    'src/First.vue': local('firstReader'),
    'src/Second.vue': local('secondReader'),
  });
  it('narrows identical names to the definition in each reader file', () => {
    const accesses = getRelationships(result(), 'ACCESSES').map(edge);
    expect(accesses).toContain('firstReader → src/First.vue:sharedCandidate');
    expect(accesses).toContain('secondReader → src/Second.vue:sharedCandidate');
    expect(accesses).not.toContain('firstReader → src/Second.vue:sharedCandidate');
    expect(accesses).not.toContain('secondReader → src/First.vue:sharedCandidate');
  });
});
