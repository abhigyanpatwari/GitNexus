/**
 * Decompose a C# `using_directive` into a `CaptureMatch` carrying the
 * synthesized markers `@import.kind` / `@import.source` / `@import.name`
 * / `@import.alias` that `interpretCsharpImport` consumes.
 *
 * Unlike Python's decomposer this is 1:1 — each `using` produces exactly
 * one import. The split layer exists to expose the kind (namespace vs
 * alias vs static) without pushing raw-text parsing into `interpret.ts`.
 *
 *   using System;                           → namespace
 *   using System.Collections.Generic;       → namespace
 *   using Foo = System.Bar;                 → alias
 *   using static System.Math;               → static
 *   global using System.IO;                 → namespace visible throughout the compilation
 *   using global::System.IO;                → namespace (global:: alias stripped)
 */

import type { Capture, CaptureMatch } from 'gitnexus-shared';
import { nodeToCapture, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';

type ImportKind = 'namespace' | 'alias' | 'static';

interface ImportSpec {
  readonly kind: ImportKind;
  /** Full dotted path (generics stripped): `System.Collections.Generic`. */
  readonly source: string;
  /** Local binding name — last source segment for namespace/static,
   *  the alias for alias imports. */
  readonly name: string;
  /** Present iff `kind === 'alias'`. */
  readonly alias?: string;
  readonly writtenTarget?: string;
  /** `global using`: the directive applies to every file of the compilation. */
  readonly global?: boolean;
  /** Node to anchor the synthesized captures (range-wise). */
  readonly atNode: SyntaxNode;
}

export function splitUsingDirective(stmtNode: SyntaxNode): CaptureMatch | null {
  if (stmtNode.type !== 'using_directive') return null;
  const spec = parseUsingDirective(stmtNode);
  if (spec === null) return null;
  return buildImportMatch(stmtNode, spec);
}

function parseUsingDirective(node: SyntaxNode): ImportSpec | null {
  const global = node.children.some((child) => child?.type === 'global');
  const isStatic = node.children.some((child) => child?.type === 'static');

  // Named child layout:
  //   namespace form:  [pathNode]
  //   alias form:      [aliasIdNode, pathNode]         (name field = aliasId)
  //   static form:     [pathNode]                      (same as namespace)
  //   global using:    [pathNode]                      (same as namespace)
  const aliasField = node.childForFieldName('name');
  // A comment is a named node in tree-sitter-c-sharp, but it is trivia here.
  const children = node.namedChildren.filter(
    (child): child is SyntaxNode => child !== null && child.type !== 'comment',
  );
  if (children.length === 0) return null;

  const pathNode = children.find((child) => child.startIndex !== aliasField?.startIndex);
  if (!pathNode) return null;
  const raw = pathNode.text;
  const source = stripGenericArgs(unwrapGlobalAlias(raw));
  if (!source) return null;
  let kind: ImportKind = 'namespace';
  if (aliasField) kind = 'alias';
  else if (isStatic) kind = 'static';
  return {
    kind,
    source,
    name: aliasField?.text ?? (isStatic ? '*' : (source.split('.').pop() ?? source)),
    ...(aliasField ? { alias: aliasField.text } : {}),
    ...(raw !== source ? { writtenTarget: raw } : {}),
    ...(global ? { global: true } : {}),
    atNode: node,
  };
}

/** Strip `global::` prefix — `global::System.IO` → `System.IO`. */
function unwrapGlobalAlias(text: string): string {
  return text.replace(/^global::/, '');
}

/** Strip generic type arguments — `Dictionary<string, int>` → `Dictionary`. */
function stripGenericArgs(text: string): string {
  const lt = text.indexOf('<');
  if (lt === -1) return text;
  return text.slice(0, lt);
}

function buildImportMatch(stmtNode: SyntaxNode, spec: ImportSpec): CaptureMatch {
  const m: Record<string, Capture> = {
    '@import.statement': nodeToCapture('@import.statement', stmtNode),
    '@import.kind': syntheticCapture('@import.kind', spec.atNode, spec.kind),
    '@import.source': syntheticCapture('@import.source', spec.atNode, spec.source),
    '@import.name': syntheticCapture('@import.name', spec.atNode, spec.name),
  };
  if (spec.alias !== undefined) {
    m['@import.alias'] = syntheticCapture('@import.alias', spec.atNode, spec.alias);
  }
  if (spec.writtenTarget !== undefined) {
    m['@import.written-target'] = syntheticCapture(
      '@import.written-target',
      spec.atNode,
      spec.writtenTarget,
    );
  }
  if (spec.global === true) {
    m['@import.global'] = syntheticCapture('@import.global', spec.atNode, 'true');
  }
  return m;
}
