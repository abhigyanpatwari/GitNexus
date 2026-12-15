import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { getRelationships, runPipelineFromRepo, writeFixtureRepo } from './resolvers/helpers.js';
let root: string;
let result: Awaited<ReturnType<typeof runPipelineFromRepo>>;
const body = 'val x = kqfmod.make(); x.m(); kqfmod.make().m()';
const cases: Record<string, string> = {
  'untypedloop.kt': `class Box { fun items(): List<Shadow> = listOf(Shadow()) }\nfun probeUntypedLoop(box: Box) { for (kqfmod in box.items()) { ${body} } }`,
  'unknownparameter.kt': `fun probeUnknownParameter(kqfmod: MissingLibraryType) { ${body} }`,
  'unknownloop.kt': `fun probeUnknownLoop(items: List<MissingLibraryType>) { for (kqfmod in items) { ${body} } }`,
  'unknownlocal.kt': `fun probeUnknownLocal() { val kqfmod: MissingLibraryType = TODO(); ${body} }`,
  'nesteduntyped.kt': `open class Parent { object kqfmod { fun make() {} } }\nclass Host: Parent() { fun probeNestedUntyped() { ${body} } }`,
  'plainimport.kt': `import shadowed.kqfmod\nfun probeImport() { ${body} }`,
  'escapeddestructure.kt':
    'fun probeEscaped(p: Pair<Shadow, Int>) { val (`kqfmod`, n) = p; ' + body + ' }',
  'destructure.kt': `fun probeDestructure(p: Pair<Shadow, Int>) { val (kqfmod, n) = p; ${body} }`,
  'loopdestructure.kt': `fun probeLoopDestructure(items: List<Pair<Shadow, Int>>) { for ((kqfmod, n) in items) { ${body} } }`,
  'constructparam.kt': `class Host(kqfmod: Shadow) { init { ${body} } }`,
  'whenbinding.kt': `fun probeWhen() { when (val kqfmod = Shadow()) { else -> { ${body} } } }`,
  'nestedobject.kt': `import parents.Other\nopen class Parent { object kqfmod { fun make(): Other = Other() } }\nclass Host: Parent() { fun probeNested() { ${body} } }`,
  'local.kt': `fun probeLocal() { val kqfmod = Shadow(); ${body} }`,
  'parameter.kt': `fun probeParameter(kqfmod: Shadow) { ${body} }`,
  'lambda.kt': `fun probeLambda() { listOf(Shadow()).forEach { kqfmod -> ${body} } }`,
  'implicit.kt': `fun probeImplicit() { listOf(Shadow()).forEach { val x = it.make(); x.m(); it.make().m() } }`,
  'catch.kt': `fun probeCatch() { try { throw ShadowError() } catch (kqfmod: ShadowError) { ${body} } }`,
  'loop.kt': `fun probeLoop(items: List<Shadow>) { for (kqfmod in items) { ${body} } }`,
  // A typed loop variable owns its name only inside the body (#4483); the
  // head is still that value there.
  'annotatedloop.kt': `fun probeAnnotatedLoop(items: List<Shadow>) { for (kqfmod: Shadow in items) { ${body} } }`,
  'nestedloop.kt': `fun probeNestedLoop(flag: Boolean, items: List<Shadow>) { if (flag) { for (kqfmod in items) { ${body} } } }`,
  'member.kt': `class Host(val kqfmod: Shadow) { fun probeMember() { ${body} } }`,
  'companion.kt': `class Host { companion object { val kqfmod = Shadow() }; fun probeCompanion() { ${body} } }`,
  'alias.kt': `import parents.kqfObject as kqfmod\nfun probeAlias() { ${body} }`,
  'top.kt': `val kqfmod = Shadow()\nfun probeTop() { ${body} }`,
  'sibling.kt': `fun probeSibling() { ${body} }`,
  'star.kt': `import shadowed.*\nfun probeStar() { ${body} }`,
  'field.kt': `class Host { var entry: Shadow = Shadow()\nget() { val x = field.make(); x.m(); field.make().m(); return field } }`,
  'setter.kt': `class Host { var entry: Shadow = Shadow()\nset(value) { val x = field.make(); x.m(); field.make().m(); field = value } }`,
};
beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-kotlin-package-shadow-'));
  const files: Record<string, string> = {
    'claim-collisions.kt':
      'package collisions\nclass Repo { fun save() {} }\nclass Foo { fun bar() {} }\nclass Service(repo: Repo) { private val repo: Repo = repo; fun run() { repo.save() } }\nfun probeLoop(m: Map<String, Int>) { for ((k, v) in m) {}; val k = Foo(); k.bar() }\nfun probeLoopVar(xs: List<Foo>, p: Pair<Int, Int>) { for (k in xs) { k.bar() }; val (k, n) = p }',
    'factory.kt': 'package kqfmod\nclass Product { fun m() {} }\nfun make(): Product = Product()',
    'it-factory.kt':
      'package it\nclass ItProduct { fun m() {} }\nfun make(): ItProduct = ItProduct()',
    'field-factory.kt':
      'package field\nclass FieldProduct { fun m() {} }\nfun make(): FieldProduct = FieldProduct()',
    'parents.kt':
      'package parents\nclass Other { fun m() {} }\nclass Shadow { fun make(): Other = Other() }\nclass ShadowError: Exception() { fun make(): Other = Other() }\nobject kqfObject { fun make(): Other = Other() }',
    'sibling-property.kt': 'package p.sibling\nimport parents.Shadow\nval kqfmod = Shadow()',
    'star-property.kt': 'package shadowed\nimport parents.Shadow\nval kqfmod = Shadow()',
    'unrelated.kt':
      'package p.unrelated\nfun unrelated() { val kqfmod = 1 }\nfun unrelatedBound() { val x = kqfmod.make(); x.m() }\nfun unrelatedInline() { kqfmod.make().m() }',
    // A loop variable owns its name only inside the body (#4483): a package
    // call before or after the loop in the same scope still names the package.
    'loop-span.kt':
      'package p.loopspan\nimport parents.Shadow\nfun afterLoopBound(items: List<Shadow>) { for (kqfmod in items) { val y = kqfmod.make(); y.m() }; val x = kqfmod.make(); x.m() }\nfun afterLoopInline(items: List<Shadow>) { for (kqfmod in items) { kqfmod.make().m() }; kqfmod.make().m() }\nfun afterAnnotatedLoopBound(items: List<Shadow>) { for (kqfmod: Shadow in items) { val y = kqfmod.make(); y.m() }; val x = kqfmod.make(); x.m() }\nfun beforeLoopBound(items: List<Shadow>) { val x = kqfmod.make(); x.m(); for (kqfmod in items) { val y = kqfmod.make(); y.m() } }',
  };
  for (const [file, source] of Object.entries(cases)) {
    files[file] =
      `package p.${path.basename(file, '.kt')}\nimport parents.Shadow\nimport parents.ShadowError\n${source}`;
  }
  writeFixtureRepo(root, files);
  result = await runPipelineFromRepo(root, () => {}, {});
}, 120000);
afterAll(() => {
  if (root !== undefined) fs.rmSync(root, { recursive: true, force: true });
});
it.each(['unrelatedBound', 'unrelatedInline'])(
  'retains %s despite a local in another function',
  (caller) => {
    const calls = getRelationships(result, 'CALLS').filter(
      (edge) => edge.source === caller && edge.target === 'm',
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.rel.targetId).toBe('Method:factory.kt:Product.m#0');
  },
);
const product = 'Method:factory.kt:Product.m#0';
const other = 'Method:parents.kt:Other.m#0';
// Each CALLS edge id ends with its call site `:line:col:line:col`; ordering by
// that site ties each target to the loop-body call or the call outside it.
const callSite = (id: string, targetId: string): [number, number] => {
  const [line, col] = id
    .slice(id.lastIndexOf(targetId) + targetId.length + 1)
    .split(':')
    .map(Number);
  // A parse miss must fail loudly; a NaN site would leave edge order to chance.
  if (!Number.isInteger(line) || !Number.isInteger(col)) throw new Error(`no call site in ${id}`);
  return [line, col];
};
it.each([
  ['afterLoopBound', [other, product]],
  ['afterLoopInline', [other, product]],
  ['afterAnnotatedLoopBound', [other, product]],
  ['beforeLoopBound', [product, other]],
])('uses the package factory outside the loop variable span in %s', (caller, expected) => {
  const targets = getRelationships(result, 'CALLS')
    .filter((edge) => edge.source === caller && edge.target === 'm')
    .map((edge) => ({ id: edge.rel.targetId, site: callSite(edge.rel.id, edge.rel.targetId) }))
    .sort((a, b) => a.site[0] - b.site[0] || a.site[1] - b.site[1])
    .map((call) => call.id);
  expect(targets).toEqual(expected);
});
it.each(Object.keys(cases))('never uses a package factory for a shadowed head in %s', (file) => {
  const calls = getRelationships(result, 'CALLS').filter(
    (edge) => edge.rel.sourceId.includes(`:${file}:`) && edge.rel.targetId.includes('Product.m'),
  );
  expect(calls).toEqual([]);
});

it.each([
  ['run', 'Repo.save'],
  ['probeLoop', 'Foo.bar'],
  ['probeLoopVar', 'Foo.bar'],
])('retains ordinary %s bindings alongside partial claims', (caller, target) => {
  const calls = getRelationships(result, 'CALLS').filter(
    (edge) =>
      edge.source === caller && edge.rel.targetId === `Method:claim-collisions.kt:${target}#0`,
  );
  expect(calls).toHaveLength(1);
});
