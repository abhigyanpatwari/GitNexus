import { describe, expect, it, onTestFinished } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runPipelineFromRepo } from '../../src/core/ingestion/pipeline.js';
import { planGraphRename } from '../../src/mcp/local/rename/graph-rename.js';

const source = `class Holder {
  static saved = 1; saved = 2;
  static run() { return Holder.saved; } run() { return this.saved; }
}
const holder = new Holder();
Holder.run();
holder.run();
`;

async function memberFixture(filePath: string, source: string, format: 'memory' | 'storage') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rename-members-'));
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, filePath);
  await fs.writeFile(file, source);
  const { graph } = await runPipelineFromRepo(root, () => undefined, {
    workerPoolSize: 1,
    skipGraphPhases: true,
  });
  const nodes = [...graph.iterNodes()];
  // The database projection used by the public rename tool omits startColumn and isStatic.
  const indexed =
    format === 'memory'
      ? nodes
      : nodes.map(({ id, label, properties }) => {
          const { name, filePath, startLine, endLine, isExported } = properties;
          return { id, label, properties: { name, filePath, startLine, endLine, isExported } };
        });
  const members = nodes.filter((node) => ['Property', 'Method'].includes(node.label));
  const matchesIndexedSource = async (file: string, text: string) =>
    file === filePath && text === source;
  const preview = (
    { id, label, properties }: (typeof members)[number],
    snapshot: 'indexed' | 'missing' = 'indexed',
    projection = indexed,
  ) =>
    planGraphRename(
      root,
      {
        uid: id,
        kind: label,
        filePath,
        name: properties.name,
        startLine: properties.startLine + 1,
        endLine: properties.endLine + 1,
      },
      {
        new_name: 'updated',
        ...(snapshot === 'indexed' ? { matchesIndexedSource } : {}),
      },
      projection,
    );
  return { file, members, nodes, preview };
}

describe.each(['app.ts', 'app.js'])('rename same-name members of %s', (filePath) => {
  it.each(['memory', 'storage'] as const)(
    'restricts each %s preview to the selected receiver and refuses a stale column',
    async (format) => {
      const { file, members, preview } = await memberFixture(filePath, source, format);
      expect(members).toHaveLength(4);
      for (const member of members) {
        const { name, isStatic } = member.properties;
        if (format === 'storage') {
          await expect(preview(member, 'missing')).rejects.toMatchObject({ code: 'stale_graph' });
        }
        const plan = await preview(member);
        const receiver = isStatic ? 'Holder.' : name === 'run' ? 'holder.' : 'this.';
        const declaration = name === 'run' ? 'run() {' : 'saved =';
        const writtenName = isStatic
          ? source.indexOf(declaration)
          : source.lastIndexOf(declaration);
        expect(
          plan.edits.map((edit) => edit.start).sort((a, b) => a - b),
          member.id,
        ).toEqual([writtenName, source.indexOf(receiver + name) + receiver.length]);
      }
      expect(await fs.readFile(file, 'utf8')).toBe(source);
      // Swapping receiver sides can preserve both declaration positions, arities and owners.
      const swapped = source
        .replace('static saved = 1; saved', 'saved = 1;        static saved')
        .replace(
          'static run() { return Holder.saved; } run',
          'run() { return Holder.saved; }        static run',
        );
      await fs.writeFile(file, swapped);
      for (const member of members) {
        await expect(preview(member)).rejects.toMatchObject({ code: 'stale_graph' });
      }
      await fs.writeFile(file, source.replaceAll('\n  static', '\n   static'));
      for (const member of members) {
        await expect(preview(member)).rejects.toMatchObject({ code: 'stale_graph' });
      }
    },
  );

  it.each([
    ['rest parameters', 'invoke(...args) {}'],
    ['callable fields', 'invoke = () => 1;'],
    ['multiline fields', 'invoke =\n  () => 1;'],
  ] as const)('renames only the selected receiver for %s', async (_kind, method) => {
    const text = `class Holder { static ${method} ${method} }
const holder = new Holder();
Holder.invoke();
holder.invoke();
`;
    const { members, preview } = await memberFixture(filePath, text, 'storage');
    expect(members).toHaveLength(2);
    for (const member of members) {
      const { isStatic } = member.properties;
      const plan = await preview(member);
      const declaration = isStatic
        ? text.indexOf('invoke')
        : text.indexOf('invoke', text.indexOf('invoke') + 1);
      const receiver = isStatic ? 'Holder.' : 'holder.';
      expect(
        plan.edits.map(({ start }) => start).sort((a, b) => a - b),
        member.id,
      ).toEqual([declaration, text.indexOf(receiver + 'invoke') + receiver.length]);
    }
  });

  it('rejects a restored column when the indexed receiver has changed sides', async () => {
    const text = `class Other { run() {} } class Holder { static run() {} }
function outer() { function run() {} run() }`;
    const { file, members, preview } = await memberFixture(filePath, text, 'storage');
    const target = members.find((member) => member.id === 'Method:' + filePath + ':Holder.run#0');
    expect(target).toBeDefined();
    expect((await preview(target)).edits.map(({ start }) => start)).toEqual([
      text.indexOf('run', text.indexOf('static')),
    ]);
    const parameter = filePath === 'app.ts' ? 'x: number' : 'x';
    await fs.writeFile(
      file,
      text.replace('static run()', 'run() {} static run(' + parameter + ')'),
    );
    await expect(preview(target)).rejects.toMatchObject({ code: 'stale_graph' });
  });

  it.each(['run() {}', 'run = () => 1;'])(
    'restores the static receiver of a plain ID for %s',
    async (member) => {
      const text = `class Other { static run() {} run() {} } class Holder { static ${member} } Holder.run();`;
      const { file, members, preview } = await memberFixture(filePath, text, 'storage');
      const target = members.find((node) =>
        node.id.startsWith('Method:' + filePath + ':Holder.run'),
      );
      expect(target).toBeDefined();
      const plan = await preview(target);
      expect(plan.edits.map(({ start }) => start).sort((a, b) => a - b)).toEqual([
        text.indexOf('run', text.indexOf('Holder')),
        text.lastIndexOf('run'),
      ]);
      await expect(preview(target, 'missing')).rejects.toMatchObject({ code: 'stale_graph' });
      await fs.writeFile(file, text.replace('Holder { static ', 'Holder {        '));
      await expect(preview(target)).rejects.toMatchObject({ code: 'stale_graph' });
      await expect(preview(target, 'missing')).rejects.toMatchObject({ code: 'stale_graph' });
    },
  );

  it('verifies plain fields and methods against each available receiver snapshot', async () => {
    const text = `class Other { static value = 0; }
class Holder {
  static 'nested.value' = 2;
  static value = 1;
  static run() {}
  static rest(...args) {}
}
const x = Holder.value, y = Other.value, z = Holder['nested.value'];
`;
    const { file, members, nodes, preview } = await memberFixture(filePath, text, 'storage');
    const partial = (missing: { startColumn?: undefined; isStatic?: undefined }) =>
      nodes.map((node) => ({ ...node, properties: { ...node.properties, ...missing } }));
    const projections = [
      nodes,
      undefined, // The stored graph omits both keys.
      partial({ isStatic: undefined }),
      partial({ startColumn: undefined }),
      partial({ startColumn: undefined, isStatic: undefined }),
    ];
    const targets = [
      [
        'Property:' + filePath + ':Holder.value',
        [text.indexOf('value = 1'), text.indexOf('value,')],
      ],
      ['Method:' + filePath + ':Holder.run#0', [text.indexOf('run()')]],
      ['Method:' + filePath + ':Holder.rest', [text.indexOf('rest(')]],
    ] as const;
    for (const [id, expected] of targets) {
      const target = members.find((member) => member.id === id);
      expect(target).toBeDefined();
      for (const projection of projections) {
        const snapshot = projection === nodes ? 'missing' : 'indexed';
        const plan = await preview(target, snapshot, projection);
        expect(
          plan.edits.map((edit) => edit.start).sort((a, b) => a - b),
          id,
        ).toEqual(expected);
        if (projection === nodes) continue;
        await expect(preview(target, 'missing', projection)).rejects.toMatchObject({
          code: 'stale_graph',
        });
      }
    }
    // Remove only the modifiers. The member declarations still start at the original columns.
    await fs.writeFile(
      file,
      text
        .replaceAll('\n  static ', '\n  ')
        .replace('Holder.value', 'new Holder().value')
        .replace('Holder[', 'new Holder()['),
    );
    for (const [id] of targets) {
      const target = members.find((member) => member.id === id);
      for (const projection of projections) {
        await expect(preview(target, 'indexed', projection)).rejects.toMatchObject({
          code: 'stale_graph',
        });
      }
    }
    // A changed arity cannot fall through to the same qualified name.
    const method = members.find((node) => node.id === 'Method:' + filePath + ':Holder.run#0');
    await fs.writeFile(file, text.replace('static run()', 'static run(value = 1)'));
    for (const projection of projections)
      await expect(preview(method, 'indexed', projection)).rejects.toMatchObject({
        code: 'stale_graph',
      });
  });

  it('recovers a callable field without an arity suffix beside same-line methods', async () => {
    const text = `class Other { static run() {} run() {} } class Holder { run = () => {} }
const holder = new Holder();
holder.run();`;
    const { members, preview } = await memberFixture(filePath, text, 'storage');
    const target = members.find((member) => member.id === 'Method:' + filePath + ':Holder.run');
    expect(target).toBeDefined();
    const plan = await preview(target);
    expect(plan.edits.map(({ start }) => start).sort((a, b) => a - b)).toEqual([
      text.indexOf('run ='),
      text.lastIndexOf('run'),
    ]);
  });

  it.each(['memory', 'storage'] as const)(
    'uses an unambiguous class owner beside a same-line local or member in %s',
    async (format) => {
      const text = `class Other { static run() {} run() {} } class Holder { run() {} }
function outer() { function run() {} run(); }
const holder = new Holder();
holder.run();
`;
      const { members, preview } = await memberFixture(filePath, text, format);
      const target = members.find((member) => member.id === 'Method:' + filePath + ':Holder.run#0');
      expect(target).toBeDefined();
      const plan = await preview(target);
      if (format === 'memory') {
        const withoutSnapshot = await preview(target, 'missing');
        expect(withoutSnapshot.edits).toEqual(plan.edits);
      } else {
        await expect(preview(target, 'missing')).rejects.toMatchObject({ code: 'stale_graph' });
      }
      expect(plan.edits.map(({ start }) => start).sort((a, b) => a - b)).toEqual([
        text.indexOf('run', text.indexOf('class Holder')),
        text.lastIndexOf('run'),
      ]);
    },
  );
});

it('keeps same-line type alias previews within their declaring functions', async () => {
  const left =
    'export function left() { type Flag = {x: number}; const a: Flag = {x:1}; return a; }';
  const right =
    'export function right() { type Flag = {y: string}; const b: Flag = {y:""}; return b; }';
  const text = left + ' ' + right;
  const { file, nodes, preview } = await memberFixture('app.ts', text, 'storage');
  const aliases = nodes.filter(
    (node) => node.label === 'TypeAlias' && node.properties.name === 'Flag',
  );
  expect(aliases).toHaveLength(2);
  for (const fragment of [left, right]) {
    const start = text.indexOf(fragment);
    const id = 'TypeAlias:app.ts:Flag@0:' + (start + fragment.indexOf('type Flag'));
    const target = aliases.find((alias) => alias.id === id);
    expect(target).toBeDefined();
    const plan = await preview(target);
    expect(plan.edits.map(({ start }) => start).sort((a, b) => a - b)).toEqual([
      start + fragment.indexOf('Flag'),
      start + fragment.lastIndexOf('Flag'),
    ]);
  }
  await fs.writeFile(file, ' ' + text);
  for (const target of aliases)
    await expect(preview(target)).rejects.toMatchObject({ code: 'stale_graph' });
});
