import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { integerLiteralValue, splitIntegerArgument } from './integer-literal.js';
import { macroPragmaArgument } from './pragma-recovery.js';

// null is an explicit #undef. An unknown definition can come from the build.
type Macro = SyntaxNode | null | undefined;
type Macros = Map<string, Macro>;
type MacroStacks = Map<string, Macro[]>;

function literal(text?: string) {
  if (text === 'false') return false;
  if (text === 'true') return true;
  const token = text && splitIntegerArgument(text);
  const value = token ? integerLiteralValue(token.digits) : undefined;
  return value === undefined ? undefined : value !== 0n;
}

function active(branch: SyntaxNode, macros: Macros) {
  let test = branch.childForFieldName('condition');
  while (test?.type === 'parenthesized_expression') test = test.firstNamedChild;
  const name =
    branch.childForFieldName('name') ??
    (test?.type === 'preproc_defined' ? test.firstNamedChild : null);
  if (name) {
    const macro = macros.get(name.text);
    if (macro === undefined) return;
    return branch.firstChild?.text.endsWith('ndef') ? !macro : !!macro;
  }
  if (test?.type !== 'identifier') return literal(test?.text);
  const macro = macros.get(test.text);
  // A function-like macro is defined, but a bare name does not invoke it.
  if (macro === null || macro?.type === 'preproc_function_def') return false;
  return literal(macro?.childForFieldName('value')?.text.split('//', 1)[0].trim());
}

function macroPragma(node: SyntaxNode, macros: Macros, saved: MacroStacks) {
  const argument = node.childForFieldName('argument')?.text;
  const match = argument && macroPragmaArgument(argument);
  if (!match) return;
  const [, action, name] = match;
  if (node.parent?.type !== 'translation_unit') {
    saved.delete(name);
    if (action === 'pop') macros.delete(name);
  } else if (action === 'pop') {
    macros.set(name, saved.get(name)?.pop());
  } else {
    const stack = saved.get(name) ?? [];
    stack.push(macros.get(name));
    saved.set(name, stack);
  }
}

function updateMacro(node: SyntaxNode, macros: Macros, saved: MacroStacks) {
  const undef = node.type === 'preproc_call';
  if (undef) {
    const directive = node.childForFieldName('directive')?.text ?? '';
    if (/^#\s*pragma$/.test(directive)) return macroPragma(node, macros, saved);
    if (!/^#\s*undef$/.test(directive)) return;
  }
  // The grammar keeps a trailing line comment inside a preproc_arg.
  const name = undef
    ? node.childForFieldName('argument')?.text.split('//', 1)[0].trim()
    : node.childForFieldName('name')?.text;
  if (!name) return;
  if (node.parent?.type === 'translation_unit') macros.set(name, undef ? null : node);
  else macros.delete(name);
}

// Index only once, on the first conditional friend. A definition inside a
// branch or an intervening include can invalidate an earlier macro value.
// Without build flags an unknown branch remains possible.
function knownConditions(root: SyntaxNode) {
  const macros: Macros = new Map();
  const saved: MacroStacks = new Map();
  const conditions = new Map<number, boolean>();
  for (const node of root.descendantsOfType([
    'preproc_def',
    'preproc_function_def',
    'preproc_call',
    'preproc_include',
    'preproc_if',
    'preproc_ifdef',
    'preproc_elif',
    'preproc_elifdef',
  ])) {
    if (node.type === 'preproc_include') {
      macros.clear();
      saved.clear();
    } else if (node.type.startsWith('preproc_if') || node.type.startsWith('preproc_elif')) {
      const enabled = active(node, macros);
      if (enabled !== undefined) conditions.set(node.id, enabled);
    } else {
      updateMacro(node, macros, saved);
    }
  }
  return conditions;
}

// An #else or #elif is a child of the preceding condition. Check that
// chain without crossing into another class or a function body.
export function conditionalFriends(root: SyntaxNode) {
  let conditions: Map<number, boolean> | undefined;
  return (friend: SyntaxNode, body: SyntaxNode) => {
    conditions ??= knownConditions(root);
    let child = friend;
    let parent = child.parent;
    while (parent?.type.startsWith('preproc_')) {
      const alternative = parent.childForFieldName('alternative')?.id === child.id;
      if (conditions.get(parent.id) === alternative) return false;
      child = parent;
      parent = child.parent;
    }
    return parent?.id === body.id;
  };
}
