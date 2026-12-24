import type Parser from 'tree-sitter';
import type { RenameOccurrence, RenameProvider, RenameSource } from '../../rename-provider.js';
import {
  canonicalizeRenameBindings,
  createTreeSitterRenameSource,
  innermostRenameScope,
  nodeRange,
} from '../rename-tree-sitter.js';

/** Lua 5.4 reserved words (§3.1); none of them may name a variable or function. */
const keywords = new Set(
  'and break do else elseif end false for function goto if in local nil not or repeat return then true until while'.split(
    ' ',
  ),
);

const canonicalName = (name: string): string => name;

/** Declaration node types whose `name` field holds the declared identifier. */
const declarationTypes = new Set([
  'function_definition_statement',
  'local_function_definition_statement',
]);

function role(node: Parser.SyntaxNode): RenameOccurrence['role'] {
  const parent = node.parent;
  if (!parent) return 'name';
  // `goto done` / `::done::` name labels, which live in their own namespace.
  if (parent.type === 'goto_statement' || parent.type === 'label_statement') return 'unrelated';
  // A bare table constructor key (`{ name = value }`) is a string key, not a
  // variable; computed bracket keys (`{ [name] = value }`) remain lexical names.
  if (
    parent.type === 'field' &&
    parent.childForFieldName('key')?.id === node.id &&
    parent.firstChild?.type !== '['
  )
    return 'unrelated';
  if (
    parent.type === 'parameter_list' ||
    (parent.type === 'for_numeric_statement' && parent.childForFieldName('name')?.id === node.id)
  )
    return 'binding';
  return 'name';
}

function reference(node: Parser.SyntaxNode, source: RenameSource) {
  const parent = node.parent;
  if (!parent) return undefined;
  // Member accesses (`obj.field`, `obj:method`) are table keys, not lexical names.
  if (
    parent.type === 'variable' &&
    (parent.childForFieldName('field')?.id === node.id ||
      parent.childForFieldName('method')?.id === node.id)
  )
    return undefined;
  if (declarationTypes.has(parent.type) && parent.childForFieldName('name')?.id === node.id)
    return undefined;
  const inScope = innermostRenameScope(source.parsed, node);
  if (!inScope) return undefined;
  const range = nodeRange(node);
  return {
    name: canonicalName(node.text),
    nameRange: range,
    atRange: range,
    inScope,
    kind: 'read' as const,
  };
}

export const luaRenameProvider: RenameProvider = {
  canonicalName,
  validateName(name) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || keywords.has(name))
      return { code: 'invalid_name', message: 'Choose a valid Lua identifier.' };
  },
  parseSource: createTreeSitterRenameSource({
    isName: (node) => node.type === 'identifier',
    skip: (node) => node.type === 'comment' || node.type === 'string',
    role,
    canonicalName,
    transformParsed: (parsed) => canonicalizeRenameBindings(parsed, canonicalName),
    reference,
  }),
};
