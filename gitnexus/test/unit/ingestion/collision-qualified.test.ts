import { describe, expect, it, vi } from 'vitest';
import { SupportedLanguages } from 'gitnexus-shared';
import { optionalGrammarGate } from '../../helpers/optional-grammar.js';
import { createCollisionQualifiedClassExtractor } from '../../../src/core/ingestion/class-extractors/collision-qualified.js';
import { createClassExtractor } from '../../../src/core/ingestion/class-extractors/generic.js';
import { csharpClassConfig } from '../../../src/core/ingestion/class-extractors/configs/csharp.js';
import { getCsharpParser } from '../../../src/core/ingestion/languages/csharp/query.js';
import { kotlinProvider } from '../../../src/core/ingestion/languages/kotlin.js';
import { getKotlinParser } from '../../../src/core/ingestion/languages/kotlin/query.js';
import { swiftProvider } from '../../../src/core/ingestion/languages/swift.js';
import { getSwiftParser } from '../../../src/core/ingestion/languages/swift/query.js';
import type { SyntaxNode } from '../../../src/core/ingestion/utils/ast-helpers.js';

describe('per-file type owner discovery', () => {
  it('visits each nested scope once when an unrelated type is queried', () => {
    const depth = 40;
    const classes = Array.from({ length: depth }, (_, i) => `class C${i}{`).join('');
    const tree = getCsharpParser().parse(`class Anchor {}\n${classes}${'}'.repeat(depth)}`);
    const scopes = vi.fn((node: SyntaxNode) => {
      const name = node.childForFieldName('name');
      return name ? [name.text] : [];
    });
    const extractor = createCollisionQualifiedClassExtractor({
      ...csharpClassConfig,
      extractScopeSegments: scopes,
    });
    const first = tree.rootNode.namedChildren[0];
    expect(extractor.resolveContainerTypeOwner(first, 'Model.cs')).toBeNull();
    expect(scopes.mock.calls.length).toBeLessThanOrEqual(depth + 1);
    const cold = scopes.mock.calls.length;
    for (const declaration of tree.rootNode.descendantsOfType('class_declaration')) {
      expect(extractor.resolveContainerTypeOwner(declaration, 'Model.cs')).toBeNull();
    }
    expect(scopes).toHaveBeenCalledTimes(cold);
  });
});

it('bounds native root descents for short owner names below the same nested blocks', () => {
  const size = 32;
  const owners = Array.from({ length: size }, (_, i) => `T${String(i).padStart(3, '0')}`);
  const source =
    'namespace App;\nclass Anchor {}\n' +
    '#if FLAG\n'.repeat(size) +
    owners.map((name) => `class ${name} { class Shared {} }`).join('\n') +
    '\n' +
    '#endif\n'.repeat(size);
  const tree = getCsharpParser().parse(source);
  expect(tree.rootNode.hasError).toBe(false);
  const classes = tree.rootNode.descendantsOfType('class_declaration');
  const shared = classes.filter((node) => node.childForFieldName('name')?.text === 'Shared');
  const extractor = createCollisionQualifiedClassExtractor(csharpClassConfig);
  expect(extractor.resolveContainerTypeOwner(classes[0], 'Model.cs')).toBeNull();

  // Tree-sitter 0.25.1 searches from root for every SyntaxNode.parent. Named
  // depth is a portable lower bound on steps performed by that native walk.
  const depths = new Map<number, number>();
  const record = (node: SyntaxNode, depth: number) => {
    depths.set(node.id, depth);
    for (const child of node.namedChildren) record(child, depth + 1);
  };
  record(tree.rootNode, 0);
  let prototype = Object.getPrototypeOf(tree.rootNode);
  while (!Object.hasOwn(prototype, 'parent')) prototype = Object.getPrototypeOf(prototype);
  const parentOf = Object.getOwnPropertyDescriptor(prototype, 'parent')?.get;
  if (!parentOf) throw new Error('Expected the native Tree-sitter parent accessor');
  let steps = 0;
  const parents = vi.spyOn(prototype, 'parent', 'get').mockImplementation(function (
    this: SyntaxNode,
  ) {
    steps += depths.get(this.id) ?? 0;
    return parentOf.call(this);
  });
  const direct = vi.spyOn(prototype, 'childWithDescendant');
  try {
    const names = shared.map((node) => {
      const owner = extractor.resolveContainerTypeOwner(node, 'Model.cs');
      return owner && owner.name;
    });
    expect(names).toEqual(owners.map((owner) => `App.${owner}.Shared`));
    expect(steps + direct.mock.calls.length).toBeLessThanOrEqual(2 * depths.size);
  } finally {
    parents.mockRestore();
    direct.mockRestore();
  }
});

it('reads one requested owner without scanning an unrelated subtree', () => {
  const body = 'class Unrelated { void Work() { ' + 'Use(); '.repeat(64) + ' } }';
  const tree = getCsharpParser().parse(`class Anchor {}\n${body}`);
  const anchor = tree.rootNode.firstNamedChild;
  if (!anchor) throw new Error('Expected the Anchor declaration');
  const extractor = createClassExtractor(csharpClassConfig, { cacheEnclosingScopes: true });
  let prototype = Object.getPrototypeOf(anchor);
  while (!Object.hasOwn(prototype, 'descendantsOfType'))
    prototype = Object.getPrototypeOf(prototype);
  const scans = vi.spyOn(prototype, 'descendantsOfType');
  try {
    expect(extractor.extract(anchor)?.qualifiedName).toBe('Anchor');
    expect(extractor.extract(anchor)?.qualifiedName).toBe('Anchor');
    expect(
      scans.mock.contexts.filter((node) => (node as SyntaxNode).id === tree.rootNode.id),
    ).toHaveLength(0);
  } finally {
    scans.mockRestore();
  }
});

const itKotlin = it.skipIf(optionalGrammarGate(SupportedLanguages.Kotlin).skip);

itKotlin('reuses the Kotlin owner index across both provider hooks', () => {
  const owners = Array.from({ length: 32 }, (_, i) => `Owner${i}`);
  const source = ['package app', ...owners.map((name) => `class ${name} {\n class Shared\n}`)].join(
    '\n',
  );
  const tree = getKotlinParser().parse(source);
  expect(tree.rootNode.hasError).toBe(false);
  const shared = tree.rootNode
    .descendantsOfType('class_declaration')
    .filter((node) => node.namedChildren.some((child) => child.text === 'Shared'));
  const expected = owners.map((name) => `app.${name}.Shared`);
  const scans = vi.spyOn(Object.getPrototypeOf(tree.rootNode), 'descendantsOfType');
  try {
    const extracted = shared.map(
      (node) => kotlinProvider.classExtractor.extract(node)?.qualifiedName,
    );
    expect(extracted).toEqual(expected);
    // At most one collision scan and one enclosing-scope scan for the whole file.
    expect(scans.mock.calls.length).toBeLessThanOrEqual(2);
    scans.mockClear();
    const resolved = shared.map((node) =>
      kotlinProvider.resolveContainerTypeOwner(node, 'Model.kt'),
    );
    expect(resolved).toEqual(expected.map((name) => ({ name, label: 'Class' })));
    expect(scans).not.toHaveBeenCalled();
  } finally {
    scans.mockRestore();
  }
});

const itSwift = it.skipIf(optionalGrammarGate(SupportedLanguages.Swift).skip);

itSwift('matches Swift extension captures and member owners to visible declarations', () => {
  const source = [
    'extension Outer /* owner */ .`Item` {}',
    'extension External.Item {}',
    'enum Outer { struct Item {} }',
    'func shadow() { enum Outer { enum Item {} } }',
  ].join('\n');
  const root = getSwiftParser().parse(source).rootNode;
  expect(root.hasError).toBe(false);
  const [local, external] = root.namedChildren;
  for (const [definitionNode, name, label, skip] of [
    [local, 'Outer.Item', 'Struct', true],
    [external, 'External.Item', 'Class', false],
  ] as const) {
    const owner = swiftProvider.resolveContainerTypeOwner(definitionNode, 'Model.swift');
    expect(owner).toEqual({ name, label });
    expect(
      swiftProvider.classExtractor.shouldSkipClassCapture?.({
        definitionNode,
        nameNode: definitionNode.childForFieldName('name') ?? undefined,
        captureMap: {},
        nodeLabel: 'Class',
      }),
    ).toBe(skip);
  }
});
