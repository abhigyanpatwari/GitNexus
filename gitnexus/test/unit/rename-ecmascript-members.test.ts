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
      indexed,
    );
  return { file, members, preview };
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

  it('uses an unambiguous class owner beside a same-line local or member', async () => {
    const text = `class Other { static run() {} run() {} } class Holder { run() {} }
function outer() { function run() {} run(); }
const holder = new Holder();
holder.run();
`;
    const { members, preview } = await memberFixture(filePath, text, 'storage');
    const target = members.find((member) => member.id === 'Method:' + filePath + ':Holder.run#0');
    expect(target).toBeDefined();
    const plan = await preview(target);
    const withoutSnapshot = await preview(target, 'missing');
    expect(withoutSnapshot.edits).toEqual(plan.edits);
    expect(plan.edits.map(({ start }) => start).sort((a, b) => a - b)).toEqual([
      text.indexOf('run', text.indexOf('class Holder')),
      text.lastIndexOf('run'),
    ]);
  });
});
