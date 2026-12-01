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
 *   global using System.IO;                 → namespace (treated as file-scoped)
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
  /** `global using`: the directive applies to every file of the compilation unit. */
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

/** The modifiers a using directive starts with, read past comments and white space. */
interface DirectiveModifiers {
  readonly global: boolean;
  readonly static: boolean;
}

/**
 * Read the leading `global`/`using`/`static` keywords of a directive. C#
 * allows comments and any white space between tokens, so a linear scanner
 * avoids the backtracking a nested-quantifier regex causes.
 */
function directiveModifiers(raw: string): DirectiveModifiers {
  let index = 0;
  const skipTrivia = (): void => {
    while (index < raw.length) {
      const character = raw[index];
      if (character !== undefined && /\s/.test(character)) {
        index++;
      } else if (raw.startsWith('/*', index)) {
        const end = raw.indexOf('*/', index + 2);
        index = end === -1 ? raw.length : end + 2;
      } else if (raw.startsWith('//', index)) {
        const end = raw.slice(index).search(/[\r\n]/);
        index = end === -1 ? raw.length : index + end;
      } else {
        break;
      }
    }
  };
  const keywordAt = (keyword: string): boolean => {
    if (!raw.startsWith(keyword, index)) return false;
    const next = raw[index + keyword.length];
    return next === undefined || !/[\p{ID_Continue}_]/u.test(next);
  };
  skipTrivia();
  const global = keywordAt('global');
  if (global) {
    index += 'global'.length;
    skipTrivia();
  }
  if (!keywordAt('using')) return { global, static: false };
  index += 'using'.length;
  skipTrivia();
  return { global, static: keywordAt('static') };
}

function parseUsingDirective(node: SyntaxNode): ImportSpec | null {
  // tree-sitter-c-sharp's using_directive exposes named children
  // corresponding to the parts of the directive but omits keyword tokens
  // (`using`, `static`, `global`) from the named-child list. We inspect
  // the raw source text to detect the flavor — the grammar doesn't give
  // us a cleaner signal.
  const raw = node.text;
  const { global, static: isStatic } = directiveModifiers(raw);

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

  // Alias form — the `name:` field is the alias identifier; the
  // remaining named child is the type/namespace path.
  if (aliasField !== null) {
    const pathNode = children.find((child) => child.startIndex !== aliasField.startIndex);
    if (pathNode === undefined) return null;
    return {
      kind: 'alias',
      source: stripGenericArgs(unwrapGlobalAlias(pathNode.text)),
      name: aliasField.text,
      alias: aliasField.text,
      ...(global ? { global: true } : {}),
      atNode: node,
    };
  }

  const pathNode = children[0];
  if (pathNode === undefined) return null;
  const source = stripGenericArgs(unwrapGlobalAlias(pathNode.text));
  if (source === '') return null;
  const lastSegment = source.split('.').pop() ?? source;

  // `using static X.Y;` / `global using static X.Y;`, comments included.
  if (isStatic) {
    return { kind: 'static', source, name: '*', ...(global ? { global: true } : {}), atNode: node };
  }

  return {
    kind: 'namespace',
    source,
    name: lastSegment,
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
  if (spec.global === true) {
    m['@import.global'] = syntheticCapture('@import.global', spec.atNode, 'true');
  }
  return m;
}
