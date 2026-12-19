/**
 * Shared Lua AST utilities used across Workstreams B, C, D, and E.
 *
 * Every tree-sitter node type and field name in this module is validated
 * against `vendor/tree-sitter-lua/src/node-types.json` via `DIR_LANG`.
 */

import type { MixedChainStep, Range } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';

export const LUA_STDLIB_MODULES: ReadonlySet<string> = new Set([
  'coroutine',
  'debug',
  'io',
  'math',
  'os',
  'package',
  'string',
  'table',
  'utf8',
  'bit',
  'bit32',
  'ffi',
  'jit',
]);

export const LUA_BUILT_IN_NAMES: ReadonlySet<string> = new Set([
  'assert',
  'collectgarbage',
  'dofile',
  'error',
  'getfenv',
  'getmetatable',
  'ipairs',
  'load',
  'loadfile',
  'loadstring',
  'module',
  'next',
  'pairs',
  'pcall',
  'print',
  'rawequal',
  'rawget',
  'rawlen',
  'rawset',
  'require',
  'select',
  'setfenv',
  'setmetatable',
  'tonumber',
  'tostring',
  'type',
  'unpack',
  'warn',
  'xpcall',
  '_G',
  '_ENV',
  '_VERSION',
  'self',
  ...LUA_STDLIB_MODULES,
]);

export const LUA_STATIC_IMPORT_FUNCTIONS: ReadonlySet<string> = new Set([
  'require',
  'dofile',
  'loadfile',
]);

export function luaNodeRange(node: SyntaxNode): Range {
  return {
    startLine: node.startPosition.row + 1,
    startCol: node.startPosition.column,
    endLine: node.endPosition.row + 1,
    endCol: node.endPosition.column,
  };
}

export function rangePosKey(range: Range): string {
  return `${range.startLine}:${range.startCol}:${range.endLine}:${range.endCol}`;
}

export function nodePosKey(node: SyntaxNode): string {
  return `${node.startPosition.row + 1}:${node.startPosition.column}:${node.endPosition.row + 1}:${node.endPosition.column}`;
}

export function leafFieldOrMethodName(node: SyntaxNode): string | null {
  if (node.type === 'dot_index_expression') {
    return node.childForFieldName('field')?.text ?? null;
  }
  if (node.type === 'method_index_expression') {
    return node.childForFieldName('method')?.text ?? null;
  }
  if (node.type === 'identifier') return node.text;
  return null;
}

export function leafFieldOrMethodNode(node: SyntaxNode): SyntaxNode | null {
  if (node.type === 'dot_index_expression') {
    return node.childForFieldName('field');
  }
  if (node.type === 'method_index_expression') {
    return node.childForFieldName('method');
  }
  if (node.type === 'identifier') return node;
  return null;
}

/**
 * Extract a purely dotted identifier path (`M`, `A.B`, `A.B.C`) from a node.
 * Returns `null` if any segment is dynamic (call, bracket index, etc.).
 */
export function dottedTablePath(node: SyntaxNode | null | undefined): string | null {
  if (!node) return null;
  if (node.type === 'identifier') return node.text;
  if (node.type === 'dot_index_expression') {
    const base = dottedTablePath(node.childForFieldName('table'));
    const field = node.childForFieldName('field')?.text;
    return base && field ? `${base}.${field}` : null;
  }
  return null;
}

/** Return the root identifier of a dotted path (`A.B.C` -> `A`). */
export function dottedRootIdentifier(node: SyntaxNode | null | undefined): SyntaxNode | null {
  if (!node) return null;
  if (node.type === 'identifier') return node;
  if (node.type === 'dot_index_expression') {
    return dottedRootIdentifier(node.childForFieldName('table'));
  }
  return null;
}

/** Collect all LHS `name` nodes of a `variable_list`. */
export function variableListNames(varList: SyntaxNode | null | undefined): SyntaxNode[] {
  if (!varList || varList.type !== 'variable_list') return [];
  const out: SyntaxNode[] = [];
  for (const child of varList.namedChildren) {
    if (child.type === 'attribute') continue;
    out.push(child);
  }
  return out;
}

/** Collect all RHS `value` expressions of an `expression_list`. */
export function expressionListValues(exprList: SyntaxNode | null | undefined): SyntaxNode[] {
  if (!exprList || exprList.type !== 'expression_list') return [];
  return exprList.namedChildren.filter((c) => c.type !== 'comment');
}

/** Find the `variable_list` and `expression_list` children of an `assignment_statement`. */
export function assignmentLists(assignNode: SyntaxNode): {
  varList: SyntaxNode | null;
  exprList: SyntaxNode | null;
} {
  let varList: SyntaxNode | null = null;
  let exprList: SyntaxNode | null = null;
  for (const child of assignNode.namedChildren) {
    if (child.type === 'variable_list') varList = child;
    else if (child.type === 'expression_list') exprList = child;
  }
  return { varList, exprList };
}

/**
 * Given an RHS expression (such as `function_definition` or `table_constructor`),
 * return its positional LHS node in an enclosing `assignment_statement`, or `null`
 * if it is not directly assigned or has no matching LHS index.
 */
export function matchPositionalAssignmentLhs(rhsExpr: SyntaxNode): SyntaxNode | null {
  const exprList = rhsExpr.parent;
  if (!exprList || exprList.type !== 'expression_list') return null;
  const assign = exprList.parent;
  if (!assign || assign.type !== 'assignment_statement') return null;
  const { varList } = assignmentLists(assign);
  if (!varList) return null;
  const rhsValues = expressionListValues(exprList);
  const rhsIndex = rhsValues.findIndex((n) => n.id === rhsExpr.id);
  if (rhsIndex < 0) return null;
  const lhsNames = variableListNames(varList);
  return lhsNames[rhsIndex] ?? null;
}

/**
 * Given an LHS node inside an `assignment_statement`'s `variable_list`,
 * return its positional RHS expression, or `null` if none exists.
 */
export function matchPositionalAssignmentRhs(lhsNode: SyntaxNode): {
  readonly rhs: SyntaxNode | null;
  readonly lhsIndex: number;
  readonly assignNode: SyntaxNode;
} | null {
  let target = lhsNode;
  if (
    target.parent?.type === 'dot_index_expression' &&
    target.parent.parent?.type === 'variable_list'
  ) {
    target = target.parent;
  }
  const varList = target.parent;
  if (!varList || varList.type !== 'variable_list') return null;
  const assignNode = varList.parent;
  if (!assignNode || assignNode.type !== 'assignment_statement') return null;
  const { exprList } = assignmentLists(assignNode);
  const lhsNames = variableListNames(varList);
  const lhsIndex = lhsNames.findIndex((n) => n.id === target.id);
  if (lhsIndex < 0) return null;
  const rhsValues = expressionListValues(exprList);
  return { rhs: rhsValues[lhsIndex] ?? null, lhsIndex, assignNode };
}

/** Verify that captured `@name` and `@definition.*` (`function_definition`) share the same positional index. */
export function matchesPositionalLhsRhs(nameNode: SyntaxNode, fnDefNode: SyntaxNode): boolean {
  const matchedLhs = matchPositionalAssignmentLhs(fnDefNode);
  if (!matchedLhs) return false;
  if (matchedLhs.id === nameNode.id) return true;
  if (matchedLhs.type === 'dot_index_expression') {
    return matchedLhs.childForFieldName('field')?.id === nameNode.id;
  }
  return false;
}

/** Return the `<const>` / `<close>` attribute text for an LHS identifier in a `variable_declaration`, if any. */
export function getLuaLocalAttribute(lhsId: SyntaxNode): string | null {
  const varList = lhsId.parent;
  if (!varList || varList.type !== 'variable_list') return null;
  let sibling = lhsId.nextNamedSibling;
  while (sibling && sibling.type === 'comment') sibling = sibling.nextNamedSibling;
  if (sibling && sibling.type === 'attribute') {
    const inner = sibling.namedChildren.find((c) => c.type === 'identifier');
    return inner?.text ?? null;
  }
  return null;
}

/** True when `node` sits inside any enclosing `function_declaration` or `function_definition`. */
export function hasEnclosingCallable(node: SyntaxNode): boolean {
  let cur = node.parent;
  while (cur) {
    if (cur.type === 'function_declaration' || cur.type === 'function_definition') return true;
    cur = cur.parent;
  }
  return false;
}

/** Return the nearest enclosing callable (`function_declaration` or `function_definition`), or null. */
export function findEnclosingCallable(node: SyntaxNode): SyntaxNode | null {
  let cur = node.parent;
  while (cur) {
    if (cur.type === 'function_declaration' || cur.type === 'function_definition') return cur;
    cur = cur.parent;
  }
  return null;
}

/**
 * Compute the enclosing callable chain key (e.g. `'M$New'` for code inside `function M.New()`,
 * or `'chunk'` at top level). Dot-free so factory class names `M$New$self` never collide with
 * dotted namespace paths `A.B`.
 */
export function enclosingCallableChainKey(node: SyntaxNode): string {
  const parts: string[] = [];
  let cur = findEnclosingCallable(node);
  while (cur) {
    const name = rawCallableChainSegment(cur);
    parts.unshift(name);
    cur = findEnclosingCallable(cur);
  }
  return parts.length > 0 ? parts.join('$') : 'chunk';
}

function rawCallableChainSegment(fnNode: SyntaxNode): string {
  if (fnNode.type === 'function_declaration') {
    const nameNode = fnNode.childForFieldName('name');
    if (nameNode) {
      if (nameNode.type === 'identifier') return nameNode.text;
      if (nameNode.type === 'dot_index_expression' || nameNode.type === 'method_index_expression') {
        const tablePath = dottedTablePath(nameNode.childForFieldName('table'));
        const leaf = leafFieldOrMethodName(nameNode);
        if (tablePath && leaf) return `${tablePath.replace(/\./g, '$')}$${leaf}`;
        if (leaf) return leaf;
      }
    }
  } else if (fnNode.type === 'function_definition') {
    if (fnNode.parent?.type === 'field') {
      const fName = fnNode.parent.childForFieldName('name');
      if (fName?.type === 'identifier') return fName.text;
    }
    const lhs = matchPositionalAssignmentLhs(fnNode);
    if (lhs) {
      const path = dottedTablePath(lhs);
      if (path) return path.replace(/\./g, '$');
    }
  }
  return `fn_${fnNode.startPosition.row + 1}_${fnNode.startPosition.column}`;
}

/** Decode a Lua string node (`"..."`, `'...'`, or `[[...]]` / `[=[...]=]`) including escape sequences. */
export function decodeLuaStringLiteral(stringNode: SyntaxNode | null | undefined): string | null {
  if (!stringNode || stringNode.type !== 'string') return null;
  const startTok = stringNode.childForFieldName('start')?.text ?? '';
  const contentNode = stringNode.childForFieldName('content');
  const raw = contentNode ? contentNode.text : '';
  if (startTok.startsWith('[')) {
    // Lua long bracket strings ignore a single immediately-following newline, and do NOT interpret escapes.
    if (raw.startsWith('\r\n')) return raw.slice(2);
    if (raw.startsWith('\n')) return raw.slice(1);
    return raw;
  }
  return decodeLuaQuotedEscapes(raw);
}

/** Decode Lua quoted-string escapes (`\x66`, `\102`, `\u{66}`, `\n`, `\t`, `\\`, `\"`, `\'`, `\z\s*`). */
export function decodeLuaQuotedEscapes(raw: string): string {
  let out = '';
  let i = 0;
  const len = raw.length;
  while (i < len) {
    if (raw[i] !== '\\' || i + 1 >= len) {
      out += raw[i++];
      continue;
    }
    const next = raw[i + 1];
    switch (next) {
      case 'a':
        out += '\x07';
        i += 2;
        break;
      case 'b':
        out += '\b';
        i += 2;
        break;
      case 'f':
        out += '\f';
        i += 2;
        break;
      case 'n':
        out += '\n';
        i += 2;
        break;
      case 'r':
        out += '\r';
        i += 2;
        break;
      case 't':
        out += '\t';
        i += 2;
        break;
      case 'v':
        out += '\v';
        i += 2;
        break;
      case '\\':
      case '"':
      case "'":
      case '\n':
        out += next;
        i += 2;
        break;
      case 'z': {
        i += 2;
        while (i < len && /\s/.test(raw[i])) i++;
        break;
      }
      case 'x': {
        const hex = raw.slice(i + 2, i + 4);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 4;
        } else {
          out += raw[i++];
        }
        break;
      }
      case 'u': {
        const m = /^\{([0-9a-fA-F]+)\}/.exec(raw.slice(i + 2));
        if (m) {
          const cp = parseInt(m[1], 16);
          if (cp <= 0x10ffff) {
            out += String.fromCodePoint(cp);
          }
          i += 2 + m[0].length;
        } else {
          out += raw[i++];
        }
        break;
      }
      default: {
        const dec = /^([0-9]{1,3})/.exec(raw.slice(i + 1));
        if (dec) {
          const code = parseInt(dec[1], 10);
          if (code <= 255) {
            out += String.fromCharCode(code);
            i += 1 + dec[1].length;
            break;
          }
        }
        out += next;
        i += 2;
        break;
      }
    }
  }
  return out;
}

/** Return the named argument expression nodes of a `function_call`'s `arguments` child. */
export function getLuaCallArguments(callNode: SyntaxNode): SyntaxNode[] {
  if (callNode.type !== 'function_call') return [];
  const args = callNode.childForFieldName('arguments');
  if (!args) return [];
  return args.namedChildren.filter((c) => c.type !== 'comment');
}

export function countLuaCallArgs(argsNode: SyntaxNode | null | undefined): number {
  if (!argsNode) return 0;
  let count = 0;
  for (const child of argsNode.namedChildren) {
    if (child.type === 'comment') continue;
    count++;
  }
  return count;
}

/** Extract static import specifier if `callNode` is `require("s")` / `dofile("s")` / `loadfile("s")`. */
export function extractLuaStaticDirectImport(
  callNode: SyntaxNode,
): { readonly fnName: 'require' | 'dofile' | 'loadfile'; readonly specifier: string } | null {
  if (callNode.type !== 'function_call') return null;
  const nameNode = callNode.childForFieldName('name');
  if (!nameNode || nameNode.type !== 'identifier') return null;
  const fnName = nameNode.text;
  if (fnName !== 'require' && fnName !== 'dofile' && fnName !== 'loadfile') return null;
  const args = getLuaCallArguments(callNode);
  if (args.length !== 1 || args[0].type !== 'string') return null;
  const specifier = decodeLuaStringLiteral(args[0]);
  if (specifier === null || specifier.length === 0) return null;
  return { fnName, specifier };
}

/** Extract static specifier if `callNode` is `pcall(require, "s")`. */
export function extractLuaStaticPcallRequire(
  callNode: SyntaxNode,
): { readonly specifier: string } | null {
  if (callNode.type !== 'function_call') return null;
  const nameNode = callNode.childForFieldName('name');
  if (!nameNode || nameNode.type !== 'identifier' || nameNode.text !== 'pcall') return null;
  const args = getLuaCallArguments(callNode);
  if (args.length < 2) return null;
  if (args[0].type !== 'identifier' || args[0].text !== 'require') return null;
  if (args[1].type !== 'string') return null;
  const specifier = decodeLuaStringLiteral(args[1]);
  if (specifier === null || specifier.length === 0) return null;
  return { specifier };
}

/**
 * Extract static `pcall(require, "s")` only when it is the SOLE non-comment RHS expression
 * of `assignNode`. In Lua, a call followed by another RHS expression is adjusted to 1 result,
 * so `local ok, m = pcall(require, "a"), makeValue()` binds `m` to `makeValue()`, not the module.
 */
export function extractSoleRhsStaticPcallRequire(
  assignNode: SyntaxNode,
): { readonly specifier: string } | null {
  const { exprList } = assignmentLists(assignNode);
  const rhsValues = expressionListValues(exprList);
  if (rhsValues.length !== 1) return null;
  return extractLuaStaticPcallRequire(rhsValues[0]);
}

/** True when `callNode` is a static `require("...")`, `dofile("...")`, or `loadfile("...")` call (NOT `pcall(require, ...)`). */
export function isLuaStaticImportCall(callNode: SyntaxNode): boolean {
  return extractLuaStaticDirectImport(callNode) !== null;
}

/** True when `callNode` is `pcall(...)` or `xpcall(...)` (excluding static `pcall(require, "...")`). */
export function isLuaPcallOrXpcallCall(callNode: SyntaxNode): boolean {
  if (callNode.type !== 'function_call') return false;
  const nameNode = callNode.childForFieldName('name');
  if (!nameNode || nameNode.type !== 'identifier') return false;
  if (nameNode.text !== 'pcall' && nameNode.text !== 'xpcall') return false;
  if (extractLuaStaticPcallRequire(callNode) !== null) return false;
  return true;
}

/**
 * Climb from a `function_definition` to the statement/field node that carries
 * leading `---` doc comments or `---@...` LuaLS annotations.
 */
export function climbLuaDocAnchor(defNode: SyntaxNode): SyntaxNode {
  if (defNode.type === 'function_definition') {
    if (defNode.parent?.type === 'field') return defNode.parent;
    if (
      defNode.parent?.type === 'expression_list' &&
      defNode.parent.parent?.type === 'assignment_statement'
    ) {
      const assign = defNode.parent.parent;
      return assign.parent?.type === 'variable_declaration' ? assign.parent : assign;
    }
  }
  if (defNode.type === 'identifier' && defNode.parent?.type === 'variable_list') {
    const owner = defNode.parent.parent;
    if (owner?.type === 'variable_declaration') return owner;
    if (owner?.type === 'assignment_statement') {
      return owner.parent?.type === 'variable_declaration' ? owner.parent : owner;
    }
  }
  return defNode;
}

/**
 * Extract a Lua mixed receiver chain (`a.b`, `a.b()`, `a:b()`, `a.b()[1]`, etc.)
 * into `{ base, steps }` using `MixedChainStep` (matching `encodeReceiverChain`).
 */
export function extractLuaMixedChain(
  receiverNode: SyntaxNode,
): { readonly base: string; readonly steps: MixedChainStep[] } | undefined {
  const steps: MixedChainStep[] = [];
  let cur: SyntaxNode | null = receiverNode;
  let hops = 0;

  while (cur && hops < 8) {
    if (cur.type === 'parenthesized_expression') {
      cur = cur.namedChildren[0] ?? null;
      continue;
    }
    if (cur.type === 'identifier') {
      return steps.length > 0 ? { base: cur.text, steps: steps.reverse() } : undefined;
    }
    if (cur.type === 'dot_index_expression') {
      const field = cur.childForFieldName('field')?.text;
      const table = cur.childForFieldName('table');
      if (!field || !table) return undefined;
      steps.push({ kind: 'field', name: field });
      cur = table;
      hops++;
      continue;
    }
    if (cur.type === 'bracket_index_expression') {
      const table = cur.childForFieldName('table');
      if (!table) return undefined;
      steps.push({ kind: 'index' });
      cur = table;
      hops++;
      continue;
    }
    if (cur.type === 'function_call') {
      const callee = cur.childForFieldName('name');
      if (!callee) return undefined;
      if (callee.type === 'identifier') {
        // Free call at base of chain: `getObj():save()` -> base is `getObj` with a call step?
        // Actually for `getObj():save()`, `receiverCallSite` handles chained producer; return undefined here
        // so single-identifier free calls don't emit a bogus chain.
        return undefined;
      }
      if (callee.type === 'dot_index_expression' || callee.type === 'method_index_expression') {
        const methodName = leafFieldOrMethodName(callee);
        const table = callee.childForFieldName('table');
        if (!methodName || !table) return undefined;
        steps.push({ kind: 'call', name: methodName });
        cur = table;
        hops++;
        continue;
      }
      return undefined;
    }
    return undefined;
  }
  return undefined;
}
