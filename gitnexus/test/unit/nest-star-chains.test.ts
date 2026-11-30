import { describe, expect, it } from 'vitest';
import {
  resolveNestInheritedRoutes,
  type NestClassFacts,
  type NestInheritanceFacts,
  type NestOpenController,
} from '../../src/core/ingestion/route-extractors/nest-inherited-routes.js';
import { indexNestStarChains } from '../../src/core/ingestion/route-extractors/nest-star-chains.js';

const base = (name: string, exportedAs = [name]): NestClassFacts => ({
  name,
  exportedAs,
  names: ['read'],
  routes: [
    {
      handlerName: 'read',
      decoratorName: 'Get',
      httpMethod: 'GET',
      routePath: '/read',
      handlerRange: { startLine: 2, startCol: 0, endLine: 2, endCol: 10 },
    },
  ],
});
const controller = (source: string, name: string, index: number): NestOpenController => ({
  prefix: `c${index}`,
  lineNumber: index + 1,
  claimed: [],
  redeclared: [],
  base: { source, name },
});
const facts = (parts: Partial<NestInheritanceFacts>): NestInheritanceFacts => ({
  classes: [],
  controllers: [],
  reexports: [],
  starExports: [],
  ...parts,
});

function resolve(files: Map<string, NestInheritanceFacts>) {
  return resolveNestInheritedRoutes(
    Array.from(files, ([filePath, facts]) => ({ filePath, facts })),
    (_from, specifier) => [specifier],
  );
}

describe('Nest inherited routes through single-star barrels', () => {
  it.each([16, 64])(
    'groups requests for %i different class names, retaining nearest explicit and opaque bindings',
    (size) => {
      const names = Array.from({ length: size }, (_, i) => `Base${i}`);
      const files = new Map<string, NestInheritanceFacts>([
        ['definitions', facts({ classes: names.map((name) => base(name)) })],
      ]);
      const origin = (i: number) => (i % 3 === 0 ? `barrel${i}` : 'definitions');
      for (const [i, name] of names.entries()) {
        files.set(
          `barrel${i}`,
          facts({
            classes: i % 3 === 0 ? [base(name)] : [],
            explicitValueExports: i % 3 === 1 ? [name] : [],
            reexports: [{ name: `Alias${i}`, source: 'definitions', imported: name }],
            starExports: [i ? `barrel${i - 1}` : 'definitions'],
          }),
        );
      }
      const entry = `barrel${size - 1}`;
      files.set(
        'controllers',
        facts({ controllers: names.map((name, i) => controller(entry, name, i)) }),
      );
      let bindingReads = 0;
      const anchors = indexNestStarChains(
        files,
        (_file, source) => source,
        (file) => {
          bindingReads++;
          const info = files.get(file);
          return new Set([
            ...info.classes.flatMap((c) => c.exportedAs),
            ...info.reexports.map((e) => e.name),
            ...(info.explicitValueExports ?? []),
          ]);
        },
      );
      for (const [i, name] of names.entries()) {
        expect(anchors.get(`${entry}\0${name}`)).toEqual([i % 3 === 1 ? `barrel${i}` : origin(i)]);
      }
      expect(bindingReads).toBeLessThanOrEqual(3 * (size + 1));
      expect(resolve(files).map((route) => route.handlerFilePath)).toEqual(
        names.flatMap((_, i) => (i % 3 === 1 ? [] : [origin(i)])),
      );
    },
  );

  it('retains one declaration with repeated export aliases, and rejects two declarations with the same alias', () => {
    const files = new Map([
      [
        'definitions',
        facts({
          classes: [
            base('Only', ['Only', 'Only']),
            base('First', ['Ambiguous']),
            base('Second', ['Ambiguous']),
          ],
        }),
      ],
      ['barrel', facts({ starExports: ['definitions'] })],
      [
        'controllers',
        facts({
          controllers: [controller('barrel', 'Only', 0), controller('barrel', 'Ambiguous', 1)],
        }),
      ],
    ]);
    expect(resolve(files).map((route) => route.prefix)).toEqual(['c0']);
  });
  it('compares multiple named re-export leaves using their actual ESM binding', () => {
    const names = ['Shared', 'Shadowed'];
    const links = names.map((name) => ({ source: 'definitions', name, imported: name }));
    const files = new Map<string, NestInheritanceFacts>([
      ['definitions', facts({ classes: names.map((name) => base(name)) })],
      ['a', facts({ reexports: links })],
      ['b', facts({ reexports: [links[0]], classes: [base('Shadowed')] })],
      ['entry', facts({ starExports: ['a', 'b'] })],
      ['controllers', facts({ controllers: names.map((name, i) => controller('entry', name, i)) })],
    ]);
    expect(resolve(files).map((r) => [r.prefix, r.handlerFilePath])).toEqual([
      ['c0', 'definitions'],
    ]);
  });

  it('shares an entry diamond for different names while retaining star ambiguity', () => {
    const size = 32;
    const names = Array.from({ length: size }, (_, i) => `Base${i}`);
    const files = new Map<string, NestInheritanceFacts>([
      ['origin', facts({ classes: names.map((n) => base(n)) })],
    ]);
    let before = 'origin';
    for (let i = 0; i < size; i++) {
      const left = `left${i}`;
      const right = `right${i}`;
      files.set(left, facts({ classes: [base(`Other${i}`)], starExports: [before] }));
      files.set(
        right,
        facts({
          classes: i === size - 1 ? [base('Other31')] : [],
          explicitValueExports: [`shadow${i}`],
          starExports: [before],
        }),
      );
      const entry = `entry${i}`;
      files.set(entry, facts({ starExports: [left, right] }));
      before = entry;
    }
    files.set(
      'controllers',
      facts({
        controllers: [...names, 'Other31', 'Missing'].map((n, i) => controller(before, n, i)),
      }),
    );
    // Other modules can use the same export names without being reachable from this entry.
    files.set('unrelated', facts({ classes: names.map((name) => base(name)) }));
    const bindings = (file: string) => {
      const info = files.get(file);
      return new Set([
        ...info.classes.flatMap((c) => c.exportedAs),
        ...(info.explicitValueExports ?? []),
      ]);
    };
    let targetsRead = 0;
    const anchors = indexNestStarChains(
      files,
      (_from, source) => {
        targetsRead++;
        return source;
      },
      bindings,
    );
    for (const name of names) expect(anchors.get(`${before}\0${name}`)).toEqual(['origin']);
    expect(targetsRead).toBeLessThanOrEqual(6 * size);
    expect(resolve(files).map((r) => r.handlerFilePath)).toEqual(names.map(() => 'origin'));
  });

  it('preserves declaration order when the route collator considers two Unicode spellings equal', () => {
    const original = base('Base');
    const file = facts({
      classes: [
        {
          ...original,
          names: ['one', 'two'],
          routes: [
            { ...original.routes[0], handlerName: 'one', routePath: '/é' },
            { ...original.routes[0], handlerName: 'two', routePath: '/e\u0301' },
          ],
        },
      ],
    });
    const files = new Map([
      ['base', file],
      ['controller', facts({ controllers: [controller('base', 'Base', 0)] })],
    ]);
    expect(resolve(files).map((route) => route.handlerName)).toEqual(['one', 'two']);
  });
});

describe('Nest mixed-star export frontiers', () => {
  it.each(['shared', 'opaque', 'cut', 'bypass', 'cycle'] as const)(
    'resolves each fresh name in a three-provider branch graph (%s)',
    (shape) => {
      const size = 48;
      const names = Array.from({ length: size }, (_, i) => 'Base' + i);
      const modules = new Map<string, NestInheritanceFacts>([
        ['f/definitions', facts({ classes: names.map((name) => base(name)) })],
        ['f/unused', facts({ explicitValueExports: ['Unused'] })],
      ]);
      const branches: string[] = [];
      for (const [i, name] of names.entries()) {
        const a = 'f/a' + i;
        const b = 'f/b' + i;
        const c = 'f/c' + i;
        const link = { name, imported: name, source: 'f/definitions' };
        const cut = shape === 'cut' || shape === 'bypass';
        modules.set(a, facts({ reexports: [link], starExports: [cut ? c : 'f/unused'] }));
        modules.set(
          b,
          facts({
            reexports: shape === 'opaque' ? [] : [link],
            explicitValueExports: shape === 'opaque' ? [name] : [],
            starExports: [cut ? c : 'f/unused'],
          }),
        );
        modules.set(
          c,
          facts({
            classes: cut ? [base(name)] : [],
            reexports: cut ? [] : [link],
            starExports: ['f/unused'],
          }),
        );
        branches.push(a, b);
        if (!cut || shape === 'bypass') branches.push(c);
      }
      if (shape === 'cycle') branches.push('f/entry');
      modules.set('f/split', facts({ starExports: branches, explicitValueExports: ['Local'] }));
      modules.set('f/entry', facts({ starExports: ['f/split', 'f/unused'] }));
      modules.set(
        'controllers',
        facts({ controllers: names.map((name, i) => controller('f/entry', name, i)) }),
      );

      // Count the actual Set insertions for module IDs, including already-visited graph edges.
      const originalAdd = Set.prototype.add;
      let insertions = 0;
      Set.prototype.add = function (this: Set<unknown>, value: unknown) {
        if (typeof value === 'string' && value.startsWith('f/')) insertions++;
        return originalAdd.call(this, value);
      };
      try {
        const anchors = indexNestStarChains(
          modules,
          (_from, s) => s,
          (file) => {
            const f = modules.get(file);
            return new Set([
              ...f.classes.flatMap((c) => c.exportedAs),
              ...f.reexports.map((r) => r.name),
              ...(f.explicitValueExports ?? []),
            ]);
          },
        );
        for (const [i, name] of names.entries()) {
          const first = anchors.get('f/entry\0' + name);
          const providers = ['f/a' + i, 'f/b' + i];
          if (shape !== 'cut') providers.push('f/c' + i);
          expect([...(first ?? [])].sort()).toEqual(providers.sort());
        }
      } finally {
        Set.prototype.add = originalAdd;
      }
      expect(insertions).toBeLessThan(32 * size);
      const routes = resolve(modules);
      const expected =
        shape === 'opaque' || shape === 'bypass' ? [] : names.map(() => 'f/definitions');
      expect(routes.map((route) => route.handlerFilePath)).toEqual(expected);
    },
  );
});

describe('Requested side exports on Nest star diamonds', () => {
  it.each([
    'shared',
    'distinct',
    'long',
    'partial',
    'cycle',
    'bypass',
    'crossed',
    'split',
  ] as const)('preserves exactly the first explicit providers on %s arms', (shape) => {
    const size = 48;
    const names = Array.from({ length: size }, (_, i) => 'Base' + i);
    const sides = names.map((_, i) =>
      shape === 'distinct' || shape === 'partial' ? 'Side' + i : 'Observer',
    );
    const requested = [...new Set([...names, ...sides])];
    const modules = new Map<string, NestInheritanceFacts>([
      ['m/definitions', facts({ classes: names.map((name) => base(name)) })],
    ]);
    for (const [i, name] of names.entries()) {
      const side = sides[i];
      modules.set('m/deep' + i, facts({ classes: [base(name), base(side)] }));
      for (const branch of ['a', 'b']) {
        const here = 'm/' + branch + i;
        const next = i + 1 === size ? 'm/end' : 'm/' + branch + (i + 1);
        const arms = ['left', 'right'].map((label) => {
          const arm = here + '/' + label;
          const classes = shape === 'partial' && label === 'right' ? [] : [base(side)];
          const crosses = shape === 'crossed' || shape === 'split';
          const continuation =
            crosses && i + 1 < size ? 'm/' + (label === 'left' ? 'a' : 'b') + (i + 1) : next;
          const tail = shape === 'long' ? arm + '/tail' : continuation;
          if (shape === 'long') {
            modules.set(tail, facts({ classes: [base(side)], starExports: [next] }));
          }
          const sources = [tail];
          if (shape === 'cycle' && !i && label === 'right') sources.push('m/entry');
          if (
            shape === 'bypass' &&
            i === Math.floor(size / 2) &&
            branch === 'a' &&
            label === 'left'
          ) {
            sources.push('m/end');
          }
          modules.set(arm, facts({ classes, starExports: sources }));
          return arm;
        });
        const gap = shape === 'split' && branch === 'b' && i === Math.floor(size / 2);
        modules.set(
          here,
          facts({
            reexports: gap ? [] : [{ name, source: 'm/definitions', imported: name }],
            starExports: arms,
          }),
        );
      }
    }
    modules.set('m/end', facts({ starExports: names.map((_, i) => 'm/deep' + i) }));
    modules.set('m/entry', facts({ starExports: ['m/a0', 'm/b0'] }));
    modules.set(
      'controllers',
      facts({
        controllers: requested.map((name, i) => controller('m/entry', name, i)),
      }),
    );
    const bound = new Map(
      [...modules].map(([file, m]) => [
        file,
        new Set([...m.classes.flatMap((c) => c.exportedAs), ...m.reexports.map((r) => r.name)]),
      ]),
    );
    const frontier = (file: string, name: string) => {
      const seen = new Set([file]);
      const first = [];
      for (const module of seen) {
        if (bound.get(module).has(name)) first.push(module);
        else for (const target of modules.get(module).starExports) seen.add(target);
      }
      return first;
    };
    const originalAdd = Set.prototype.add;
    let insertions = 0;
    let anchors: Map<string, readonly string[]>;
    Set.prototype.add = function (this: Set<unknown>, value: unknown) {
      if (typeof value === 'string' && value.startsWith('m/')) insertions++;
      return originalAdd.call(this, value);
    };
    try {
      anchors = indexNestStarChains(
        modules,
        (_from, s) => s,
        (file) => bound.get(file),
      );
    } finally {
      Set.prototype.add = originalAdd;
    }
    const owners = [];
    for (const name of requested) {
      const expected = frontier('m/entry', name);
      const sources = anchors.get('m/entry\0' + name) ?? ['m/entry'];
      const actual = new Set(sources.flatMap((file) => frontier(file, name)));
      expect([...actual].sort()).toEqual(expected.sort());
      const declarations = new Set(
        expected.map(
          (file) => modules.get(file).reexports.find((r) => r.name === name)?.source ?? file,
        ),
      );
      if (declarations.size === 1) owners.push(...declarations);
    }
    expect(resolve(modules).map((route) => route.handlerFilePath)).toEqual(owners);
    if (['shared', 'distinct', 'long', 'crossed', 'split'].includes(shape)) {
      expect(insertions).toBeLessThan(110 * size);
    }
  });
});

const trunkShapes = [
  'all',
  'sparse',
  'zero',
  'unrelated',
  'ambiguous',
  'private',
  'shared',
  'cycle',
  'nested',
] as const;
type TrunkShape = (typeof trunkShapes)[number];

function privateBranch(
  shape: TrunkShape,
  files: Map<string, NestInheritanceFacts>,
  names: string[],
  i: number,
) {
  const side = 'module/side' + i;
  const entry = 'module/entry' + i;
  let local: string | undefined;
  if (shape === 'private' || shape === 'ambiguous') local = names[i];
  if (shape === 'unrelated' || shape === 'shared') local = names[(i + 3) % names.length];
  const stars: string[] = [];
  if (shape === 'private') {
    const peer = side + '/peer';
    // The local declaration hides the same name in its descendant.
    files.set(
      peer,
      facts({ classes: [base(local)], explicitValueExports: [names[(i + 5) % names.length]] }),
    );
    stars.push(peer);
  }
  if (shape === 'cycle') stars.push(entry);
  files.set(side, facts({ classes: local === undefined ? [] : [base(local)], starExports: stars }));
  const sources = ['module/trunk0', side];
  if (shape === 'shared') sources.push('module/even');
  files.set(entry, facts({ starExports: sources }));
  const entries = [entry];
  if (shape === 'nested') {
    entries.length = 0;
    for (const suffix of ['left', 'right']) {
      const wrapper = entry + '/' + suffix;
      const empty = wrapper + '/empty';
      files.set(empty, facts({}));
      files.set(wrapper, facts({ starExports: [entry, empty] }));
      entries.push(wrapper);
    }
  }
  return { entries, side, local };
}

function makeSharedTrunk(shape: TrunkShape, size: number) {
  const files = new Map<string, NestInheritanceFacts>();
  const names = Array.from({ length: size }, (_, i) => 'Base' + i);
  const leaves = names.map((name) => 'module/' + name);
  files.set('module/hub', facts({ starExports: shape === 'zero' ? [] : leaves }));
  for (const [i, name] of names.entries()) {
    files.set(leaves[i], facts({ classes: [base(name)] }));
    const next = i + 1 === size ? 'module/hub' : 'module/trunk' + (i + 1);
    files.set('module/trunk' + i, facts({ starExports: [next] }));
  }
  if (shape === 'shared')
    files.set('module/even', facts({ starExports: leaves.filter((_, i) => i % 2 === 0) }));
  return { files, names, leaves };
}

function trunkWorkload(shape: TrunkShape, size: number) {
  const { files, names, leaves } = makeSharedTrunk(shape, size);
  const queries: { entry: string; name: string; providers: string[] }[] = [];
  const count = shape === 'all' ? 2 : size;
  for (let i = 0; i < count; i++) {
    const { entries, side, local } = privateBranch(shape, files, names, i);
    const indices = shape === 'all' ? names.keys() : [i, (i + 1) % size];
    for (const j of indices) {
      const providers = shape === 'zero' ? [] : [leaves[j]];
      if (local === names[j]) providers.push(side);
      for (const entry of entries) queries.push({ entry, name: names[j], providers });
    }
  }
  files.set(
    'controllers',
    facts({ controllers: queries.map(({ entry, name }, i) => controller(entry, name, i)) }),
  );
  return { files, queries };
}

function measureTrunk(shape: TrunkShape, size: number) {
  const { files, queries } = trunkWorkload(shape, size);
  const names = new Map(
    [...files].map(
      ([id, info]) =>
        [
          id,
          new Set([
            ...info.classes.flatMap((cls) => cls.exportedAs),
            ...(info.explicitValueExports ?? []),
          ]),
        ] as const,
    ),
  );
  const modules = new Set<unknown>(files.keys());
  modules.delete('controllers');
  const add = Set.prototype.add;
  let visits = 0;
  let anchors: Map<string, readonly string[]>;
  Set.prototype.add = function (this: Set<unknown>, value: unknown) {
    if (modules.has(value)) visits++;
    return add.call(this, value);
  };
  try {
    anchors = indexNestStarChains(
      files,
      (_file, source) => source,
      (file) => names.get(file),
    );
  } finally {
    Set.prototype.add = add;
  }
  for (const { entry, name, providers } of queries) {
    expect(new Set(anchors.get(entry + '\0' + name))).toEqual(new Set(providers));
  }
  const expected = queries.flatMap(({ providers }, i) =>
    providers.length === 1 ? [['c' + i, providers[0]]] : [],
  );
  expect(resolve(files).map((row) => [row.prefix, row.handlerFilePath])).toEqual(expected);
  return visits;
}

type CoincidentProviders = 'shared origin' | 'distinct classes' | 'opaque declarations';
function coincidentWorkload(shape: CoincidentProviders, size: number) {
  const files = new Map<string, NestInheritanceFacts>();
  const names = ['First', 'Second'];
  files.set('module/origin', facts({ classes: names.map((name) => base(name)) }));
  const sources: string[] = [];
  for (let i = 0; i < size; i++) {
    const file = 'module/provider' + i;
    sources.push(file);
    files.set(
      file,
      facts({
        classes: shape === 'distinct classes' ? names.map((name) => base(name)) : [],
        reexports:
          shape === 'shared origin'
            ? names.map((name) => ({ name, source: 'module/origin', imported: name }))
            : [],
        explicitValueExports: shape === 'opaque declarations' ? names : [],
      }),
    );
  }
  files.set('module/hub', facts({ starExports: sources }));
  files.set('module/empty', facts({}));
  const controllers: NestOpenController[] = [];
  for (let i = 0; i <= size; i++) {
    const entry = 'module/entry' + i;
    files.set(entry, facts({ starExports: ['module/hub', 'module/empty'] }));
    for (const name of names) controllers.push(controller(entry, name, controllers.length));
  }
  files.set('controllers', facts({ controllers }));
  return { files, controllers };
}

function measureCoincidentProviders(shape: CoincidentProviders, size: number) {
  const { files, controllers } = coincidentWorkload(shape, size);
  const modules = new Set<unknown>(files.keys());
  modules.delete('controllers');
  const get = Map.prototype.get;
  let reads = 0;
  let rows: ReturnType<typeof resolve>;
  Map.prototype.get = function (this: Map<unknown, unknown>, key: unknown) {
    if (modules.has(key)) reads++;
    return get.call(this, key);
  };
  try {
    rows = resolve(files);
  } finally {
    Map.prototype.get = get;
  }
  const expected =
    shape === 'shared origin' ? controllers.map((c) => [c.prefix, 'module/origin']) : [];
  expect(rows.map((row) => [row.prefix, row.handlerFilePath])).toEqual(expected);
  return reads;
}

describe('Nest re-exports requested from several entry barrels', () => {
  it.each(trunkShapes)('shares a trunk for growing %s requests', (shape) => {
    const small = measureTrunk(shape, 16);
    expect(small).toBeGreaterThan(0);
    const medium = measureTrunk(shape, 32);
    const large = measureTrunk(shape, 64);
    expect(large - medium).toBeLessThanOrEqual(2 * (medium - small) + 16);
  });

  it.each(['shared origin', 'distinct classes', 'opaque declarations'] as const)(
    'reuses the shared binding comparison for %s',
    (shape) => {
      const small = measureCoincidentProviders(shape, 16);
      expect(small).toBeGreaterThan(0);
      expect(measureCoincidentProviders(shape, 64)).toBeLessThanOrEqual(4 * small);
    },
  );

  it.each([false, true])(
    'preserves route order through mutual joins with reversed edges %s',
    (reverse) => {
      const files = new Map<string, NestInheritanceFacts>();
      files.set('origin', facts({ classes: [base('Shared')] }));
      const shared = { name: 'Shared', imported: 'Shared', source: 'origin' };
      files.set('left', facts({ classes: [base('Clash'), base('Opaque')], reexports: [shared] }));
      files.set(
        'right',
        facts({ classes: [base('Clash')], explicitValueExports: ['Opaque'], reexports: [shared] }),
      );
      files.set(
        'a',
        facts({ classes: [base('Masked')], starExports: reverse ? ['left', 'b'] : ['b', 'left'] }),
      );
      files.set('b', facts({ starExports: reverse ? ['right', 'a'] : ['a', 'right'] }));
      const controllers: NestOpenController[] = [];
      for (const entry of reverse ? ['b', 'a'] : ['a', 'b']) {
        for (const name of ['Opaque', 'Shared', 'Clash', 'Masked']) {
          controllers.push(controller(entry, name, controllers.length));
        }
      }
      files.set('controllers', facts({ controllers }));
      expect(resolve(files).map((row) => [row.prefix, row.handlerFilePath])).toEqual([
        ['c1', 'origin'],
        ['c3', 'a'],
        ['c5', 'origin'],
        ['c7', 'a'],
      ]);
    },
  );
});
