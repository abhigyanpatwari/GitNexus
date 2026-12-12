import type Parser from 'tree-sitter';
import type { FetchMountEvidence } from '../../workers/parse-worker.js';
import { plainString } from '../../route-extractors/data-route-table.js';
import { canonicalTypeScriptName } from './identifiers.js';

type Node = Parser.SyntaxNode;

/** Undefined rejects an expression; null denotes a binding whose value is unknown. */
function substitutionBase(
  part: Node,
  valueOf: (identifier: Node) => Node | undefined,
): string | null | undefined {
  const expression = part.namedChildren.find((child) => child.type !== 'comment');
  let root: Node | null | undefined = expression;
  while (root?.type === 'member_expression') root = root.childForFieldName('object');
  if (root?.type !== 'identifier') return undefined;
  if (root !== expression) return null;
  const value = valueOf(root);
  return value?.parent?.parent?.firstChild?.text === 'const' ? plainString(value) : null;
}

/** Read leading bindings from the request template and a simple lexical literal when available. */
export function fetchMountBase(
  template: Node,
  valueOf: (identifier: Node) => Node | undefined,
): FetchMountEvidence {
  if (template.type !== 'template_string') return {};
  const parts = template.namedChildren;
  const index = parts.findIndex((part) => part.type !== 'template_substitution');
  const fragment = parts[index];
  if (index <= 0 || fragment.type !== 'string_fragment' || !/^\/(?!\/)/.test(fragment.text))
    return {};
  const bases = parts.slice(0, index).map((part) => substitutionBase(part, valueOf));
  if (bases.includes(undefined)) return {};
  if (bases.every((base) => base === null)) return { hasOmittedBase: true };
  const base = bases.length === 1 ? bases[0] : null;
  if (typeof base !== 'string' || (base !== '' && !/^\/(?!\/)[^?#\\]*$/.test(base)))
    return { mountedFetchURL: null };
  const joined = base + template.text.slice(fragment.startIndex - template.startIndex, -1);
  return { mountedFetchURL: joined.includes('//') ? null : joined };
}

function optionName(member: Node): string | null {
  const key = member.childForFieldName('key');
  if (member.type !== 'pair' || !key) return null;
  return key.type === 'property_identifier' ? canonicalTypeScriptName(key.text) : plainString(key);
}

/** Keep an omitted RequestInit.method distinct from an explicit GET. */
export function fetchRequestMethod(call: Node): FetchMountEvidence {
  const args = call
    .childForFieldName('arguments')
    ?.namedChildren.filter((child) => child.type !== 'comment');
  if (!args || args[0]?.type === 'spread_element') return {};
  const options = args[1];
  if (options && options.type !== 'object') return {};
  let httpMethod: string | undefined;
  for (const member of options?.namedChildren ?? []) {
    if (member.type === 'comment') continue;
    const name = optionName(member);
    if (name == null || name === '__proto__') return {};
    if (name !== 'method') continue;
    const value = member.childForFieldName('value');
    const literal = value && plainString(value);
    if (!literal) return {};
    httpMethod = literal.toUpperCase();
  }
  return httpMethod ? { httpMethod } : { httpMethod: 'GET', implicitHttpMethod: true };
}
