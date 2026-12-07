import type { CaptureMatch, NameClaim } from 'gitnexus-shared';
import { sourceRangeKey, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import { canonicalTypeScriptName } from '../typescript/identifiers.js';

const ARRAY_APPLICATION = /^(ReadonlyArray|Array)<(.+)>$/u;

/** Read exactly one array dimension from the written JSDoc type. */
export function jsDocArrayElement(type: string): string | undefined {
  const spelling = type.replace(/\s+/gu, '');
  if (spelling.endsWith('[]')) return spelling.slice(0, -2) || undefined;
  return ARRAY_APPLICATION.exec(spelling)?.[2];
}

const VALUE_LITERALS = new Set(['number', 'string', 'true', 'false', 'null', 'array', 'object']);

/** Parameters and literal-valued locals do not declare a JSDoc type of that name. */
function claimsArrayType(root: SyntaxNode, claim: NameClaim): boolean {
  if (claim.purpose !== 'value') return true;
  if (claim.isParameter) return false;
  const { startLine, startCol, endLine, endCol } = claim.range;
  const node = root.namedDescendantForPosition(
    { row: startLine - 1, column: startCol },
    { row: endLine - 1, column: endCol },
  );
  const declarator = node.namedChildren.find(
    (child) => child.childForFieldName('name')?.text === claim.name,
  );
  const value = declarator?.childForFieldName('value');
  if (value?.type === 'class') {
    // A non-generic class expression supplies only a value for this generic type reference.
    return [node.previousNamedSibling, value.previousNamedSibling].some(
      (doc) => doc?.type === 'comment' && /@template\b/u.test(doc.text),
    );
  }
  return !VALUE_LITERALS.has(value?.type ?? '');
}

function* lexicalArrayNames(text: string, root: SyntaxNode): Iterable<string> {
  if (!text.includes('Array') && !text.includes('\\')) return;
  for (const claim of JSON.parse(text) as NameClaim[]) {
    const name = canonicalTypeScriptName(claim.name);
    if ((name === 'Array' || name === 'ReadonlyArray') && claimsArrayType(root, claim)) yield name;
  }
}

const IDENTIFIER = String.raw`[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*`;
const JSDOC_ALIAS = new RegExp(
  String.raw`@(?:typedef\s+(?:\{[^@]*?\}\s*)?|callback\s+)(${IDENTIFIER})(?=\s|\*/|$)`,
  'gu',
);

function* jsDocArrayNames(text: string): Iterable<string> {
  for (const [, name] of text.matchAll(JSDOC_ALIAS)) yield name;
  // @import introduces the local name after "as", or the original name if unaliased.
  for (const [, bindings] of text.matchAll(/@import\s+([^@]*?)\s+from\s+['"]/gu)) {
    for (const [, name] of bindings.matchAll(/\b(ReadonlyArray|Array)\b(?=\s*(?:[,}]|$))/gu)) {
      yield name;
    }
  }
}

/** Reuse the lexical ownership captured for ECMAScript declarations and imports. */
function arrayContainerShadows(matches: readonly CaptureMatch[], root: SyntaxNode): Set<string> {
  const scopes = new Set<string>();
  for (const match of matches) {
    const capture = match['@scope.name-claims'];
    if (!capture) continue;
    for (const name of lexicalArrayNames(capture.text, root)) {
      scopes.add(`${name}:${sourceRangeKey(capture.range)}`);
    }
  }
  return scopes;
}

function jsDocAliasShadows(root: SyntaxNode): Set<string> {
  const scopes = new Set<string>();
  for (const doc of root.descendantsOfType('comment')) {
    if (!doc.text.startsWith('/**') || !doc.parent) continue;
    for (const name of jsDocArrayNames(doc.text)) {
      scopes.add(`${name}:${sourceRangeKey(syntheticCapture('', doc.parent, '').range)}`);
    }
  }
  return scopes;
}

const TYPE_NAMES = new RegExp(IDENTIFIER, 'gu');
const TEMPLATE_PARAMETERS = new RegExp(
  String.raw`@template\s+(?:\{[^@]*\}\s*)?\[?(${IDENTIFIER}(?:\s*,\s*${IDENTIFIER})*)`,
  'gu',
);

function hasTemplateParameter(node: SyntaxNode, typeNames: ReadonlySet<string>): boolean {
  const doc = node.previousNamedSibling;
  if (doc?.type !== 'comment' || !doc.text.startsWith('/**') || !doc.text.includes('@template')) {
    return false;
  }
  const text = doc.text.replace(/\n\s*\*\s?/gu, ' ');
  for (const [, params] of text.matchAll(TEMPLATE_PARAMETERS)) {
    if (params.split(/\s*,\s*/u).some((name) => typeNames.has(name))) return true;
  }
  return false;
}

/** The element hook sees only the spelling. Retain the lexical decision with its JSDoc binding. */
export function jsDocArrayTypeCaptures(matches: readonly CaptureMatch[]) {
  let containers: Set<string> | undefined;
  let aliases: Set<string> | undefined;
  return (node: SyntaxNode, type: string): CaptureMatch => {
    const capture = syntheticCapture('@type-binding.type', node, type);
    const result = { '@type-binding.type': capture };
    if (!jsDocArrayElement(type)) return result;
    const container = ARRAY_APPLICATION.exec(type.replace(/\s+/gu, ''))?.[1];
    if (container) containers ??= arrayContainerShadows(matches, node.tree.rootNode);
    const fileAliases = (aliases ??= jsDocAliasShadows(node.tree.rootNode));
    const names = type.match(TYPE_NAMES) ?? [];
    const typeNames = new Set(names);
    for (let scope: SyntaxNode | null = node; scope; scope = scope.parent) {
      const scopeKey = sourceRangeKey(syntheticCapture('', scope, '').range);
      const shadowsContainer = container && containers?.has(`${container}:${scopeKey}`);
      const shadowsAlias =
        fileAliases.size && names.some((name) => fileAliases.has(`${name}:${scopeKey}`));
      if (shadowsContainer || shadowsAlias || hasTemplateParameter(scope, typeNames)) {
        return {
          ...result,
          '@jsdoc.shadowed-array': syntheticCapture('@jsdoc.shadowed-array', node, '1'),
        };
      }
    }
    return result;
  };
}
